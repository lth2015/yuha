/**
 * The AI BGM page sends one idempotency key per request. It used to keep the
 * key after an answer, so a second press with other choices came back 409
 * ("refresh the page"), and a press after a failure came back with the same
 * failed job. Checked in a browser against the dev stack; this pins the shape.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const src = readFileSync(new URL('../apps/web/src/pages/Bgm.tsx', import.meta.url), 'utf8');

describe('AI BGM page idempotency key', () => {
  it('moves to a new key once a request has been answered', () => {
    const generate = src.slice(src.indexOf('const generate = async'), src.indexOf('const again ='));
    const answered = generate.indexOf('setJob(res)');
    const rotated = generate.indexOf('idemKey.current = newIdempotencyKey()');
    expect(answered).toBeGreaterThan(0);
    expect(rotated).toBeGreaterThan(answered);
    // Not in the catch: a request with no answer is retried under its own key.
    expect(rotated).toBeLessThan(generate.indexOf('} catch'));
  });
});
