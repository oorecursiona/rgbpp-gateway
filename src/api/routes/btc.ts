import { Type } from "@fastify/type-provider-typebox";
import { addressToScript, parseTxHex } from "../../btc/bitcoin.js";
import { fundingCommitment, indexerGate } from "../../builder/checks.js";
import { err, GatewayError, UpstreamError } from "../../errors.js";
import type { BtcUtxo, IndexerStatus } from "../../ports/index.js";
import { findCommitment } from "../../protocol/commitment.js";
import { gatewayVoutRole, getByCommitment } from "../../store/txs.js";
import { SingleFlight, TtlCache } from "../../util/http.js";
import { requireApp } from "../auth.js";
import type { Api, AppContext } from "../context.js";

type RgbppState = "bound" | "unbound" | "unknown";

const Txid = Type.String({ pattern: "^[0-9a-fA-F]{64}$" });
const Address = Type.Object({ address: Type.String({ minLength: 1, maxLength: 128 }) });

const TTL = {
  tip: 5_000,
  fees: 10_000,
  address: 5_000,
  txStatus: 5_000,
  tx: 10_000,
  /** Raw bytes are immutable once the txid is verified. */
  hex: 24 * 3600_000,
};

/**
 * BTC passthrough (§8, §9.5). Not a reverse proxy: one response shape whatever the
 * backend, every answer labelled with its provider and observation time, "not found"
 * (404) kept apart from "no answer" (502).
 */
