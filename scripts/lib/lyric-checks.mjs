/**
 * What written lyrics are checked for without a person (docs/LYRICS_MODEL.md).
 *
 * The checks live in the providers package (`checkLyricCraft`), where the
 * worker also runs them on what production's models write; this module only
 * keeps the names the comparison script and its tests have always used, so
 * there is one set of rules and not two that can drift.
 */
export { checkLyricCraft as checkLyrics, lyricLanguage } from '../../packages/providers/dist/index.js';
