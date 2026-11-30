/**
 * Pictures of a song, for posting it (docs/GIFT_AND_SHARE_SPEC.md).
 *
 * Drawn here rather than on the server because this is where the song's look
 * lives: the sleeve colours (lib/sleeve.ts), its score (lib/score.ts) and the
 * fonts the page already loaded for Chinese and Japanese. The server has none
 * of those, and a link preview in the wrong typeface with tofu for every
 * character is worse than none.
 *
 * Two shapes from the same parts: the 1200×630 card that X, Facebook and LINE
 * show under a link, and the 720×1280 frames a share video is cut from.
 */
import { seasonOfOccasion, type Dedication, type Season } from '@yuha/contracts';
import { scoreFromSeed } from './score';
import { sleeveColors } from './sleeve';
import { NO_LINE_START } from './line-break';

export interface ShareSong {
  title: string;
  coverSeed: number;
  styles: string[];
  dedication: Dedication | null;
}

/** Words the pictures need, already in the reader's language. */
export interface ShareLabels {
  /** "写给 小林" — present only for a song written for somebody. */
  to?: string;
  /** "生日快乐" — the occasion said as a line, when it has one. */
  occasion?: string;
  /** Under a song for nobody in particular: its styles, say. */
  detail?: string;
  site: string;
  /** The reader's language: Chinese text is set in a Chinese face first (see fontFamily). */
  lang?: 'zh' | 'ja' | 'en';
}

/**
 * A holiday song's pictures carry its season (docs/HOLIDAY_SPEC.md): a little
 * snow for Christmas; for New Year, a nengajo's thin vermilion frame and its
 * sun. Kept to the edges, so nothing that is read sits under it.
 */
