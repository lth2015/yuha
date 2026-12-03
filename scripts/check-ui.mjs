#!/usr/bin/env node
/**
 * UI acceptance: every page, at phone, tablet and desktop widths, in a real
 * browser — and a failure when the layout breaks.
 *
 * Why this exists. 1041 tests passed while the admin console on a phone had a
 * tab bar wrapping onto two rows, a customer table whose only action button
 * was cut off at the right edge, and controls sliding under the bottom tab
 * bar. Every check this repository had was about behaviour, and every
 * screenshot anyone took was 1280 px wide. A layout nobody measures at 390 px
 * is a layout nobody has seen at 390 px.
 *
 * Why `scrollWidth` is not the test. `body` has `overflow-x: clip`, so a page
 * whose content is wider than the screen does NOT scroll sideways — the excess
 * is simply cut off, and `document.documentElement.scrollWidth` reports the
 * viewport width as if all were well. It did, on every page measured. What is
 * checked instead is each element's own box against what can actually show
 * it: the viewport, and every clipping ancestor.
 *
 * Rules (each one is a defect a person reported or would report on sight):
 *
 *   cut-off      a control, heading or line of text extends past the screen
 *                or past a clipping ancestor, so part of it can never be seen.
 *                Cells of a data table that scrolls sideways are allowed to
 *                sit off-screen — that is what the scroller is for — but a
 *                CONTROL in one is not: an action you have to discover by
 *                swiping a table is an action nobody finds. (A snapping
 *                carousel is the exception: the next card peeking past the
 *                edge is what tells you there is one.)
 *   wraps        a navigation row (a <nav> or tablist outside the footer)
 *                breaks onto a second line.
 *   hidden       content lies under a fixed or sticky bar at a scroll position
 *                where it cannot be scrolled out from under it: under a top bar
 *                at the top of the page, under a bottom bar at the bottom.
 *   overlap      two controls overlap each other.
 *
 *   truncated    a control's own label is cut short ("ダッシュボ…").
 *
 * Warnings (printed, not failed): tap targets under 32 px on a phone (inline
 * links in running text are the usual case), other text truncated by its own
 * box.
 *
 * Usage:
 *   pnpm dev            # demo stack on :5173 / :4000, seeded (pnpm seed)
 *   pnpm check:ui       # all pages × all widths; screenshots of failures
 *   UI_BASE=http://localhost:5173 UI_SHOTS=./ui-shots pnpm check:ui
 *   pnpm check:ui -- --only admin   # pages whose name contains "admin"
 *   UI_AXE=1 pnpm check:ui          # and axe-core's WCAG A/AA rules (CI sets it)
 *
 * Signs in with the seeded development identities, so it runs against a demo
 * or integration stack only — never production, where dev login is refused.
 */
import { chromium } from 'playwright';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.UI_BASE ?? 'http://localhost:5173';

/**
 * In GitHub Actions each problem is also an annotation: annotations can be
 * read from the API and the PR page, where the raw job log often cannot.
 */
