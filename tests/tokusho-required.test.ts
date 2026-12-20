/**
 * The API does not start in production without every 特商法 field.
 *
 * `loadConfig` required LEGAL_ENTITY_NAME and _CONTACT, and the statute also
 * requires the 運営統括責任者 and a telephone number. Production has all four
 * (read off GET /v1/legal/business-disclosure on 2026-12-20, values not
 * recorded), so the gap was latent: a later change to the secret could drop
 * one and the service would still boot, with the page marking the row
 * 要法務確認 instead of refusing.
 *
 * The rule is the API's, not `loadConfig`'s. The worker loads the same config
 * from a different secret object (qa-music-worker-secrets-kv, whose values for
 * these two cannot be confirmed from outside) and never renders the
 * disclosure; making it refuse to start would stop song generation for a field
 * it does not use. So the API refuses, the production preflight reports it,
 * and the worker is pinned unchanged.
 */
import { describe, expect, it } from 'vitest';
import { apiDisclosureProblems, loadConfig } from '../apps/api/src/config.js';
import { productionReadiness } from '../apps/api/src/services/production-readiness.js';

const DB = 'mysql://u:p@localhost:3306/x';
/** What a demo config needs besides the database. */
const DEMO = { RUN_MODE: 'demo', DATABASE_URL: DB, DEV_AUTH_SECRET: 'dev-secret-for-tests-0123456789', STORAGE_SIGNING_SECRET: 'storage-secret-for-tests-0123456789' };
const ALL = {
  LEGAL_ENTITY_NAME: 'テスト事業主',
  LEGAL_ENTITY_REPRESENTATIVE: 'テスト代表',
  LEGAL_ENTITY_CONTACT: 'legal@example.com',
  LEGAL_ENTITY_PHONE: '000-0000-0000',
};

describe('the API’s 特商法 fields in production', () => {
  it('passes with all four', () => {
    expect(apiDisclosureProblems({ mode: 'production', ...ALL })).toEqual([]);
  });

  it('names each missing or blank field', () => {
    const missing = apiDisclosureProblems({ mode: 'production', ...ALL, LEGAL_ENTITY_REPRESENTATIVE: undefined, LEGAL_ENTITY_PHONE: '  ' });
    expect(missing.join('\n')).toMatch(/LEGAL_ENTITY_REPRESENTATIVE/);
    expect(missing.join('\n')).toMatch(/LEGAL_ENTITY_PHONE/);
    expect(missing.join('\n')).not.toMatch(/LEGAL_ENTITY_NAME|LEGAL_ENTITY_CONTACT/);
  });

  it('asks nothing outside production', () => {
    expect(apiDisclosureProblems({ mode: 'demo', LEGAL_ENTITY_NAME: undefined })).toEqual([]);
  });

  it('is reported by the production preflight', () => {
    const r = productionReadiness({ RUN_MODE: 'integration', LEGAL_ENTITY_NAME: 'x', LEGAL_ENTITY_CONTACT: 'x@example.com' });
    expect(r.problems.map((p) => p.what).join('\n')).toMatch(/LEGAL_ENTITY_REPRESENTATIVE/);
  });
});

describe('what does not change', () => {
  it('loadConfig — which the worker also runs — does not require them in production', () => {
    // Everything else a production config lacks is refused here too; what
    // matters is that these two are not among the reasons.
    let problems: string[] = [];
    try {
      loadConfig({ RUN_MODE: 'production', DATABASE_URL: DB, LEGAL_ENTITY_NAME: 'x', LEGAL_ENTITY_CONTACT: 'x@example.com' });
    } catch (err) {
      problems = (err as { problems?: string[] }).problems ?? [String(err)];
    }
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join('\n')).not.toMatch(/LEGAL_ENTITY_(REPRESENTATIVE|PHONE)/);
  });

  it('the disclosure counts as configured only with all four', () => {
    expect(loadConfig({ ...DEMO, LEGAL_ENTITY_NAME: 'x', LEGAL_ENTITY_CONTACT: 'x@example.com' }).legalEntityConfigured).toBe(false);
    expect(loadConfig({ ...DEMO, ...ALL }).legalEntityConfigured).toBe(true);
  });
});
