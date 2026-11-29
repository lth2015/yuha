import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * Guarded fetcher for provider-supplied audio URLs (SEC-05).
 *
 * Constraints, all enforced before a byte is read:
 *   - HTTPS only;
 *   - host must be on the provider's configured allow-list — we never fetch an
 *     address that came from a user, and there is no reference-music upload;
 *   - every resolved IP must be public, which blocks the metadata service and
 *     private ranges even if DNS is manipulated;
 *   - redirects are refused outright, so an allow-listed host cannot bounce us
 *     somewhere else;
 *   - hard byte cap and wall-clock timeout.
 *
 * `allowInsecureSelfHosted` relaxes the first and third of those, and nothing
 * else, for the case of a model server we run ourselves on the same network —
 * a GPU box on a desk, reachable only as `http://192.168.x.x:8000`, which the
 * https rule and the private-address rule both refuse. The allow-list is what
 * still does the work: the operator has to name that host, so this does not
 * open the fetcher to arbitrary addresses, only to the ones already named.
 *
 * What it costs, stated rather than glossed: with it on, an allow-listed
 * *public* hostname whose DNS has been poisoned to a private address would
 * also be fetched outside production. Production can permit plain HTTP to
 * one configured Spark IP while keeping the private-address check enabled.
 */
export class UnsafeUrlError extends Error {
  readonly reason: string;
  /** The upstream HTTP status, when the refusal is one. */
  readonly status?: number;
  constructor(reason: string, message: string, status?: number) {
    super(message);
    this.name = 'UnsafeUrlError';
    this.reason = reason;
    if (status !== undefined) this.status = status;
  }
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  const [a = 0, b = 0] = parts;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true; // link-local, incl. 169.254.169.254
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v === '::1' || v === '::') return true;
  if (v.startsWith('fe80')) return true; // link-local
  if (v.startsWith('fc') || v.startsWith('fd')) return true; // unique local
  if (v.startsWith('::ffff:')) return isPrivateIpv4(v.slice(7));
  return false;
}

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !isPrivateIpv4(ip);
  if (family === 6) return !isPrivateIpv6(ip);
  return false;
}

export interface FetchAudioOptions {
  allowedHosts: string[];
  maxBytes: number;
  timeoutMs: number;
  allowedContentTypes?: string[];
  /**
   * Permit plain http and private addresses for allow-listed hosts.
   *
   * Off unless an operator sets it; production narrows the allowed host.
   * See the note at the top of this file for exactly what it gives up.
   */
  allowInsecureSelfHosted?: boolean;
  /** Keep the private-address check even when HTTP is permitted. */
  allowPrivateAddresses?: boolean;
  /** Sent with the request: a provider whose download needs its key (the dgxv video service). */
  headers?: Record<string, string>;
  /**
   * Any public https host, not just `allowedHosts` (private addresses are
   * still refused). For a download link the provider's own API handed back,
   * which may point at its storage or CDN.
   */
  anyPublicHost?: boolean;
  /**
   * Follow up to this many redirects (default none: a redirect is an error).
   * Each hop is checked like the first; `headers` go only to `headersHost`,
   * never to a host a redirect leads to.
   */
  maxRedirects?: number;
  headersHost?: string;
}

export async function assertSafeUrl(rawUrl: string, opts: FetchAudioOptions): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('malformed_url', 'audio url is not a valid URL');
  }
  const selfHosted = opts.allowInsecureSelfHosted === true;
  if (url.protocol !== 'https:' && !(selfHosted && url.protocol === 'http:')) {
    throw new UnsafeUrlError(
      'not_https',
      selfHosted
        ? 'audio url must use http or https'
        : 'audio url must use https',
    );
  }
  const host = url.hostname.toLowerCase();
  const allowed = opts.anyPublicHost === true || opts.allowedHosts.some((h) => {
    const pattern = h.toLowerCase();
    return pattern.startsWith('.') ? host.endsWith(pattern) : host === pattern;
  });
  if (!allowed) {
    throw new UnsafeUrlError('host_not_allowed', `host ${host} is not in the provider allow-list`);
  }

  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addresses.length) {
    throw new UnsafeUrlError('dns_failure', `could not resolve ${host}`);
  }
  if (!selfHosted || opts.allowPrivateAddresses === false) {
    for (const a of addresses) {
      if (!isPublicAddress(a.address)) {
        throw new UnsafeUrlError('private_address', `${host} resolves to a non-public address`);
      }
    }
  }
  return url;
}

export async function fetchAudio(rawUrl: string, opts: FetchAudioOptions): Promise<Buffer> {
  let url = await assertSafeUrl(rawUrl, opts);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const accept = opts.allowedContentTypes?.some((t) => t.startsWith('video/')) ? 'video/*' : 'audio/*';
    const credentialed = (u: URL) => !opts.headersHost || u.hostname.toLowerCase() === opts.headersHost.toLowerCase();
    let res: Response;
    for (let hop = 0; ; hop += 1) {
      res = await fetch(url, {
        signal: controller.signal,
        redirect: opts.maxRedirects ? 'manual' : 'error',
        headers: { accept, ...(credentialed(url) ? (opts.headers ?? {}) : {}) },
      });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!location) break;
      if (hop >= (opts.maxRedirects ?? 0)) throw new UnsafeUrlError('too_many_redirects', 'too many redirects', res.status);
      await res.body?.cancel().catch(() => undefined);
      url = await assertSafeUrl(new URL(location, url).toString(), opts);
    }
    if (!res.ok) {
      throw new UnsafeUrlError('upstream_status', `audio fetch returned ${res.status}`, res.status);
    }

    const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    const allowedTypes = opts.allowedContentTypes ?? [
      'audio/mpeg',
      'audio/mp3',
      'audio/wav',
      'audio/x-wav',
      'audio/wave',
      'application/octet-stream',
    ];
    if (contentType && !allowedTypes.includes(contentType)) {
      throw new UnsafeUrlError('content_type', `unexpected content-type ${contentType}`);
    }

    const declared = Number.parseInt(res.headers.get('content-length') ?? '', 10);
    if (Number.isFinite(declared) && declared > opts.maxBytes) {
      throw new UnsafeUrlError('too_large', `declared size ${declared} exceeds the limit`);
    }

    // Stream with a running cap, so a lying content-length cannot exhaust memory.
    const reader = res.body?.getReader();
    if (!reader) throw new UnsafeUrlError('empty_body', 'audio response had no body');
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > opts.maxBytes) {
        await reader.cancel();
        throw new UnsafeUrlError('too_large', 'audio exceeded the size limit while streaming');
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
  }
}
