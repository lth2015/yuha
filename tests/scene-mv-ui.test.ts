// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SceneMv } from '../apps/web/src/components/SceneMv.js';
import { I18nProvider, loadAllLangs } from '../apps/web/src/lib/i18n.js';
import { PhotoVideo } from '../apps/web/src/components/PhotoVideo.js';
import { SessionProvider } from '../apps/web/src/lib/session.js';
import { Blob as NetworkBlob } from 'node:buffer';

const job = {
  id: 'mv-1', trackId: 'song-1', status: 'generating', style: 'neon_rain',
  clipStart: 45, clipEnd: 75, shots: [{ idx: 0, status: 'succeeded' }, { idx: 1, status: 'submitted' },
    { idx: 2, status: 'pending' }, { idx: 3, status: 'pending' }],
  drawn: 1, total: 4, othersInProgress: 2, priceUnits: 1, failure: null, expiresAt: null, createdAt: '2026-11-26T00:00:00Z',
};
let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  await loadAllLangs();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  localStorage.clear();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView'); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });
async function mount(extra = {}) {
  await act(async () => root.render(createElement(I18nProvider, { initialLang: 'en' },
    createElement(SceneMv, { trackId: 'song-1', title: 'A synthetic song', duration: 120, timings: null, ...extra }))));
}
async function click(text: string) {
  const button = [...host.querySelectorAll('button')].find((b) => b.textContent === text);
  expect(button, `button: ${text}`).toBeTruthy();
  await act(async () => button!.click());
}

it('recovers a server-side task when the owner returns, without creating another one', async () => {
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    requests.push(`${init.method} ${path}`);
    return Response.json({ items: [job] });
  });
  await mount();
  expect(host.textContent).toContain('1 / 4');
  expect(host.textContent).not.toContain('Others are making videos too');
  expect(host.querySelector('progress')).toBeNull();
  expect(requests).toEqual(['GET /v1/tracks/song-1/scene-mvs']);
  expect(host.querySelector('textarea')).toBeNull();
});

it('pauses progress polling while the page is hidden and refreshes when it returns', async () => {
  vi.useFakeTimers();
  let hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  let reads = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path.includes('/tracks/')) return Response.json({ items: [job] });
    reads++;
    return Response.json({ ...job, drawn: 2 });
  });
  await mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
  expect(host.textContent).toContain('2 / 4 scenes drawn');
  hidden = true;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(36_000); });
  expect(reads).toBe(1);
  hidden = false;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(reads).toBe(2);
});

it('reconciles a lost start response without replaying the write', async () => {
  const draft = { ...job, status: 'draft', shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] };
  let starts = 0;
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/start')) { starts++; throw new TypeError('connection lost after acceptance'); }
    if (path.includes('/tracks/')) return Response.json({ items: [draft] });
    return Response.json(init.method === 'PATCH' ? draft : { ...job, status: 'queued' });
  });
  await mount();
  await click('Confirm and generate');
  expect(starts).toBe(1);
  expect(host.textContent).toContain('Queued, waiting to begin');
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it('blocks another start while both its response and reconciliation read are unavailable, then recovers by reading', async () => {
  const draft = { ...job, status: 'draft', shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] };
  let starts = 0;
  let readable = false;
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/start')) { starts++; throw new TypeError('lost response'); }
    if (init.method === 'PATCH') return Response.json(draft);
    if (path.includes('/tracks/')) return Response.json({ items: [draft] });
    if (!readable) return Response.json({ error: { code: 'INTERNAL_ERROR' } }, { status: 500 });
    return Response.json({ ...job, status: 'queued' });
  });
  await mount();
  await click('Confirm and generate');
  expect(host.textContent).toContain('Checking whether generation started.');
  expect([...host.querySelectorAll('button')].find(b => b.textContent === 'Confirm and generate')?.disabled).toBe(true);
  readable = true;
  await click('Refresh progress');
  expect(host.textContent).toContain('Queued, waiting to begin');
  expect(host.textContent).not.toContain('Checking whether generation started.');
  expect(starts).toBe(1);
});