async function drawHolidayTrim(
  ctx: CanvasRenderingContext2D,
  season: Season,
  shape: 'card' | 'video',
  box: { x: number; y: number; w: number; h: number },
): Promise<void> {
  /*
   * Codex's trims (apps/web/public/holiday, PR #90) are drawn for the whole
   * picture — 1200×630 or 720×1280 — and are transparent wherever this file
   * puts words. So they go over the full canvas at their own size: squeezed
   * into the card's right-hand panel, as the drawn trim below is, they would
   * be half as wide and out of place. The drawn trim stays as the fallback
   * when the image cannot be loaded.
   */
  const file = `/holiday/${shape === 'video' ? 'video-' : ''}${season === 'xmas' ? 'xmas' : 'newyear'}.png`;
  const art = await loadImage(file);
  if (art) {
    ctx.drawImage(art, 0, 0, ctx.canvas.width, ctx.canvas.height);
    return;
  }
  ctx.save();
  if (season === 'xmas') {
    for (let i = 0; i < 26; i += 1) {
      const x = box.x + ((i * 97) % box.w);
      const y = box.y + ((i * 53) % Math.round(box.h * 0.22));
      const r = 3 + (i % 4);
      ctx.fillStyle = i % 3 === 0 ? 'rgba(185, 201, 222, 0.9)' : 'rgba(255, 255, 255, 0.92)';
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
  } else {
    ctx.strokeStyle = '#c8372a';
    ctx.lineWidth = 3;
    ctx.strokeRect(box.x + 18, box.y + 18, box.w - 36, box.h - 36);
    ctx.fillStyle = '#d7402b';
    ctx.beginPath();
    ctx.arc(box.x + box.w - 78, box.y + 78, 30, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/* 蓝调时刻 (docs/design/BLUE_HOUR.md): the page's ink, grey and rose on the page's sky. */
const INK = '#1d2233';
const MUTED = '#545b6e';
/** Rose as a mark (rules, the short bar). */
const PETAL = '#d4838f';
/** Rose as text, on the light sky: the page's --link (6.3:1); the mark rose is too light to read. */
const ROSE_TEXT = '#8c3e52';

/** The card's ground: the page's sky, top to bottom (styles.css --sky-*). */
function paintSky(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const sky = ctx.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, '#d6deec');
  sky.addColorStop(0.34, '#ebebf0');
  sky.addColorStop(0.66, '#f3e6e2');
  sky.addColorStop(1, '#f1d8d2');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);
}

/*
 * The page's stack (Inter, then Noto Sans JP for Japanese) does not carry
 * simplified Chinese everywhere: a Japanese face draws 那年夏天 but not 谢, and on
 * a picture two faces would sit side by side in one line. For Chinese, the
 * platform's Chinese faces come first.
 */
const CHINESE_FACES = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Zen Hei"';

/** A card's title: in Chinese the serif the page sets its titles in (方案 C). */
function displayFamily(lang?: ShareLabels['lang']): string {
  return lang === 'zh' ? `"Noto Serif SC Variable", "Songti SC", "STSong", ${fontFamily(lang)}` : fontFamily(lang);
}

function fontFamily(lang?: ShareLabels['lang']): string {
  const page = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif';
  return lang === 'zh' ? `${CHINESE_FACES}, ${page}` : page;
}

/** The page's fonts, loaded at the weights the pictures use, before anything is measured. */
async function fontsReady(sample: string, lang?: ShareLabels['lang']): Promise<void> {
  const family = fontFamily(lang);
  try {
    await Promise.all([
      document.fonts.load(`700 48px ${family}`, sample),
      document.fonts.load(`400 24px ${family}`, sample),
      document.fonts.load(`700 48px ${displayFamily(lang)}`, sample),
    ]);
    await document.fonts.ready;
  } catch {
    /* draw with whatever is there */
  }
}

/** The sleeve: its lit field and its score in white, as the library shows it. */
function drawSleeve(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  song: Pick<ShareSong, 'coverSeed' | 'styles'>,
  head?: number,
): void {
  const { lit, body, edge, x: lx, y: ly } = sleeveColors(song.coverSeed, song.styles);
  const cx = x + (w * lx) / 100;
  const cy = y + (h * ly) / 100;
  const r = Math.hypot(w, h) * 1.05;
  const field = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
  field.addColorStop(0, lit);
  field.addColorStop(0.6, body);
  field.addColorStop(1, edge);
  ctx.fillStyle = field;
  ctx.fillRect(x, y, w, h);

  const { notes } = scoreFromSeed(song.coverSeed, 52);
  const bandTop = y + h * 0.24;
  const bandH = h * 0.52;
  const baseline = bandTop + bandH * 0.62;
  const span = bandH * 0.52;
  const mirror = (bandTop + bandH - baseline) * 0.82;
  const left = x + w * 0.08;
  const width = w * 0.84;
  const headX = head === undefined ? undefined : left + head * width;
  const scale = w / 420;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(255,255,255,0.14)';
  ctx.lineWidth = Math.max(1, scale);
  ctx.beginPath();
  ctx.moveTo(left, baseline);
  ctx.lineTo(left + width, baseline);
  ctx.stroke();
  for (const n of notes) {
    if (n.rest) continue;
    const nx = left + n.x * width;
    const near = headX === undefined ? 0 : Math.max(0, 1 - Math.abs(nx - headX) / (width * 0.14));
    const top = baseline - span * n.pitch * (1 + near * 0.4);
    const alpha = Math.min(1, 0.4 + n.weight * 0.3 + near * 0.35);
    ctx.lineWidth = (1.5 + n.weight * 1.6 + near * 1.8) * scale;
    ctx.strokeStyle = `rgba(255,255,255,${alpha})`;
    ctx.beginPath();
    ctx.moveTo(nx, baseline);
    ctx.lineTo(nx, top);
    ctx.stroke();
    ctx.strokeStyle = `rgba(255,255,255,${alpha * 0.3})`;
    ctx.beginPath();
    ctx.moveTo(nx, baseline);
    ctx.lineTo(nx, baseline + mirror * n.pitch);
    ctx.stroke();
  }
  if (headX !== undefined) {
    const reach = span * 1.1;
    const glow = ctx.createRadialGradient(headX, baseline, 0, headX, baseline, reach);
    glow.addColorStop(0, 'rgba(255,238,228,0.45)');
    glow.addColorStop(0.45, 'rgba(255,210,190,0.14)');
    glow.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = glow;
    ctx.fillRect(headX - reach, baseline - reach, reach * 2, reach * 2);
  }
  ctx.restore();
}

/**
 * Lines of `text` that fit `maxWidth`, at most `maxLines`, the last one cut
 * with an ellipsis. Breaks between words where there are spaces, and between
 * characters where there are none — Chinese and Japanese are written without.
 */

export function wrapText(ctx: Pick<CanvasRenderingContext2D, 'measureText'>, text: string, maxWidth: number, maxLines: number): string[] {
  const tokens = text.includes(' ') ? text.split(/(\s+)/) : [...text];
  const lines: string[] = [];
  let line = '';
  for (const tok of tokens) {
    const next = line + tok;
    if (ctx.measureText(next).width <= maxWidth || !line || NO_LINE_START.has(tok)) {
      line = next;
      continue;
    }
    lines.push(line.trimEnd());
    line = tok.trimStart();
    if (lines.length === maxLines) break;
  }
  if (lines.length < maxLines && line) lines.push(line.trimEnd());
  const used = lines.join('').replace(/\s+/g, '').length;
  if (used < text.replace(/\s+/g, '').length && lines.length) {
    let last = lines[lines.length - 1]!;
    while (last && ctx.measureText(`${last}…`).width > maxWidth) last = [...last].slice(0, -1).join('');
    lines[lines.length - 1] = `${last}…`;
  }
  return lines;
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('could not draw'))), type, quality),
  );
}

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;

