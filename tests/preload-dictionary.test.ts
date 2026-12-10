/**
 * The visitor's dictionary downloads alongside the app, not after it.
 *
 * main.tsx loads the visitor's language before the first render
 * (loadLang(initialLang())), and the dictionary is a chunk of its own, so a
 * first visit fetched index.js, ran it, and only then asked for
 * i18n-<lang>.js: one more round trip before anything drew (measured on
 * production, 2026-12-08: the dictionary request started ~500 ms after the
 * app's). The build now writes a small inline script into index.html that
 * makes the same choice the app will make and adds a modulepreload for that
 * one file. These pin that the choice matches the app's.
 */
import { describe, expect, it } from 'vitest';
import { dictionaryPreloadScript } from '../apps/web/src/lib/preload-dictionary';

const FILES = {
  zh: { dictionary: '/assets/i18n-zh-a.js', styles: ['/assets/sans-sc.css', '/assets/serif-sc.css'] },
  ja: { dictionary: '/assets/i18n-ja-b.js', styles: ['/assets/sans-jp.css'] },
  en: { dictionary: '/assets/i18n-en-c.js', styles: [] },
};
const want = (lang: 'zh' | 'ja' | 'en') => [
  `modulepreload ${FILES[lang].dictionary}`,
  // crossorigin as Vite's own stylesheet link sets it, or the browser fetches the file twice.
  ...FILES[lang].styles.map((href) => `preload style crossorigin ${href}`),
];

const ROUTES = [{ prefix: '/gift/', files: ['/assets/Gift-x.js', '/assets/shared-y.js'], data: '/v1/gift/{rest}' }];

let fetched: string[] = [];
let win: { __yuhaPrefetch?: Record<string, Promise<unknown>> } = {};

function run(env: { search?: string; saved?: string | null; language?: string; storageThrows?: boolean; pathname?: string }): string[] {
  fetched = [];
  win = {};
  const fakeFetch = (url: string) => {
    fetched.push(url);
    return Promise.resolve({ ok: true, json: async () => ({ url }) });
  };
  type El = { rel: string; href: string; as?: string; crossOrigin?: string; fetchPriority?: string };
  const added: El[] = [];
  const document = {
    createElement: () => ({ rel: '', href: '' }),
    head: { appendChild: (el: El) => added.push(el) },
  };
  const localStorage = {
    getItem: () => {
      if (env.storageThrows) throw new Error('blocked');
      return env.saved ?? null;
    },
  };
  const fn = new Function('document', 'location', 'localStorage', 'navigator', 'URLSearchParams', 'window', 'fetch', dictionaryPreloadScript(FILES, ROUTES, 'https://api.example'));
  fn(document, { search: env.search ?? '', pathname: env.pathname ?? '/' }, localStorage, { language: env.language ?? 'zh-CN' }, URLSearchParams, win, fakeFetch);
  return added.map((a) => [a.rel, a.fetchPriority, a.as, a.crossOrigin !== undefined ? 'crossorigin' : '', a.href].filter(Boolean).join(' '));
}

describe('the dictionary preload', () => {
  /*
   * The local CJK face's stylesheet is awaited before the first render too
   * (i18n.tsx loadLang), and was requested only after index.js had run:
   * measured on production 2026-12-08, the two Chinese font stylesheets
   * started at 2.5 s and the page drew at 3.4 s. They are preloaded with the
   * dictionary now; English has none.
   */
  it('preloads the language\'s font stylesheets with its dictionary', () => {
    expect(run({ language: 'zh-CN' })).toEqual(want('zh'));
    expect(run({ language: 'ja' })).toEqual(want('ja'));
    expect(run({ language: 'en' })).toEqual(want('en'));
  });

  /*
   * A gift link is opened by someone who has never been here, usually on a
   * phone, and the gift page is a chunk of its own: it was requested only
   * after index.js had run, then queued behind the Chinese font files that
   * the first render asks for. Measured 2026-12-10 on a throttled 1.6 Mbps
   * connection: the 4.6 KB page took 4.4 s to arrive and the gift showed at
   * 6.6 s. On a gift path the page's chunk and its imports are preloaded at
   * high priority with the dictionary.
   */
  it('preloads a landing route’s chunk, at high priority, only on that route', () => {
    expect(run({ language: 'ja', pathname: '/gift/abc' })).toEqual([
      ...want('ja'),
      'modulepreload high /assets/Gift-x.js',
      'modulepreload high /assets/shared-y.js',
    ]);
    expect(run({ language: 'ja', pathname: '/create' })).toEqual(want('ja'));
  });

  /*
   * With the chunk early the page still asked for the gift only once it ran,
   * at 1.9 s, as the font files began — and the small JSON came back at
   * 6.5 s. The gift itself is asked for here, before any of that, and the page
   * takes the answer (lib/api.ts, takePrefetched).
   */
  it('asks for the route’s data at once, by the id in the path, from the API’s origin', async () => {
    run({ pathname: '/gift/AbC_d-9' });
    expect(fetched).toEqual(['https://api.example/v1/gift/AbC_d-9']);
    await expect(win.__yuhaPrefetch?.['/v1/gift/AbC_d-9']).resolves.toEqual({ url: 'https://api.example/v1/gift/AbC_d-9' });
    run({ pathname: '/gift/bad%2Fid' });
    expect(fetched).toEqual([]);
    run({ pathname: '/create' });
    expect(fetched).toEqual([]);
  });

  it('follows ?lang= first, as the app does', () => {
    expect(run({ search: '?lang=ja', saved: 'en', language: 'en-US' })).toEqual(want('ja'));
  });

  it('then the remembered language, then the browser language, then Chinese', () => {
    expect(run({ saved: 'en', language: 'ja-JP' })).toEqual(want('en'));
    expect(run({ language: 'ja-JP' })).toEqual(want('ja'));
    expect(run({ language: 'en-GB' })).toEqual(want('en'));
    expect(run({ language: 'fr-FR' })).toEqual(want('zh'));
  });

  it('ignores a value that is not one of the three, and survives blocked storage', () => {
    expect(run({ search: '?lang=xx', saved: 'de', language: 'en-US' })).toEqual(want('en'));
    expect(run({ storageThrows: true, language: 'ja' })).toEqual(want('ja'));
  });
});
