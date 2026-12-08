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
 * `files` maps each language to its built chunk's URL; vite.config.ts
 * fills it from the bundle at build time.
 */
export function dictionaryPreloadScript(files: Record<'zh' | 'ja' | 'en', string>): string {
  return `(function () {
  var files = ${JSON.stringify(files)};
  var lang = null;
  try { var asked = new URLSearchParams(location.search).get('lang'); if (files.hasOwnProperty(asked)) lang = asked; } catch (e) {}
  if (!lang) { try { var saved = localStorage.getItem('yuha.lang'); if (files.hasOwnProperty(saved)) lang = saved; } catch (e) {} }
  if (!lang) { var nav = String(navigator.language || 'zh').toLowerCase(); lang = nav.indexOf('ja') === 0 ? 'ja' : nav.indexOf('en') === 0 ? 'en' : 'zh'; }
  var link = document.createElement('link');
  link.rel = 'modulepreload';
  link.href = files[lang];
  document.head.appendChild(link);
})();`;
}