const annotate = (title, message) => {
  if (!process.env.GITHUB_ACTIONS) return;
  const esc = (v) => String(v).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.log(`::error title=${esc(title).replace(/[:,]/g, ' ')}::${esc(message)}`);
};
process.on('uncaughtException', (err) => {
  annotate('check-ui crashed', err.stack ?? String(err));
  console.error(err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  annotate('check-ui crashed', err?.stack ?? String(err));
  console.error(err);
  process.exit(1);
});
const SHOTS = process.env.UI_SHOTS ?? 'ui-shots';
const only = (() => {
  const i = process.argv.indexOf('--only');
  return i > 0 ? process.argv[i + 1] : null;
})();

/** Widths people actually hold. 360: small Android; 393: current iPhone. */
const VIEWPORTS = [
  { name: 'phone-360', width: 360, height: 740, mobile: true },
  { name: 'phone-393', width: 393, height: 852, mobile: true },
  { name: 'tablet-768', width: 768, height: 1024, mobile: true },
  { name: 'desktop-1280', width: 1280, height: 900, mobile: false },
];
/** Japanese and English run longer than Chinese; every language is a layout. */
const LANGS = ['zh', 'ja', 'en'];

/**
 * Every routed page, as the person who would see it. A page added to App.tsx
 * and not here is a page this check says nothing about — so `routesCovered`
 * below fails when App.tsx routes something this list does not name.
 */
const PAGES = [
  { name: 'home', path: '/', as: null },
  { name: 'home-signed-in', path: '/', as: 'creator' },
  { name: 'pricing', path: '/pricing', as: null },
  ...['off', 'empty', 'tracks', 'preview', 'preview-error'].map((state) => ({
    name: `marketplace-${state}`, path: '/marketplace', as: null, allLanguages: true,
    prepare: (page) => openMarketplace(page, state),
  })),
  ...['review', 'import', 'publish', 'publish-result'].map((state) => ({
    name: `admin-marketplace-${state}`, path: '/admin/marketplace', as: 'admin',
    allLanguages: true, prepare: (page) => openMarketplace(page, state),
  })),

  { name: 'auth', path: '/auth', as: null },
  { name: 'create', path: '/create', as: 'creator' },
  // Opened from Air composition's parameter card: the form filled from a sketch (lib/air-prefill.ts).
  { name: 'create-air', path: '/create?air=2-calm-slow-mellow-soft-wide-rise-sung', as: 'creator' },
  { name: 'library', path: '/library', as: 'creator' },
  // A job that ended without a song (docs/TASK_RECOVERY_SPEC.md): its page, and its settings back in the form.
  { name: 'create-job-ended', path: '/create?job=:job', as: 'creator' },
  { name: 'create-retry', path: '/create?retry=:job', as: 'creator' },
  { name: 'checkout-confirm', path: '/checkout/confirm?price=drop_5', as: 'creator' },
  { name: 'settings-billing', path: '/settings/billing', as: 'creator' },
  { name: 'settings-account', path: '/settings/account', as: 'creator' },
  { name: 'rights', path: '/help/rights', as: null },
  // Arriving from the acknowledgement email with a number that does not exist: the lookup's answer.
  { name: 'rights-case', path: '/help/rights?case=RC-20261203-NOTSET', as: null, allLanguages: true },
  { name: 'legal', path: '/legal', as: null },
  { name: 'legal-terms', path: '/legal/terms', as: null },
  { name: 'legal-privacy', path: '/legal/privacy', as: null },
  { name: 'legal-company', path: '/legal/company', as: null },
  { name: 'legal-tokushoho', path: '/legal/tokushoho', as: null },
  // Scene landing pages (docs/GROWTH_SPEC.md), and /create as one of their buttons opens it.
  { name: 'scene-birthday', path: '/birthday', as: null },
  { name: 'scene-love', path: '/love', as: null },
  { name: 'scene-thanks', path: '/thanks', as: null },
  { name: 'scene-miss', path: '/miss', as: null },
  { name: 'scene-memory', path: '/memory', as: null },
  { name: 'scene-travel', path: '/travel', as: null },
  { name: 'scene-cheer', path: '/cheer', as: null },
  { name: 'create-scene', path: '/create?gift=1&occasion=birthday&starter=scene.birthday.starter1&src=scene-birthday', as: 'creator' },
  { name: 'not-found', path: '/no-such-page', as: null },
  /*
   * States behind a switch that is off in production until counsel signs off
   * (docs/legal/PRIVACY_CHANGES_2026-11.md). CI turns the switches on in its
   * demo stack so the screens are measured before the day they are opened;
   * with a switch off, the state is reported as skipped, not failed.
   */
  { name: 'home-trial-ask', path: '/', as: null, needs: 'guestTrialEnabled', prepare: openTrialAsk },
  { name: 'song-guest-owner', path: '/song/:guestTrack', as: 'guest', needs: 'guestTrialEnabled' },
  { name: 'song-photo-video', path: '/song/:track', as: 'creator', needs: 'photoVideoEnabled', prepare: openLocalVideo, allLanguages: true },
  // Synthetic HTTP fixtures measure every scene-MV state even while its production switch is off.
  // They never submit GPU work; actual demo lifecycle acceptance is recorded separately.
  ...['setup', 'draft', 'queued', 'progress', 'composing', 'checking', 'cancelling', 'cancelled', 'ready', 'failed',
    'credits', 'budget', 'user_daily_limit', 'site_daily_limit', 'price-unknown'].map((state) => ({
    name: `song-scene-mv-${state}`, path: '/song/:track', as: 'creator', allLanguages: true, prepare: (page) => openSceneMv(page, state),
  })),
  // AI BGM (docs/BGM_STUDIO_PLAN.md): the form, and a job's three ends, from synthetic fixtures that spend nothing.
  ...['form', 'making', 'ready', 'failed'].map((state) => ({
    name: `bgm-${state}`, path: '/bgm', as: 'creator', allLanguages: true, prepare: (page) => openBgm(page, state),
  })),
  // Automatic lyric sync on the song page (docs/agents/LYRIC_AUTO_SYNC_UX_HANDOFF.md), under the strict
  // timing rule: the state line under the lyrics heading in each state, and "synced" at the moment it lands.
  ...['syncing', 'partial', 'deferred', 'unavailable', 'synced'].map((state) => ({
    name: `song-lyric-state-${state}`, path: '/song/:sungTrack', as: 'creator', allLanguages: true, prepare: (page) => openLyricState(page, state),
  })),
  { name: 'song-lyrics-download', path: '/song/:sungTrack', as: 'creator', prepare: checkLyricDownloadEntry },
  { name: 'song-lyric-sync-auto', path: '/song/:sungTrack', as: 'creator', prepare: openLyricSyncAuto },
  // Three versions of the lyrics (docs/LYRIC_COWRITE_SPEC.md).
  { name: 'create-cowrite', path: '/create', as: 'creator', prepare: writeThreeVersions },
  { name: 'create-linefix', path: '/create', as: 'creator', prepare: rewriteOneLine },
  // AI re-create: the song's lyrics in the editor, with the lyric tools.
  { name: 'create-edit', path: '/create?edit=:track', as: 'creator', prepare: openEditLyrics },
  { name: 'library-trial-claim', path: '/library', as: 'creator', prepare: offerTrialSong },
  { name: 'library-device-videos', path: '/library', as: 'creator', prepare: keepDeviceVideos, allLanguages: true },
  { name: 'song', path: '/song/:track', as: 'creator', prepare: checkSongHierarchy, allLanguages: true },
  { name: 'song-public-view', path: '/song/:track', as: null, allLanguages: true },
  // The holidays (docs/HOLIDAY_SPEC.md): seen early through the staff preview, and the gift a recipient opens.
  { name: 'home-xmas', path: '/?preview-season=xmas', as: 'admin' },
  { name: 'home-newyear', path: '/?preview-season=newyear', as: 'admin' },
  { name: 'create-holiday', path: '/create?gift=1&occasion=christmas', as: 'creator' },
  { name: 'gift-opening', path: '/song/:gift', as: null },
  // Music gift invitation (docs/GIFT_INVITATION_PLAN.md): opened with no account, and a link that no longer opens.
  { name: 'gift-invite', path: '/gift/:giftInvite', as: null, allLanguages: true },
  { name: 'gift-invite-missing', path: '/gift/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', as: null, allLanguages: true },
  { name: 'song-gift-make', path: '/song/:sungTrack', as: 'creator', allLanguages: true, prepare: openGiftMake },
  { name: 'track-export', path: '/tracks/:track/export', as: 'creator' },
  { name: 'track-license', path: '/tracks/:track/license', as: 'admin' },
  { name: 'checkout-complete', path: '/checkout/complete?order_id=:order', as: 'creator' },
  { name: 'admin-dashboard', path: '/admin/dashboard', as: 'admin' },
  { name: 'admin-users', path: '/admin/users', as: 'admin', prepare: openCustomer },
  { name: 'admin-orders', path: '/admin/orders', as: 'admin' },
  { name: 'admin-ops', path: '/admin/ops', as: 'admin' },
  { name: 'admin-review', path: '/admin/review', as: 'admin' },
  { name: 'admin-audit', path: '/admin/audit', as: 'admin' },
];

/** Routes deliberately not visited, each with the reason. */
const NOT_VISITED = {
  '/auth/google/callback': 'an OAuth redirect target, never a page anyone sees',
  '/auth/mfa': 'reached only mid-sign-in with an MFA factor enrolled',
  '/checkout/stablecoin': 'needs stablecoin configuration and a wallet',
  '/checkout/simulate': 'demo payment stub',
  '/admin': 'the same page as /admin/dashboard',
  '/admin/:tab': 'each tab is listed by name',
};

const USERS = { creator: 'creator@example.jp', admin: 'admin@example.jp' };

async function openTrialAsk(page) {
  await page.fill('.composer textarea', '海辺で過ごした夏の終わり、夕方の風');
  await page.click('.composer__row .btn--primary');
  await page.waitForSelector('.trial-ask', { timeout: 10_000 });
}

async function openPhotoVideo(page) {
  await page.click('.photo-video__open');
  await page.waitForSelector('.photo-video', { timeout: 10_000 });
}

async function openLocalVideo(page) {
  await openPhotoVideo(page);
  const local = page.locator('.photo-video__local');
  if (!(await local.evaluate((el) => el.open))) await local.locator(':scope > summary').click();
  await page.waitForSelector('.photo-video__local-body:not([hidden])');
}

async function checkSongHierarchy(page) {
  await page.waitForSelector('.song-tools');
  const problems = await page.evaluate(() => {
    const problems = [];
    if (document.querySelector('.song-spread .gift-make, .song-spread .photo-video:not(.photo-video--closed)')) {
      problems.push('Authoring forms must not stretch the listening hero.');
    }
    if (!document.querySelector('.song-spread__stagewrap .song-spread__player')) {
      problems.push('Playback transport must stay with the sleeve.');
    }
    const gift = document.querySelector('.song-tools__gift');
    if (!gift || gift.open || document.querySelector('.song-settings')?.open) {
      problems.push('Gift authoring and song management must start folded.');
    }
    const lyrics = document.querySelector('.song-page__lyrics');
    const tools = document.querySelector('.song-tools');
    if (lyrics && !(lyrics.compareDocumentPosition(tools) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      problems.push('Lyrics must precede the optional authoring tools.');
    }
    return problems;
  });
  if (problems.length) throw new Error(problems.join('\n'));
}

async function openBgm(page, state) {
  await page.unroute('**/v1/runtime*');
  await page.route('**/v1/runtime*', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.features.bgmStudio = true;
    await route.fulfill({ response, json: body });
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.bgm__form .chip');
  if (state === 'form') return;
  const trackId = await page.evaluate(async () => {
    const auth = { authorization: `Bearer ${localStorage.getItem('loopscene.token')}` };
    const list = await (await fetch('/v1/tracks?limit=1', { headers: auth })).json().catch(() => null);
    return list?.items?.[0]?.trackId ?? null;
  });
  const job = {
    jobId: 'b6e0b6e0-b6e0-4b6e-ab6e-b6e0b6e0b6e0', projectId: 'b6e1b6e1-b6e1-4b6e-ab6e-b6e1b6e1b6e1', trackId: state === 'ready' ? trackId : null,
    mode: 'simple', prompt: '', styles: ['japanese healing'], energy: 0.5, visibility: 'private', instrumental: true, title: null, lyrics: null,
    errorCode: state === 'failed' ? 'output_check_failed' : null, failureReason: null, queuePosition: null, queueDeadlineAt: null, phase: state === 'making' ? 'generating' : state === 'ready' ? 'done' : 'failed',
    state: state === 'failed' ? 'FAILED' : state === 'ready' ? 'DELIVERED' : 'SUBMITTED', durationSeconds: 30,
    estimate: { minSeconds: 60, maxSeconds: 180 }, createdAt: '2026-11-27T09:00:00Z', updatedAt: '2026-11-27T09:00:00Z',
    demo: true, credit: state === 'failed' ? 'refunded' : 'reserved', failure: state === 'failed' ? 'technical' : null,
  };
  await page.route('**/v1/generations', (route) => route.fulfill({ status: 202, json: { ...job, deduplicated: false } }));
  await page.route('**/v1/jobs/b6e0b6e0-b6e0-4b6e-ab6e-b6e0b6e0b6e0', (route) => route.fulfill({ json: job }));
  if (state === 'ready' && trackId) {
    await page.route(`**/v1/tracks/${trackId}`, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, kind: 'bgm', title: 'Vlog BGM · Healing', durationSeconds: 30,
        bgm: { scenario: 'vlog', genre: 'japanese_healing', mood: 'warm', durationSeconds: 30, tempo: 'medium', note: '' } } });
    });
  }
  await page.locator('.bgm__form .btn--primary').click();
  await page.waitForSelector(state === 'ready' ? '.bgm__actions' : '.bgm__job h2', { timeout: 15_000 });
}

