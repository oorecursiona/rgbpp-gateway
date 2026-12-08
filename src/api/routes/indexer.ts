import type { FastifyReply, FastifyRequest } from "fastify";
import { requireApp } from "../auth.js";
import type { Api, AppContext } from "../context.js";

/**
 * Indexer read-only routes, same paths, parameters and DTOs (§8). `refresh` and
 * `anomalies` are deliberately absent. Fastify needs `::` for a literal colon.
 */
const GET_ROUTES = [
  "/v1/rgbpp/assets",
  "/v1/rgbpp/assets/by-btc-address/:address",
  "/v1/rgbpp/balance/by-btc-address/:address",
  "/v1/rgbpp/cells/by-btc-txid/:txid",
  "/v1/rgbpp/cells/by-btc-utxo/:txid/:vout",
  "/v1/rgbpp/cells/by-ckb-out-point/:tx_hash/:index",
  "/v1/rgbpp/activity/by-btc-address/:address",
  "/v1/rgbpp/transitions",
  "/v1/rgbpp/transitions/:tx_hash",
  "/v1/rgbpp/transactions/:txid",
];

const POST_ROUTES = ["/v1/rgbpp/assets::batch", "/v1/rgbpp/cells::batch", "/v1/rgbpp/transitions::batch"];

export function indexerRoutes(app: Api, ctx: AppContext): void {
  const auth = requireApp(ctx);
  const schema = { tags: ["indexer"], summary: "rgbpp-indexer passthrough (see docs/indexer-openapi.json)" };

  const forward = (method: "GET" | "POST") => async (req: FastifyRequest, reply: FastifyReply) => {
    const [path, query] = req.url.split("?", 2) as [string, string | undefined];
    const res = await ctx.indexer.forward({ method, path, query, body: method === "POST" ? req.body : undefined });
    return reply.code(res.status).send(res.body);
  };

  for (const url of GET_ROUTES) app.get(url, { schema, onRequest: auth }, forward("GET"));
  for (const url of POST_ROUTES) app.post(url, { schema, onRequest: auth }, forward("POST"));
}
