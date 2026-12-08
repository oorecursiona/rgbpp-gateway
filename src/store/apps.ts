import { createHash, randomBytes } from "node:crypto";
import type { AppPolicy } from "../builder/udt-transfer.js";
import type { Queryable } from "./db.js";

export const hashApiKey = (key: string) => createHash("sha256").update(key).digest();

function toPolicy(r: Record<string, any>): AppPolicy & { name: string } {
  return {
    id: r.id,
    name: r.name,
    policy_version: r.policy_version,
    sponsor_enabled: r.sponsor_enabled,
    max_fee_per_tx: BigInt(r.max_fee_per_tx),
    daily_tx_limit: r.daily_tx_limit,
    min_required_confirmations: r.min_required_confirmations,
  };
}

export async function appByApiKey(q: Queryable, apiKey: string) {
  const r = await q.query("SELECT * FROM apps WHERE api_key_sha256 = $1", [hashApiKey(apiKey)]);
  return r.rows[0] ? toPolicy(r.rows[0]) : undefined;
}

export async function appById(q: Queryable, id: string) {
  const r = await q.query("SELECT * FROM apps WHERE id = $1", [id]);
  return r.rows[0] ? toPolicy(r.rows[0]) : undefined;
}

/** Creates an application and returns its API key. The key is stored only as a hash. */
export async function createApp(
  q: Queryable,
  a: { id: string; name: string; maxFeePerTx?: bigint; dailyTxLimit?: number; apiKey?: string },
): Promise<string> {
  const key = a.apiKey ?? `rgbpp_${randomBytes(24).toString("base64url")}`;
  await q.query(
    `INSERT INTO apps (id, name, api_key_sha256, max_fee_per_tx, daily_tx_limit) VALUES ($1, $2, $3, $4, $5)`,
    [a.id, a.name, hashApiKey(key), (a.maxFeePerTx ?? 100_000_000n).toString(), a.dailyTxLimit ?? 10_000],
  );
  return key;
}
