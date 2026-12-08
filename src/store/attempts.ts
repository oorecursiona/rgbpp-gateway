import type { JsonRpcTransaction } from "../ckb/json.js";
import type { Queryable } from "./db.js";

export type AttemptStatus = "created" | "sent" | "send_unknown" | "pending" | "committed" | "rejected" | "dead";

export interface Attempt {
  tx_id: string;
  seq: number;
  ckb_tx_hash: string;
  raw_tx: JsonRpcTransaction;
  btc_txid: string;
  spv_client_out_point: string;
  paymaster_cells: string[];
  fee: string;
  fee_rate: string;
  status: AttemptStatus;
  reject_reason: string | null;
  sent_at: Date | null;
  observed_at: Date | null;
  block_number: string | null;
  block_hash: string | null;
}

function row(r: Record<string, any>): Attempt {
  return {
    ...r,
    raw_tx: typeof r.raw_tx === "string" ? JSON.parse(r.raw_tx) : r.raw_tx,
    fee: String(r.fee),
    fee_rate: String(r.fee_rate),
    block_number: r.block_number == null ? null : String(r.block_number),
  } as Attempt;
}

export async function listAttempts(q: Queryable, txId: string): Promise<Attempt[]> {
  const r = await q.query("SELECT * FROM ckb_attempts WHERE tx_id = $1 ORDER BY seq", [txId]);
  return r.rows.map(row);
}

export async function insertAttempt(q: Queryable, a: Omit<Attempt, "seq" | "sent_at" | "observed_at" | "block_number" | "block_hash" | "reject_reason">): Promise<number> {
  const r = await q.query<{ seq: number }>(
    `INSERT INTO ckb_attempts (tx_id, seq, ckb_tx_hash, raw_tx, btc_txid, spv_client_out_point, paymaster_cells, fee, fee_rate, status)
     VALUES ($1, COALESCE((SELECT max(seq) FROM ckb_attempts WHERE tx_id = $1), 0) + 1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING seq`,
    [a.tx_id, a.ckb_tx_hash, JSON.stringify(a.raw_tx), a.btc_txid, a.spv_client_out_point, a.paymaster_cells, a.fee, a.fee_rate, a.status],
  );
  return r.rows[0]!.seq;
}

export async function setAttemptStatus(
  q: Queryable,
  txId: string,
  seq: number,
  status: AttemptStatus,
  extra: { reason?: string; blockNumber?: bigint; blockHash?: string; sent?: boolean } = {},
): Promise<void> {
  await q.query(
    `UPDATE ckb_attempts SET status = $3, reject_reason = COALESCE($4, reject_reason),
            block_number = COALESCE($5, block_number), block_hash = COALESCE($6, block_hash),
            sent_at = CASE WHEN $7 THEN now() ELSE sent_at END, observed_at = now()
      WHERE tx_id = $1 AND seq = $2`,
    [txId, seq, status, extra.reason ?? null, extra.blockNumber?.toString() ?? null, extra.blockHash ?? null, extra.sent ?? false],
  );
}
