import { PaymasterPool } from "../../paymaster/pool.js";
import { lastUpstreamErrors, type Api, type AppContext } from "../context.js";

const NON_TERMINAL = ["built", "submitted", "btc_pending", "btc_confirmed", "ckb_pending", "ckb_committed", "needs_attention"];

export function metaRoutes(app: Api, ctx: AppContext): void {
  const tags = ["meta"];
  const pub = { security: [] as Record<string, string[]>[] };
  const pool = ctx.pool ?? new PaymasterPool(ctx.db, ctx.config.network);

  app.get("/health", { schema: { tags, ...pub, summary: "Process liveness" } }, async () => ({ status: "ok" }));

  app.get(
    "/ready",
    { schema: { tags, ...pub, summary: "Whether dependencies and configuration allow serving; creation can be off while reads work" } },
    async (_req, reply) => {
      const checks: Record<string, { ok: boolean; error?: string }> = {};
      try {
        await ctx.db.query("SELECT 1");
        checks.database = { ok: true };
      } catch (e) {
        checks.database = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      try {
        const s = await ctx.indexer.status();
        checks.indexer = s.network === ctx.config.network ? { ok: true } : { ok: false, error: `indexer follows ${s.network}` };
      } catch (e) {
        checks.indexer = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      checks.config = ctx.config.protocol.xudt.length > 0 ? { ok: true } : { ok: false, error: "no [[assets.xudt]] configured" };
      const ready = checks.database.ok;
      const transactions_enabled = ready && checks.indexer.ok && checks.config.ok && ctx.config.paymaster.enabled;
      return reply.code(ready ? 200 : 503).send({ ready, transactions_enabled, checks });
    },
  );

  app.get("/status", { schema: { tags, ...pub, summary: "Gateway and upstream status" } }, async () => {
    const [indexer, btcTip, counts, oldest, poolStats] = await Promise.all([
      ctx.indexer.status().then(
        (s) => ({
          network: s.network,
          indexed_to: s.ckb.indexed_to,
          target: s.ckb.target,
          index_gap: s.ckb.target == null ? null : s.ckb.target - s.ckb.indexed_to,
          updated_at: s.ckb.updated_at,
          last_error: s.ckb.last_error,
        }),
        (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }),
      ),
      ctx.btc.tip().then(
        (t) => ({ provider: ctx.btc.name, ...t }),
        (e: unknown) => ({ provider: ctx.btc.name, error: e instanceof Error ? e.message : String(e) }),
      ),
      ctx.db.query<{ state: string; n: string }>("SELECT state, count(*) AS n FROM rgbpp_txs WHERE network = $1 GROUP BY state", [ctx.config.network]),
      ctx.db.query<{ age: string | null }>(
        "SELECT extract(epoch FROM now() - min(created_at))::text AS age FROM rgbpp_txs WHERE network = $1 AND state = ANY($2)",
        [ctx.config.network, NON_TERMINAL],
      ),
      pool.stats().catch(() => ({})),
    ]);
    const free = (poolStats as Record<string, { count: number }>).free?.count ?? 0;
    return {
      network: ctx.config.network,
      deployment_id: ctx.config.protocol.deploymentId,
      indexer,
      btc: btcTip,
      transactions: {
        by_state: Object.fromEntries(counts.rows.map((r) => [r.state, Number(r.n)])),
        oldest_unfinished_age_secs: oldest.rows[0]?.age == null ? null : Math.floor(Number(oldest.rows[0].age)),
      },
      paymaster: {
        enabled: ctx.config.paymaster.enabled,
        pool: poolStats,
        low_watermark: ctx.config.paymaster.poolLowWatermark,
        below_watermark: free < ctx.config.paymaster.poolLowWatermark,
      },
      upstream_errors: Object.fromEntries(lastUpstreamErrors),
    };
  });

  app.get("/v1/capabilities", { schema: { tags, ...pub, summary: "What this deployment supports" } }, async () => ({
    network: ctx.config.network,
    deployment_id: ctx.config.protocol.deploymentId,
    kinds: ["udt_transfer"],
    assets: { xudt: ctx.config.protocol.xudt.map((x) => ({ code_hash: x.codeHash, hash_type: x.hashType })) },
    address_types: ["p2wpkh", "p2tr"],
    sponsorship: {
      ckb_fee: ctx.config.paymaster.enabled ? "sponsored" : "unavailable",
      capacity_subsidy: false,
      max_fee_per_tx: ctx.config.paymaster.maxFeePerTx.toString(),
    },
    confirmations: {
      btc_required_before_proof: ctx.config.btc.requiredConfirmations,
      btc_success: ctx.config.btc.successConfirmations,
      ckb_success: ctx.config.ckb.successConfirmations,
      post_completion_watch: ctx.config.btc.postCompletionWatch,
    },
    limits: {
      build_ttl_secs: ctx.config.builder.buildTtlSecs,
      max_active_builds_per_address: ctx.config.builder.maxActiveBuildsPerAddress,
      max_active_builds_per_app: ctx.config.builder.maxActiveBuildsPerApp,
      max_recipients: 254,
      max_committed_cells: 255,
      request_body_bytes: ctx.config.api.requestBodyLimit,
      btc_max_fee_rate: ctx.config.btc.maxFeeRate,
    },
    known_limitations: [
      "Only RGB++ bindings are recognised. Ordinals, Runes and other UTXO-bound assets are invisible to the gateway: addresses holding them must pass btc.funding_outpoints.",
      "UTXOs carrying Spore, cluster or unknown type scripts next to xUDT are refused (unsupported_asset).",
      "Chained builds are not supported: outputs become spendable once the CKB side is committed.",
      "Reservations are exclusive per application only; across applications the chain decides.",
    ],
  }));

  app.get("/openapi.json", { schema: { hide: true } }, async () => app.swagger());
}