const MARKET_FIXTURES = [
  { id: 'f2ab1f57-2b53-46eb-b9d6-afc0b87cb304', title: '雨上がりの海岸線 · A Road Along the Coast',
    genre: 'lofi', scenario: 'travel', mood: 'calm', durationSeconds: 90, previewSeconds: 59.9,
    copy: { zh: { title: '雨后的海岸线', intro: '雨停之后沿着海岸开车，钢琴和轻柔的鼓点陪你慢慢前进。' }, ja: { title: '雨上がりの海岸線', intro: '' } },
    tags: ['lo-fi', 'piano', 'chill'], rating: 4.3 },
  { id: 'b0c89e06-86d1-4daa-a47c-8093c51dd162', title: '晨间咖啡 Coffee at First Light',
    genre: 'jazz', scenario: 'food', mood: 'warm', durationSeconds: 75, previewSeconds: 59.9,
    copy: {}, tags: ['smooth jazz', 'upright bass', 'brushed drums', 'café', 'morning'], rating: 3.9 },
];

async function openMarketplace(page, state) {
  const admin = ['review', 'import', 'publish', 'publish-result'].includes(state);
  const path = admin ? '/v1/admin/marketplace/bgm' : '/v1/marketplace/bgm';
  await page.unroute('**/v1/runtime*');
  await page.unroute(`**${path}?*`);
  await page.route('**/v1/runtime*', (route) => route.fulfill({
    json: { ...runtime, features: { ...features, officialBgmMarketplace: state !== 'off' } },
  }));
  const items = state === 'empty' || state === 'off' ? [] : admin
    ? [{ ...MARKET_FIXTURES[0], state: 'draft', sourceKey: 'official-batch-01', previewStartSeconds: 15 }]
    : MARKET_FIXTURES;
  await page.route(`**${path}?*`, (route) => route.fulfill({ json: {
    items, nextOffset: null, ...(admin ? { pendingPublication: { count: items.length, revision: '0'.repeat(64) } } : {}),
  } }));
  await page.reload({ waitUntil: 'networkidle' });
  if (state === 'off' || state === 'empty') {
    await page.waitForSelector('.market-empty');
  } else if (state === 'import') {
    const folder = mkdtempSync(join(tmpdir(), 'bgm-batch-'));
    try {
      mkdirSync(join(folder, 'masters'));
      writeFileSync(join(folder, 'masters', 'coast.wav'), 'local fixture');
      writeFileSync(join(folder, 'manifest.csv'), [
        'id,file,title,series,style,mood,scenario,cover,model,model_version,seed,prompt,generated_at,note',
        '01,coast.wav,A Coastal Morning · 海辺の朝,Demo,lofi,warm,travel,,ACE-Step,v1.5,43,Soft keys,2026-11-27T17:00:00+09:00,',
        '02,missing.wav,Missing track · 檔案未到,Demo,jazz,calm,vlog,,ACE-Step,v1.5,44,Warm drums,2026-11-27T17:00:00+09:00,',
        ',night.wav,Night photo · 夜景,Demo,jazz,calm,vlog,,ACE-Step,,45,Soft jazz,2026-11-27T17:00:00+09:00,',
        '04,masters/unclassified.wav,Unclassified track,,,,,,,,,,,',
      ].join('\n'));
      await page.locator('[aria-controls=market-import-panel]').click();
      await page.locator('.market-import input[webkitdirectory]').setInputFiles(folder);
      await page.waitForSelector('.market-import__rows li:nth-child(2)');
      await page.waitForSelector('.market-import__submit:enabled');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  } else if (state === 'publish' || state === 'publish-result') {
    await page.locator('.market-publish-all .btn--primary').click();
    await page.locator('.market-publish-all textarea').fill('Preview and track details reviewed');
    if (state === 'publish-result') {
      await page.route(`**${path}/publish-all`, (route) => {
        const request = route.request();
        if (request.method() !== 'POST' || request.postDataJSON().revision !== '0'.repeat(64)) {
          return route.fulfill({ status: 400, json: { error: { message: 'Expected confirmed listing queue' } } });
        }
        return route.fulfill({ json: {
          published: 0, failed: [{ id: items[0].id, title: items[0].title, reason: 'preview_missing' }],
        } });
      });
      await page.locator('.market-publish-all button[type=submit]').click();
      await page.waitForSelector('.market-admin__bulk-result li');
    }
  } else if (admin) {
    await page.locator('.market-admin__actions button').nth(1).click();
    await page.waitForSelector('.market-admin__confirm textarea');
  } else {
    await page.waitForSelector('.market-track');
    if (state === 'preview' || state === 'preview-error') {
      const mediaPath = '/v1/check-ui-marketplace-preview.mp3';
      await page.unroute(`**${path}/*/preview`);
      await page.route(`**${path}/*/preview`, (route) => state === 'preview-error'
        ? route.fulfill({ status: 503, json: {} })
        : route.fulfill({ json: { url: mediaPath } }));
      if (state === 'preview') {
        const body = readFileSync(new URL('../assets/fixtures/audio/night_walk_calm-15s.mp3', import.meta.url));
        await page.route(`**${mediaPath}`, (route) => route.fulfill({ contentType: 'audio/mpeg', body }));
      }
      await page.locator('.market-track__play').first().click();
      await page.waitForSelector(state === 'preview' ? '.market-preview audio' : '.market-preview [role="alert"]');
      if (state === 'preview') await page.waitForFunction(() => document.querySelector('.market-preview audio')?.readyState >= 1);
    }
  }
}

async function openLyricState(page, state) {
  await page.unroute('**/v1/runtime*');
  await page.unroute('**/v1/tracks/*');
  await page.route('**/v1/runtime*', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.features.lyricStrictTimeline = true;
    await route.fulfill({ response, json: body });
  });
  // The song as the server would describe it in this state; "synced" starts syncing and lands while the page is open.
  let shown = state === 'synced' ? 'syncing' : state;
  await page.route('**/v1/tracks/*', async (route) => {
    if (route.request().method() !== 'GET' || !/\/v1\/tracks\/[^/?]+$/.test(new URL(route.request().url()).pathname)) return route.fallback();
    const response = await route.fetch();
    const body = await response.json();
    const heard = body.lyricTimings ? { ...body.lyricTimings, source: 'aligned' } : null;
    body.lyricSync = shown;
    body.lyricTimings =
      shown === 'syncing' ? null
      : shown === 'partial' && heard ? { ...heard, lines: heard.lines.map((l, i) => ({ ...l, confidence: i % 3 === 1 ? 0.2 : 1 })) }
      : shown === 'synced' ? heard
      : body.lyricTimings;
    await route.fulfill({ response, json: body });
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.lyrics-sync__status');
  if (state === 'synced') {
    const before = await page.locator('.lyrics-sync__status').textContent();
    shown = 'synced';
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction((was) => {
      const now = (document.querySelector('.lyrics-sync__status')?.textContent ?? '').trim();
      return now.length > 0 && now !== (was ?? '').trim();
    }, before, { timeout: 15_000 });
  }
  await page.waitForFunction(() => (document.querySelector('.lyrics-sync__status')?.textContent ?? '').trim().length > 0, null, { timeout: 15_000 });
}

async function openGiftMake(page) {
  await page.locator('.song-tools__gift > summary').click();
  await page.waitForSelector('.gift-make');
  await page.fill('#gift-to', '亲爱的你');
  await page.fill('#gift-message', '有些话说不出口，就写成一首歌送给你。');
  await page.fill('#gift-from', '小林');
  await page.waitForSelector('.gift-preview');
  await page.locator('.gift-make').scrollIntoViewIfNeeded();
}

async function openSceneMv(page, state) {
  await page.unroute('**/v1/runtime*');
  await page.unroute('**/v1/tracks/*/scene-mvs');
  await page.unroute('**/v1/scene-mvs/ui-scene-*');
  await page.unroute('**/v1/scene-mvs/ui-scene-*/**');
  await page.route('**/v1/runtime*', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.features.sceneMv = true;
    await route.fulfill({ response, json: body });
  });
  const trackId = new URL(page.url()).pathname.split('/').pop();
  const confirms = ['checking', 'credits', 'budget', 'user_daily_limit', 'site_daily_limit'];
  const draft = state === 'draft' || state === 'price-unknown' || confirms.includes(state);
  const fixture = {
    id: `ui-scene-${state}`, trackId, status: draft ? 'draft' : ['progress', 'cancelling'].includes(state) ? 'generating' : state,
    style: 'seaside_sunset', clipStart: 15, clipEnd: 30, seconds: 15,
    priceUnits: state === 'price-unknown' ? undefined : 1,
    credit: ['ready'].includes(state) ? 'spent' : ['failed', 'cancelled'].includes(state) ? 'returned' : 'none',
    drawn: ['ready', 'composing'].includes(state) ? 2 : draft || state === 'queued' ? 0 : 1, total: 2,
    othersInProgress: 2, failure: state === 'failed' ? 'shot_failed' : null,
    expiresAt: state === 'ready' ? '2099-12-03T09:00:00Z' : null, createdAt: '2026-11-26T09:00:00Z',
    shots: [0, 1].map((idx) => ({ idx, status: draft ? 'pending' : idx === 0 ? 'succeeded' : 'pending',
      ...(draft ? { prompt: 'A quiet beach at sunset. Gentle waves and warm light, a slow pan along the shore. Vertical composition, no text, no people in close-up.' } : {}),
    })),
  };
  await page.route('**/v1/tracks/*/scene-mvs', (route) => route.fulfill({ json: { items: state === 'setup' ? [] : [fixture] } }));
  await page.route('**/v1/scene-mvs/ui-scene-*', (route) => route.fulfill({
    status: state === 'checking' && route.request().method() === 'GET' ? 500 : 200,
    json: state === 'checking' && route.request().method() === 'GET' ? { error: { code: 'INTERNAL_ERROR' } } : fixture,
  }));
  await page.route('**/v1/scene-mvs/ui-scene-*/**', (route) => {
    if (['checking', 'cancelling'].includes(state)) return route.abort('failed');
    return route.fulfill({ status: state === 'credits' ? 402 : 429,
      json: { error: { code: state === 'credits' ? 'INSUFFICIENT_CREDITS' : 'RATE_LIMITED', details: { reason: state } } } });
  });
  await page.reload({ waitUntil: 'networkidle' });
  await openPhotoVideo(page);
  // Open by default where it is offered (#211); click only if it is still folded.
  if (!(await page.locator('.scene-mv-entry').evaluate((d) => d.open))) await page.locator('.scene-mv-entry > summary').click();
  await page.waitForSelector('.scene-mv', { timeout: 10_000 });
  if (state === 'setup') await page.waitForSelector('.scene-mv__styles .scene-mv__swatch');
  else await page.waitForSelector(draft ? '.scene-mv__shots' : ['progress', 'queued', 'composing', 'cancelling'].includes(state) ? '.scene-mv__progress' : state === 'ready' ? '.scene-mv__result' : '.scene-mv [role="status"]');
  if (confirms.includes(state)) {
    await page.locator('.scene-mv__draft .btn--primary').click();
    await page.waitForSelector(state === 'checking' ? '.scene-mv > [role="status"]' : '.scene-mv > [role="alert"]');
  }
  if (state === 'cancelling') {
    await page.locator('.scene-mv__progress .btn').click();
    await page.waitForSelector('.scene-mv > [role="status"]');
  }
}

async function checkLyricDownloadEntry(page) {
  await page.waitForSelector('.lyrics-sync__download button', { timeout: 10_000 });
}

/*
 * Videos kept on this device (components/LocalVideos.tsx): three of them, put
 * straight into the browser's storage, so My songs draws its section — which
 * it never does with none, and the fixtures make none.
 */
async function keepDeviceVideos(page) {
  await page.evaluate(async () => {
    const auth = { headers: { authorization: `Bearer ${localStorage.getItem('loopscene.token')}` } };
    const me = await (await fetch('/v1/me', auth)).json();
    // A real song of this account, so each title links somewhere that exists.
    const trackId = (await (await fetch('/v1/tracks', auth)).json()).items[0].trackId;
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('yuha-local', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('videos', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('videos', 'readwrite');
      const titles = ['和家人一起做早饭的冬天早晨', 'Kitchen Light', '夏の終わりの帰り道'];
      titles.forEach((title, i) =>
        tx.objectStore('videos').put({
          id: `ui-check-${i}`,
          ownerId: me.userId,
          trackId,
          title,
          kind: i % 2 ? 'cover' : 'photo',
          seconds: [60, 245, 30][i],
          createdAt: Date.now() - i * 3_600_000,
          bytes: 1000,
          poster: null,
          blob: new Blob([new Uint8Array(1000)], { type: 'video/mp4' }),
        }),
      );
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.local-videos__item', { timeout: 10_000 });
  // LocalVideos.css is its own chunk: measured the moment the list appears, the
  // buttons can still be unstyled (CI failed once on 44px, then passed on re-run).
  // Give the layout up to twenty seconds to settle: five was not enough on a
  // busy CI runner (it failed again on master after #227, never locally in
  // repeated runs). A real regression still fails below, now with the sizes.
  await page
    .waitForFunction(() => [...document.querySelectorAll('.local-videos__actions button')].every((b) => b.offsetWidth >= 44 && b.offsetHeight >= 44), null, { timeout: 20_000 })
    .catch(() => undefined);
  const problems = await page.evaluate(() => {
    const problems = [];
    for (const item of document.querySelectorAll('.local-videos__item')) {
      const buttons = [...item.querySelectorAll('.local-videos__actions button')];
      // The laid-out size, not getBoundingClientRect: the card list enters with a
      // transform (rise / view-enter), and a rect taken mid-animation is bottom
      // minus top of transformed coordinates — 43.9999 for a 44px button. That
      // failed master three times, printed as "44×44" and then "44.00×44.00"
      // (2026-12-01). offsetWidth/offsetHeight are the box the finger meets.
      const actions = buttons.map((el) => ({ width: el.offsetWidth, height: el.offsetHeight, top: el.offsetTop }));
      if (actions.length !== 2 || Math.abs(actions[0].top - actions[1].top) > 2) {
        problems.push('Video save and delete must share one action row.');
      }
      if (actions.some((r) => r.width < 44 || r.height < 44)) {
        // Say what was measured: this failed in CI only, twice, and a bare
        // "44px" left nothing to reproduce it from.
        const seen = buttons.map((el, i) => `"${(el.textContent || el.getAttribute('aria-label') || '').trim()}" ${actions[i].width.toFixed(2)}×${actions[i].height.toFixed(2)}`);
        // Two decimals and the pixel ratio: rounded, the third failure (master after
        // #244, 2026-12-01) read "103×44, 44×44" — a size between 43.5 and 44, which
        // passed on the next run and could not be traced from the message.
        problems.push(`Video actions must provide 44px touch targets (${seen.join(', ')}; dpr ${window.devicePixelRatio}; card ${item.getBoundingClientRect().width.toFixed(2)}px, fonts ${document.fonts.status}).`);
      }
    }
    const songs = document.querySelector('section.library-songs[aria-labelledby]');
    if (!songs?.querySelector('.library-controls') || !document.getElementById(songs.getAttribute('aria-labelledby'))?.textContent.trim()) {
      problems.push('Song filters must belong to a separately labelled songs section.');
    }
    return problems;
  });
  if (problems.length) throw new Error(problems.join('\n'));
}

/*
 * The lyrics section, with "retry lyric sync" offered. CI runs the estimator with the
 * switch off, where the block never appears, so this page's runtime answer is
 * told it is on: the block is drawn and measured, and nothing is asked of it.
 */
async function openLyricSyncAuto(page) {
  await page.route('**/v1/runtime', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    body.features.lyricAutoAlign = true;
    await route.fulfill({ response: res, json: body });
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.lyric-auto-sync button:not(:disabled)', { timeout: 10_000 });
}

async function writeThreeVersions(page) {
  await page.fill('textarea#prompt', '駅のホームで君を待った冬の夜、白い息、終電のアナウンス');
  await page.click('.lyric-versions__ask button');
  await page.waitForSelector('.lyric-versions__card', { timeout: 30_000 });
}

/** One line said other ways (docs/LYRIC_LINE_SPEC.md): own lyrics, cursor on the second line, alternatives open. */
async function rewriteOneLine(page) {
  await page.click('[aria-labelledby=lyricsby-label] .seg__btn:nth-child(2)');
  const box = page.locator('textarea#lyrics');
  await box.fill('[verse]\n駅のホームで君を待った冬の夜、白い息が消えていく\n終電のアナウンス');
  await box.click();
  await box.press('Control+Home');
  await box.press('ArrowDown');
  await page.click('.line-rewrite__ask button');
  await page.waitForSelector('.line-rewrite__alt', { timeout: 30_000 });
}

/** A trial song left on this browser, offered to the account now signed in (components/TrialClaimAsk.tsx). */
async function offerTrialSong(page) {
  await page.evaluate(() => localStorage.setItem('yuha.guest', 'check-ui-pending-trial-token'));
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.trial-claim', { timeout: 10_000 });
}

async function openEditLyrics(page) {
  await page.waitForSelector('textarea#edit-lyrics, textarea#instructions', { timeout: 15_000 });
}

async function openCustomer(page) {
  const search = page.locator('main input[type=email], main input[type=search]').first();
  await search.fill(USERS.creator);
  await search.press('Enter');
  await page.waitForTimeout(600);
  const open = page.locator('main table button').first();
  if (await open.count()) await open.click();
  await page.waitForLoadState('networkidle');
}

/** Runs inside the page. Returns { problems, warnings } for this scroll state. */
function audit({ phone, phase }) {
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const problems = [];
  const warnings = [];

  const isVisible = (el) => {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const label = (el) => {
    const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.value || '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 40);
    const cls = typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}` : '';
    return `<${el.tagName.toLowerCase()}${cls}> "${text}"`;
  };
  // People arrive at every sideways scroller at its start; so does this.
  for (const el of document.querySelectorAll('body *')) if (el.scrollLeft) el.scrollLeft = 0;

  const CONTROL = 'a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=tab]';
  const isControl = (el) => el.matches(CONTROL);

  // What is checked: controls, headings and text-bearing leaves in the page.
  const targets = [
    ...document.querySelectorAll(
      `${CONTROL}, h1, h2, h3, h4, p, li, dt, dd, th, td, label, .badge, .stat__value, figcaption`,
    ),
  ].filter((el) => isVisible(el) && !el.closest('[aria-hidden=true], .sr-only, .visually-hidden, .skip-link'));

  // ---- cut-off ------------------------------------------------------------
  for (const el of targets) {
    if (getComputedStyle(el).position === 'fixed') continue;
    const r = el.getBoundingClientRect();
    let left = 0;
    let right = vw;
    let scroller = null;
    let carousel = false;
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const ox = getComputedStyle(a).overflowX;
      if (ox === 'visible') continue;
      const ar = a.getBoundingClientRect();
      left = Math.max(left, ar.left);
      right = Math.min(right, ar.right);
      if ((ox === 'auto' || ox === 'scroll') && a.scrollWidth > a.clientWidth + 1 && !scroller) scroller = a;
      // A snapping carousel shows the next card peeking past the edge on
      // purpose; that is its affordance, not a cut-off.
      if (getComputedStyle(a).scrollSnapType.startsWith('x') && a.scrollWidth > a.clientWidth + 1) carousel = true;
    }
    // Clipped to a box a pixel wide is the visually-hidden idiom (a table's
    // <thead> on a phone, where the cells carry the labels) — hidden on purpose.
    if (right - left <= 1) continue;
    const out = r.right > right + 1 || r.left < left - 1;
    if (!out) continue;
    if (scroller && (!isControl(el) || carousel)) continue; // data in a scroller, or a carousel: allowed
    problems.push({
      rule: 'cut-off',
      what: label(el),
      detail: `${Math.round(r.left)}–${Math.round(r.right)} px, visible ${Math.round(left)}–${Math.round(right)}${scroller ? ' (inside a sideways scroller)' : ''}`,
    });
  }

  // ---- wraps --------------------------------------------------------------
  for (const nav of document.querySelectorAll('nav, [role=tablist]')) {
    if (!isVisible(nav) || nav.closest('footer')) continue;
    const items = [...nav.querySelectorAll(':scope > a, :scope > button, :scope > * > a, :scope > * > button')].filter(isVisible);
    if (items.length < 2) continue;
    // A vertical list (every item on its own row) and a deliberate grid are
    // layouts; a row that ran out of room and broke is the defect.
    const rows = new Map();
    for (const i of items) {
      const key = Math.round(i.getBoundingClientRect().top / 8);
      rows.set(key, (rows.get(key) ?? 0) + 1);
    }
    const vertical = rows.size === items.length;
    const grid = items.some((i) => getComputedStyle(i.parentElement).display.includes('grid'));
    if (rows.size > 1 && !vertical && !grid) {
      problems.push({ rule: 'wraps', what: label(nav), detail: `${items.length} items on ${rows.size} rows` });
    }
  }

  // ---- hidden under a bar ---------------------------------------------------
  const bars = [...document.querySelectorAll('body *')].filter((el) => {
    const s = getComputedStyle(el);
    if (s.position !== 'fixed' && s.position !== 'sticky') return false;
    if (s.pointerEvents === 'none' || !isVisible(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width >= vw * 0.5 && r.height < vh * 0.4; // a bar, not a backdrop
  });
  for (const bar of bars) {
    const b = bar.getBoundingClientRect();
    const atTop = b.top < vh / 2;
    // A top bar only hides content for good at the top of the page; a bottom
    // bar only at the bottom. Anywhere else, scrolling uncovers it.
    if ((atTop && phase !== 'top') || (!atTop && phase !== 'bottom')) continue;
    if (atTop && getComputedStyle(bar).position === 'sticky') continue; // sticky takes its own room at the top
    for (const el of targets) {
      if (bar.contains(el) || el.contains(bar)) continue;
      const r = el.getBoundingClientRect();
      const ix = Math.min(r.right, b.right) - Math.max(r.left, b.left);
      const iy = Math.min(r.bottom, b.bottom) - Math.max(r.top, b.top);
      if (ix > 2 && iy > 2) {
        problems.push({ rule: 'hidden', what: label(el), detail: `under ${label(bar)} when scrolled to the ${phase}` });
      }
    }
  }

  // ---- overlap --------------------------------------------------------------
  // What of a control is on screen: its box cut to every ancestor that clips
  // (a scrolling lyrics panel, say). A line scrolled out of its panel is not
  // over the link below the panel, however its unclipped box reads.
  const clipOf = (el) => {
    let clip = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const st = getComputedStyle(a);
      if (st.overflowX === 'visible' && st.overflowY === 'visible') continue;
      const ar = a.getBoundingClientRect();
      if (st.overflowX !== 'visible') clip = { ...clip, left: Math.max(clip.left, ar.left), right: Math.min(clip.right, ar.right) };
      if (st.overflowY !== 'visible') clip = { ...clip, top: Math.max(clip.top, ar.top), bottom: Math.min(clip.bottom, ar.bottom) };
    }
    return clip;
  };
  const shown = (el) => {
    const clip = clipOf(el);
    return [...el.getClientRects()]
      .map((r) => ({ left: Math.max(r.left, clip.left), top: Math.max(r.top, clip.top), right: Math.min(r.right, clip.right), bottom: Math.min(r.bottom, clip.bottom) }))
      .filter((r) => r.right - r.left > 2 && r.bottom - r.top > 2);
  };
  const controls = targets.filter(isControl).filter((el) => !bars.some((b) => b.contains(el)));
  for (let i = 0; i < controls.length; i++) {
    for (let j = i + 1; j < controls.length; j++) {
      const a = controls[i];
      const c = controls[j];
      if (a.contains(c) || c.contains(a)) continue;
      // Line boxes, not bounding boxes: a link that wraps onto two lines has
      // a bounding box as wide as the paragraph and "overlaps" its neighbour.
      const hit = shown(a).some((r1) =>
        shown(c).some((r2) => {
          const ix = Math.min(r1.right, r2.right) - Math.max(r1.left, r2.left);
          const iy = Math.min(r1.bottom, r2.bottom) - Math.max(r1.top, r2.top);
          return ix > 2 && iy > 2;
        }),
      );
      if (hit) problems.push({ rule: 'overlap', what: label(a), detail: `overlaps ${label(c)}` });
    }
  }

  // ---- warnings -------------------------------------------------------------
  if (phone) {
    for (const el of controls) {
      if (el.matches('input[type=checkbox], input[type=radio]')) continue;
      // A link inside a sentence ("I agree to the Terms") is sized by the line
      // it sits in; WCAG 2.5.8 exempts it ("Inline"). Only that: an inline <a>
      // whose parent, laid out as text, says more than the link does. A link
      // that stands alone is still measured.
      if (el.tagName === 'A' && getComputedStyle(el).display === 'inline') {
        const parent = el.parentElement;
        const flow = parent && !/flex|grid/.test(getComputedStyle(parent).display);
        const own = (el.textContent || '').trim().length;
        const around = (parent?.textContent || '').trim().length;
        if (flow && around > own + 2) continue;
      }
      const r = el.getBoundingClientRect();
      if (r.height < 32 && el.closest('main')) warnings.push({ rule: 'small-target', what: label(el), detail: `${Math.round(r.height)} px tall` });
    }
  }
  // A label cut to "ダッシュボ…" on a control is a defect — the control no
  // longer says what it does. Elsewhere an ellipsis is usually deliberate
  // (a long title in a list row), so it is only reported.
  for (const el of targets) {
    if (el.children.length) continue;
    const s = getComputedStyle(el);
    if ((s.overflowX === 'hidden' || s.textOverflow === 'ellipsis') && el.scrollWidth > el.clientWidth + 1) {
      (isControl(el) ? problems : warnings).push({ rule: 'truncated', what: label(el), detail: 'text cut by its own box' });
    }
  }

  // Report each element once, keeping the first reason.
  const seen = new Set();
  const dedupe = (list) => list.filter((p) => (seen.has(p.rule + p.what) ? false : (seen.add(p.rule + p.what), true)));
  return { problems: dedupe(problems), warnings: dedupe(warnings) };
}

async function signIn(browser, who) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${BASE}/auth`, { waitUntil: 'networkidle' });
  await page.fill('input[type=email]', USERS[who]);
  for (const c of await page.$$('input[type=checkbox]')) await c.check();
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.startsWith('/auth'), { timeout: 15_000 });
  const state = await ctx.storageState();
  await ctx.close();
  return state;
}

async function routesCovered() {
  // App.tsx is the list of pages; a route missing from both lists above is a
  // page this check would silently never look at.
  const src = readFileSync(new URL('../apps/web/src/App.tsx', import.meta.url), 'utf8');
  const routed = [...src.matchAll(/path="([^"]+)"/g)].map((m) => m[1]).filter((p) => p !== '*');
  const asRoute = (p) => p.split('?')[0].replace(/:track|:order/g, ':id').replace(':giftInvite', ':token');
  const visited = new Set(PAGES.map((p) => asRoute(p.path)));
  return routed.filter((r) => !visited.has(r) && !(r in NOT_VISITED));
}

const unlisted = await routesCovered();
if (unlisted.length) {
  console.error(`✗ routes in App.tsx this check does not visit or explain: ${unlisted.join(', ')}`);
  process.exit(1);
}

/**
 * Something on every screen. An empty orders table, an empty audit log and a
 * library with no songs render as one line of "nothing here" — which fits any
 * screen and proves nothing. So before looking, the check makes the data a
 * real console has: a finished song, a paid order, an operator's gift (an
 * audit row and a ledger batch). Demo mode only: simulated payment and the
 * demo music adapter.
 */
async function fixtures(browser, states) {
  const ctx = await browser.newContext({ storageState: states.creator });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  const call = (method, path, body, headers = {}) =>
    page.evaluate(
      async ([method, path, body, headers]) => {
        const res = await fetch(path, {
          method,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${localStorage.getItem('loopscene.token')}`,
            ...headers,
          },
          body: body ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
        return text ? JSON.parse(text) : null;
      },
      [method, path, body, headers],
    );
  const key = () => `ui-check-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  let tracks = (await call('GET', '/v1/tracks')).items ?? [];
  if (!tracks.length) {
    // Written for somebody, so the song page measured below carries the gift
    // heading — the longest thing at the top of that page (docs/GIFT_AND_SHARE_SPEC.md).
    await call(
      'POST',
      '/v1/generations',
      {
        prompt: '傍晚的海边，朋友骑车回家',
        dedication: { to: '一起骑车回家的那个朋友', occasion: 'thanks', note: '谢谢你那年夏天陪我走完的那条河堤，下次换我等你。', lang: 'zh' },
      },
      { 'idempotency-key': key() },
    );
    for (let i = 0; i < 60 && !tracks.length; i++) {
      await page.waitForTimeout(1000);
      tracks = (await call('GET', '/v1/tracks')).items ?? [];
    }
  }
  if (!tracks.length) throw new Error('fixtures: the demo generation produced no track in 60 s — is the worker running?');
  /*
   * `trackId`: the list's field. This read `.id`, which the list does not
   * have, so every page built on it — the song page signed in and out, export,
   * licence — measured /song/undefined, a "not found" page with nothing on it
   * to fail, and passed. Found when a state needing a real song's button could
   * not find it. A fixture that cannot name a real song now stops the run.
   */
  const track = tracks[0].trackId;
  if (!/^[0-9a-f-]{36}$/.test(String(track))) throw new Error(`fixtures: no song id in the track list (got ${track})`);
  // Public, so the signed-out view of the song page is a real page too.
  await call('POST', `/v1/tracks/${track}/visibility`, { visibility: 'public' }).catch(() => undefined);

  let orders = (await call('GET', '/v1/orders')).items ?? [];
  // `orderId`, the view's field: `.id` missed every time, so each run paid for a new order.
  let order = orders.find((o) => o.status === 'paid')?.orderId;
  if (!order) {
    const co = await call('POST', '/v1/checkout', { priceKey: 'drop_5', idempotencyKey: key() });
    const sessionId = new URL(co.checkoutUrl, BASE).searchParams.get('session_id');
    await call('POST', '/v1/dev/simulate-payment', { sessionId, outcome: 'paid' });
    order = co.orderId;
  }
  if (!/^[0-9a-f-]{36}$/.test(String(order))) throw new Error(`fixtures: no order id (got ${order})`);
  // A job that ended without a song, so the home page, the library and the
  // composer show the recovery list, and the failure page has one to show.
  // Cancelled before the worker takes it; if the worker wins, try again.
  let job = (await call('GET', '/v1/jobs/unfinished')).items?.[0]?.jobId;
  for (let i = 0; !job && i < 3; i++) {
    const made = await call(
      'POST',
      '/v1/generations',
      { prompt: '下班路上经过的那家关了很多年的唱片店，橱窗里还贴着褪色的海报，想写一首慢慢走回家的歌', voice: 'male' },
      { 'idempotency-key': key() },
    );
    const res = await call('POST', `/v1/jobs/${made.jobId}/cancel`, {});
    if (res.cancelled) job = made.jobId;
  }
  if (!job) throw new Error('fixtures: could not make a job that ended without a song');
  // A Christmas song, public, opened signed out: the present to unwrap (docs/HOLIDAY_SPEC.md).
  const giftOf = (items) => { const t = items.find((x) => x.dedication?.occasion === 'christmas'); return t ? (t.trackId ?? t.id) : undefined; };
  let gift = giftOf((await call('GET', '/v1/tracks')).items ?? []);
  if (!gift) {
    await call(
      'POST',
      '/v1/generations',
      {
        prompt: '雪の降る駅で待ち合わせ',
        instrumental: true,
        durationSeconds: 30,
        visibility: 'public',
        dedication: { to: 'ずっと隣にいてくれた人', occasion: 'christmas', note: '今年もありがとう。来年も一緒に。', lang: 'ja' },
      },
      { 'idempotency-key': key() },
    );
    for (let i = 0; i < 60 && !gift; i++) {
      await page.waitForTimeout(1000);
      gift = giftOf((await call('GET', '/v1/tracks')).items ?? []);
    }
  }
  if (!gift) throw new Error('fixtures: the Christmas song was not delivered in 60 s — is the worker running?');
  /*
   * A sung song with written lyrics, for the lyric timing workspace. The song
   * above has none in demo mode — a simple-mode song's lyrics come from the
   * music model, which the demo adapter does not write — so the workspace
   * never appeared on it, and CI said so before anyone could believe a pass.
   */
  // The list carries no lyrics, so each sung, finished song is read in full.
  const sungOf = async (items) => {
    for (const x of items.filter((t) => t.vocalMode !== 'instrumental' && t.state === 'deliverable').slice(0, 20)) {
      if ((await call('GET', `/v1/tracks/${x.trackId}`))?.lyrics) return x.trackId;
    }
    return undefined;
  };
  let sung = await sungOf((await call('GET', '/v1/tracks')).items ?? []);
  if (!sung) {
    await call(
      'POST',
      '/v1/generations',
      {
        mode: 'custom',
        prompt: '冬天的早晨',
        lyrics: '[verse]\n冬天的早晨\n和家人一起做早饭\n窗外的雪慢慢落下\n[chorus]\n热汤的香气飘满屋\n这就是我想要的家',
        durationSeconds: 60,
      },
      { 'idempotency-key': key() },
    );
    for (let i = 0; i < 60 && !sung; i++) {
      await page.waitForTimeout(1000);
      sung = await sungOf((await call('GET', '/v1/tracks')).items ?? []);
    }
  }
  if (!sung) throw new Error('fixtures: the song with written lyrics was not delivered in 60 s — is the worker running?');
  // A music gift invitation for the sung song (docs/GIFT_INVITATION_PLAN.md): the link is only ever shown at creation.
  const made = await call('POST', `/v1/tracks/${sung}/gifts`, {
    recipientName: '亲爱的你',
    senderName: '小林',
    message: '有些话说不出口，就写成一首歌送给你。\n谢谢你一直在。',
    theme: 'warm',
  });
  const giftInvite = made.url.split('/gift/')[1];
  await ctx.close();

  const actx = await browser.newContext({ storageState: states.admin });
  const apage = await actx.newPage();
  await apage.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  await apage.evaluate(async ([email, k]) => {
    const auth = { authorization: `Bearer ${localStorage.getItem('loopscene.token')}`, 'content-type': 'application/json' };
    const res = await fetch(`/v1/admin/users?email=${encodeURIComponent(email)}`, { headers: auth });
    const body = await res.text();
    const id = res.ok ? JSON.parse(body).items?.[0]?.userId : null;
    if (!id) throw new Error(`fixtures: the seeded creator was not found (${res.status} ${body.slice(0, 200)})`);
    await fetch(`/v1/admin/users/${id}/grant`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ units: 3, reason: 'UI acceptance fixture', idempotencyKey: k }),
    });
  }, [USERS.creator, `ui-check-grant-${new Date().toISOString().slice(0, 10)}`]);
  await actx.close();
  return { track, order, job, gift, sung, giftInvite };
}

mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch();
const states = { creator: await signIn(browser, 'creator'), admin: await signIn(browser, 'admin') };
const data = await fixtures(browser, states);

/*
 * Which switches this stack has on. A state that needs one that is off is
 * skipped and said so — never failed, never silently dropped.
 */
const runtime = await (await fetch(`${BASE}/v1/runtime`)).json();
const features = runtime.features ?? {};
const skipped = PAGES.filter((p) => p.needs && !features[p.needs]);
for (const p of skipped) console.log(`- ${p.name}: skipped, ${p.needs} is off in this stack`);
PAGES.splice(0, PAGES.length, ...PAGES.filter((p) => !p.needs || features[p.needs]));

/*
 * A guest with one delivered song (docs/GROWTH_SPEC.md, part three): opened
 * through the same door a visitor uses, so the session is a real guest's.
 */
if (features.guestTrialEnabled) {
  const gctx = await browser.newContext();
  const gpage = await gctx.newPage();
  await gpage.goto(`${BASE}/`, { waitUntil: 'networkidle' });
  data.guestTrack = await gpage.evaluate(async () => {
    const json = (r) => r.json();
    const started = await fetch('/v1/trial/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: crypto.randomUUID(), ageConfirmed: true, termsAccepted: true }),
    }).then(json);
    if (!started.token) throw new Error(`fixtures: no trial (${JSON.stringify(started).slice(0, 200)})`);
    localStorage.setItem('loopscene.token', started.token);
    localStorage.setItem('yuha.guest', started.token);
    const auth = { authorization: `Bearer ${started.token}`, 'content-type': 'application/json' };
    const made = await fetch('/v1/generations', {
      method: 'POST',
      headers: { ...auth, 'idempotency-key': `ui-guest-${crypto.randomUUID()}` },
      body: JSON.stringify({ mode: 'simple', prompt: '雨上がりの坂道、二人で歩いた帰り道', instrumental: false, durationSeconds: 60 }),
    }).then(json);
    for (let i = 0; i < 60; i++) {
      const job = await fetch(`/v1/jobs/${made.jobId}`, { headers: auth }).then(json);
      if (job.trackId) return job.trackId;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error('fixtures: the trial song was not delivered in 60 s — is the worker running?');
  });
  states.guest = await gctx.storageState();
  await gctx.close();
}

for (const p of PAGES) {
  p.path = p.path
    .replace(':track', data.track)
    .replace(':order', data.order)
    .replace(':job', data.job)
    .replace(':gift', data.gift)
    .replace(':guestTrack', data.guestTrack ?? '')
    .replace(':sungTrack', data.sung)
    .replace(':giftInvite', data.giftInvite);
}
let failures = 0;
let warnings = 0;
let checked = 0;

/*
 * UI_AXE=1: axe-core's WCAG 2.1 A/AA rules on every page in the state the
 * layout audit left it, at one phone and one desktop width in each language.
 * What a screen reader is told — names, roles, labels, contrast, landmarks —
 * is decidable from the DOM; how it sounds on VoiceOver and TalkBack is not,
 * and remains a test on real devices (OPEN_ITEMS UI-13/14). Serious and
 * critical findings fail the run; moderate and minor are listed.
 */
const AXE = process.env.UI_AXE ? readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8') : null;
const AXE_WIDTHS = new Set(['phone-393', 'desktop-1280']);
const axeFindings = new Map(); // rule|page → { rule, impact, help, pages, targets }

/*
 * Lanes, not one browser context per page view. The first version opened a
 * fresh context for each of 216 views, and against the Vite dev server each
 * one re-fetched the unbundled module graph: 7 minutes here, past the 25-minute
 * job limit on a two-core CI runner. A lane is one context per (identity,
 * width, language) that visits its pages in turn — the module graph stays in
 * the HTTP cache, and every `goto` is still a full load — and a few lanes run
 * at once.
 */
const CONCURRENCY = Number(process.env.UI_CONCURRENCY ?? 3);
const lanes = [];
for (const vp of VIEWPORTS) {
  // Phone layouts cover all languages; individual features may require the
  // same full matrix at larger widths (the scene-MV brief does).
  for (const lang of LANGS) {
    for (const as of [null, 'creator', 'admin', 'guest']) {
      const pages = PAGES.filter((p) => p.as === as && (vp.width < 600 || lang === 'zh' || p.allLanguages) && (!only || p.name.includes(only)));
      if (pages.length) lanes.push({ vp, lang, as, pages, lines: [] });
    }
  }
}

async function runLane(lane) {
  const { vp, lang, as } = lane;
  const ctx = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    isMobile: vp.mobile,
    hasTouch: vp.mobile,
    deviceScaleFactor: 1,
    ...(as ? { storageState: states[as] } : {}),
  });
  await ctx.addInitScript((l) => {
    try {
      localStorage.setItem('yuha.lang', l);
    } catch {
      /* storage refused: the page's default language is still a layout */
    }
  }, lang);
  const page = await ctx.newPage();
  for (const pageDef of lane.pages) {
    await page.goto(`${BASE}${pageDef.path}`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(400); // web fonts and the first paint of charts
    const results = [];
    // The page as it lands, then — for pages with a second state, like a
    // customer opened from the list — that state too, at both ends.
    if (pageDef.prepare) {
      results.push(await page.evaluate(audit, { phone: vp.width < 600, phase: 'top' }));
      await pageDef.prepare(page);
      await page.waitForTimeout(300);
    }
    for (const phase of ['top', 'bottom']) {
      await page.evaluate((p) => window.scrollTo(0, p === 'top' ? 0 : document.documentElement.scrollHeight), phase);
      await page.waitForTimeout(150);
      // Content that arrives after the first scroll (a list fetched on mount)
      // moves the page under a fixed bar: what sits there at that instant is
      // in transit, not hidden. Settle at the real end before judging it.
      if (phase === 'bottom') {
        for (let i = 0; i < 10; i++) {
          const atEnd = await page.evaluate(() => {
            const max = document.documentElement.scrollHeight - innerHeight;
            if (scrollY >= max - 1) return true;
            window.scrollTo(0, document.documentElement.scrollHeight);
            return false;
          });
          if (atEnd) break;
          await page.waitForTimeout(150);
        }
      }
      results.push(await page.evaluate(audit, { phone: vp.width < 600, phase }));
    }
    const problems = [];
    const seen = new Set();
    for (const p of results.flatMap((r) => r.problems)) {
      if (!seen.has(p.rule + p.what)) seen.add(p.rule + p.what) && problems.push(p);
    }
    if (AXE && AXE_WIDTHS.has(vp.name)) {
      await page.addScriptTag({ content: AXE });
      const violations = await page.evaluate(async () => {
        const r = await window.axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
          resultTypes: ['violations'],
        });
        return r.violations.map((v) => ({
          rule: v.id, impact: v.impact, help: v.help,
          targets: v.nodes.slice(0, 3).map((n) => `${n.target.join(' ')}${n.failureSummary ? ` — ${n.failureSummary.split('\n').slice(1, 2).join('').trim()}` : ''}`),
        }));
      });
      for (const v of violations) {
        const key = `${v.rule}|${pageDef.name}`;
        const f = axeFindings.get(key) ?? { ...v, page: pageDef.name, where: new Set() };
        f.where.add(`${vp.name}/${lang}`);
        axeFindings.set(key, f);
      }
    }
    const warns = results[0].warnings;
    checked++;
    warnings += warns.length;
    const where = `${pageDef.name} @ ${vp.name} [${lang}]`;
    if (problems.length) {
      failures += problems.length;
      const shot = join(SHOTS, `${pageDef.name}-${vp.name}-${lang}.png`);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: shot, fullPage: true });
      lane.lines.push(`✗ ${where}  (${shot})`);
      for (const p of problems) lane.lines.push(`    ${p.rule.padEnd(8)} ${p.what} — ${p.detail}`);
      annotate(`UI ${where}`, problems.map((p) => `${p.rule} ${p.what} — ${p.detail}`).join('\n'));
    } else {
      lane.lines.push(`✓ ${where}`);
    }
    if (process.env.UI_WARN) for (const w of warns) lane.lines.push(`    warn ${w.rule} ${w.what} — ${w.detail}`);
  }
  await ctx.close();
  console.log(lane.lines.join('\n'));
}

const queue = [...lanes];
await Promise.all(
  Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length) await runLane(queue.shift());
  }),
);
await browser.close();

console.log(
  `\n${checked} page views checked; ${failures} problem${failures === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'} (UI_WARN=1 to list them).`,
);
if (AXE) {
  const all = [...axeFindings.values()].sort((a, b) => a.rule.localeCompare(b.rule) || a.page.localeCompare(b.page));
  const blocking = all.filter((f) => f.impact === 'serious' || f.impact === 'critical');
  console.log(`\naxe: ${all.length} finding${all.length === 1 ? '' : 's'} (${blocking.length} serious or critical)`);
  for (const f of all) {
    console.log(`${blocking.includes(f) ? '✗' : '·'} ${f.impact.padEnd(8)} ${f.rule} @ ${f.page} [${[...f.where].join(', ')}] — ${f.help}`);
    for (const t of f.targets) console.log(`      ${t}`);
  }
  if (blocking.length) {
    annotate('axe', blocking.map((f) => `${f.rule} @ ${f.page}`).join('\n'));
    failures += blocking.length;
  }
}
if (checked === 0) {
  console.error('✗ nothing was checked — a filter that matches no page passes vacuously');
  process.exit(1);
}
process.exit(failures ? 1 : 0);