/** The link-preview card: sleeve on the left, who and what on the right. */
async function drawShareCard(song: ShareSong, labels: ShareLabels): Promise<HTMLCanvasElement> {
  await fontsReady(`${song.title}${labels.to ?? ''}${labels.occasion ?? ''}${song.dedication?.note ?? ''}`, labels.lang);
  const canvas = document.createElement('canvas');
  canvas.width = CARD_WIDTH;
  canvas.height = CARD_HEIGHT;
  const ctx = canvas.getContext('2d')!;
  const family = fontFamily(labels.lang);

  paintSky(ctx, CARD_WIDTH, CARD_HEIGHT);
  drawSleeve(ctx, 0, 0, CARD_HEIGHT, CARD_HEIGHT, song);
  const season = seasonOfOccasion(song.dedication?.occasion);
  if (season) await drawHolidayTrim(ctx, season, 'card', { x: CARD_HEIGHT, y: 0, w: CARD_WIDTH - CARD_HEIGHT, h: CARD_HEIGHT });

  const left = CARD_HEIGHT + 64;
  const width = CARD_WIDTH - left - 64;
  const logo = await loadImage('/brand/yuha-logo.svg');
  if (logo) ctx.drawImage(logo, left, 60, 115, 35);

  ctx.textBaseline = 'alphabetic';
  let y = 190;
  if (labels.to) {
    ctx.fillStyle = ROSE_TEXT;
    ctx.font = `500 30px ${family}`;
    ctx.fillText(labels.to, left, y);
    y += 74;
    if (labels.occasion) {
      ctx.fillStyle = INK;
      ctx.font = `700 58px ${displayFamily(labels.lang)}`;
      for (const l of wrapText(ctx, labels.occasion, width, 2)) {
        ctx.fillText(l, left, y);
        y += 70;
      }
    }
    ctx.fillStyle = INK;
    ctx.font = `500 34px ${family}`;
    for (const l of wrapText(ctx, `《${song.title}》`, width, 2)) {
      ctx.fillText(l, left, y);
      y += 46;
    }
    if (song.dedication?.note) {
      y += 10;
      ctx.fillStyle = MUTED;
      ctx.font = `400 26px ${family}`;
      for (const l of wrapText(ctx, song.dedication.note, width, 3)) {
        if (y > CARD_HEIGHT - 110) break;
        ctx.fillText(l, left, y);
        y += 38;
      }
    }
  } else {
    ctx.fillStyle = INK;
    ctx.font = `700 56px ${displayFamily(labels.lang)}`;
    for (const l of wrapText(ctx, song.title, width, 3)) {
      ctx.fillText(l, left, y);
      y += 68;
    }
    if (labels.detail) {
      y += 8;
      ctx.fillStyle = MUTED;
      ctx.font = `400 28px ${family}`;
      for (const l of wrapText(ctx, labels.detail, width, 2)) {
        ctx.fillText(l, left, y);
        y += 40;
      }
    }
  }

  ctx.fillStyle = PETAL;
  ctx.fillRect(left, CARD_HEIGHT - 92, 40, 4);
  ctx.fillStyle = MUTED;
  ctx.font = `400 24px ${family}`;
  ctx.fillText(labels.site, left, CARD_HEIGHT - 52);
  return canvas;
}

