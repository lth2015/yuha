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

/**
 * A landing route whose page is a chunk of its own, preloaded at high priority
 * when the visitor arrives on it: a gift link is opened by someone who has
 * never been here, and its page (measured 2026-12-10) waited 4.4 s behind the
 * Chinese font files the first render asks for. `files` is the route's chunk
 * and the chunks it imports.
 */
export type PreloadRoute = {
  prefix: string;
  files: string[];
  /**
   * The API path the page reads first, `{rest}` standing for the path segment
   * after the prefix (the gift's token). Asked for at once and kept on
   * `window.__yuhaPrefetch` for the page to take (lib/api.ts takePrefetched):
   * even with its chunk early, the gift page asked only once it ran, as the
   * font files began, and the gift came back at 6.5 s. A read with no side
   * effect only; a segment that is not a plain token is not asked for.
   */
  data?: string;
};

export function dictionaryPreloadScript(files: PreloadFiles, routes: PreloadRoute[] = [], apiBase = ''): string {
  return `(function () {
  var files = ${JSON.stringify(files)};
  var routes = ${JSON.stringify(routes)};
  var apiBase = ${JSON.stringify(apiBase)};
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
  for (var r = 0; r < routes.length; r++) {
    if (location.pathname.indexOf(routes[r].prefix) !== 0) continue;
    for (var f = 0; f < routes[r].files.length; f++) {
      var chunk = document.createElement('link');
      chunk.rel = 'modulepreload';
      chunk.fetchPriority = 'high';
      chunk.href = routes[r].files[f];
      document.head.appendChild(chunk);
    }
    var rest = location.pathname.slice(routes[r].prefix.length).split('/')[0];
    if (routes[r].data && /^[A-Za-z0-9_-]{1,200}$/.test(rest)) {
      try {
        var path = routes[r].data.replace('{rest}', rest);
        var kept = window.__yuhaPrefetch || (window.__yuhaPrefetch = {});
        kept[path] = fetch(apiBase + path, { credentials: 'omit' })
          .then(function (res) { return res.ok ? res.json() : null; })
          .catch(function () { return null; });
      } catch (e) {}
    }
  }
})();`;
}
