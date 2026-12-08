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

function run(env: { search?: string; saved?: string | null; language?: string; storageThrows?: boolean }): string[] {
  type El = { rel: string; href: string; as?: string; crossOrigin?: string };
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
  const fn = new Function('document', 'location', 'localStorage', 'navigator', 'URLSearchParams', dictionaryPreloadScript(FILES));
  fn(document, { search: env.search ?? '' }, localStorage, { language: env.language ?? 'zh-CN' }, URLSearchParams);
  return added.map((a) => [a.rel, a.as, a.crossOrigin !== undefined ? 'crossorigin' : '', a.href].filter(Boolean).join(' '));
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