/** The card as PNG bytes, base64, for PUT /v1/tracks/:id/share-card. */
export async function shareCardPng(song: ShareSong, labels: ShareLabels): Promise<string> {
  const blob = await toBlob(await drawShareCard(song, labels), 'image/png');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export const VIDEO_WIDTH = 720;
export const VIDEO_HEIGHT = 1280;
/** §2 of VIDEO_BRAND_FRAME.md: the same quiet mark on both canvas exports. */
async function drawVideoWatermark(ctx: CanvasRenderingContext2D): Promise<void> {
  const logo = await loadImage('/brand/yuha-logo-reverse.svg');
  if (!logo) return;
  ctx.save();
  ctx.globalAlpha = 0.55;
  // The same faint shadow as the AI video's mark, so it reads on a bright sky too.
  ctx.shadowColor = 'rgba(0,0,0,0.8)';
  ctx.shadowBlur = 6;
  ctx.shadowOffsetX = 1;
  ctx.shadowOffsetY = 1;
  ctx.drawImage(logo, 32, 44, 96, 96 * logo.naturalHeight / logo.naturalWidth);
  ctx.restore();
}
/** The band the server draws the waveform into (apps/api/src/services/share-video.ts). */
const WAVE_TOP = 1072;
const WAVE_HEIGHT = 96;

/** One sung line on a timeline, as SyncedLyrics has them. */
export interface TimedLine {
  text: string;
  section: string;
  start: number;
  end: number;
}

export interface ClipPlan {
  start: number;
  duration: number;
  /** What is on screen from each moment of the clip: the line being sung, or none. */
  frames: Array<{ at: number; line: string | null }>;
}

const CHORUS = /chorus|hook|refrain|副歌|高潮|サビ/i;
const CLIP_SECONDS = 20;

/**
 * Which twenty seconds to post. The chorus when the song has one marked — it
 * is the part people remember — else from just before the first sung line,
 * else (an instrumental) from a quarter of the way in, past the intro.
 */
function clipWindow(lines: TimedLine[], songSeconds: number, seconds: number): { start: number; duration: number } {
  const chorus = lines.find((l) => CHORUS.test(l.section));
  const anchor = chorus ?? lines[0];
  let start = anchor ? Math.max(0, anchor.start - 1.5) : songSeconds * 0.25;
  // As long as asked (or the whole song), moved back to fit rather than cut
  // short: a chorus near the end used to give a minute's request twenty seconds.
  const duration = Math.max(3, Math.min(seconds, songSeconds));
  if (start + duration > songSeconds) start = Math.max(0, songSeconds - duration);
  return { start, duration };
}

/**
 * `window` is the excerpt the person auditioned (lib/excerpt.ts); given, it is
 * used exactly, so the video carries the seconds that were heard. Without one
 * the plan picks, as it always has.
 */
export function planShareClip(
  lines: TimedLine[], songSeconds: number, maxFrames = 24, seconds = CLIP_SECONDS, window?: { start: number; duration: number },
): ClipPlan {
  const { start, duration } = window ?? clipWindow(lines, songSeconds, seconds);
  const end = start + duration;

  /*
   * A frame wherever a line starts or ends, carrying the line sung at that
   * moment or none. Only starts used to make frames, so a line stayed on the
   * screen across the gap after it — and, with unsure lines left out by the
   * shared timing rule, across those too: the video showed a line nobody was
   * singing (Codex review, PR #157). The photo video already took a line off
   * when it ended; now both do.
   */
  const round = (n: number) => Number(n.toFixed(2));
  const clipStart = round(start); // what the renderer adds each frame's time to
  const at = (t: number) => lines.find((l) => l.start <= t && l.end > t)?.text ?? null;
  // Which line is on screen is decided at the exact edge; only the frame's time
  // is rounded. Rounding first and looking up after put a line that starts at
  // 12.127 s on the frame at 12.12 s, where it is not yet sung, and kept a line
  // ending at 15.127 s on the frame at 15.12 s (Codex, PR #157).
  const edges = new Set<number>([clipStart]);
  for (const l of lines) {
    for (const edge of [l.start, l.end]) {
      if (edge > clipStart && edge < end) edges.add(edge);
    }
  }
  const frames: ClipPlan['frames'] = [];
  const put = (t: number, line: string | null) => {
    // Edges a few milliseconds apart land on one frame time, or swap: what follows is what stays on screen.
    while (frames.length && frames[frames.length - 1]!.at >= t) frames.pop();
    if (frames.length && frames[frames.length - 1]!.line === line) return;
    frames.push({ at: t, line });
  };
  for (const edge of [...edges].sort((x, y) => x - y)) {
    // Nothing new opens in the last half second (too short to read), but a line that ends there is still cleared:
    // dropping every edge in it left a line ending at 20.1 s on screen to the end of a clip ending at 20.5 s (Codex, PR #157).
    const line = edge >= end - 0.5 ? null : at(edge);
    // To the hundredth, on the safe side: a line comes on no earlier than it is sung, and goes off no later.
    const exact = (edge - clipStart) * 100;
    const off = Math.max(0, Math.floor(exact + 1e-6)) / 100;
    const on = Math.max(0, Math.ceil(exact - 1e-6)) / 100;
    // One line straight into the next between two frame times: off at the floor, the next on at the ceiling.
    if (line !== null && on > off) put(off, null);
    put(line === null ? off : on, line);
  }
  /*
   * More changes than the server takes: keep the clip's first ones and end on
   * a blank, so the last line shown is cleared where it ends. Stopping at the
   * cap used to leave a line's opening frame without its closing one, and the
   * line stayed up to the end of the clip (Codex, PR #157). Words go missing
   * from the end of a long clip; no line is shown when it is not sung.
   */
  if (frames.length > maxFrames) {
    frames.length = maxFrames;
    if (frames[frames.length - 1]!.line !== null) {
      // The frame that would have opened a line closes the one before it instead (that line ended by then).
      frames[frames.length - 1] = { at: frames[frames.length - 1]!.at, line: null };
      if (frames.length > 1 && frames[frames.length - 2]!.line === null) frames.pop();
    }
  }
  return { start: clipStart, duration: round(duration), frames };
}

const PHOTO_CLIP_SECONDS = 30;
/** What the server takes (apps/api/src/routes/share.ts, photo-video). */
const PHOTO_MAX_FRAMES = 200;
/** Longer than this on one photo and a long video becomes a slideshow of three stills. */
const PHOTO_MAX_HOLD = 8;

export interface PhotoClipPlan {
  start: number;
  duration: number;
  /**
   * From each moment: which photo (by the order chosen) and which line, if one
   * is being sung. The end card is not part of the excerpt: the server appends
   * it for 1.5 s after it (docs/VIDEO_BRAND_FRAME.md §4), drawn over the last photo.
   */
  frames: Array<{ at: number; photo: number; line: string | null }>;
}

/** The caption on screen at `at`: from its start, up to but not including its end. */
function captionAt(captions: Array<{ from: number; until: number; text: string }>, at: number) {
  for (const caption of captions) {
    if (caption.from <= at && at < caption.until) return caption;
  }
  return undefined;
}

/**
 * The photo video's timeline (docs/PHOTO_MV_SPEC.md): the same thirty seconds
 * the share video would choose, the photos sharing it out evenly in the order
 * picked, and a new frame wherever the photo or the sung line changes. A line
 * leaves the screen when it ends rather than hanging over the next photo.
 */
export function planPhotoClip(
  lines: TimedLine[], songSeconds: number, photos: number, seconds = PHOTO_CLIP_SECONDS, window?: { start: number; duration: number },
): PhotoClipPlan {
  const { start, duration } = window ?? clipWindow(lines, songSeconds, seconds);
  const round = (n: number) => Number(n.toFixed(2));
  const clipStart = round(start);
  const clipDuration = round(duration);
  const captionEnd = clipDuration;
  const count = Math.max(1, photos);
  // Each photo once in a short clip; in a long one they take turns, so none
  // holds the screen for long (a minute of three photos was twenty seconds each).
  const slots = duration <= PHOTO_CLIP_SECONDS ? count : Math.max(count, Math.ceil(duration / PHOTO_MAX_HOLD));
  const slot = duration / slots;
  const cuts = new Set<number>([0]);
  for (let i = 1; i < slots; i += 1) {
    const cut = round(i * slot);
    if (cut < captionEnd) cuts.add(cut);
  }
  const captions: Array<{ from: number; until: number; text: string }> = [];
  const frameBudget = PHOTO_MAX_FRAMES;
  for (const line of lines) {
    // These cuts are what the encoder receives. Round starts up and ends down
    // so a rounded cut never keeps a caption on into the next instrumental beat.
    const from = Math.max(0, Math.ceil((line.start - clipStart) * 100 - 1e-6) / 100);
    const until = Math.min(captionEnd, Math.floor((line.end - clipStart) * 100 + 1e-6) / 100);
    if (from >= until) continue;
    const newCuts = [from, until].filter((cut) => cut < captionEnd && !cuts.has(cut));
    // Keep both edges or skip this and later captions. Dropping a clearing
    // frame alone would leave an earlier lyric on screen.
    if (cuts.size + newCuts.length > frameBudget) break;
    newCuts.forEach((cut) => cuts.add(cut));
    captions.push({ from, until, text: line.text });
  }
  const times = [...cuts].sort((a, b) => a - b);
  const frames: PhotoClipPlan['frames'] = times.map((at) => {
    const sung = captionAt(captions, at);
    return { at, photo: Math.min(slots - 1, Math.floor((at + 0.001) / slot)) % count, line: sung?.text ?? null };
  });
  return { start: clipStart, duration: clipDuration, frames };
}

/** One frame of the share video: the sleeve above, who and what below, the line being sung. */
export async function drawVideoFrame(
  song: ShareSong,
  labels: ShareLabels,
  line: string | null,
  head: number,
  /** The end card (VIDEO_BRAND_FRAME.md §2), sent apart; the server appends its 1.5 s. */
  ending = false,
): Promise<HTMLCanvasElement> {
  await fontsReady(`${song.title}${labels.to ?? ''}${line ?? ''}`, labels.lang);
  const canvas = document.createElement('canvas');
  canvas.width = VIDEO_WIDTH;
  canvas.height = VIDEO_HEIGHT;
  const ctx = canvas.getContext('2d')!;
  const family = fontFamily(labels.lang);
  const { body, edge } = sleeveColors(song.coverSeed, song.styles);

  // Below the sleeve the colour carries on, deepening, so the frame is one piece.
  const ground = ctx.createLinearGradient(0, VIDEO_WIDTH, 0, VIDEO_HEIGHT);
  ground.addColorStop(0, body);
  ground.addColorStop(1, edge);
  ctx.fillStyle = ground;
  ctx.fillRect(0, 0, VIDEO_WIDTH, VIDEO_HEIGHT);
  drawSleeve(ctx, 0, 0, VIDEO_WIDTH, VIDEO_WIDTH, song, head);
  // A scrim so white type holds on the lightest sleeve.
  const scrim = ctx.createLinearGradient(0, VIDEO_WIDTH - 200, 0, VIDEO_HEIGHT);
  scrim.addColorStop(0, 'rgba(0,0,0,0)');
  scrim.addColorStop(0.35, 'rgba(0,0,0,0.28)');
  scrim.addColorStop(1, 'rgba(0,0,0,0.5)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, VIDEO_WIDTH - 200, VIDEO_WIDTH, VIDEO_HEIGHT);
  const season = seasonOfOccasion(song.dedication?.occasion);
  if (season) await drawHolidayTrim(ctx, season, 'video', { x: 0, y: 0, w: VIDEO_WIDTH, h: VIDEO_HEIGHT });

  if (ending) return drawVideoEnding(canvas, labels);
  await drawVideoWatermark(ctx);

  const left = 56;
  const width = VIDEO_WIDTH - left * 2;
  let y = 800;
  ctx.textBaseline = 'alphabetic';
  if (labels.to) {
    ctx.fillStyle = 'rgba(255,255,255,0.82)';
    ctx.font = `500 30px ${family}`;
    ctx.fillText(labels.occasion ? `${labels.to} · ${labels.occasion}` : labels.to, left, y);
    y += 58;
  }
  ctx.fillStyle = '#ffffff';
  ctx.font = `700 42px ${family}`;
  for (const l of wrapText(ctx, labels.to ? `《${song.title}》` : song.title, width, 2)) {
    ctx.fillText(l, left, y);
    y += 54;
  }
  if (line) {
    ctx.font = `700 38px ${family}`;
    ctx.fillStyle = '#ffffff';
    const lines = wrapText(ctx, line, width, 2);
    let ly = WAVE_TOP - 34 - (lines.length - 1) * 50;
    for (const l of lines) {
      ctx.fillText(l, left, ly);
      ly += 50;
    }
  }
  ctx.fillStyle = 'rgba(255,255,255,0.7)';
  ctx.font = `400 24px ${family}`;
  ctx.fillText(labels.site, left, WAVE_TOP + WAVE_HEIGHT + 64);
  return canvas;
}

/**
 * Closing artwork only: the last picture in, a full-size card out. Its 1.5 s,
 * the 0.3 s fade and the song running on underneath belong to the encoder
 * (apps/api/src/services/share-video.ts), which appends it after the excerpt.
 */
async function drawVideoEnding(source: HTMLCanvasElement, labels: ShareLabels): Promise<HTMLCanvasElement> {
  await fontsReady('yuha.studio', labels.lang);
  const canvas = document.createElement('canvas');
  canvas.width = VIDEO_WIDTH;
  canvas.height = VIDEO_HEIGHT;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, VIDEO_WIDTH, VIDEO_HEIGHT);
  // Canvas filters are not available on every target browser. Probe the
  // pixels, not merely a property that may exist while doing nothing.
  const probe = document.createElement('canvas'); probe.width = 5; probe.height = 3;
  const test = probe.getContext('2d')!;
  test.filter = 'blur(1px)'; test.fillRect(2, 1, 1, 1);
  if (test.getImageData(1, 1, 1, 1).data[3]! > 0) {
    ctx.save();
    // Overscan keeps the blur from exposing transparent edges. The encoder's
    // exact boxblur remains a separate integration, not this canvas filter.
    ctx.filter = 'blur(24px)';
    ctx.drawImage(source, -48, -48, VIDEO_WIDTH + 96, VIDEO_HEIGHT + 96);
    ctx.restore();
  } else {
    // Down/up-sampling is a soft-focus fallback, not a Gaussian/boxblur claim.
    const small = document.createElement('canvas'); small.width = 15; small.height = 27;
    small.getContext('2d')!.drawImage(source, 0, 0, small.width, small.height);
    ctx.drawImage(small, 0, 0, VIDEO_WIDTH, VIDEO_HEIGHT);
  }
  ctx.fillStyle = 'rgba(0,0,0,0.3)';
  ctx.fillRect(0, 0, VIDEO_WIDTH, VIDEO_HEIGHT);
  const logo = await loadImage('/brand/yuha-logo-reverse.svg');
  if (logo) {
    const height = 300 * logo.naturalHeight / logo.naturalWidth;
    ctx.drawImage(logo, (VIDEO_WIDTH - 300) / 2, (VIDEO_HEIGHT - height) / 2 - 40, 300, height);
  }
  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(255,255,255,0.8)';
  ctx.font = `400 28px ${fontFamily(labels.lang)}`;
  ctx.fillText('yuha.studio', VIDEO_WIDTH / 2, VIDEO_HEIGHT / 2 + 62);
  return canvas;
}

/**
 * One frame of the photo video (docs/PHOTO_MV_SPEC.md): the photo filling the
 * frame, cropped to the middle, darkened toward the foot so white type holds
 * on any picture; the song's title and the line being sung below, the
 * waveform band left clear for the server.
 */
export async function drawPhotoFrame(
  song: ShareSong,
  labels: ShareLabels,
  photo: HTMLCanvasElement,
  line: string | null,
  ending = false,
): Promise<HTMLCanvasElement> {
  await fontsReady(`${song.title}${line ?? ''}`, labels.lang);
  const canvas = document.createElement('canvas');
  canvas.width = VIDEO_WIDTH;
  canvas.height = VIDEO_HEIGHT;
  const ctx = canvas.getContext('2d')!;
  const family = fontFamily(labels.lang);

  ctx.fillStyle = '#111';
  ctx.fillRect(0, 0, VIDEO_WIDTH, VIDEO_HEIGHT);
  const scale = Math.max(VIDEO_WIDTH / photo.width, VIDEO_HEIGHT / photo.height);
  const w = photo.width * scale;
  const h = photo.height * scale;
  ctx.drawImage(photo, (VIDEO_WIDTH - w) / 2, (VIDEO_HEIGHT - h) / 2, w, h);
  if (ending) return drawVideoEnding(canvas, labels);

  const top = ctx.createLinearGradient(0, 0, 0, 180);
  top.addColorStop(0, 'rgba(0,0,0,0.38)');
  top.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = top;
  ctx.fillRect(0, 0, VIDEO_WIDTH, 180);
  const foot = ctx.createLinearGradient(0, VIDEO_HEIGHT * 0.5, 0, VIDEO_HEIGHT);
  foot.addColorStop(0, 'rgba(0,0,0,0)');
  foot.addColorStop(0.45, 'rgba(0,0,0,0.42)');
  foot.addColorStop(1, 'rgba(0,0,0,0.72)');
  ctx.fillStyle = foot;
  ctx.fillRect(0, VIDEO_HEIGHT * 0.5, VIDEO_WIDTH, VIDEO_HEIGHT * 0.5);

  await drawVideoWatermark(ctx);

  const left = 56;
  const width = VIDEO_WIDTH - left * 2;
  ctx.textBaseline = 'alphabetic';
  if (line) {
    ctx.font = `700 40px ${family}`;
    ctx.fillStyle = '#ffffff';
    const lines = wrapText(ctx, line, width, 2);
    let ly = WAVE_TOP - 40 - (lines.length - 1) * 52;
    for (const l of lines) {
      ctx.fillText(l, left, ly);
      ly += 52;
    }
  }
  ctx.fillStyle = 'rgba(255,255,255,0.86)';
  ctx.font = `500 26px ${family}`;
  const title = labels.to ? `${labels.to} · ${song.title}` : song.title;
  ctx.fillText(wrapText(ctx, title, width, 1)[0] ?? '', left, WAVE_TOP + WAVE_HEIGHT + 46);
  ctx.fillStyle = 'rgba(255,255,255,0.62)';
  ctx.font = `400 22px ${family}`;
  ctx.fillText(labels.site, left, WAVE_TOP + WAVE_HEIGHT + 84);
  return canvas;
}

/**
 * A chosen photo, decoded once, turned upright by its own orientation tag and
 * scaled to at most 1440 px on its long side: ten full-size phone photos held
 * as bitmaps would be most of a phone's memory. Null when the browser cannot
 * read it (HEIC outside Safari, a broken file).
 */
export async function loadPhoto(file: Blob): Promise<HTMLCanvasElement | null> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 1440 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return canvas;
  } catch {
    return null;
  }
}

