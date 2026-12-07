/**
 * A sleeve's marks follow the width it is drawn at, not the width it may grow to.
 *
 * `CoverArt` meant to draw 52 notes on a big sleeve and 34 on a small one "so
 * the marks keep the same visual weight at every size the grid uses", and
 * decided by its `size` prop — an upper bound that almost no caller passes.
 * Unset, it read as 320, so a 150px sleeve in the phone library drew the
 * big sleeve's 52 notes into half the space: the opposite of the comment.
 * The decision now takes the measured width.
 */
import { describe, expect, it } from 'vitest';
import { sleeveNoteCount } from '../apps/web/src/lib/sleeve';

describe('sleeve note density', () => {
  it('draws the sparse score on a phone-sized sleeve', () => {
    expect(sleeveNoteCount(150)).toBe(34);
    expect(sleeveNoteCount(219)).toBe(34);
  });

  it('draws the dense score once the sleeve is big', () => {
    expect(sleeveNoteCount(220)).toBe(52);
    expect(sleeveNoteCount(320)).toBe(52);
  });

  it('assumes big until measured, as the sleeve did before', () => {
    expect(sleeveNoteCount(undefined)).toBe(52);
    expect(sleeveNoteCount(0)).toBe(52);
  });
});