export function btcRoutes(app: Api, ctx: AppContext): void {
  const auth = requireApp(ctx);
  const tags = ["btc"];
  const cache = new TtlCache();
  const flight = new SingleFlight();
  const provider = ctx.btc.name;

  async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<{ value: T; observed_at: string }> {
    const hit = cache.get<{ value: T; observed_at: string }>(key, ttl);
    if (hit) return hit;
    return flight.run(key, async () => {
      const value = await fn();
      const entry = { value, observed_at: new Date().toISOString() };
      if (value !== null && value !== undefined) cache.set(key, entry);
      return entry;
    });
  }

  const meta = (observed_at: string) => ({ provider, observed_at, stale: false });
  const checkAddress = (a: string) => addressToScript(a, ctx.config.network);

  app.get("/v1/btc/tip", { schema: { tags, summary: "Best block" }, onRequest: auth }, async () => {
    const r = await cached("tip", TTL.tip, () => ctx.btc.tip());
    return { ...r.value, ...meta(r.observed_at) };
  });

  app.get(
    "/v1/btc/fees/recommended",
    { schema: { tags, summary: "Fee rates (sat/vB) for 1 / 3 / 6 / 144 block targets; a missing tier is null" }, onRequest: auth },
    async () => {
      const r = await cached("fees", TTL.fees, () => ctx.btc.feeRates());
      return { ...r.value, ...meta(r.observed_at) };
    },
  );

  app.get(
    "/v1/btc/address/:address/balance",
    { schema: { tags, params: Address }, onRequest: auth },
    async (req) => {
      checkAddress(req.params.address);
      const r = await cached(`bal:${req.params.address}`, TTL.address, () => ctx.btc.addressBalance(req.params.address));
      return {
        address: req.params.address,
        confirmed: r.value.confirmed.toString(),
        unconfirmed: r.value.unconfirmed.toString(),
        utxo_count: r.value.utxoCount,
        ...meta(r.observed_at),
      };
    },
  );

  app.get(
    "/v1/btc/address/:address/utxos",
    {
      schema: {
        tags,
        summary: "UTXOs with a three-state RGB++ binding label",
        description:
          "`unbound` is not a safety guarantee: no CKB tip probe is made and Ordinals / Runes are not recognised. `unbound` excludes `unknown`.",
        params: Address,
        querystring: Type.Object({
          rgbpp: Type.Optional(Type.Union([Type.Literal("bound"), Type.Literal("unbound"), Type.Literal("unknown")])),
          only_confirmed: Type.Optional(Type.Boolean({ default: false })),
          min_satoshi: Type.Optional(Type.Integer({ minimum: 0 })),
        }),
      },
      onRequest: auth,
    },
    async (req) => {
      const { address } = req.params;
      checkAddress(address);
      const r = await cached(`utxo:${address}`, TTL.address, () => ctx.btc.addressUtxos(address));
      let utxos: BtcUtxo[] = r.value;
      if (req.query.only_confirmed) utxos = utxos.filter((u) => u.status.confirmed);
      if (req.query.min_satoshi !== undefined) utxos = utxos.filter((u) => u.value >= req.query.min_satoshi!);

      const { labels, status } = await annotate(ctx, utxos);
      let out = utxos.map((u, i) => ({
        txid: u.txid,
        vout: u.vout,
        value: String(u.value),
        status: u.status.confirmed
          ? { confirmed: true, block_height: u.status.block_height, block_hash: u.status.block_hash }
          : { confirmed: false },
        rgbpp: labels[i]!,
      }));
      if (req.query.rgbpp) out = out.filter((u) => u.rgbpp === req.query.rgbpp);
      return {
        address,
        utxos: out,
        rgbpp_view: {
          checks: ["index", "gateway_in_flight", "funding_commitment"],
          not_checked: ["ckb_tip", "other_btc_assets"],
          indexed_to: status?.ckb.indexed_to ?? null,
          target: status?.ckb.target ?? null,
          observed_at: new Date().toISOString(),
        },
        ...meta(r.observed_at),
      };
    },
  );

  app.get(
    "/v1/btc/address/:address/txs",
    { schema: { tags, params: Address, querystring: Type.Object({ cursor: Type.Optional(Txid) }) }, onRequest: auth },
    async (req) => {
      checkAddress(req.params.address);
      const txs = await ctx.btc.addressTxs(req.params.address, req.query.cursor);
      const confirmed = txs.filter((t) => t.status.confirmed);
      // Esplora pages confirmed history 25 at a time; a full page may have more behind it.
      const next_cursor = confirmed.length >= 25 ? confirmed[confirmed.length - 1]!.txid : null;
      return { txs, next_cursor, ...meta(new Date().toISOString()) };
    },
  );

  app.get("/v1/btc/tx/:txid", { schema: { tags, params: Type.Object({ txid: Txid }) }, onRequest: auth }, async (req) => {
    const txid = req.params.txid.toLowerCase();
    const r = await cached(`tx:${txid}`, TTL.tx, () => ctx.btc.getTx(txid));
    if (!r.value) throw err("not_found", "transaction not found");
    const t = r.value;
    return { txid: t.txid, version: t.version, locktime: t.locktime, vin: t.vin, vout: t.vout, fee: t.fee ?? null, weight: t.weight ?? null, status: t.status, ...meta(r.observed_at) };
  });

  app.get("/v1/btc/tx/:txid/hex", { schema: { tags, params: Type.Object({ txid: Txid }) }, onRequest: auth }, async (req) => {
    const txid = req.params.txid.toLowerCase();
    const r = await cached(`hex:${txid}`, TTL.hex, async () => {
      const hex = await ctx.btc.getTxHex(txid);
      if (!hex) return null;
      // Verify before caching: only verified bytes are immutable.
      let decoded: string;
      try {
        decoded = parseTxHex(hex).getId();
      } catch {
        throw new UpstreamError("btc", "data source returned undecodable transaction bytes");
      }
      if (decoded !== txid) throw new UpstreamError("btc", "data source returned a different transaction");
      return hex;
    });
    if (!r.value) throw err("not_found", "transaction not found");
    return { hex: r.value, ...meta(r.observed_at) };
  });

  app.get("/v1/btc/tx/:txid/status", { schema: { tags, params: Type.Object({ txid: Txid }) }, onRequest: auth }, async (req) => {
    const txid = req.params.txid.toLowerCase();
    const r = await cached(`st:${txid}`, TTL.txStatus, () => ctx.btc.getTxStatus(txid));
    if (!r.value) throw err("not_found", "transaction not found");
    const s = r.value;
    return {
      seen: true,
      confirmed: s.confirmed,
      block_height: s.block_height ?? null,
      block_hash: s.block_hash ?? null,
      ...meta(r.observed_at),
    };
  });

  app.get(
    "/v1/btc/tx/:txid/outspends",
    { schema: { tags, summary: "Spend status of each output: unspent / spent (with spender) / unknown", params: Type.Object({ txid: Txid }) }, onRequest: auth },
    async (req) => {
      const txid = req.params.txid.toLowerCase();
      const list = await ctx.btc.outspends(txid);
      if (list.length === 0) throw err("not_found", "transaction not found");
      return {
        txid,
        outspends: list.map((o, vout) =>
          o.status === "spent"
            ? { vout, status: "spent", spender: { txid: o.txid, vin: o.vin, confirmed: o.confirmed, block_height: o.block_height ?? null, block_hash: o.block_hash ?? null } }
            : { vout, status: o.status },
        ),
        ...meta(new Date().toISOString()),
      };
    },
  );

  app.post(
    "/v1/btc/tx",
    { schema: { tags, summary: "Broadcast a raw transaction", body: Type.Object({ tx_hex: Type.String({ pattern: "^[0-9a-fA-F]+$" }) }) }, onRequest: auth },
    async (req) => {
      const tx = parseTxHex(req.body.tx_hex);
      let txid: string;
      try {
        txid = await ctx.btc.broadcast(req.body.tx_hex.toLowerCase());
      } catch (e) {
        // The node answered and refused: that is the caller's transaction, not an outage.
        if (e instanceof UpstreamError && e.httpStatus !== undefined && e.httpStatus >= 400 && e.httpStatus < 500) {
          throw err("bad_request", `transaction rejected: ${e.message}`);
        }
        throw e;
      }
      cache.delete(`st:${txid}`);
      cache.delete(`tx:${txid}`);
      await broadcastHook(ctx, tx.outs.map((o) => o.script));
      return { txid, ...meta(new Date().toISOString()) };
    },
  );
}