it('keeps an uncertain start locked even if a read still sees a draft, and lets the owner stop that attempt', async () => {
  const draft = { ...job, status: 'draft', shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] };
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (init.method !== 'GET') writes.push(`${init.method} ${path}`);
    if (path.endsWith('/start')) throw new TypeError('acceptance unknown');
    if (path.endsWith('/cancel')) return Response.json({ ...draft, status: 'cancelled' });
    return Response.json(path.includes('/tracks/') ? { items: [draft] } : draft);
  });
  await mount();
  await click('Confirm and generate');
  await click('Refresh progress');
  expect(host.textContent).toContain('Checking whether generation started.');
  expect([...host.querySelectorAll('button')].find(b => b.textContent === 'Confirm and generate')?.disabled).toBe(true);
  await click('Stop this attempt');
  expect(host.textContent).toContain('Generation cancelled.');
  expect(writes).toEqual(['PATCH /v1/scene-mvs/mv-1', 'POST /v1/scene-mvs/mv-1/start', 'POST /v1/scene-mvs/mv-1/cancel']);
});

it('keeps a draft locked while cancellation is uncertain even when a refresh still returns draft', async () => {
  const draft = { ...job, status: 'draft', shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] };
  let cancelled = false;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path.endsWith('/start') || path.endsWith('/cancel')) throw new TypeError('lost write response');
    return Response.json(path.includes('/tracks/') ? { items: [draft] } : cancelled ? { ...draft, status: 'cancelled' } : draft);
  });
  await mount();
  await click('Confirm and generate');
  await click('Stop this attempt');
  expect([...host.querySelectorAll('button')].find(b => b.textContent === 'Confirm and generate')?.disabled).toBe(true);
  await click('Refresh progress');
  expect(host.textContent).toContain('Confirming cancellation…');
  expect([...host.querySelectorAll('button')].find(b => b.textContent === 'Confirm and generate')?.disabled).toBe(true);
  cancelled = true;
  await click('Refresh progress');
  expect(host.textContent).toContain('Generation cancelled.');
});

it('reads the actual task when cancellation conflicts with a start whose response was lost', async () => {
  const draft = { ...job, status: 'draft', shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] };
  let finished = false;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path.endsWith('/start')) throw new TypeError('start response lost');
    if (path.endsWith('/cancel')) { finished = true; return Response.json({ error: { code: 'CONFLICT' } }, { status: 409 }); }
    return Response.json(path.includes('/tracks/') ? { items: [draft] } : finished ? { ...job, status: 'ready', credit: 'spent' } : draft);
  });
  await mount();
  await click('Confirm and generate');
  await click('Stop this attempt');
  expect(host.textContent).toContain('Your AI scene MV is ready');
  expect(host.textContent).not.toContain('Confirm and generate');
});

it('shows cancellation as pending until the server confirms it, including after a lost response', async () => {
  let finishCancel!: () => void;
  let cancelled = false;
  let cancels = 0;
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/cancel')) {
      cancels++;
      await new Promise<void>(resolve => { finishCancel = resolve; });
      throw new TypeError('lost cancel response');
    }
    return Response.json(path.includes('/tracks/') ? { items: [job] }
      : cancelled ? { ...job, status: 'cancelled', credit: 'returned' } : job);
  });
  await mount();
  await act(async () => { host.querySelector<HTMLButtonElement>('.scene-mv__progress .btn')!.click(); });
  expect(host.textContent).toContain('Confirming cancellation…');
  expect(host.textContent).not.toContain('Generation cancelled.');
  await act(async () => finishCancel());
  expect(host.textContent).toContain('Confirming cancellation…');
  expect(host.textContent).not.toContain('Generation cancelled.');
  cancelled = true;
  await click('Refresh progress');
  expect(host.textContent).toContain('Generation cancelled. No song credits were spent.');
  expect(host.textContent).not.toContain('Confirming cancellation…');
  expect(cancels).toBe(1);
});

