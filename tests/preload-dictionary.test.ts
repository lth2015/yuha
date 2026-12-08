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

const FILES = { zh: '/assets/i18n-zh-a.js', ja: '/assets/i18n-ja-b.js', en: '/assets/i18n-en-c.js' };

function run(env: { search?: string; saved?: string | null; language?: string; storageThrows?: boolean }): string[] {
  const added: Array<{ rel: string; href: string }> = [];
  const document = {
    createElement: () => ({ rel: '', href: '' }),
    head: { appendChild: (el: { rel: string; href: string }) => added.push(el) },
  };
  const localStorage = {
    getItem: () => {
      if (env.storageThrows) throw new Error('blocked');
      return env.saved ?? null;
    },
  };
  const fn = new Function('document', 'location', 'localStorage', 'navigator', 'URLSearchParams', dictionaryPreloadScript(FILES));
  fn(document, { search: env.search ?? '' }, localStorage, { language: env.language ?? 'zh-CN' }, URLSearchParams);
  return added.map((a) => `${a.rel} ${a.href}`);
}

describe('the dictionary preload', () => {
  it('follows ?lang= first, as the app does', () => {
    expect(run({ search: '?lang=ja', saved: 'en', language: 'en-US' })).toEqual([`modulepreload ${FILES.ja}`]);
  });

  it('then the remembered language, then the browser language, then Chinese', () => {
    expect(run({ saved: 'en', language: 'ja-JP' })).toEqual([`modulepreload ${FILES.en}`]);
    expect(run({ language: 'ja-JP' })).toEqual([`modulepreload ${FILES.ja}`]);
    expect(run({ language: 'en-GB' })).toEqual([`modulepreload ${FILES.en}`]);
    expect(run({ language: 'fr-FR' })).toEqual([`modulepreload ${FILES.zh}`]);
  });

  it('ignores a value that is not one of the three, and survives blocked storage', () => {
    expect(run({ search: '?lang=xx', saved: 'de', language: 'en-US' })).toEqual([`modulepreload ${FILES.en}`]);
    expect(run({ storageThrows: true, language: 'ja' })).toEqual([`modulepreload ${FILES.ja}`]);
  });
});
