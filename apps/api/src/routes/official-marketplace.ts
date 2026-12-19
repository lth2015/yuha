import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError, BGM_GENRES, IDEMPOTENCY_HEADER, idempotencyKeySchema, type OfficialBgmLicenceView, type OfficialBgmShopItem, officialBgmAction, officialBgmCatalogEdit, officialBgmPublishAll, officialBgmSaleRightsAll, officialBgmSaleRightsDecision } from '@yuha/contracts';
import { getOfficialBgm, listOfficialBgm, officialBgmLicencesOf, officialBgmLicensedIds, withTx } from '@yuha/db';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import {
  canBrowseOfficialBgm, canBuyOfficialBgm, officialBgmOnSale, changeOfficialBgm, decideOfficialBgmSaleRights, draftOfficialBgmCopy, officialBgmCopyMissing, editOfficialBgmCatalog, officialBgmAdminItem, officialBgmCover, officialBgmItem,
  officialBgmPreview, officialBgmPublicationQueue, publishAllOfficialBgm, officialBgmSaleRightsQueue, clearAllOfficialBgmSaleRights,
} from '../services/official-marketplace.js';

import { createOfficialBgmCheckout, officialBgmMasterDownload } from '../services/official-bgm-sales.js';
import officialBgmUploadRoutes from './official-bgm-upload.js';
import { withInput } from './input.js';

const idParam = z.object({ id: z.string().uuid() });
const query = z.object({
  genre: z.enum(BGM_GENRES).optional(),
  q: z.string().trim().max(120).optional(),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});
const PAGE_SIZE = 30;