it('does not offer an expired video for download', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [{ ...job, status: 'ready', expiresAt: '2000-01-01T00:00:00Z' }] }));
  await mount();
  expect(host.textContent).toContain('This video has expired');
  expect(host.textContent).not.toContain('Load preview and download');
});

it('never renders raw provider failure text and keeps the no-charge recovery action', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [{ ...job, status: 'failed', failure: 'private upstream exception' }] }));
  await mount();
  expect(host.textContent).not.toContain('private upstream exception');
  expect(host.textContent).toContain('No song credits were spent');
  await click('Make another video');
  expect(host.querySelector('form')).toBeTruthy();
});

it('lets the owner audition the selected start through the existing song player', async () => {
  const onListen = vi.fn();
  vi.stubGlobal('fetch', async () => Response.json({ items: [] }));
  await mount({ onListen });
  await click('Listen to this part');
  expect(onListen).toHaveBeenCalledWith(46.5, 61.5); // shared 45%-of-song recommendation, bounded to 15 seconds
});

it('uses the saved shared excerpt, nudges it, and auditions exactly the seconds sent for AI video', async () => {
  localStorage.setItem('yuha.excerpt.song-1', '20');
  const heard: number[][] = [];
  const writes: unknown[] = [];
  vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ items: [] });
    writes.push(JSON.parse(init.body as string));
    return Response.json({ ...job, status: 'draft', priceUnits: 1, seconds: 15,
      shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }, { idx: 1, status: 'pending', prompt: 'Waves at dusk' }] });
  });
  await mount({ onListen: (start: number, end: number) => heard.push([start, end]) });
  await click('5 s later');
  await click('Listen to this part');
  expect(heard).toEqual([[25, 40]]);
  expect(host.querySelector('input[type="range"]')).toBeNull();
  await click('Review the storyboard');
  expect(writes).toEqual([{ start: 25, seconds: 15, style: 'neon_rain', description: '', endCard: true }]);
  expect(localStorage.getItem('yuha.excerpt.song-1')).toBe('25');
});

it('keeps an AI-selected excerpt when switching to the cover video and folds photo upload away', async () => {
  const made: unknown[] = [];
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:cover'), revokeObjectURL: vi.fn() }));
  vi.stubGlobal('fetch', async (path: string) => Response.json(path === '/v1/runtime' ? { features: {} } : { items: [] }));
  await act(async () => root.render(createElement(I18nProvider, { initialLang: 'en' }, createElement(SessionProvider, null,
    createElement(PhotoVideo, {
      song: { trackId: 'song-1', title: 'A synthetic song', durationSeconds: 120, coverSeed: 1, styles: [], dedication: null },
      labels: { site: 'YUHA' }, lyrics: null, lyricTimings: null, photosEnabled: true,
      makeCoverVideo: async (excerpt) => { made.push(excerpt); return new File([], 'cover.mp4', { type: 'video/mp4' }); },
      sceneMv: (visible: boolean, shared?: { excerpt: import('../apps/web/src/lib/excerpt.js').Excerpt; onChange: (value: import('../apps/web/src/lib/excerpt.js').Excerpt) => void }) =>
        createElement(SceneMv, { trackId: 'song-1', title: 'A synthetic song', duration: 120, timings: null, visible,
          excerpt: shared?.excerpt, onExcerptChange: shared?.onChange }),
    })))));
  await click('Make a video');
  const details = host.querySelector<HTMLDetailsElement>('.scene-mv-entry')!;
  await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')); });
  const visiblePickers = [...host.querySelectorAll('.photo-video__excerpt')].filter(el => !el.closest('[hidden]'));
  expect(visiblePickers).toHaveLength(1);
  expect(host.querySelector('input[type="file"]')?.closest('details')?.open).toBe(false);
  await click('5 s later');
  await act(async () => { details.open = false; details.dispatchEvent(new Event('toggle')); });
  await click('Make the video');
  expect(made).toEqual([{ start: 51.5, duration: 60, why: 'chosen' }]);
});

