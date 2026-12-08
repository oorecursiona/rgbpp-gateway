import { Type } from "@fastify/type-provider-typebox";
import { ALL_STATES } from "../../domain.js";
import { err } from "../../errors.js";
import type { SubmitRequest } from "../../service/transactions.js";
import { listAttempts } from "../../store/attempts.js";
import { getByBtcTxid, getTx, listEvents, listTxs } from "../../store/txs.js";
import { bytesToHex } from "../../util/bytes.js";
import { appOf, idempotencyKey, requireApp } from "../auth.js";
import type { Api, AppContext } from "../context.js";

const Hex = (n?: number) => Type.String({ pattern: n ? `^0x[0-9a-fA-F]{${n}}$` : "^0x([0-9a-fA-F]{2})*$" });
const Decimal = Type.String({ pattern: "^[0-9]+$", description: "decimal string" });
const Txid = Type.String({ pattern: "^[0-9a-fA-F]{64}$" });

export const UdtTransferBody = Type.Object(
  {
    kind: Type.Literal("udt_transfer"),
    from: Type.Object({
      btc_address: Type.String({ minLength: 1, maxLength: 128 }),
      btc_pubkey: Type.Optional(Type.String({ pattern: "^(0x)?([0-9a-fA-F]{64}|[0-9a-fA-F]{66})$", description: "compressed or x-only; required for P2TR" })),
    }),
    asset: Type.Object({
      type_hash: Type.Optional(Hex(64)),
      type_script: Type.Optional(
        Type.Object({
          code_hash: Hex(64),
          hash_type: Type.Union([Type.Literal("type"), Type.Literal("data"), Type.Literal("data1"), Type.Literal("data2")]),
          args: Hex(),
        }),
      ),
    }),
    to: Type.Array(Type.Object({ btc_address: Type.String({ minLength: 1, maxLength: 128 }), amount: Decimal }), { minItems: 1, maxItems: 254 }),
    btc: Type.Optional(
      Type.Object({
        fee_rate: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "sat/vB" })),
        max_fee: Type.Optional(Decimal),
        funding_outpoints: Type.Optional(Type.Array(Type.String({ pattern: "^[0-9a-fA-F]{64}:[0-9]+$" }), { maxItems: 100 })),
        change_address: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      }),
    ),
    required_confirmations: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  { description: "Assembly intent. Only `udt_transfer` is supported in P1." },
);

const SubmitBody = Type.Object(
  {
    signed_psbt: Type.Optional(Type.String({ minLength: 1, description: "hex or base64" })),
    btc_tx_hex: Type.Optional(Type.String({ pattern: "^[0-9a-fA-F]+$" })),
    btc_txid: Type.Optional(Txid),
  },
  { description: "Exactly one of signed_psbt, btc_tx_hex, btc_txid." },
);

const IdParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 64 }) });

const ListQuery = Type.Object({
  btc_address: Type.Optional(Type.String({ maxLength: 128 })),
  state: Type.Optional(Type.Array(Type.Union(ALL_STATES.map((s) => Type.Literal(s))))),
  kind: Type.Optional(Type.String({ maxLength: 32 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })),
  cursor: Type.Optional(Type.String({ maxLength: 256 })),
});

const IdemHeader = Type.Object({ "idempotency-key": Type.Optional(Type.String()) });

function decodeCursor(c: string): { at: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as { at?: unknown; id?: unknown };
    if (typeof v.at === "string" && typeof v.id === "string" && !Number.isNaN(Date.parse(v.at))) return { at: v.at, id: v.id };
  } catch {
    // fall through
  }
  throw err("bad_request", "invalid cursor");
}

