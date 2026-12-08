import swagger from "@fastify/swagger";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import Fastify, { type FastifyError, type FastifyServerOptions } from "fastify";
import { randomUUID } from "node:crypto";
import { GatewayError, UpstreamError, type ErrorKind } from "../errors.js";
import { lastUpstreamErrors, type Api, type AppContext } from "./context.js";
import { btcRoutes } from "./routes/btc.js";
import { indexerRoutes } from "./routes/indexer.js";
import { metaRoutes } from "./routes/meta.js";
import { paymasterRoutes } from "./routes/paymaster.js";
import { transactionRoutes } from "./routes/transactions.js";

export type { AppContext } from "./context.js";

function errorBody(kind: ErrorKind, message: string, retryable: boolean, details: unknown, requestId: string) {
  return { error: { kind, message, retryable, details: details ?? {} }, request_id: requestId };
}

function kindForStatus(status: number): ErrorKind {
  if (status === 401) return "unauthorized";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  return "bad_request";
}

export async function buildApp(ctx: AppContext, opts: { logger?: FastifyServerOptions["logger"] } = {}): Promise<Api> {
  const app = Fastify({
    logger: opts.logger ?? false,
    bodyLimit: ctx.config.api.requestBodyLimit,
    genReqId: () => randomUUID(),
    // Fastify's default request log carries method, url and status only — never
    // headers (API keys) or bodies (PSBTs).
    requestIdHeader: false,
  }).withTypeProvider<TypeBoxTypeProvider>() as unknown as Api;

  await app.register(swagger, {
    openapi: {
      openapi: "3.0.3",
      info: {
        title: "rgbpp-gateway",
        version: "0.1.0",
        description: "Transaction gateway for RGB++ applications (docs/fable-design.md). Generated from route definitions.",
      },
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
      security: [{ bearer: [] }],
    },
  });

  app.setErrorHandler((error: FastifyError | GatewayError | Error, req, reply) => {
    if (error instanceof GatewayError) {
      if (error instanceof UpstreamError) {
        lastUpstreamErrors.set(error.upstream, { message: error.message, at: new Date().toISOString() });
      }
      if (error.retryAfterSecs !== undefined) reply.header("Retry-After", String(error.retryAfterSecs));
      else if (error.kind === "upstream_unavailable") reply.header("Retry-After", "5");
      if (error.status >= 500) req.log.warn({ kind: error.kind, msg: error.message }, "request failed");
      return reply.code(error.status).send(errorBody(error.kind, error.message, error.retryable, error.details, req.id));
    }
    const fe = error as FastifyError;
    if (fe.validation) {
      return reply.code(400).send(errorBody("bad_request", fe.message, false, { validation: fe.validation.map((v) => ({ path: v.instancePath, message: v.message })) }, req.id));
    }
    if (typeof fe.statusCode === "number" && fe.statusCode >= 400 && fe.statusCode < 500) {
      const kind = kindForStatus(fe.statusCode);
      return reply.code(kind === "bad_request" ? 400 : fe.statusCode).send(errorBody(kind, fe.message, kind === "rate_limited", undefined, req.id));
    }
    req.log.error({ err: error instanceof Error ? error.stack : String(error) }, "unhandled error");
    return reply.code(500).send(errorBody("internal", "internal error", true, undefined, req.id));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(errorBody("not_found", `no route ${req.method} ${req.url.split("?")[0]}`, false, undefined, req.id));
  });

  metaRoutes(app, ctx);
  transactionRoutes(app, ctx);
  paymasterRoutes(app, ctx);
  btcRoutes(app, ctx);
  indexerRoutes(app, ctx);
  return app;
}
