import { ccc } from "@ckb-ccc/shell";
import type { CkbNode } from "../ports/index.js";
import type { Db, Queryable } from "../store/db.js";

export interface PoolCell {
  outPoint: ccc.OutPoint;
  capacity: bigint;
}

const opk = (o: ccc.OutPointLike) => {
  const p = ccc.OutPoint.from(o);
  return `${p.txHash}:${Number(p.index)}`;
};

export function parseCkbOutPoint(s: string): ccc.OutPoint {
  const [h, i] = s.split(":");
  return ccc.OutPoint.from({ txHash: h!, index: Number(i) });
}

/**
 * The explicit fee cell pool (§7.2). ccc's "find any cell" fee completion is not
 * safe under concurrency, so cells are leased here with SKIP LOCKED and added to the
 * transaction by hand.
 */
export class PaymasterPool {
  constructor(
    private readonly db: Db,
    private readonly network: string,
  ) {}

  async lease(q: Queryable, txId: string, minCapacity: bigint): Promise<PoolCell | undefined> {
    const r = await q.query<{ out_point: string; capacity: string }>(
      `UPDATE paymaster_cells SET state = 'leased', leased_by = $2, lease_expires_at = now() + interval '10 minutes', updated_at = now()
        WHERE (network, out_point) = (
          SELECT network, out_point FROM paymaster_cells
           WHERE network = $1 AND state = 'free' AND capacity >= $3
           ORDER BY capacity, out_point
           FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING out_point, capacity::text`,
      [this.network, txId, minCapacity.toString()],
    );
    const row = r.rows[0];
    return row ? { outPoint: parseCkbOutPoint(row.out_point), capacity: BigInt(row.capacity) } : undefined;
  }

  /** Back to the pool. Only for cells no signed transaction can still spend (§7.2). */
  async release(q: Queryable, outPoints: string[]): Promise<void> {
    if (!outPoints.length) return;
    await q.query(
      `UPDATE paymaster_cells SET state = 'free', leased_by = NULL, leased_attempt = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE network = $1 AND out_point = ANY($2) AND state = 'leased'`,
      [this.network, outPoints],
    );
  }

  /** The cell is now bound to a signed attempt; it stays out of the pool until settled. */
  async bindToAttempt(q: Queryable, outPoints: string[], txId: string, seq: number): Promise<void> {
    await q.query(
      `UPDATE paymaster_cells SET leased_attempt = $4, lease_expires_at = NULL, updated_at = now()
        WHERE network = $1 AND out_point = ANY($2) AND leased_by = $3`,
      [this.network, outPoints, txId, seq],
    );
  }

  async addPendingChange(q: Queryable, outPoint: string, capacity: bigint, originTx: string): Promise<void> {
    await q.query(
      `INSERT INTO paymaster_cells (network, out_point, capacity, state, origin_tx) VALUES ($1, $2, $3, 'pending', $4)
       ON CONFLICT (network, out_point) DO NOTHING`,
      [this.network, outPoint, capacity.toString(), originTx],
    );
  }

  /** Attempt committed: inputs are spent forever, its change joins the pool. */
  async settleCommitted(q: Queryable, inputs: string[], ckbTxHash: string): Promise<void> {
    await q.query(
      `UPDATE paymaster_cells SET state = 'spent', updated_at = now() WHERE network = $1 AND out_point = ANY($2)`,
      [this.network, inputs],
    );
    await q.query(
      `UPDATE paymaster_cells SET state = 'free', updated_at = now() WHERE network = $1 AND origin_tx = $2 AND state = 'pending'`,
      [this.network, ckbTxHash],
    );
  }

  /** Attempt can never take effect: its change will never exist. */
  async dropPendingChange(q: Queryable, ckbTxHash: string): Promise<void> {
    await q.query(`DELETE FROM paymaster_cells WHERE network = $1 AND origin_tx = $2 AND state = 'pending'`, [this.network, ckbTxHash]);
  }

  async quarantine(q: Queryable, outPoint: string): Promise<void> {
    await q.query(`UPDATE paymaster_cells SET state = 'quarantined', updated_at = now() WHERE network = $1 AND out_point = $2`, [this.network, outPoint]);
  }

  async stats(): Promise<Record<string, { count: number; capacity: string }>> {
    const r = await this.db.query<{ state: string; n: string; cap: string }>(
      "SELECT state, count(*) AS n, COALESCE(sum(capacity), 0)::text AS cap FROM paymaster_cells WHERE network = $1 GROUP BY state",
      [this.network],
    );
    return Object.fromEntries(r.rows.map((x) => [x.state, { count: Number(x.n), capacity: x.cap }]));
  }

  /**
   * Reconcile with the chain (§7.2): import plain cells under the paymaster lock that
   * the pool does not know, and retire free cells that are no longer live.
   */
  async sync(ckb: CkbNode, paymasterLock: ccc.Script, minCapacity: bigint): Promise<{ added: number; retired: number }> {
    const live = await ckb.findAllCellsByLock(paymasterLock);
    let added = 0;
    for (const c of live) {
      if (c.cellOutput.type || c.outputData !== "0x" || c.cellOutput.capacity < minCapacity) continue;
      const r = await this.db.query(
        `INSERT INTO paymaster_cells (network, out_point, capacity, state) VALUES ($1, $2, $3, 'free') ON CONFLICT DO NOTHING`,
        [this.network, opk(c.outPoint), c.cellOutput.capacity.toString()],
      );
      added += r.rowCount;
    }
    const liveKeys = new Set(live.map((c) => opk(c.outPoint)));
    const free = await this.db.query<{ out_point: string }>("SELECT out_point FROM paymaster_cells WHERE network = $1 AND state = 'free'", [this.network]);
    let retired = 0;
    for (const f of free.rows) {
      if (liveKeys.has(f.out_point)) continue;
      if (await ckb.getCellLive(parseCkbOutPoint(f.out_point))) continue;
      await this.db.query("UPDATE paymaster_cells SET state = 'spent', updated_at = now() WHERE network = $1 AND out_point = $2 AND state = 'free'", [this.network, f.out_point]);
      retired++;
    }
    return { added, retired };
  }

  /**
   * Split a large cell into `count` fixed-size cells (§7.2 refill). This is an
   * operator action: it uses ccc's own input collection under the paymaster key and
   * must not run concurrently with itself.
   */
  async refill(signer: ccc.Signer, count: number, cellCapacity: bigint): Promise<ccc.Hex> {
    const { script: lock } = await signer.getRecommendedAddressObj();
    const tx = ccc.Transaction.from({ outputs: Array.from({ length: count }, () => ({ capacity: cellCapacity, lock })) });
    // Only collect cells the pool does not track, so leased cells are never touched.
    const tracked = new Set(
      (await this.db.query<{ out_point: string }>("SELECT out_point FROM paymaster_cells WHERE network = $1 AND state <> 'spent'", [this.network])).rows.map((r) => r.out_point),
    );
    await tx.completeInputsByCapacity(signer, 0, { scriptLenRange: [0, 1], outputDataLenRange: [0, 1] });
    if (tx.inputs.some((i) => tracked.has(opk(i.previousOutput)))) {
      throw new Error("refill would spend a pooled cell; fund the paymaster address with a separate cell first");
    }
    await tx.completeFeeBy(signer);
    return signer.sendTransaction(tx);
  }
}
