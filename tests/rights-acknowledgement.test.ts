/**
 * The two promises the rights page makes to a reporter, kept.
 *
 * /help/rights says 「1営業日以内に受領のご連絡をします」 and hands out a case
 * number "to check progress". For as long as the page existed nothing sent
 * that acknowledgement and no page took the number (OPEN_ITEMS, "The
 * rights-complaint process promises things it cannot do"). What is pinned:
 * filing sends the reporter one email naming the case number and where to
 * follow it; the email carries nothing the reporter typed, so an anonymous
 * form cannot be used to send arbitrary text to arbitrary inboxes; a mail
 * that cannot be sent never fails the filing; and the number looks up the
 * case's status and nothing more.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { EmailAdapter, EmailMessage, EmailResult } from '@yuha/providers';
import { query } from '@yuha/db';
import { createHarness, resetData, teardown, type Harness } from './helpers/harness.js';

class RecordingEmail implements EmailAdapter {
  readonly kind = 'log' as const;
  sent: EmailMessage[] = [];
  async send(message: EmailMessage): Promise<EmailResult> {
    this.sent.push(message);
    return { delivered: true, id: 'test' };
  }
}

let h: Harness;
let mail: RecordingEmail;

beforeAll(async () => {
  h = await createHarness();
});
beforeEach(async () => {
  await resetData();
  mail = new RecordingEmail();
  h.ctx.email = mail;
});
afterAll(async () => {
  await h?.close();
  await teardown();
});

const DESCRIPTION = 'Buy cheap pills at http://spam.example now — this text must never reach an inbox';

function file(extra: Record<string, unknown> = {}) {
  return h.app.inject({
    method: 'POST',
    url: '/v1/rights-cases',
    payload: {
      reporterName: 'Click http://spam.example',
      reporterEmail: 'holder@example.test',
      claimType: 'copyright',
      description: DESCRIPTION,
      ...extra,
    } as never,
  });
}

describe('acknowledging a rights complaint', () => {
  it('emails the reporter the case number and where to follow it, once', async () => {
    const res = await file();
    expect(res.statusCode).toBe(201);
    const { caseNumber } = res.json();

    expect(mail.sent).toHaveLength(1);
    const m = mail.sent[0]!;
    expect(m.to).toBe('holder@example.test');
    expect(m.subject).toContain(caseNumber);
    expect(m.text).toContain(caseNumber);
    expect(m.text).toContain(`/help/rights?case=${caseNumber}`);
  });

  it('carries nothing the reporter typed', async () => {
    await file();
    const m = mail.sent[0]!;
    expect(`${m.subject}\n${m.text}`).not.toContain('spam.example');
    expect(`${m.subject}\n${m.text}`).not.toContain('pills');
  });

  it('says it was sent only when it was, and a failed send does not fail the filing', async () => {
    const sent = await file();
    expect(sent.json().acknowledged).toBe(true);

    h.ctx.email = {
      kind: 'log',
      send: async () => {
        throw new Error('smtp down');
      },
    } as EmailAdapter;
    const res = await file();
    expect(res.statusCode).toBe(201);
    expect(res.json().acknowledged).toBe(false);
    const rows = await query<{ n: number }>(`SELECT COUNT(*) AS n FROM rights_cases`);
    expect(Number(rows[0]!.n)).toBe(2);
  });
});

describe('following a case by its number', () => {
  it('answers the status and the dates, and nothing about who filed or what', async () => {
    const { caseNumber } = (await file()).json();
    const res = await h.app.inject({ method: 'GET', url: `/v1/rights-cases/${caseNumber}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ found: true, caseNumber, status: 'received' });
    expect(JSON.stringify(body)).not.toContain('holder@example.test');
    expect(JSON.stringify(body)).not.toContain('pills');
  });

  it('an unknown number is simply not found', async () => {
    const res = await h.app.inject({ method: 'GET', url: '/v1/rights-cases/RC-20260101-ZZZZZZ' });
    expect(res.json()).toEqual({ found: false });
  });
});