export default async function officialMarketplaceRoutes(app: FastifyInstance, { ctx }: { ctx: AppContext }) {
  const admin = app.requireRole(['admin']);
  await app.register(officialBgmUploadRoutes, { ctx });
  const assertBrowsable = (req: FastifyRequest) => {
    if (!canBrowseOfficialBgm(ctx.config.OFFICIAL_BGM_MARKETPLACE, req.user?.role)) {
      throw new AppError('NOT_FOUND', 'BGM catalogue is unavailable');
    }
  };

  app.get('/v1/marketplace/bgm', { preHandler: app.optionalAuth }, withInput({ query: query }, async (req, reply, input) => {
    assertBrowsable(req);
    const p = input.query();
    const rows = await listOfficialBgm({ genre: p.genre, search: p.q, offset: p.offset, limit: PAGE_SIZE + 1 });
    const page = rows.slice(0, PAGE_SIZE);
    const selling = canBuyOfficialBgm(ctx.config.OFFICIAL_BGM_MARKETPLACE_SALES, req.user?.role);
    const held = req.user ? await officialBgmLicensedIds(req.user.id, page.map((r) => r.id)) : new Set<string>();
    return reply.header('cache-control', 'no-store').send({
      items: page.map((row): OfficialBgmShopItem => ({
        ...officialBgmItem(row), onSale: selling && officialBgmOnSale(row), licensed: held.has(row.id),
      })),
      nextOffset: rows.length > PAGE_SIZE ? p.offset + PAGE_SIZE : null,
    });
  }));

  app.get('/v1/marketplace/bgm/:id/preview', { preHandler: app.optionalAuth }, withInput({ params: idParam }, async (req, reply, input) => {
    assertBrowsable(req);
    return reply.header('cache-control', 'no-store').send(await officialBgmPreview(ctx, input.params().id, false));
  }));

  // One listed track, for the purchase confirmation page: what is being bought, named.
  app.get('/v1/marketplace/bgm/:id', { preHandler: app.optionalAuth }, withInput({ params: idParam }, async (req, reply, input) => {
    assertBrowsable(req);
    const row = await withTx((tx) => getOfficialBgm(input.params().id, tx, 'share'));
    if (!row || row.state !== 'published') throw new AppError('NOT_FOUND', 'BGM not found');
    const held = req.user ? await officialBgmLicensedIds(req.user.id, [row.id]) : new Set<string>();
    const item: OfficialBgmShopItem = { ...officialBgmItem(row),
      onSale: canBuyOfficialBgm(ctx.config.OFFICIAL_BGM_MARKETPLACE_SALES, req.user?.role) && officialBgmOnSale(row),
      licensed: held.has(row.id) };
    return reply.header('cache-control', 'no-store').send(item);
  }));

  // Buying a licence for one track (services/official-bgm-sales.ts). 202 with the checkout URL, as the song licence does.
  app.post('/v1/marketplace/bgm/:id/purchase', { preHandler: app.requireAgeConfirmed }, withInput({ params: idParam }, async (req, reply, input) => {
    assertBrowsable(req);
    const rawKey = req.headers[IDEMPOTENCY_HEADER];
    const key = idempotencyKeySchema.safeParse(Array.isArray(rawKey) ? rawKey[0] : rawKey);
    if (!key.success) {
      throw new AppError('VALIDATION_FAILED', key.error.issues[0]?.message ?? `a valid ${IDEMPOTENCY_HEADER} header is required`);
    }
    return reply.status(202).send(await createOfficialBgmCheckout(ctx, {
      userId: req.user!.id, role: req.user!.role, bgmId: input.params().id, idempotencyKey: key.data,
    }));
  }));

  // Every official BGM licence this person holds, including tracks since taken
  // out of the library, so a purchase can always be found and downloaded again.
  app.get('/v1/me/bgm-licences', { preHandler: app.requireAuth }, async (req, reply) => {
    const rows = await officialBgmLicencesOf(req.user!.id);
    const items: OfficialBgmLicenceView[] = rows.map((r) => ({
      ...officialBgmItem(r), licensedAt: new Date(r.licensed_at).toISOString(), listed: r.state === 'published',
    }));
    return reply.header('cache-control', 'no-store').send({ items });
  });

  // The full master, for a licence holder only; a licence outlives the track being taken down.
  app.get('/v1/marketplace/bgm/:id/master', { preHandler: app.requireAuth }, withInput({ params: idParam }, async (req, reply, input) =>
    reply.header('cache-control', 'no-store').send(await officialBgmMasterDownload(ctx, input.params().id, req.user!.id))),
  );

  app.get('/v1/admin/marketplace/bgm', { preHandler: admin }, withInput({ query: query }, async (req, reply, input) => {
    const p = input.query();
    const [rows, pendingPublication] = await Promise.all([
      listOfficialBgm({ admin: true, genre: p.genre, search: p.q, offset: p.offset, limit: PAGE_SIZE + 1 }),
      officialBgmPublicationQueue(),
    ]);
    return reply.header('cache-control', 'no-store').send({
      items: rows.slice(0, PAGE_SIZE).map(officialBgmAdminItem),
      nextOffset: rows.length > PAGE_SIZE ? p.offset + PAGE_SIZE : null,
      pendingPublication,
    });
  }));

  app.get('/v1/admin/marketplace/bgm/:id/preview', { preHandler: admin }, withInput({ params: idParam }, async (req, reply, input) =>
    reply.header('cache-control', 'no-store').send(await officialBgmPreview(ctx, input.params().id, true))),
  );

  app.get('/v1/admin/marketplace/bgm/:id/cover', { preHandler: admin }, withInput({ params: idParam }, async (req, reply, input) =>
    reply.header('cache-control', 'no-store').send(await officialBgmCover(ctx, input.params().id))),
  );

  app.post('/v1/admin/marketplace/bgm/:id/catalog', { preHandler: admin }, withInput({ params: idParam, body: officialBgmCatalogEdit }, async (req, reply, input) =>
    reply.header('cache-control', 'no-store').send(
      await editOfficialBgmCatalog(input.params().id, req.user!.id, input.body()))),
  );

  app.get('/v1/admin/marketplace/bgm/copy-missing', { preHandler: admin }, async (_req, reply) =>
    reply.header('cache-control', 'no-store').send(await officialBgmCopyMissing(ctx)),
  );

  app.post('/v1/admin/marketplace/bgm/:id/catalog/draft', { preHandler: admin }, withInput({ params: idParam }, async (req, reply, input) =>
    reply.header('cache-control', 'no-store').send(await draftOfficialBgmCopy(ctx, input.params().id, req.user!.id))),
  );

  app.post('/v1/admin/marketplace/bgm/:id/sale-rights', { preHandler: admin }, withInput({ params: idParam, body: officialBgmSaleRightsDecision }, async (req, reply, input) =>
    reply.header('cache-control', 'no-store').send(
      await decideOfficialBgmSaleRights(input.params().id, req.user!.id, input.body()))),
  );

  app.get('/v1/admin/marketplace/bgm/sale-rights-queue', { preHandler: admin }, async (_req, reply) =>
    reply.header('cache-control', 'no-store').send(await officialBgmSaleRightsQueue()));
  app.post('/v1/admin/marketplace/bgm/sale-rights-all', { preHandler: admin }, withInput({ body: officialBgmSaleRightsAll }, async (req, reply, input) =>
    reply.header('cache-control', 'no-store').send(await clearAllOfficialBgmSaleRights(req.user!.id, input.body()))));
  app.post('/v1/admin/marketplace/bgm/publish-all', { preHandler: admin }, withInput({ body: officialBgmPublishAll }, async (req, reply, input) =>
    reply.header('cache-control', 'no-store').send(
      await publishAllOfficialBgm(ctx, req.user!.id, input.body()))),
  );

  app.post('/v1/admin/marketplace/bgm/:id/state', { preHandler: admin }, withInput({ params: idParam, body: officialBgmAction }, async (req, reply, input) =>
    reply.header('cache-control', 'no-store').send(await changeOfficialBgm(ctx, input.params().id, req.user!.id, input.body()))),
  );
}
