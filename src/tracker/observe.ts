import type { ChainObservation } from "../domain.js";
import type { BtcSource } from "../ports/index.js";

export interface BtcView {
  seen: boolean;
  confirmed: boolean;
  confirmations: number;
  blockHeight?: number;
  blockHash?: string;
  /** False when the block the tx was confirmed in is no longer on the best chain. */
  anchored: boolean;
}

/**
 * Where a BTC tx stands, anchored by block hash (§6.1): confirmations count only if
 * the block at that height is still the one that holds the tx.
 */
export async function observeBtc(btc: BtcSource, txid: string): Promise<BtcView> {
  const status = await btc.getTxStatus(txid);
  if (!status) return { seen: false, confirmed: false, confirmations: 0, anchored: false };
  if (!status.confirmed || status.block_height === undefined || !status.block_hash) {
    return { seen: true, confirmed: false, confirmations: 0, anchored: true };
  }
  const [tip, hashAtHeight] = await Promise.all([btc.tip(), btc.blockHashAt(status.block_height)]);
  const anchored = hashAtHeight === status.block_hash;
  return {
    seen: true,
    confirmed: anchored,
    confirmations: anchored ? tip.height - status.block_height + 1 : 0,
    blockHeight: status.block_height,
    blockHash: status.block_hash,
    anchored,
  };
}

export function btcObservation(source: string, v: BtcView): ChainObservation {
  return {
    source,
    observed_at: new Date().toISOString(),
    stale: false,
    seen: v.seen,
    confirmations: v.confirmations,
    block_height: v.blockHeight ?? null,
    block_hash: v.blockHash ?? null,
  };
}

export function stale<T extends ChainObservation | null>(o: T): T {
  return (o ? { ...o, stale: true } : o) as T;
}
