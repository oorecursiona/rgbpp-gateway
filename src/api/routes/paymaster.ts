import { appOf, requireApp } from "../auth.js";
import type { Api, AppContext } from "../context.js";

export function paymasterRoutes(app: Api, ctx: AppContext): void {
  app.get(
    "/v1/paymaster",
    { schema: { tags: ["paymaster"], summary: "This application's sponsorship policy and remaining quota" }, onRequest: requireApp(ctx) },
    async (req) => {
      const a = appOf(req);
      const used = await ctx.db.query<{ n: string }>(
        "SELECT count(*) AS n FROM paymaster_ledger WHERE app_id = $1 AND period = current_date AND (reserved OR settled_fee IS NOT NULL)",
        [a.id],
      );
      const cap = a.max_fee_per_tx < ctx.config.paymaster.maxFeePerTx ? a.max_fee_per_tx : ctx.config.paymaster.maxFeePerTx;
      return {
        fee_sponsorship: {
          enabled: ctx.config.paymaster.enabled && a.sponsor_enabled,
          max_fee_per_tx: cap.toString(),
          daily_tx_limit: a.daily_tx_limit,
          daily_tx_used: Number(used.rows[0]!.n),
        },
        capacity_subsidy: { enabled: false },
      };
    },
  );
}
