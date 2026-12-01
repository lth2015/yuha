import { createHash } from 'node:crypto';
import {
  AppError, OFFICIAL_BGM_TRANSITIONS, type OfficialBgmAction, type OfficialBgmAdminItem, type OfficialBgmCatalogEdit,
  officialBgmCopyGaps, type OfficialBgmBulkChange, type OfficialBgmCopy, type OfficialBgmCopyGaps, type OfficialBgmLang, type OfficialBgmBulkResult, type OfficialBgmItem, type OfficialBgmSaleRights, type OfficialBgmState,
} from '@yuha/contracts';
import {
  getOfficialBgm, officialBgmCopyIndex, pendingOfficialBgmPublication, pendingOfficialBgmSaleRights, setOfficialBgmCatalog, setOfficialBgmSaleRights, setOfficialBgmState, withTx, writeAuditLog,
  type OfficialBgmRow, type Tx,
} from '@yuha/db';
import type { AppContext } from '../context.js';

export function canBrowseOfficialBgm(mode: AppContext['config']['OFFICIAL_BGM_MARKETPLACE'], role?: string) {
  return mode === 'all' || (mode === 'staff' && (role === 'admin' || role === 'support'));
}

export function officialBgmItem(row: OfficialBgmRow): OfficialBgmItem {
  return {
    id: row.id, title: row.title, genre: row.genre, scenario: row.scenario, mood: row.mood,
    durationSeconds: row.master_ms / 1000, previewSeconds: row.preview_ms / 1000,
    copy: row.copy ?? {}, tags: row.tags ?? [], rating: row.rating === null || row.rating === undefined ? null : Number(row.rating),
  };
}

export function officialBgmAdminItem(row: OfficialBgmRow): OfficialBgmAdminItem {
  const provenance = row.provenance ? { ...row.provenance } : null;
  if (provenance) delete provenance.coverSha256;
  return { ...officialBgmItem(row), state: row.state, sourceKey: row.source_key, previewStartSeconds: row.preview_start_ms / 1000,
    masterFormat: row.master_format, provenance, hasCover: Boolean(row.cover_key),
    saleRights: row.sale_rights ?? 'unreviewed', saleRightsBasis: row.sale_rights_basis ?? null,
    onSale: officialBgmOnSale({ state: row.state, sale_rights: row.sale_rights ?? 'unreviewed' }) };
}

export async function officialBgmPreview(ctx: AppContext, id: string, admin: boolean) {
  // Allow simultaneous listeners. Archive takes the exclusive lock, so it
  // cannot overtake a preview issuance or leave a gap for a newer signer.
  return withTx(async (tx) => {
    const row = await getOfficialBgm(id, tx, 'share');
    if (!row || (!admin && row.state !== 'published')) throw new AppError('NOT_FOUND', 'BGM preview not found');
    const signed = await ctx.storage.signedUrl({ zone: 'delivery', key: row.preview_key, ttlSeconds: 300 });
    return { url: signed.url, expiresAt: signed.expiresAt.toISOString() };
  });
}

export async function officialBgmCover(ctx: AppContext, id: string) {
  const key = await withTx(async (tx) => (await getOfficialBgm(id, tx, 'share'))?.cover_key);
  if (!key) throw new AppError('NOT_FOUND', 'BGM cover not found');
  const signed = await ctx.storage.signedUrl({ zone: 'delivery', key, ttlSeconds: 300 });
  return { url: signed.url };
}

function transition(row: OfficialBgmRow, change: OfficialBgmAction) {
  const state = OFFICIAL_BGM_TRANSITIONS[row.state][change.action];
  if (!state) throw new AppError('CONFLICT', 'this BGM has changed or cannot take that action');
  return state;
}

async function changeState(tx: Tx, row: OfficialBgmRow, actorId: string, change: OfficialBgmAction, state: OfficialBgmState) {
  await setOfficialBgmState(row.id, state, tx);
  await writeAuditLog({
    actorId, actorRole: 'admin', subjectType: 'official_bgm', subjectId: row.id,
    action: `official_bgm.${change.action}`, reason: change.reason,
    before: { state: row.state }, after: { state },
  }, tx);
  return { ...row, state };
}

async function previewAvailable(ctx: AppContext, row: OfficialBgmRow) {
  const audio = await ctx.storage.get('delivery', row.preview_key).catch(() => null);
  return Boolean(audio?.length);
}

export async function changeOfficialBgm(ctx: AppContext, id: string, actorId: string, change: OfficialBgmAction) {
  return withTx(async (tx) => {
    const row = await getOfficialBgm(id, tx, 'update');
    if (!row) throw new AppError('NOT_FOUND', 'BGM item not found');
    const state = transition(row, change);
    if (state === 'published' && !await previewAvailable(ctx, row)) {
      throw new AppError('CONFLICT', 'the BGM preview is unavailable', { reason: 'preview_missing' });
    }
    const updated = await changeState(tx, row, actorId, change, state);
    return { ...officialBgmAdminItem(updated), pendingPublication: await officialBgmPublicationQueue(tx) };
  });
}

