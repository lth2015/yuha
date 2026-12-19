/**
 * docs/API.md says what the API answers, and it is checked against what the
 * API actually registers.
 *
 * It was hand-written and nothing compared it with the code: on 2026-12-09,
 * of the 166 routes the server registers, 47 had neither a heading nor a row. Now
 * every route the server registers must have a row, and every row must name a
 * route that exists. Path parameters are compared by position, not name
 * (`:id` and `:trackId` are the same route).
 *
 * docs/openapi.json is generated from the same two sources — the paths and
 * methods from the server, each operation's summary and access from its line
 * in API.md — and this fails when the committed file is not what they make
 * now. `UPDATE_OPENAPI=1 pnpm test tests/api-doc.test.ts` rewrites it.
 * Request bodies, queries and path parameters are in it, converted from the
 * zod schemas each handler parses with (`withInput`, apps/api/src/routes/
 * input.ts) — the objects that validate, not a copy that could drift.
 * A response appears where the route declares one with `withInput({ response })`;
 * the harness parses every 2xx reply of such a route against it
 * (tests/response-contract.test.ts), so those are checked too.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ZodTypeAny } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { createHarness, teardown, type Harness } from './helpers/harness.js';

let h: Harness;
beforeAll(async () => { h = await createHarness(); });
afterAll(async () => { await h?.close(); await teardown(); });

/** A route is named in a table row or a heading, in backticks; a line may name several. */
const NAMES_A_ROUTE = /^(\||#{2,4} )/;
const ROUTE = /`(GET|POST|PUT|PATCH|DELETE) (\/[^`\s?]*)[^`]*`/g;
const norm = (method: string, url: string) => `${method} ${url.replace(/:[A-Za-z_]\w*/g, ':*').replace(/(.)\/$/, '$1')}`;

/** `req.X as …` reads in the routes on 2026-12-19. Lower it when one goes; never raise it. */
const UNVALIDATED_READS = 49;

const API_MD = new URL('../docs/API.md', import.meta.url);
const OPENAPI = new URL('../docs/openapi.json', import.meta.url);

/** Each documented route, with what API.md says about it: a table row's access and text, or a heading's first paragraph. */
function documentation(): Map<string, { access: string | null; summary: string }> {
  const lines = readFileSync(API_MD, 'utf8').split('\n');
  const out = new Map<string, { access: string | null; summary: string }>();
  lines.forEach((line, i) => {
    if (!NAMES_A_ROUTE.test(line)) return;
    let access: string | null = null;
    let summary = '';
    if (line.startsWith('|')) {
      // Three columns are route | access | text; two are route | text.
      const cells = line.split('|').map((c) => c.trim()).slice(1, -1);
      if (cells.length >= 3) {
        access = cells[1] || null;
        summary = cells[2] ?? '';
      } else {
        summary = cells[1] ?? '';
      }
    } else {
      const next = lines.slice(i + 1).find((l) => l.trim() && !l.startsWith('```')) ?? '';
      summary = next.startsWith('#') ? '' : next.trim();
    }
    for (const m of line.matchAll(ROUTE)) {
      const key = norm(m[1]!, m[2]!);
      if (!out.has(key)) out.set(key, { access, summary: summary.replace(/\s+/g, ' ').slice(0, 300) });
    }
  });
  return out;
}

function documented(): Set<string> {
  return new Set(documentation().keys());
}

/** A zod schema as JSON Schema: the input side for what a caller sends, the output side for what a route replies. */
function jsonSchema(schema: ZodTypeAny, side: 'input' | 'output' = 'input'): Record<string, unknown> {
  const out = zodToJsonSchema(schema, { target: 'openApi3', effectStrategy: side, pipeStrategy: side, $refStrategy: 'none', removeAdditionalStrategy: 'strict' }) as Record<string, unknown>;
  delete out['$schema'];
  return out;
}

/** An object schema's properties as OpenAPI parameters in `where`. */
function parameters(schema: ZodTypeAny, where: 'query' | 'path'): Array<Record<string, unknown>> {
  const s = jsonSchema(schema) as { properties?: Record<string, Record<string, unknown>>; required?: string[] };
  return Object.entries(s.properties ?? {}).map(([name, prop]) => ({
    name,
    in: where,
    required: where === 'path' || (s.required ?? []).includes(name),
    schema: prop,
  }));
}

function openapi(): string {
  const docs = documentation();
  const paths: Record<string, Record<string, unknown>> = {};
  const routes = h.app.registeredRoutes
    .filter((r) => r.method !== 'OPTIONS' && r.url !== '*')
    .sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method));
  for (const r of routes) {
    const path = r.url.replace(/:([A-Za-z_]\w*)/g, '{$1}');
    const doc = docs.get(norm(r.method, r.url));
    const declared = r.input?.params ? new Map(parameters(r.input.params, 'path').map((p) => [p['name'], p])) : new Map();
    const params: Array<Record<string, unknown>> = [...r.url.matchAll(/:([A-Za-z_]\w*)/g)].map(
      (m) => declared.get(m[1]) ?? { name: m[1], in: 'path', required: true, schema: { type: 'string' } },
    );
    if (r.input?.query) params.push(...parameters(r.input.query, 'query'));
    (paths[path] ??= {})[r.method.toLowerCase()] = {
      summary: doc?.summary ?? '',
      ...(doc?.access ? { 'x-access': doc.access } : {}),
      ...(params.length ? { parameters: params } : {}),
      ...(r.input?.body ? { requestBody: { required: !r.input.body.safeParse(undefined).success, content: { 'application/json': { schema: jsonSchema(r.input.body) } } } } : {}),
      responses: {
        ...(r.input?.response
          ? { '2XX': { description: 'Checked against every reply in the test suite (tests/response-contract.test.ts)', content: { 'application/json': { schema: jsonSchema(r.input.response, 'output') } } } }
          : {}),
        default: { description: 'See docs/API.md' },
      },
    };
  }
  const doc = {
    openapi: '3.1.0',
    info: {
      title: 'YUHA API',
      version: '1',
      description: 'Generated by tests/api-doc.test.ts from the routes the server registers and docs/API.md. Do not edit by hand.',
    },
    paths,
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function registered(): Set<string> {
  return new Set(
    h.app.registeredRoutes
      // CORS preflight and the catch-all are not endpoints anyone calls.
      .filter((r) => r.method !== 'OPTIONS' && r.url !== '*')
      .map((r) => norm(r.method, r.url)),
  );
}

describe('docs/API.md', () => {
  it('found what it compares', () => {
    expect(registered().size).toBeGreaterThan(100);
    expect(documented().size).toBeGreaterThan(50);
  });

  it('has a row for every route the server registers', () => {
    const docs = documented();
    expect([...registered()].filter((r) => !docs.has(r)).sort()).toEqual([]);
  });

  it('docs/openapi.json is what the server and API.md make now', () => {
    const made = openapi();
    if (process.env['UPDATE_OPENAPI']) writeFileSync(OPENAPI, made);
    expect(readFileSync(OPENAPI, 'utf8')).toBe(made);
  });

  /*
   * Request bodies, queries and path parameters come from the zod schemas the
   * handlers parse with (`withInput` in apps/api/src/routes/input.ts), so the
   * document cannot say one thing while the route checks another.
   */
  it('describes a request body with the schema its handler parses', () => {
    const doc = JSON.parse(openapi());
    const edit = doc.paths['/v1/tracks/{id}/edit'].post;
    const body = edit.requestBody.content['application/json'].schema;
    expect(body.properties.instructions).toMatchObject({ type: 'string' });
    expect(body.properties.lyrics).toMatchObject({ type: 'string' });
    const create = doc.paths['/v1/generations'].post.requestBody.content['application/json'].schema;
    expect(Object.keys(create.properties)).toEqual(expect.arrayContaining(['mode', 'prompt', 'instrumental', 'durationSeconds']));
  });

  /*
   * A handler that parses its request inline is invisible to the generator,
   * so none may: every parse goes through `withInput`. Reads that validate
   * nothing (`req.params as { id: string }`) are counted, and the count may
   * only go down — each is a route whose input the document cannot describe.
   */
  it('reads requests only through withInput, and unvalidated reads only go down', () => {
    const dir = new URL('../apps/api/src/routes/', import.meta.url);
    let inline: string[] = [];
    let casts = 0;
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts') && n !== 'input.ts')) {
      const src = readFileSync(new URL(f, dir), 'utf8');
      inline = inline.concat([...src.matchAll(/\.(?:safeP|p)arse\(req\.(?:body|query|params)\b/g)].map(() => f));
      casts += [...src.matchAll(/\breq\.(?:body|query|params) as\b/g)].length;
    }
    expect(inline).toEqual([]);
    expect(casts).toBeLessThanOrEqual(UNVALIDATED_READS);
  });

  it('describes a declared response with the schema every reply is checked against', () => {
    const doc = JSON.parse(openapi());
    const me = doc.paths['/v1/me'].get.responses['2XX'].content['application/json'].schema;
    expect(Object.keys(me.properties)).toEqual(expect.arrayContaining(['userId', 'email', 'creditsAvailable']));
  });

  it('names no route the server does not register', () => {
    const live = registered();
    expect([...documented()].filter((r) => !live.has(r)).sort()).toEqual([]);
  });
});
