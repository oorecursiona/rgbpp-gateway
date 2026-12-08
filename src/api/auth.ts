import type { FastifyReply, FastifyRequest } from "fastify";
import { err } from "../errors.js";
import { appByApiKey } from "../store/apps.js";
import type { AppContext, GatewayApp } from "./context.js";

/**
 * `Authorization: Bearer <api-key>` (§9.1, §12). The key identifies the application;
 * `app_id` is never taken from the request. The key itself is never logged.
 */
export function requireApp(ctx: AppContext) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const h = req.headers.authorization;
    const m = typeof h === "string" ? /^Bearer\s+(\S+)$/i.exec(h) : null;
    if (!m) throw err("unauthorized", "missing or malformed Authorization: Bearer <api-key>");
    const app = await appByApiKey(ctx.db, m[1]!);
    if (!app) throw err("unauthorized", "invalid API key");
    req.gatewayApp = app;
  };
}

export function appOf(req: FastifyRequest): GatewayApp {
  if (!req.gatewayApp) throw err("unauthorized", "not authenticated");
  return req.gatewayApp;
}

export function idempotencyKey(req: FastifyRequest): string {
  const k = req.headers["idempotency-key"];
  if (typeof k !== "string" || k.length === 0 || k.length > 200) {
    throw err("bad_request", "Idempotency-Key header is required (1–200 characters)");
  }
  return k;
}
