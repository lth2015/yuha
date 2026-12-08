/**
 * An inline script for index.html that starts downloading the visitor's
 * dictionary while the app itself is still downloading.
 *
 * The first render waits for the visitor's dictionary (main.tsx:
 * loadLang(initialLang())), which is a chunk of its own. Without this, the
 * browser learns its name only after index.js has arrived and run: one more
 * round trip before anything draws. The choice here is the app's
 * (i18n.tsx detectLang): ?lang= first, then the remembered language, then
 * the browser's, then Chinese. Classic ES5 and no imports, because it runs
 * before any module.
 *
 * The language's local CJK font stylesheets are awaited before the first
 * render in the same place (Noto Sans SC + Noto Serif SC for Chinese, Noto
 * Sans JP for Japanese), and are preloaded here too: measured on production
 * on 2026-12-08, the Chinese ones started only at 2.5 s and the page drew at
 * 3.4 s. The font files themselves are not preloaded; the stylesheets pick
 * the unicode ranges a page needs.
 *
 * `files` maps each language to its built dictionary chunk and font
 * stylesheets; vite.config.ts fills it from the bundle at build time.
 */
export type PreloadFiles = Record<'zh' | 'ja' | 'en', { dictionary: string; styles: string[] }>;

export function dictionaryPreloadScript(files: PreloadFiles): string {
  return `(function () {
  var files = ${JSON.stringify(files)};
  var lang = null;
  try { var asked = new URLSearchParams(location.search).get('lang'); if (files.hasOwnProperty(asked)) lang = asked; } catch (e) {}
  if (!lang) { try { var saved = localStorage.getItem('yuha.lang'); if (files.hasOwnProperty(saved)) lang = saved; } catch (e) {} }
  if (!lang) { var nav = String(navigator.language || 'zh').toLowerCase(); lang = nav.indexOf('ja') === 0 ? 'ja' : nav.indexOf('en') === 0 ? 'en' : 'zh'; }
  var link = document.createElement('link');
  link.rel = 'modulepreload';
  link.href = files[lang].dictionary;
  document.head.appendChild(link);
  for (var i = 0; i < files[lang].styles.length; i++) {
    var style = document.createElement('link');
    style.rel = 'preload';
    style.as = 'style';
    // As Vite's own stylesheet link sets it (crossOrigin = ""): a preload
    // whose mode differs is not reused, and the file is fetched twice.
    style.crossOrigin = '';
    style.href = files[lang].styles[i];
    document.head.appendChild(style);
  }
})();`;
}
