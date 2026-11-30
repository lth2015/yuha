import { describe, expect, it } from 'vitest';
import { parseCatalogCopy } from '@yuha/providers';
import { fillCopy, titleLanguage } from '../apps/api/src/services/official-marketplace.js';

const reply = {
  zh: { title: '归途余光', intro: '明快的电子乐。' },
  ja: { title: '帰り道の残光', intro: '軽快なエレクトロ。' },
  en: { title: 'Afterglow on the Way Home', intro: 'Bright electronic for vlogs.' },
};

describe('catalogue words from the text model', () => {
  it('takes exactly three languages, each with a title and an intro', () => {
    expect(parseCatalogCopy(JSON.stringify(reply))).toEqual(reply);
    expect(parseCatalogCopy('```json\n' + JSON.stringify(reply) + '\n```')).toEqual(reply);
    expect(parseCatalogCopy(JSON.stringify({ ...reply, en: { title: 'x', intro: '' } }))).toBeNull();
    expect(parseCatalogCopy(JSON.stringify({ zh: reply.zh, ja: reply.ja }))).toBeNull();
    // Too long is cut back, not refused: one long field used to throw away the whole draft.
    expect(parseCatalogCopy(JSON.stringify({ ...reply, zh: { title: '长'.repeat(61), intro: 'x' } }))!.zh.title).toBe('长'.repeat(60));
    const longIntro = `${'很'.repeat(80)}。${'好'.repeat(80)}`;
    expect(parseCatalogCopy(JSON.stringify({ ...reply, zh: { title: '标题', intro: longIntro } }))!.zh.intro).toBe(`${'很'.repeat(80)}。`);
    expect(parseCatalogCopy('not json')).toBeNull();
  });

  it('knows the language a title is written in only when the script says so', () => {
    expect(titleLanguage('归途余光')).toBe('zh');
    expect(titleLanguage('川辺のテラス')).toBe('ja');
    expect(titleLanguage('Cyber Run')).toBe('en');
    expect(titleLanguage('Lo-fi 咖啡')).toBeNull();
    expect(titleLanguage('2049')).toBeNull();
  });

  it('fills only what is empty', () => {
    const filled = fillCopy({ en: { title: 'Mine', intro: '' } }, reply, '河畔露台');
    expect(filled).toEqual({
      zh: { title: '河畔露台', intro: reply.zh.intro },
      ja: reply.ja,
      en: { title: 'Mine', intro: reply.en.intro },
    });
  });
});