it('does not let a delayed list refresh overwrite a successful cancellation', async () => {
  let lists = 0;
  let finishRefresh!: (r: Response) => void;
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (init.method === 'POST') return Response.json({ ...job, status: 'cancelled' });
    if (path.includes('/tracks/')) {
      if (++lists === 2) return new Promise<Response>((resolve) => { finishRefresh = resolve; });
      return Response.json({ items: [job] });
    }
    return Response.json(job);
  });
  await mount();
  await click('Refresh progress');
  await click('Cancel generation');
  await act(async () => { finishRefresh(Response.json({ items: [job] })); });
  expect(host.textContent).toContain('Generation cancelled. No song credits were spent.');
  expect(host.textContent).not.toContain('Drawing scene');
});

it('keeps unsubmitted storyboard edits across both video folds without reopening the inner fold', async () => {
  const draft = { ...job, status: 'draft', shots: [{ idx: 0, status: 'pending', prompt: 'An original coastline' }] };
  vi.stubGlobal('fetch', async (path: string) => Response.json(path === '/v1/runtime' ? { features: {} } : { items: [draft] }));
  await act(async () => root.render(createElement(I18nProvider, { initialLang: 'en' }, createElement(SessionProvider, null,
    createElement(PhotoVideo, {
      song: { trackId: 'song-1', title: 'A synthetic song', durationSeconds: 120, coverSeed: 1, styles: [], dedication: null },
      labels: { site: 'YUHA' }, lyrics: null, lyricTimings: null, photosEnabled: false,
      makeCoverVideo: async () => new File([], 'unused.mp4'),
      sceneMv: (visible: boolean) => createElement(SceneMv, { trackId: 'song-1', title: 'A synthetic song', duration: 120, timings: null, visible }),
    })))));
  await act(async () => host.querySelector<HTMLButtonElement>('.photo-video__open')!.click());
  const details = host.querySelector<HTMLDetailsElement>('.scene-mv-entry')!;
  // Where it is offered, the AI scene MV leads and is already open: no photo needed to make a video.
  expect(details.open).toBe(true);
  expect(host.querySelector('.scene-mv')).toBeTruthy();
  expect(host.textContent).toContain('From the cover');
  await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')); });
  const textarea = host.querySelector<HTMLTextAreaElement>('.scene-mv textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'My edited coastline');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { details.open = false; details.dispatchEvent(new Event('toggle')); });
  await act(async () => host.querySelector<HTMLButtonElement>('.photo-video__head button')!.click());
  await act(async () => host.querySelector<HTMLButtonElement>('.photo-video__open')!.click());
  expect(host.querySelector<HTMLDetailsElement>('.scene-mv-entry')!.open).toBe(false);
  await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')); });
  expect(host.querySelector<HTMLTextAreaElement>('.scene-mv textarea')!.value).toBe('My edited coastline');
});

it('lets the owner choose local video without losing its duration when switching to AI scenes', async () => {
  const makeCoverVideo = vi.fn(async () => new File([], 'unused.mp4'));
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (path: string) => Response.json(path === '/v1/runtime' ? { features: {} } : { items: [] }));
  await act(async () => root.render(createElement(I18nProvider, { initialLang: 'en' }, createElement(SessionProvider, null,
    createElement(PhotoVideo, {
      song: { trackId: 'song-1', title: 'A synthetic song', durationSeconds: 120, coverSeed: 1, styles: [], dedication: null },
      labels: { site: 'YUHA' }, lyrics: null, lyricTimings: null, photosEnabled: false, makeCoverVideo,
      sceneMv: () => createElement('p', null, 'AI scene settings'),
    })))));
  await act(async () => host.querySelector<HTMLButtonElement>('.photo-video__open')!.click());
  const local = host.querySelector<HTMLDetailsElement>('.photo-video__local');
  expect(local, 'choose a video method before showing its form').not.toBeNull();
  expect(local!.open).toBe(false);
  expect(host.querySelector<HTMLDivElement>('.photo-video__local-body')!.hidden).toBe(true);
  await act(async () => { local!.open = true; local!.dispatchEvent(new Event('toggle')); });
  await click('30 s · for sharing');
  await act(async () => { local!.open = false; local!.dispatchEvent(new Event('toggle')); });
  const scenes = host.querySelector<HTMLDetailsElement>('.scene-mv-entry')!;
  await act(async () => { scenes.open = true; scenes.dispatchEvent(new Event('toggle')); });
  expect(host.textContent).toContain('AI scene settings');
  await act(async () => { local!.open = true; local!.dispatchEvent(new Event('toggle')); });
  expect([...host.querySelectorAll<HTMLButtonElement>('.photo-video__length button')].find((b) => b.textContent === '30 s · for sharing')?.getAttribute('aria-pressed')).toBe('true');
  expect(makeCoverVideo).not.toHaveBeenCalled();
});