/** An editor's three-language words, tags and score for one track, recorded in the audit log. */
export async function editOfficialBgmCatalog(id: string, actorId: string, edit: OfficialBgmCatalogEdit) {
  return withTx(async (tx) => {
    const row = await getOfficialBgm(id, tx, 'update');
    if (!row) throw new AppError('NOT_FOUND', 'BGM item not found');
    // A language with neither a title nor an intro is not stored: it falls back.
    const copy = Object.fromEntries(Object.entries(edit.copy).filter(([, v]) => v && (v.title || v.intro)));
    const rating = edit.rating === null ? null : Math.round(edit.rating * 10) / 10;
    await setOfficialBgmCatalog(id, { copy, tags: edit.tags, rating }, tx);
    await writeAuditLog({
      actorId, actorRole: 'admin', subjectType: 'official_bgm', subjectId: id, action: 'official_bgm.catalog',
      reason: 'Catalogue words, tags or score edited',
      before: { copy: row.copy, tags: row.tags, rating: row.rating === null ? null : Number(row.rating) },
      after: { copy, tags: edit.tags, rating },
    }, tx);
    return officialBgmAdminItem({ ...row, copy, tags: edit.tags, rating });
  });
}

export async function officialBgmCopyMissing(ctx: AppContext): Promise<OfficialBgmCopyGaps> {
  const items = (await officialBgmCopyIndex())
    .map((r) => ({ id: r.id, title: r.title, missing: officialBgmCopyGaps(r.copy) }))
    .filter((r) => r.missing.length);
  return { available: Boolean(ctx.text.writeCatalogCopy), items };
}

/** The language a title is written in, when the script says so plainly; it is kept verbatim there. */
export function titleLanguage(title: string): OfficialBgmLang | null {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(title)) return 'ja';
  if (/\p{Script=Han}/u.test(title) && !/[A-Za-z]/.test(title)) return 'zh';
  if (/^[\x20-\x7e]+$/.test(title) && /[A-Za-z]/.test(title)) return 'en';
  return null;
}

/** Only what is empty is filled: an editor's words are never replaced by the model's. */
export function fillCopy(current: OfficialBgmCopy | null, drafted: Record<OfficialBgmLang, { title: string; intro: string }>, title: string): OfficialBgmCopy {
  const own = titleLanguage(title);
  const out: OfficialBgmCopy = { ...(current ?? {}) };
  for (const lang of ['zh', 'ja', 'en'] as const) {
    const have = current?.[lang];
    out[lang] = {
      title: have?.title?.trim() || (lang === own ? title : drafted[lang].title),
      intro: have?.intro?.trim() || drafted[lang].intro,
    };
  }
  return out;
}

/**
 * Drafts the languages one track is missing with the text model (product
 * owner, 2026-11-30: the catalogue showed Chinese titles to every reader).
 * One track per request, so thirty never sit behind one proxy timeout; the
 * page walks the list. Audited like an editor's change, under its own action.
 */
export async function draftOfficialBgmCopy(ctx: AppContext, id: string, actorId: string | null) {
  const write = ctx.text.writeCatalogCopy?.bind(ctx.text);
  if (!write) throw new AppError('SERVICE_DISABLED', 'no text model can draft catalogue words', { reason: 'no_model' });
  const row = await withTx((tx) => getOfficialBgm(id, tx, 'share'));
  if (!row) throw new AppError('NOT_FOUND', 'BGM item not found');
  if (!officialBgmCopyGaps(row.copy).length) return officialBgmAdminItem(row);
  const res = await write({
    title: row.title, genre: row.genre, mood: row.mood, scenario: row.scenario,
    tags: row.tags ?? [], prompt: row.provenance?.prompt?.trim() || null,
  });
  if (res.status !== 'ok') {
    throw new AppError('UPSTREAM_REJECTED', 'the text model did not draft the words', { reason: `model_${res.status}`, detail: res.reason });
  }
  return withTx(async (tx) => {
    const cur = await getOfficialBgm(id, tx, 'update');
    if (!cur) throw new AppError('NOT_FOUND', 'BGM item not found');
    const copy = fillCopy(cur.copy, res.copy, cur.title);
    const rating = cur.rating === null || cur.rating === undefined ? null : Number(cur.rating);
    await setOfficialBgmCatalog(id, { copy, tags: cur.tags ?? [], rating }, tx);
    await writeAuditLog({
      actorId, actorRole: actorId ? 'admin' : 'system', subjectType: 'official_bgm', subjectId: id, action: 'official_bgm.catalog_draft',
      reason: `Missing languages drafted by ${ctx.text.providerId}/${ctx.text.model}`,
      before: { copy: cur.copy }, after: { copy },
    }, tx);
    return officialBgmAdminItem({ ...cur, copy });
  });
}

function publicationRevision(items: ReadonlyArray<{ id: string }>) {
  return createHash('sha256').update(items.map(({ id }) => id).join('\n')).digest('hex');
}

export async function officialBgmPublicationQueue(tx?: Tx) {
  const items = await pendingOfficialBgmPublication(tx);
  return { count: items.length, revision: publicationRevision(items) };
}

