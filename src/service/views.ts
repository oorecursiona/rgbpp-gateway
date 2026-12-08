import type { TxRecord } from "../domain.js";
import type { Attempt } from "../store/attempts.js";

export interface TxView {
  id: string;
  kind: string;
  state: string;
  version: number;
  waiting_for: unknown;
  expires_at: string | null;
  btc: {
    txid: string | null;
    confirmations: number;
    required_confirmations: number;
    block_height: number | null;
    block_hash: string | null;
    observed_at: string | null;
    stale: boolean;
  };
  ckb: {
    tx_hash: string | null;
    final: boolean;
    attempts: { seq: number; tx_hash: string; status: string; reject_reason: string | null }[];
    block_number: number | null;
    confirmations: number;
  };
  indexer: unknown;
  settlement: unknown;
  paymaster: { sponsored: boolean; fee_cap: string; fee: string | null; capacity_delta: string };
  action_required: unknown;
  error: unknown;
  created_at: string;
  updated_at: string;
}

/** The status shape of §9.3. Three observation groups, each with its own timestamp. */
export function txView(rec: TxRecord, attempts: Attempt[], _btcSource: string): TxView {
  const final = rec.state === "ckb_committed" || rec.state === "completed";
  const committed = attempts.find((a) => a.status === "committed");
  return {
    id: rec.id,
    kind: rec.kind,
    state: rec.state,
    version: rec.version,
    waiting_for: rec.waiting_for,
    expires_at: rec.state === "built" ? rec.expires_at.toISOString() : null,
    btc: {
      txid: rec.btc_txid,
      confirmations: rec.btc_observation?.confirmations ?? 0,
      required_confirmations: rec.required_confirmations,
      block_height: rec.btc_observation?.block_height ?? null,
      block_hash: rec.btc_observation?.block_hash ?? null,
      observed_at: rec.btc_observation?.observed_at ?? null,
      stale: rec.btc_observation?.stale ?? false,
    },
    ckb: {
      tx_hash: rec.ckb_tx_hash,
      final,
      attempts: attempts.map((a) => ({ seq: a.seq, tx_hash: a.ckb_tx_hash, status: a.status, reject_reason: a.reject_reason })),
      block_number: committed?.block_number ? Number(committed.block_number) : null,
      confirmations: rec.ckb_observation?.confirmations ?? 0,
    },
    indexer: rec.indexer_observation,
    settlement: rec.settlement ?? null,
    paymaster: {
      sponsored: true,
      fee_cap: rec.sponsor_fee_cap,
      fee: committed?.fee ?? null,
      capacity_delta: rec.capacity_delta,
    },
    action_required: rec.action_required,
    error: rec.error,
    created_at: rec.created_at.toISOString(),
    updated_at: rec.updated_at.toISOString(),
  };
}