it('shows a two-shot draft for 15 seconds, with its price, before it queues any video work', async () => {
  const writes: { path: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ items: [] });
    writes.push({ path, body: JSON.parse(init.body as string) });
    return Response.json({ ...job, status: 'draft', drawn: 0, seconds: 15, priceUnits: 1, credit: 'none',
      shots: [0, 1].map((idx) => ({ idx, status: 'pending', prompt: `An original seaside scene ${idx + 1}` })) });
  });
  await mount();
  await click('Review the storyboard');
  expect(writes).toEqual([{ path: '/v1/tracks/song-1/scene-mvs',
    body: { start: 46.5, seconds: 15, style: 'neon_rain', description: '', endCard: true } }]);
  expect(host.querySelectorAll('textarea')).toHaveLength(2);
  expect(host.textContent).toContain('1 song credit, charged when the video is ready');
  expect(host.textContent).toContain('Confirm and generate');
});

it('does not call an unavailable price a free staff test or permit confirmation', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [{ ...job, status: 'draft', priceUnits: undefined,
    shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] }] }));
  await mount();
  expect(host.textContent).not.toContain('Staff test · no credit used');
  expect([...host.querySelectorAll('button')].find(b => b.textContent === 'Confirm and generate')?.disabled).toBe(true);
});

it('keeps storyboard edits when refreshing an unavailable price', async () => {
  let quoted = false;
  const draft = () => ({ ...job, status: 'draft', priceUnits: quoted ? 1 : undefined,
    shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] });
  vi.stubGlobal('fetch', async (path: string) => Response.json(path.includes('/tracks/') ? { items: [draft()] } : draft()));
  await mount();
  const field = host.querySelector<HTMLTextAreaElement>('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'My edited coastline');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  quoted = true;
  await click('Refresh progress');
  expect(host.querySelector('textarea')?.value).toBe('My edited coastline');
  expect(host.textContent).toContain('1 song credit, charged when the video is ready');
});

it('preserves the storyboard and offers a purchase return to this song when credits are insufficient', async () => {
  const draft = { ...job, status: 'draft', shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] };
  let starts = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path.endsWith('/start')) { starts++; return Response.json({ error: { code: 'INSUFFICIENT_CREDITS' } }, { status: 402 }); }
    return Response.json(path.includes('/tracks/') ? { items: [draft] } : draft);
  });
  await mount();
  await click('Confirm and generate');
  expect(starts).toBe(1);
  expect(host.querySelector('textarea')?.value).toBe('A quiet sea');
  const purchase = host.querySelector<HTMLAnchorElement>('a[href^="/pricing?"]');
  expect(purchase?.textContent).toBe('Get song credits');
  expect(new URL(purchase!.href).searchParams.get('from')).toBe('/song/song-1?video=1');
});