/**
 * Broadcast hook (§6.3): a broadcast carrying the commitment of one of our records
 * wakes that record so the tracker adopts it — through the same validator as every
 * other path. Nothing is created here, and no sponsorship task starts.
 */
async function broadcastHook(ctx: AppContext, scripts: Uint8Array[]): Promise<void> {
  const commitment = findCommitment(scripts);
  if (!commitment) return;
  try {
    const rec = await getByCommitment(ctx.db, ctx.config.network, commitment);
    if (rec && (rec.state === "built" || rec.state === "expired" || rec.state === "cancelled")) {
      await ctx.db.query("UPDATE rgbpp_txs SET next_check_at = now() WHERE id = $1", [rec.id]);
    }
  } catch (e) {
    ctx.log?.warn({ err: String(e) }, "broadcast hook failed");
  }
}

/**
 * Three-state RGB++ label per UTXO (§8). Conservative: whenever a check cannot
 * conclude, the answer is `unknown`, never `unbound`.
 */
async function annotate(ctx: AppContext, utxos: BtcUtxo[]): Promise<{ labels: RgbppState[]; status?: IndexerStatus }> {
  const labels: RgbppState[] = utxos.map(() => "unknown");
  if (utxos.length === 0) return { labels };

  let status: IndexerStatus | undefined;
  let indexOk = true;
  try {
    status = await ctx.indexer.status();
    await indexerGate(ctx);
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    indexOk = false;
  }

  // Check 1: index view, batched.
  const indexed: (boolean | undefined)[] = utxos.map(() => undefined);
  if (indexOk) {
    try {
      for (let i = 0; i < utxos.length; i += 200) {
        const chunk = utxos.slice(i, i + 200);
        const res = await ctx.indexer.cellsBatch(chunk.map((u) => `${u.txid}:${u.vout}`));
        chunk.forEach((_, j) => (indexed[i + j] = (res[j]?.length ?? 0) > 0));
      }
    } catch (e) {
      if (!(e instanceof GatewayError)) throw e;
    }
  }

  const commitments = new Map<string, Promise<string | null | "unknown">>();
  const resolutions = new Map<string, Promise<string | undefined>>();
  await Promise.all(
    utxos.map(async (u, i) => {
      try {
        // Check 2: our own in-flight records.
        const role = await gatewayVoutRole(ctx.db, ctx.config.network, u.txid, u.vout);
        if (role === "binding" || indexed[i] === true) {
          labels[i] = "bound";
          return;
        }
        if (indexed[i] !== false) return; // index could not answer
        // Check 4: a funding tx with an RGB++ commitment whose CKB side is not indexed yet.
        if (!commitments.has(u.txid)) commitments.set(u.txid, fundingCommitment(ctx, u.txid));
        const c = await commitments.get(u.txid)!;
        if (c === "unknown") return;
        if (c !== null && role !== "change") {
          if (!resolutions.has(u.txid)) {
            resolutions.set(u.txid, ctx.indexer.transaction(u.txid).then((t) => t?.resolution.state));
          }
          if ((await resolutions.get(u.txid)!) !== "indexed") return;
        }
        labels[i] = "unbound";
      } catch (e) {
        if (!(e instanceof GatewayError)) throw e;
      }
    }),
  );
  return { labels, status };
}
