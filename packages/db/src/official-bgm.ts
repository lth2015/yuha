import type { OfficialBgmCopy, OfficialBgmMetadata, OfficialBgmProvenance, OfficialBgmState } from '@yuha/contracts';
import type { PoolConnection } from 'mysql2/promise';
import { execute, newId, query, queryOne } from './pool.js';

export interface OfficialBgmRow {
  id: string;
  source_key: string;
  sha256: string;
  title: string;
  genre: OfficialBgmMetadata['genre'];
  scenario: OfficialBgmMetadata['scenario'];
  mood: OfficialBgmMetadata['mood'];
  /** Migration 0044: an editor's zh/ja/en title and intro, style tags, and the editorial score. */
  copy: OfficialBgmCopy | null;
  tags: string[] | null;
  rating: string | number | null;
  /** Migration 0045: whether a licence may be sold, reviewed per track with a recorded basis. */
  sale_rights: 'unreviewed' | 'cleared' | 'refused';
  sale_rights_basis: string | null;
  master_key: string;
  master_format: 'mp3' | 'wav';
  master_ms: number;
  preview_key: string;
  preview_start_ms: number;
  preview_ms: number;
  state: OfficialBgmState;
  provenance: (OfficialBgmProvenance & { coverSha256?: string }) | null;
  cover_key: string | null;
}

/** mysql2 hands JSON columns back as strings in some configurations; one place reads them. */
function normalise<T extends OfficialBgmRow | undefined>(row: T): T {
  if (!row) return row;
  for (const k of ['copy', 'tags', 'provenance'] as const) {
    const v = row[k] as unknown;
    if (typeof v === 'string') (row as unknown as Record<string, unknown>)[k] = JSON.parse(v);
  }
  return row;
}

export async function getOfficialBgm(id: string, tx: PoolConnection, lock: 'share' | 'update') {
  const clause = lock === 'share' ? 'FOR SHARE' : 'FOR UPDATE';
  return normalise(await queryOne<OfficialBgmRow>(`SELECT * FROM official_bgm WHERE id = ? ${clause}`, [id], tx));
}

/**
 * A new track's starting score (product owner, 2026-11-27): random in
 * 3.8–4.5, one decimal, until there is a recommendation standard.
 */
export function startingRating(random: () => number = Math.random): number {
  return Math.round((3.8 + random() * 0.7) * 10) / 10;
}

/** An editor's words, tags and score for one track. */
export async function setOfficialBgmCatalog(
  id: string,
  edit: { copy: OfficialBgmCopy; tags: string[]; rating: number | null },
  tx: PoolConnection,
): Promise<void> {
  await execute(
    `UPDATE official_bgm SET copy = ?, tags = ?, rating = ?, updated_at = UTC_TIMESTAMP(3) WHERE id = ?`,
    [JSON.stringify(edit.copy), JSON.stringify(edit.tags), edit.rating, id],
    tx,
  );
}

/** Records a sale-rights decision for one track; the basis is required for any decision but "unreviewed". */
export async function setOfficialBgmSaleRights(
  id: string,
  decision: { status: 'unreviewed' | 'cleared' | 'refused'; basis: string | null; actorId: string },
  tx: PoolConnection,
): Promise<void> {
  await execute(
    `UPDATE official_bgm SET sale_rights = ?, sale_rights_basis = ?, sale_rights_by = ?, sale_rights_at = UTC_TIMESTAMP(3),
            updated_at = UTC_TIMESTAMP(3) WHERE id = ?`,
    [decision.status, decision.basis, decision.actorId, id],
    tx,
  );
}

/** Every track awaiting publication, oldest first. */
export function pendingOfficialBgmPublication(tx?: PoolConnection) {
  return query<{ id: string; title: string }>(
    `SELECT id, title FROM official_bgm WHERE state IN ('draft','reviewed') ORDER BY created_at, id`, [], tx,
  );
}

/** Published tracks whose sale right nobody has decided yet: what a bulk clearance would cover. */
export function pendingOfficialBgmSaleRights(tx?: PoolConnection) {
  return query<{ id: string; title: string }>(
    `SELECT id, title FROM official_bgm WHERE state = 'published' AND sale_rights = 'unreviewed' ORDER BY created_at, id`, [], tx,
  );
}

/** Every track not archived, with its words, for finding which still lack a language. */
export async function officialBgmCopyIndex(tx?: PoolConnection) {
  const rows = await query<Pick<OfficialBgmRow, 'id' | 'title' | 'copy'>>(
    `SELECT id, title, copy FROM official_bgm WHERE state <> 'archived' ORDER BY created_at, id`, [], tx,
  );
  return rows.map((r) => ({ ...r, copy: typeof r.copy === 'string' ? JSON.parse(r.copy) as OfficialBgmCopy : r.copy }));
}

export function findOfficialBgmImport(sourceKey: string, sha256: string) {
  return query<OfficialBgmRow>('SELECT * FROM official_bgm WHERE source_key = ? OR sha256 = ?', [sourceKey, sha256]);
}