it('asks to plan again, and starts nothing more, when a draft was saved under an earlier plan (Codex, PR #206)', async () => {
  const draft = { ...job, status: 'draft', shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] };
  let starts = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path.endsWith('/start')) { starts++; return Response.json({ error: { code: 'CONFLICT', details: { reason: 'plan_changed' } } }, { status: 409 }); }
    return Response.json(path.includes('/tracks/') ? { items: [draft] } : draft);
  });
  await mount();
  await click('Confirm and generate');
  expect(starts).toBe(1);
  expect(host.textContent).toContain('The video rules have changed');
  expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Plan again')).toBe(true);
});

it.each([
  ['budget', 'AI video generation is paused because the service budget is unavailable.'],
  ['user_daily_limit', 'You have reached today’s AI video limit.'],
  ['site_daily_limit', 'Today’s AI video capacity has been reached.'],
])('explains %s without suggesting a purchase or retrying generation automatically', async (reason, message) => {
  const draft = { ...job, status: 'draft', shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] };
  let starts = 0;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path.endsWith('/start')) { starts++; return Response.json({ error: { code: 'RATE_LIMITED', details: { reason } } }, { status: 429 }); }
    return Response.json(path.includes('/tracks/') ? { items: [draft] } : draft);
  });
  await mount();
  await click('Confirm and generate');
  expect(host.textContent).toContain(message);
  expect(host.textContent).toContain('Your storyboard is kept. No credit was reserved for this attempt. Try again later.');
  expect(host.querySelector('a[href^="/pricing?"]')).toBeNull();
  expect(starts).toBe(1);
});

it('offers 8 seconds as one scene, and only the lengths that fit the song', async () => {
  const writes: unknown[] = [];
  vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ items: [] });
    writes.push(JSON.parse(init.body as string));
    return Response.json({ ...job, status: 'draft', drawn: 0, seconds: 8, priceUnits: 0, shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] });
  });
  await mount({ duration: 12 });
  expect(host.textContent).not.toContain('15 seconds · two scenes');
  await click('8 seconds · one scene');
  // The closing card is on unless the owner turns it off.
  const endCard = [...host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find((i) => i.closest('label')?.textContent?.includes('Add the YUHA mark'))!;
  expect(endCard.checked).toBe(true);
  await act(async () => endCard.click());
  await click('Review the storyboard');
  expect(writes).toEqual([{ start: 1.4, seconds: 8, style: 'neon_rain', description: '', endCard: false }]);
  expect(host.textContent).toContain('Staff test · no credit used');
});

it('offers a song of 8 to 15 seconds whole, as two scenes over all of it', async () => {
  const writes: unknown[] = [];
  vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ items: [] });
    writes.push(JSON.parse(init.body as string));
    return Response.json({ ...job, status: 'draft', drawn: 0, seconds: 15, clipStart: 0, clipEnd: 12, priceUnits: 0,
      shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }, { idx: 1, status: 'pending', prompt: 'A quiet shore' }] });
  });
  await mount({ duration: 12 });
  // The whole song is the first choice: it is the longest video the song allows.
  expect(host.querySelector('.scene-mv__time')?.textContent).toBe('0:00 — 0:1212 seconds');
  await click('8 seconds · one scene');
  expect(host.querySelector('.scene-mv__time')?.textContent).toBe('0:01.4 — 0:09.48 seconds');
  await click('Whole song · two scenes');
  expect(host.querySelector('.scene-mv__time')?.textContent).toBe('0:00 — 0:1212 seconds');
  await click('Review the storyboard');
  expect(writes).toEqual([{ start: 0, seconds: 15, style: 'neon_rain', description: '', endCard: true }]);
});

it('does not offer the whole song when it is shorter than one scene', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [] }));
  await mount({ duration: 7.8 });
  expect(host.textContent).not.toContain('Whole song');
  expect(host.textContent).toContain('8 seconds · one scene');
});