export function transactionRoutes(app: Api, ctx: AppContext): void {
  const auth = requireApp(ctx);
  const tags = ["transactions"];

  app.post(
    "/v1/transactions",
    {
      schema: { tags, summary: "Assemble a transaction and return its PSBT", headers: IdemHeader, body: UdtTransferBody },
      onRequest: auth,
      // A clear "not supported" beats a schema error for kinds of later phases.
      preValidation: async (req) => {
        const kind = (req.body as { kind?: unknown } | undefined)?.kind;
        if (typeof kind === "string" && kind !== "udt_transfer") {
          throw err("bad_request", `kind ${kind} is not supported yet`, { supported: ["udt_transfer"] });
        }
      },
    },
    async (req, reply) => {
      const key = idempotencyKey(req);
      const out = await ctx.service.create(appOf(req), key, req.body);
      return reply.code(out.status).send(out.body);
    },
  );

  app.post(
    "/v1/transactions::import",
    { schema: { tags, summary: "Import an externally assembled transaction (P2)" }, onRequest: auth },
    async () => {
      throw err("bad_request", "POST /v1/transactions:import is not supported yet");
    },
  );

  app.post(
    "/v1/transactions/:id/submit",
    { schema: { tags, summary: "Submit the signed BTC transaction", params: IdParams, headers: IdemHeader, body: SubmitBody }, onRequest: auth },
    async (req, reply) => {
      const key = idempotencyKey(req);
      const b = req.body;
      const given = (["signed_psbt", "btc_tx_hex", "btc_txid"] as const).filter((k) => b[k] !== undefined);
      if (given.length !== 1) throw err("bad_request", "give exactly one of signed_psbt, btc_tx_hex, btc_txid");
      const body = { [given[0]!]: b[given[0]!] } as SubmitRequest;
      const out = await ctx.service.submit(appOf(req), req.params.id, key, body);
      return reply.code(out.status).send(out.body);
    },
  );

  app.post(
    "/v1/transactions/:id/cancel",
    { schema: { tags, summary: "Cancel a transaction that has not been broadcast", params: IdParams }, onRequest: auth },
    async (req) => ctx.service.cancel(appOf(req), req.params.id),
  );

  app.get(
    "/v1/transactions/by-btc-txid/:txid",
    { schema: { tags, summary: "Find a transaction by its BTC txid", params: Type.Object({ txid: Txid }) }, onRequest: auth },
    async (req) => {
      const rec = await getByBtcTxid(ctx.db, ctx.config.network, req.params.txid.toLowerCase(), appOf(req).id);
      if (!rec) throw err("not_found", "transaction not found");
      return ctx.service.view(rec);
    },
  );

  app.get(
    "/v1/transactions/:id",
    { schema: { tags, summary: "Transaction status", params: IdParams }, onRequest: auth },
    async (req) => {
      const rec = await getTx(ctx.db, req.params.id, appOf(req).id);
      if (!rec) throw err("not_found", "transaction not found");
      return ctx.service.view(rec);
    },
  );

  app.get(
    "/v1/transactions",
    { schema: { tags, summary: "List this application's transactions, newest first", querystring: ListQuery }, onRequest: auth },
    async (req) => {
      const q = req.query;
      const limit = q.limit ?? 50;
      const recs = await listTxs(ctx.db, appOf(req).id, {
        btcAddress: q.btc_address,
        states: q.state,
        kind: q.kind,
        limit,
        cursor: q.cursor ? decodeCursor(q.cursor) : undefined,
      });
      let next_cursor: string | null = null;
      const last = recs[recs.length - 1];
      if (last && recs.length === limit) {
        // Microsecond precision from the database: a millisecond Date would skip rows.
        const r = await ctx.db.query<{ at: string }>(
          `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM rgbpp_txs WHERE id = $1`,
          [last.id],
        );
        next_cursor = Buffer.from(JSON.stringify({ at: r.rows[0]!.at, id: last.id })).toString("base64url");
      }
      return { transactions: await Promise.all(recs.map((r) => ctx.service.view(r))), next_cursor };
    },
  );

  app.get(
    "/v1/transactions/:id/events",
    { schema: { tags, summary: "State transition log", params: IdParams }, onRequest: auth },
    async (req) => {
      const rec = await getTx(ctx.db, req.params.id, appOf(req).id);
      if (!rec) throw err("not_found", "transaction not found");
      return { events: await listEvents(ctx.db, rec.id) };
    },
  );

  app.get(
    "/v1/transactions/:id/recovery-bundle",
    { schema: { tags, summary: "Everything needed to finish the CKB side without this gateway", params: IdParams }, onRequest: auth },
    async (req) => {
      const rec = await getTx(ctx.db, req.params.id, appOf(req).id);
      if (!rec) throw err("not_found", "transaction not found");
      const [outputs, inputs, attempts] = await Promise.all([
        ctx.db.query<{ idx: number; btc_vout: number | null; btc_address: string | null; carried: boolean; change: boolean }>(
          "SELECT idx, btc_vout, btc_address, carried, change FROM rgbpp_tx_outputs WHERE tx_id = $1 ORDER BY idx",
          [rec.id],
        ),
        ctx.db.query<{ idx: number; ckb_out_point: string; btc_outpoint: string; carried: boolean }>(
          "SELECT idx, ckb_out_point, btc_outpoint, carried FROM rgbpp_tx_inputs WHERE tx_id = $1 ORDER BY idx",
          [rec.id],
        ),
        listAttempts(ctx.db, rec.id),
      ]);
      return {
        id: rec.id,
        kind: rec.kind,
        network: rec.network,
        deployment_id: rec.deployment_id,
        state: rec.state,
        commitment: rec.commitment,
        ckb_virtual_tx: rec.ckb_virtual_tx,
        btc: {
          psbt_unsigned_hex: bytesToHex(rec.psbt_unsigned),
          txid: rec.btc_txid,
          signed_tx_hex: rec.btc_raw_tx ? bytesToHex(rec.btc_raw_tx) : null,
        },
        rgbpp_inputs: inputs.rows.map((i) => ({ index: i.idx, ckb_out_point: i.ckb_out_point, btc_out_point: i.btc_outpoint, carried: i.carried })),
        output_bindings: outputs.rows.map((o) => ({ index: o.idx, btc_vout: o.btc_vout, btc_address: o.btc_address, carried: o.carried, change: o.change })),
        ckb_attempts: attempts.map((a) => ({ seq: a.seq, ckb_tx_hash: a.ckb_tx_hash, status: a.status, btc_txid: a.btc_txid, raw_tx: a.raw_tx })),
      };
    },
  );
}