export async function insertOfficialBgm(
  row: Omit<OfficialBgmRow, 'state' | 'copy' | 'tags' | 'rating' | 'sale_rights' | 'sale_rights_basis'> & { tags?: string[]; rating?: number },
  tx: PoolConnection,
): Promise<void> {
  await execute(
    `INSERT INTO official_bgm
      (id, source_key, sha256, title, genre, scenario, mood, tags, rating, master_key, master_format, master_ms, preview_key,
       preview_start_ms, preview_ms, provenance, cover_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.id, row.source_key, row.sha256, row.title, row.genre, row.scenario, row.mood,
      JSON.stringify(row.tags ?? []), row.rating ?? startingRating(),
      row.master_key, row.master_format, row.master_ms, row.preview_key, row.preview_start_ms, row.preview_ms,
      row.provenance ? JSON.stringify(row.provenance) : null, row.cover_key], tx,
  );
}

export async function listOfficialBgm(input: { admin?: boolean; genre?: string; search?: string; limit: number; offset: number }) {
  const clauses: string[] = input.admin ? [] : ["state = 'published'"];
  const values: Array<string | number> = [];
  if (input.genre) {
    clauses.push('genre = ?');
    values.push(input.genre);
  }
  if (input.search) {
    // The original title, or any language's title an editor wrote.
    clauses.push("(title LIKE ? ESCAPE '=' OR CAST(JSON_EXTRACT(copy, '$.*.title') AS CHAR) LIKE ? ESCAPE '=')");
    const like = `%${input.search.replace(/[=%_]/g, '=$&')}%`;
    values.push(like, like);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const order = input.admin ? 'created_at DESC, id DESC' : 'published_at DESC, id DESC';
  return query<OfficialBgmRow>(`SELECT * FROM official_bgm ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,
    [...values, input.limit, input.offset]).then((rows) => rows.map(normalise));
}

export async function setOfficialBgmState(id: string, state: OfficialBgmState, tx: PoolConnection): Promise<void> {
  await execute(
    `UPDATE official_bgm SET state = ?, updated_at = UTC_TIMESTAMP(3),
       published_at = IF(? = 'published', UTC_TIMESTAMP(3), NULL) WHERE id = ?`,
    [state, state, id], tx,
  );
}

/**
 * The licence an official BGM order paid for (migration 0047). Written with
 * INSERT IGNORE and read back: mysql2's affectedRows counts matched rows, so
 * only the row itself says whose order holds the licence (CLAUDE.md).
 */
export async function grantOfficialBgmLicense(
  params: { bgmId: string; buyerId: string; orderId: string; pricePaid: number; currency: string },
  tx: PoolConnection,
): Promise<{ created: boolean; heldByOrderId: string }> {
  await execute(
    `INSERT IGNORE INTO official_bgm_licenses (id, bgm_id, buyer_id, order_id, price_paid, currency) VALUES (?, ?, ?, ?, ?, ?)`,
    [newId(), params.bgmId, params.buyerId, params.orderId, params.pricePaid, params.currency],
    tx,
  );
  const row = await queryOne<{ order_id: string }>(
    `SELECT order_id FROM official_bgm_licenses WHERE bgm_id = ? AND buyer_id = ? AND revoked_at IS NULL`, [params.bgmId, params.buyerId], tx,
  );
  if (!row) throw new Error('official BGM licence insert failed to read back');
  return { created: row.order_id === params.orderId, heldByOrderId: row.order_id };
}

export async function hasOfficialBgmLicense(bgmId: string, buyerId: string, tx?: PoolConnection): Promise<boolean> {
  return Boolean(await queryOne<{ id: string }>(
    `SELECT id FROM official_bgm_licenses WHERE bgm_id = ? AND buyer_id = ? AND revoked_at IS NULL`, [bgmId, buyerId], tx,
  ));
}

/** Of these tracks, the ones this buyer holds a licence for. */
export async function officialBgmLicensedIds(buyerId: string, bgmIds: string[]): Promise<Set<string>> {
  if (!bgmIds.length) return new Set();
  const rows = await query<{ bgm_id: string }>(
    `SELECT bgm_id FROM official_bgm_licenses WHERE buyer_id = ? AND revoked_at IS NULL AND bgm_id IN (${bgmIds.map(() => '?').join(',')})`,
    [buyerId, ...bgmIds],
  );
  return new Set(rows.map((r) => r.bgm_id));
}

/** Every licence this buyer holds, newest first, whatever state its track is in now. */
export async function officialBgmLicencesOf(buyerId: string) {
  const rows = await query<OfficialBgmRow & { licence_id: string; licensed_at: Date; order_id: string }>(
    `SELECT b.*, l.id AS licence_id, l.created_at AS licensed_at, l.order_id
       FROM official_bgm_licenses l JOIN official_bgm b ON b.id = l.bgm_id
      WHERE l.buyer_id = ? AND l.revoked_at IS NULL
      ORDER BY l.created_at DESC`,
    [buyerId],
  );
  return rows.map((r) => normalise(r));
}