it('saves the reviewed storyboard before starting and shows the server queue state', async () => {
  const writes: string[] = [];
  const draft = { ...job, status: 'draft', drawn: 0, shots: [0, 1, 2, 3].map((idx) => ({ idx, status: 'pending', prompt: `Scene ${idx}` })) };
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ items: [draft] });
    writes.push(`${init.method} ${path}`);
    return Response.json(init.method === 'PATCH' ? draft : { ...draft, status: 'queued' });
  });
  await mount();
  await click('Confirm and generate');
  expect(writes).toEqual(['PATCH /v1/scene-mvs/mv-1', 'POST /v1/scene-mvs/mv-1/start']);
  expect(host.textContent).toContain('Queued, waiting to begin');
  expect(host.textContent).toContain('It keeps going in the background');
});

it('asks the account UI to refresh its balance after a reservation and its return', async () => {
  const draft = { ...job, status: 'draft', credit: 'none', shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] };
  let refreshes = 0;
  vi.stubGlobal('fetch', async (path: string) => Response.json(path.includes('/tracks/') ? { items: [draft] }
    : path.endsWith('/start') ? { ...job, status: 'queued', credit: 'held' }
    : path.endsWith('/cancel') ? { ...job, status: 'cancelled', credit: 'returned' } : draft));
  await mount({ onCreditChange: () => { refreshes++; } });
  expect(refreshes).toBe(0);
  await click('Confirm and generate');
  expect(refreshes).toBe(1);
  await click('Cancel generation');
  expect(refreshes).toBe(2);
});

it('cancels an active task using its real server state, with an honest in-flight scene warning', async () => {
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ items: [job] });
    writes.push(`${init.method} ${path}`);
    return Response.json({ ...job, status: 'cancelled' });
  });
  await mount();
  expect(host.textContent).toContain('Cancelling uses no credit');
  await click('Cancel generation');
  expect(writes).toEqual(['POST /v1/scene-mvs/mv-1/cancel']);
  expect(host.textContent).toContain('Generation cancelled. No song credits were spent.');
});

it('handles another active MV as a recoverable conflict and links to its actual song', async () => {
  const draft = { ...job, status: 'draft', shots: [{ idx: 0, status: 'pending', prompt: 'A quiet sea' }] };
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/start')) return Response.json({ error: { code: 'CONFLICT', message: 'busy', details: { reason: 'busy', activeId: 'other-mv' } } }, { status: 409 });
    if (path.endsWith('/other-mv')) return Response.json({ ...job, id: 'other-mv', trackId: 'other-song' });
    return Response.json(init.method === 'GET' ? { items: [draft] } : draft);
  });
  await mount();
  await click('Confirm and generate');
  expect(host.textContent).toContain('Another MV is being made');
  await click('View the active MV');
  expect(host.querySelector<HTMLAnchorElement>('a')?.getAttribute('href')).toBe('/song/other-song?video=1');
});

it.each(['video/mp4', 'audio/mpeg'])('loads a signed MP4 file even when storage labels it %s, without forwarding the account token', async (type) => {
  const binaryRequests: RequestInit[] = [];
  // jsdom's legacy Blob lacks text(); network responses use the modern Web Blob API.
  vi.stubGlobal('Blob', NetworkBlob);
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:scene-mv'), revokeObjectURL: vi.fn() }));
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path === 'https://files.example.test/signed.mp4') {
      binaryRequests.push(init);
      return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]), { headers: { 'content-type': type } });
    }
    if (path.endsWith('/download')) return Response.json({ url: 'https://files.example.test/signed.mp4', expiresAt: '2099-11-26T00:10:00Z' });
    return Response.json({ items: [{ ...job, status: 'ready', drawn: 4, expiresAt: '2099-12-03T00:00:00Z' }] });
  });
  await mount();
  expect(host.textContent).toContain('2099');
  await click('Load preview and download');
  expect(host.querySelector('video')?.getAttribute('src')).toBe('blob:scene-mv');
  expect(host.querySelector('a[download]')?.getAttribute('href')).toBe('blob:scene-mv');
  expect(binaryRequests[0]).toMatchObject({ credentials: 'omit' });
  expect(binaryRequests[0]?.headers).toBeUndefined();
});

