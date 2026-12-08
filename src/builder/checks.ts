import type { Config } from "../config.js";
import { err, GatewayError } from "../errors.js";
import type { BtcSource, CkbNode, IndexerClient } from "../ports/index.js";
import { findCommitment } from "../protocol/commitment.js";
import { rgbppLockScript } from "../protocol/locks.js";
import type { Db } from "../store/db.js";
import { gatewayVoutRole } from "../store/txs.js";
import { hexToBytes } from "../util/bytes.js";

export interface Deps {
  config: Config;
  db: Db;
  indexer: IndexerClient;
  btc: BtcSource;
  ckb: CkbNode;
}

/**
 * Refuse to assemble while the index is behind, stalled or erroring (§2.3 #2). An
 * empty list from a syncing indexer is not a fact. `blocks_behind` is not used: it
 * includes the normal REORG_LAG and is never 0.
 */
export async function indexerGate(deps: Deps): Promise<void> {
  const s = await deps.indexer.status();
  const { ckb } = s;
  const gap = ckb.target == null ? null : ckb.target - ckb.indexed_to;
  const ageSecs = (Date.now() - Date.parse(ckb.updated_at)) / 1000;
  if (s.network !== deps.config.network) {
    throw err("internal", `indexer follows ${s.network}, gateway is ${deps.config.network}`);
  }
  if (gap == null || gap > deps.config.indexer.maxIndexGap || ageSecs > deps.config.indexer.maxStatusAgeSecs || ckb.last_error) {
    throw new GatewayError(
      "indexer_syncing",
      "the indexer is not caught up; balances cannot be trusted yet",
      { index_gap: gap, updated_at: ckb.updated_at, last_error: ckb.last_error },
      30,
    );
  }
}

export type FeeUtxoVerdict = { ok: true } | { ok: false; reason: string };

/**
 * The four checks of §5.6 for one candidate fee UTXO. All four must pass; any
 * inconclusive answer — timeout, partial page, lagging index — means "not usable".
 * Only run on the few UTXOs actually picked.
 */
export async function checkFeeUtxo(
  deps: Deps,
  op: { txid: string; vout: number },
  indexerBound: boolean | undefined,
): Promise<FeeUtxoVerdict> {
  const { config, db } = deps;
  try {
    // 1. Index view.
    if (indexerBound === undefined) {
      const [cells] = await deps.indexer.cellsBatch([`${op.txid}:${op.vout}`]);
      indexerBound = (cells?.length ?? 0) > 0;
    }
    if (indexerBound) return { ok: false, reason: "index: bound" };

    // 2. Local overlay: one of our in-flight records binds to this vout.
    const role = await gatewayVoutRole(db, config.network, op.txid, op.vout);
    if (role === "binding") return { ok: false, reason: "gateway: binding vout" };

    // 3. Tip view, covering the indexer's REORG_LAG window.
    const tipCells = await deps.ckb.findAllCellsByLock(rgbppLockScript(config.protocol, op));
    if (tipCells.length > 0) return { ok: false, reason: "ckb tip: bound" };

    // 4. Funding transaction, covering "BTC broadcast, CKB not yet sent".
    const commitment = await fundingCommitment(deps, op.txid);
    if (commitment === "unknown") return { ok: false, reason: "funding tx unknown" };
    if (commitment !== null) {
      if (role !== undefined) {
        // Ours: the record knows exactly which vout is BTC change.
        if (role !== "change") return { ok: false, reason: "gateway: not the change vout" };
      } else {
        const t = await deps.indexer.transaction(op.txid);
        if (t?.resolution.state !== "indexed") return { ok: false, reason: "funding tx carries an unindexed commitment" };
        // Indexed: check 1 is authoritative and already passed.
      }
    }
    return { ok: true };
  } catch (e) {
    if (e instanceof GatewayError) return { ok: false, reason: `inconclusive: ${e.message}` };
    throw e;
  }
}

/** Commitment published by a funding tx; confirmed answers are cached forever. */
export async function fundingCommitment(deps: Deps, txid: string): Promise<string | null | "unknown"> {
  const { db, config } = deps;
  const cached = await db.query<{ commitment: string | null }>(
    "SELECT commitment FROM btc_funding_cache WHERE network = $1 AND txid = $2",
    [config.network, txid],
  );
  if (cached.rows[0]) return cached.rows[0].commitment;
  const tx = await deps.btc.getTx(txid);
  if (!tx) return "unknown";
  const c = findCommitment(tx.vout.map((o) => hexToBytes(o.scriptpubkey))) ?? null;
  if (tx.status.confirmed) {
    await db.query(
      "INSERT INTO btc_funding_cache (network, txid, commitment) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [config.network, txid, c],
    );
  }
  return c;
}