/** JPEG base64 of a frame, for POST /v1/tracks/:id/share-video. */
export async function frameJpeg(canvas: HTMLCanvasElement, quality = 0.86): Promise<string> {
  const blob = await toBlob(canvas, 'image/jpeg', quality);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** What a printed or shared greeting card says, already in the sender's language. */
export interface GreetingCardLabels {
  /** "致 小林" */
  to: string;
  /** "— 小王", or empty. */
  from: string;
  message: string;
  /** "扫码听这首歌" */
  scan: string;
  site: string;
  lang?: ShareLabels['lang'];
}

const GREETING_WIDTH = 1080;
const GREETING_HEIGHT = 1440;

/**
 * A greeting card for a music gift invitation: the song's sleeve, who it is
 * for, the letter, and a QR code that opens the invitation, so it can be
 * printed or posted as an image and still be listened to (user feedback,
 * 2026-11-27). The QR carries the invitation link and nothing else: revoking
 * the invitation turns the card's code off too.
 */
async function drawGreetingCard(
  song: Pick<ShareSong, 'title' | 'coverSeed' | 'styles'>,
  url: string,
  labels: GreetingCardLabels,
): Promise<HTMLCanvasElement> {
  await fontsReady(`${song.title}${labels.to}${labels.from}${labels.message}${labels.scan}`, labels.lang);
  const canvas = document.createElement('canvas');
  canvas.width = GREETING_WIDTH;
  canvas.height = GREETING_HEIGHT;
  const ctx = canvas.getContext('2d')!;
  const family = fontFamily(labels.lang);
  const pad = 80;
  const width = GREETING_WIDTH - pad * 2;

  paintSky(ctx, GREETING_WIDTH, GREETING_HEIGHT);
  const sleeve = 520;
  drawSleeve(ctx, (GREETING_WIDTH - sleeve) / 2, pad, sleeve, sleeve, song);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const mid = GREETING_WIDTH / 2;
  let y = pad + sleeve + 90;
  ctx.fillStyle = ROSE_TEXT;
  ctx.font = `500 36px ${family}`;
  ctx.fillText(labels.to, mid, y);
  y += 72;
  ctx.fillStyle = INK;
  ctx.font = `700 50px ${displayFamily(labels.lang)}`;
  for (const l of wrapText(ctx, `《${song.title}》`, width, 2)) {
    ctx.fillText(l, mid, y);
    y += 62;
  }
  if (labels.message) {
    y += 14;
    ctx.fillStyle = INK;
    ctx.font = `400 32px ${family}`;
    for (const para of labels.message.split('\n')) {
      for (const l of wrapText(ctx, para, width, 3)) {
        if (y > GREETING_HEIGHT - 380) break;
        ctx.fillText(l, mid, y);
        y += 46;
      }
    }
  }
  if (labels.from) {
    y += 10;
    ctx.fillStyle = MUTED;
    ctx.font = `400 30px ${family}`;
    ctx.fillText(labels.from, mid, Math.min(y, GREETING_HEIGHT - 330));
  }

  // The QR code, bottom right; the scan line and the site beside it.
  const QRCode = (await import('qrcode')).default;
  const qr = document.createElement('canvas');
  await QRCode.toCanvas(qr, url, { width: 240, margin: 1, errorCorrectionLevel: 'M', color: { dark: INK, light: '#ffffff' } });
  const qx = GREETING_WIDTH - pad - 240;
  const qy = GREETING_HEIGHT - pad - 240;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(qx - 12, qy - 12, 264, 264);
  ctx.drawImage(qr, qx, qy, 240, 240);

  ctx.textAlign = 'left';
  ctx.fillStyle = PETAL;
  ctx.fillRect(pad, GREETING_HEIGHT - pad - 150, 48, 5);
  ctx.fillStyle = INK;
  ctx.font = `500 34px ${family}`;
  for (const [i, l] of wrapText(ctx, labels.scan, qx - pad - 40, 2).entries()) ctx.fillText(l, pad, GREETING_HEIGHT - pad - 90 + i * 44);
  ctx.fillStyle = MUTED;
  ctx.font = `400 26px ${family}`;
  ctx.fillText(labels.site, pad, GREETING_HEIGHT - pad);
  return canvas;
}

/** The greeting card as a PNG file, to save or hand to the system share sheet. */
export async function greetingCardFile(
  song: Pick<ShareSong, 'title' | 'coverSeed' | 'styles'>,
  url: string,
  labels: GreetingCardLabels,
): Promise<File> {
  const blob = await toBlob(await drawGreetingCard(song, url, labels), 'image/png');
  const safe = song.title.replace(/[\\/:*?"<>|\s]+/g, ' ').trim().slice(0, 40) || 'YUHA';
  return new File([blob], `${safe}.png`, { type: 'image/png' });
}