const bulkFailure = {
  preview_missing: 'the BGM preview is unavailable',
  state_changed: 'this BGM has changed or cannot take that action',
  save_failed: 'the BGM could not be published',
} as const;

export async function publishAllOfficialBgm(
  ctx: AppContext, actorId: string, change: OfficialBgmBulkChange,
): Promise<OfficialBgmBulkResult> {
  const items = await pendingOfficialBgmPublication();
  if (change.revision !== publicationRevision(items)) {
    throw new AppError('CONFLICT', 'the BGM publication queue has changed');
  }
  let published = 0;
  const failed: OfficialBgmBulkResult['failed'] = [];
  for (const item of items) {
    let reason: keyof typeof bulkFailure | undefined;
    try {
      reason = await withTx(async (tx) => {
        const row = await getOfficialBgm(item.id, tx, 'update');
        if (!row || (row.state !== 'draft' && row.state !== 'reviewed')) return 'state_changed';
        if (!await previewAvailable(ctx, row)) return 'preview_missing';
        const review = { action: 'review', reason: change.reason } as const;
        const publish = { action: 'publish', reason: change.reason } as const;
        const reviewed = row.state === 'draft' ? await changeState(tx, row, actorId, review, transition(row, review)) : row;
        await changeState(tx, reviewed, actorId, publish, transition(reviewed, publish));
      });
    } catch {
      reason = 'save_failed';
    }
    if (reason) failed.push({ ...item, reason, error: bulkFailure[reason] });
    else published++;
  }
  return { published, failed };
}

/**
 * Who may buy (docs/PAYMENTS_DESIGN.md §1): the sales switch for this viewer,
 * separate from the listening one. A track is on sale only when this is true
 * AND it is published with cleared sale rights (officialBgmOnSale).
 */
export function canBuyOfficialBgm(mode: AppContext['config']['OFFICIAL_BGM_MARKETPLACE_SALES'], role?: string) {
  return mode === 'all' || (mode === 'staff' && (role === 'admin' || role === 'support'));
}

/** Whether this track itself may be sold: published, and its sale rights reviewed and cleared. */
export function officialBgmOnSale(row: Pick<OfficialBgmRow, 'state' | 'sale_rights'>): boolean {
  return row.state === 'published' && row.sale_rights === 'cleared';
}

/**
 * A sale-rights decision for one track, with its basis, in the audit log.
 * Never made by import or "publish all": each track is decided on its own.
 */
/** What "clear all" would cover now, and a hash binding the confirmation to that list. */
export async function officialBgmSaleRightsQueue(tx?: Tx) {
  const items = await pendingOfficialBgmSaleRights(tx);
  return { count: items.length, revision: publicationRevision(items) };
}

/**
 * Clear the sale right of every published track still unreviewed, with one
 * basis, each in its own transaction and with its own audit row — the same
 * record as deciding them one by one. A track decided by hand in the
 * meantime, or unpublished, is left as it is.
 */
export async function clearAllOfficialBgmSaleRights(actorId: string, change: { basis: string; revision: string }) {
  const items = await pendingOfficialBgmSaleRights();
  if (change.revision !== publicationRevision(items)) {
    throw new AppError('CONFLICT', 'the list of tracks awaiting a sale-rights decision has changed');
  }
  let cleared = 0;
  for (const item of items) {
    cleared += await withTx(async (tx) => {
      const row = await getOfficialBgm(item.id, tx, 'update');
      if (!row || row.state !== 'published' || row.sale_rights !== 'unreviewed') return 0;
      await setOfficialBgmSaleRights(item.id, { status: 'cleared', basis: change.basis, actorId }, tx);
      await writeAuditLog({
        actorId, actorRole: 'admin', subjectType: 'official_bgm', subjectId: item.id, action: 'official_bgm.sale_rights',
        reason: change.basis,
        before: { saleRights: row.sale_rights, basis: row.sale_rights_basis },
        after: { saleRights: 'cleared', basis: change.basis, bulk: true },
      }, tx);
      return 1;
    });
  }
  return { cleared };
}

export async function decideOfficialBgmSaleRights(
  id: string, actorId: string, decision: { status: OfficialBgmSaleRights; basis: string },
) {
  return withTx(async (tx) => {
    const row = await getOfficialBgm(id, tx, 'update');
    if (!row) throw new AppError('NOT_FOUND', 'BGM item not found');
    const basis = decision.status === 'unreviewed' ? null : decision.basis;
    await setOfficialBgmSaleRights(id, { status: decision.status, basis, actorId }, tx);
    await writeAuditLog({
      actorId, actorRole: 'admin', subjectType: 'official_bgm', subjectId: id, action: 'official_bgm.sale_rights',
      reason: basis ?? 'Sale rights returned to unreviewed',
      before: { saleRights: row.sale_rights, basis: row.sale_rights_basis },
      after: { saleRights: decision.status, basis },
    }, tx);
    return officialBgmAdminItem({ ...row, sale_rights: decision.status, sale_rights_basis: basis });
  });
}