it('refuses a proxy HTML page even if it is labelled as a successful video response', async () => {
  vi.stubGlobal('Blob', NetworkBlob);
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === 'https://files.example.test/bad') return new Response('<!doctype html><title>error</title>', { headers: { 'content-type': 'video/mp4' } });
    if (path.endsWith('/download')) return Response.json({ url: 'https://files.example.test/bad' });
    return Response.json({ items: [{ ...job, status: 'ready', expiresAt: '2099-12-03T00:00:00Z' }] });
  });
  await mount(); await click('Load preview and download');
  expect(host.querySelector('video')).toBeNull();
  expect(host.querySelector('a[download]')).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("The video didn't load");
});

it('pauses the scene preview when its video section is folded', async () => {
  vi.stubGlobal('Blob', NetworkBlob);
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:scene-mv'), revokeObjectURL: vi.fn() }));
  const paused = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === 'https://files.example.test/video') return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), { headers: { 'content-type': 'video/mp4' } });
    if (path.endsWith('/download')) return Response.json({ url: 'https://files.example.test/video' });
    return Response.json({ items: [{ ...job, status: 'ready', expiresAt: '2099-12-03T00:00:00Z' }] });
  });
  await mount(); await click('Load preview and download');
  expect(host.querySelector('video')).toBeTruthy();
  await mount({ visible: false });
  expect(paused).toHaveBeenCalled();
  expect(host.querySelector('a[download]')).toBeTruthy();
});

it('does not offer a video for an excerpt that changed while it was being made (Codex, PR #217)', async () => {
  let finish!: (f: File) => void;
  const asked: unknown[] = [];
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:old'), revokeObjectURL: vi.fn() }));
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (path: string) => Response.json(path === '/v1/runtime' ? { features: {} } : { items: [] }));
  await act(async () => root.render(createElement(I18nProvider, { initialLang: 'en' }, createElement(SessionProvider, null,
    createElement(PhotoVideo, {
      song: { trackId: 'song-1', title: 'A synthetic song', durationSeconds: 60, coverSeed: 1, styles: [], dedication: null },
      labels: { site: 'YUHA' }, lyrics: null, lyricTimings: null, photosEnabled: false,
      // The server has the encode; its answer is held until the excerpt has moved.
      makeCoverVideo: (excerpt) => { asked.push(excerpt); return new Promise<File>((resolve) => { finish = resolve; }); },
    })))));
  await act(async () => host.querySelector<HTMLButtonElement>('.photo-video__open')!.click());
  await click('30 s · for sharing');
  await click('Make the video');
  expect(asked).toHaveLength(1);
  // The owner picks the whole song while the 30-second video is still being made.
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>('.photo-video__length button')].at(-1)!.click());
  await act(async () => { finish(new File([new Uint8Array(4)], 'old.mp4', { type: 'video/mp4' })); });
  // The 30-second video is not offered under the whole-song choice.
  expect(host.querySelector('.photo-video__result')).toBeNull();
  expect(host.querySelector('video.photo-video__preview')).toBeNull();
});

it('describes each look by what it changes, with no scene picture to mistake for the video', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [] }));
  await mount();
  const looks = host.querySelector('.scene-mv__styles')!;
  // A drawn scene (a house, a bridge) read as what would be generated; the content comes from the song.
  expect(looks.querySelector('img')).toBeNull();
  expect(looks.textContent).toContain('Live-action look · neon light in night rain');
  expect(looks.textContent).toContain('Watercolor animation');
  expect(host.textContent).toContain("What's on screen comes from your song and description");
  expect(host.textContent).not.toContain('preview');
});
