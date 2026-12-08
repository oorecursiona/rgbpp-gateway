import type { BtcTemplate } from "./btc/template.js";
import type { JsonRpcTransaction } from "./ckb/json.js";

/** §6.1. Each state is defined by an observable fact, not by how far a worker got. */
export type TxState =
  | "built"
  | "submitted"
  | "btc_pending"
  | "btc_confirmed"
  | "ckb_pending"
  | "ckb_committed"
  | "completed"
  | "expired"
  | "cancelled"
  | "conflicted"
  | "needs_attention"
  | "failed";

export const ALL_STATES: TxState[] = [
  "built",
  "submitted",
  "btc_pending",
  "btc_confirmed",
  "ckb_pending",
  "ckb_committed",
  "completed",
  "expired",
  "cancelled",
  "conflicted",
  "needs_attention",
  "failed",
];

/** States the tracker visits. Terminal-with-watch states stay active until `watch_until`. */
export const TRACKED_STATES: TxState[] = [
  "built",
  "submitted",
  "btc_pending",
  "btc_confirmed",
  "ckb_pending",
  "ckb_committed",
  "completed",
  "expired",
  "cancelled",
];

/** Once a BTC tx may exist, the record cannot expire (§5.9). */
export const BROADCAST_STATES: TxState[] = ["submitted", "btc_pending", "btc_confirmed", "ckb_pending", "ckb_committed"];

export type TxKind = "udt_transfer" | "udt_leap_to_ckb" | "udt_leap_to_btc" | "btc_time_unlock" | "spore_transfer" | "external";

export type WaitingFor =
  | { what: "user_signature" }
  | { what: "broadcast" }
  | { what: "btc_confirmations"; have: number; need: number }
  | { what: "spv_proof"; code?: number; reason?: string; rejected_since?: string }
  | { what: "paymaster_cell" }
  | { what: "ckb_commit" }
  | { what: "success_confirmations"; btc: { have: number; need: number }; ckb: { have: number; need: number } }
  | { what: "operator"; reason: string }
  | null;

export interface ChainObservation {
  source: string;
  observed_at: string;
  stale: boolean;
  confirmations: number;
  block_height?: number | null;
  block_hash?: string | null;
  seen?: boolean;
}

export interface TxRecord {
  id: string;
  app_id: string;
  network: string;
  kind: TxKind;
  state: TxState;
  version: number;
  resume_state: TxState | null;
  sender_btc_address: string;
  commitment: string;
  deployment_id: string;
  ckb_virtual_tx: JsonRpcTransaction;
  psbt_unsigned: Uint8Array;
  btc_template: BtcTemplate;
  build_summary: BuildSummary;
  btc_txid: string | null;
  btc_raw_tx: Uint8Array | null;
  btc_observation: ChainObservation | null;
  required_confirmations: number;
  btc_success_confirmations: number;
  ckb_success_confirmations: number;
  sponsor_fee_cap: string;
  capacity_delta: string;
  btc_max_fee: string;
  parent_tx_ids: string[];
  ckb_tx_hash: string | null;
  ckb_observation: ChainObservation | null;
  indexer_observation: { resolution: unknown; observed_at: string; commitment_status?: string } | null;
  settlement: unknown;
  waiting_for: WaitingFor;
  action_required: { party: "user" | "operator"; reason: string; allowed_actions: string[] } | null;
  error: { kind: string; message: string; detail?: unknown } | null;
  expires_at: Date;
  watch_until: Date | null;
  /** BTC height until which a completed record keeps reconciling (§6.1). */
  watch_btc_height: number | null;
  next_check_at: Date;
  lease_until: Date | null;
  check_failures: number;
  created_at: Date;
  updated_at: Date;
}

export interface SummaryInput {
  ckb_out_point: { tx_hash: string; index: number };
  btc_out_point: { txid: string; vout: number };
  type_hash: string | null;
  amount: string | null;
  capacity: string;
  carried?: true;
}

export interface SummaryOutput {
  index: number;
  btc_vout: number | null;
  btc_address: string | null;
  type_hash: string | null;
  amount: string | null;
  capacity: string;
  change?: true;
  carried?: true;
  /** Surplus capacity folded into this output (§5.5 rule 3). */
  absorbed_capacity?: string;
}

export interface BuildSummary {
  rgbpp_inputs: SummaryInput[];
  rgbpp_outputs: SummaryOutput[];
  btc: { fee: string; fee_rate: number; vsize: number; dust_total: string; change: string; max_fee: string };
  capacity: { inputs: string; outputs: string };
  inputs_to_sign: { index: number; address: string }[];
  psbt_base64: string;
}
