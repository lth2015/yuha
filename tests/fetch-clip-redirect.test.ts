/**
 * Collecting a finished clip from a provider whose download link redirects
 * to its storage (2026-11-29: the first production Veo clip could not be
 * collected). Pinned: a redirect is followed, a bounded number of times,
 * each hop checked; the provider's key goes only to the provider's own host,
 * never to a host a redirect leads to; and a refusal says which step refused.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { fetchAudio, UnsafeUrlError } from '@yuha/providers';

const seen: { host: string; url: string; auth?: string }[] = [];
let api: Server;
let store: Server;
let apiBase = '';
let storeBase = '';

function listen(s: Server): Promise<number> {
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)));
}

beforeAll(async () => {
  // The provider, on 127.0.0.1; its storage, reached by another name (localhost).
  store = createServer((req, res) => {
    seen.push({ host: 'store', url: req.url!, auth: req.headers.authorization });
    if (req.url === '/blob.mp4') {
      res.setHeader('content-type', 'binary/octet-stream');
      return res.end(Buffer.from('video-bytes'));
    }
    res.statusCode = 404;
    res.end();
  });
  api = createServer((req, res) => {
    seen.push({ host: 'api', url: req.url!, auth: req.headers.authorization });
    if (req.url === '/v1/videos/t1/content') {
      res.statusCode = 302;
      res.setHeader('location', `${storeBase}/blob.mp4`);
      return res.end();
    }
    if (req.url === '/loop') {
      res.statusCode = 302;
      res.setHeader('location', '/loop');
      return res.end();
    }
    if (req.url === '/gone') {
      res.statusCode = 403;
      return res.end();
    }
    res.statusCode = 404;
    res.end();
  });
  apiBase = `http://127.0.0.1:${await listen(api)}`;
  storeBase = `http://localhost:${await listen(store)}`;
});
afterAll(() => {
  api?.close();
  store?.close();
});

const opts = {
  allowedHosts: ['127.0.0.1', 'localhost'],
  allowInsecureSelfHosted: true,
  allowPrivateAddresses: true,
  maxRedirects: 3,
  headersHost: '127.0.0.1',
  headers: { authorization: 'Bearer sk-secret' },
  allowedContentTypes: ['video/mp4', 'application/octet-stream', 'binary/octet-stream'],
  maxBytes: 1024,
  timeoutMs: 5000,
};

describe('collecting a clip that redirects to storage', () => {
  it('follows the redirect and sends the key only to the provider', async () => {
    seen.length = 0;
    const bytes = await fetchAudio(`${apiBase}/v1/videos/t1/content`, opts);
    expect(bytes.toString()).toBe('video-bytes');
    expect(seen.map((s) => [s.host, s.auth])).toEqual([['api', 'Bearer sk-secret'], ['store', undefined]]);
  });

  it('stops after the redirect limit, and says so', async () => {
    const err = await fetchAudio(`${apiBase}/loop`, opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsafeUrlError);
    expect((err as UnsafeUrlError).reason).toBe('too_many_redirects');
  });

  it('names the status of a refused download', async () => {
    const err = (await fetchAudio(`${apiBase}/gone`, opts).catch((e: unknown) => e)) as UnsafeUrlError;
    expect([err.reason, err.status]).toEqual(['upstream_status', 403]);
  });

  it('treats a redirect as an error where following one was not asked for', async () => {
    const err = await fetchAudio(`${apiBase}/v1/videos/t1/content`, { ...opts, maxRedirects: undefined }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
  });
});
