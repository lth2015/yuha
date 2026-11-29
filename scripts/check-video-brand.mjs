#!/usr/bin/env node
/* Canvas-output acceptance only. No API, account, photos, audio or model calls. */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';

const base = process.env.UI_BASE ?? 'http://127.0.0.1:5196';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname)) throw new Error('Use a local preview server.');
const out = process.env.UI_SHOTS ?? '/tmp/yuha-video-brand';
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route('**/brand-preview.html', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="zh"><head><meta charset="utf-8"><link rel="stylesheet" href="/src/styles.css"></head><body></body></html>' }));
  await page.goto(`${base}/brand-preview.html`);
  const measured = await page.evaluate(async () => {
    const { drawPhotoFrame, drawVideoFrame } = await import('/src/lib/share-art.ts');
    const photo = document.createElement('canvas'); photo.width = 720; photo.height = 1280;
    const ctx = photo.getContext('2d'); ctx.fillStyle = '#000'; ctx.fillRect(0, 0, 720, 1280);
    const frame = await drawPhotoFrame({ title: 'A synthetic song', coverSeed: 1, styles: [], dedication: null }, { site: 'yuha.studio', lang: 'en' }, photo, null);
    const pixels = frame.getContext('2d').getImageData(0, 0, 220, 180).data;
    const lit = [];
    let peak = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      peak = Math.max(peak, pixels[i]);
      if (pixels[i] > 100) lit.push({ x: (i / 4) % 220, y: Math.floor(i / 4 / 220) });
    }
    const ending = await drawPhotoFrame({ title: 'A synthetic song', coverSeed: 1, styles: [], dedication: null }, { site: 'yuha.studio', lang: 'en' }, photo, null, true);
    const endCtx = ending.getContext('2d');
    const mark = endCtx.getImageData(150, 480, 420, 180).data;
    const endXs = [];
    for (let i = 0; i < mark.length; i += 4) if (mark[i] > 200) endXs.push(i / 4 % 420);
    const foot = endCtx.getImageData(0, 1100, 720, 180).data;
    let footerPeak = 0;
    for (let i = 0; i < foot.length; i += 4) footerPeak = Math.max(footerPeak, foot[i]);
    const previews = [];
    for (const [lang, title, tone] of [['zh', '给明天的你', 242], ['ja', '帰り道のメロディー', 18], ['en', 'A Quiet Morning', null]]) {
      const song = { title, coverSeed: 3, styles: ['warm'], dedication: null };
      const labels = { site: 'yuha.studio', lang };
      const sample = document.createElement('canvas'); sample.width = 720; sample.height = 1280;
      const p = sample.getContext('2d');
      for (let y = 0; y < 1280; y += 8) for (let x = 0; x < 720; x += 8) {
        const value = Math.max(0, (tone ?? 160) - ((x + y) % 16 ? 0 : 36));
        p.fillStyle = `rgb(${value} ${value} ${value})`; p.fillRect(x, y, 8, 8);
      }
      const body = tone === null ? await drawVideoFrame(song, labels, 'A synthetic lyric line', 0.4) : await drawPhotoFrame(song, labels, sample, lang === 'zh' ? '愿每一天都有音乐陪伴' : '明日へつづく、この歌を');
      const closing = tone === null ? await drawVideoFrame(song, labels, null, 0.4, true) : await drawPhotoFrame(song, labels, sample, null, true);
      previews.push({ name: `${lang}-${tone === null ? 'cover' : 'photo'}`, source: sample.toDataURL('image/png'), body: body.toDataURL('image/png'), ending: closing.toDataURL('image/png') });
    }
    const sheet = document.createElement('canvas'); sheet.width = 768; sheet.height = 960;
    const sheetCtx = sheet.getContext('2d'); sheetCtx.fillStyle = '#f6f5f0'; sheetCtx.fillRect(0, 0, 768, 960);
    sheetCtx.fillStyle = '#20221f'; sheetCtx.font = '16px sans-serif';
    for (let i = 0; i < previews.length; i++) {
      sheetCtx.fillText(previews[i].name, 12 + i * 256, 26);
      for (const [row, kind] of ['body', 'ending'].entries()) {
        const image = new Image(); image.src = previews[i][kind]; await image.decode();
        sheetCtx.drawImage(image, 12 + i * 256, 44 + row * 456, 240, 240 * 1280 / 720);
      }
    }
    const coverEnding = await drawVideoFrame({ title: 'A synthetic song', coverSeed: 3, styles: ['warm'], dedication: null }, { site: 'yuha.studio', lang: 'en' }, null, 0.4, true);
    const center = coverEnding.getContext('2d').getImageData(210, 540, 300, 120).data;
    let coverLogoPixels = 0;
    for (let i = 0; i < center.length; i += 4) if (Math.min(center[i], center[i + 1], center[i + 2]) > 230) coverLogoPixels++;
    // A browser-API boundary stub exercises unsupported-filter behavior. It
    // does not establish Safari or physical-device acceptance.
    const proto = CanvasRenderingContext2D.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'filter');
    let fallbackMean, fallbackVariance;
    try {
      Object.defineProperty(proto, 'filter', { get: () => undefined, set: () => {}, configurable: true });
      const pattern = document.createElement('canvas'); pattern.width = 720; pattern.height = 1280;
      const p = pattern.getContext('2d');
      for (let y = 0; y < 1280; y += 8) for (let x = 0; x < 720; x += 8) { p.fillStyle = (x + y) % 16 ? '#fff' : '#000'; p.fillRect(x, y, 8, 8); }
      const fallback = await drawPhotoFrame({ title: 'A synthetic song', coverSeed: 1, styles: [], dedication: null }, { site: 'yuha.studio', lang: 'en' }, pattern, null, true);
      const data = fallback.getContext('2d').getImageData(200, 300, 64, 64).data;
      const values = [];
      for (let i = 0; i < data.length; i += 4) values.push(data[i]);
      fallbackMean = values.reduce((a, b) => a + b, 0) / values.length;
      fallbackVariance = values.reduce((a, b) => a + (b - fallbackMean) ** 2, 0) / values.length;
    } finally { if (descriptor) Object.defineProperty(proto, 'filter', descriptor); else delete proto.filter; }
    return { peak, count: lit.length, x0: Math.min(...lit.map(p => p.x)), x1: Math.max(...lit.map(p => p.x)), y0: Math.min(...lit.map(p => p.y)), y1: Math.max(...lit.map(p => p.y)), endWidth: Math.max(...endXs) - Math.min(...endXs), footerPeak, coverLogoPixels, fallbackMean, fallbackVariance, previews, sheet: sheet.toDataURL('image/png') };
  });
  assert(measured.count > 250, 'The actual logo must be visible.');
  assert(measured.peak >= 139 && measured.peak <= 141, `55% white over black: observed ${measured.peak}, expected 140.`);
  assert(measured.x0 >= 32 && measured.x1 < 128 && measured.y0 >= 44 && measured.y1 < 74, 'Watermark must fit the specified 96px box at (32,44).');
  assert(measured.endWidth >= 270 && measured.endWidth < 300, 'Closing logo must use the 300px artwork box.');
  assert.equal(measured.footerPeak, 0, 'A black closing card must not retain song metadata in its footer.');
  assert(measured.coverLogoPixels > 2000, 'Cover ending must render the large centered white logo too.');
  assert(measured.fallbackVariance < 25 && measured.fallbackMean >= 85 && measured.fallbackMean <= 100, 'Unsupported canvas filters must still soften and darken the ending.');
  for (const preview of measured.previews) {
    for (const kind of ['source', 'body', 'ending']) writeFileSync(join(out, `${preview.name}-${kind}.png`), Buffer.from(preview[kind].split(',')[1], 'base64'));
  }
  writeFileSync(join(out, 'contact-sheet.png'), Buffer.from(measured.sheet.split(',')[1], 'base64'));
  console.log('PASS: actual canvas watermark opacity/placement, 300px closing artwork, clean ending footer; six synthetic reference PNGs.');
} finally { await browser.close(); }
