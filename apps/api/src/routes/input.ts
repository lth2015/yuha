/**
 * What a route reads from its request, declared where the route is.
 *
 * The routes validate with zod inside their handlers, after the auth
 * `preHandler` has run. Moving that into Fastify's own `schema` would change
 * behaviour, not only documentation: Fastify validates before `preHandler`, so
 * an anonymous request with a bad body would start getting 400 where it gets
 * 401 today, and the order a handler checks things in (the idempotency key
 * before the body, for one) would be lost.
 *
 * So a handler keeps parsing where it parses now — `input.body()` is
 * `schema.parse(req.body)` — and the schemas it parses with are attached to the
 * handler, where `buildServer`'s route registry finds them. docs/openapi.json
 * is generated from those same objects (tests/api-doc.test.ts): what the
 * document says a route takes is what the route checks.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeAny, z } from 'zod';

export interface InputSpec {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  params?: ZodTypeAny;
}

/** `input.body()` parses or throws; `input.body.safe()` is `safeParse`, for a handler with its own message. */
type Parsed<T> = T extends ZodTypeAny
  ? (() => z.output<T>) & { safe: () => z.SafeParseReturnType<z.input<T>, z.output<T>> }
  : never;
export type Input<S extends InputSpec> = { [K in keyof S]: Parsed<S[K]> };

const SPEC = Symbol.for('yuha.route-input');

export function withInput<S extends InputSpec, Req extends FastifyRequest = FastifyRequest, R = unknown>(
  spec: S,
  handler: (req: Req, reply: FastifyReply, input: Input<S>) => R,
): ((req: Req, reply: FastifyReply) => R) & { [SPEC]: S } {
  const wrapped = (req: Req, reply: FastifyReply) => {
    const input = {} as Record<string, unknown>;
    for (const key of ['body', 'query', 'params'] as const) {
      const schema = spec[key];
      if (schema) input[key] = Object.assign(() => schema.parse(req[key]), { safe: () => schema.safeParse(req[key]) });
    }
    return handler(req, reply, input as unknown as Input<S>);
  };
  return Object.assign(wrapped, { [SPEC]: spec });
}

/** The schemas a handler declared with `withInput`, if it did. */
export function declaredInput(handler: unknown): InputSpec | undefined {
  return typeof handler === 'function' ? (handler as { [SPEC]?: InputSpec })[SPEC] : undefined;
}
