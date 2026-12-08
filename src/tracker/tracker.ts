import { ccc } from "@ckb-ccc/shell";
import { parseTxHex } from "../btc/bitcoin.js";
import { validateBtcTx } from "../btc/template.js";
import { checkFeeUtxo, type Deps } from "../builder/checks.js";
import { txFromJson } from "../ckb/json.js";
import { TRACKED_STATES, type ChainObservation, type TxRecord, type TxState } from "../domain.js";
import { GatewayError } from "../errors.js";
import { Finalizer } from "../paymaster/finalize.js";
import { PaymasterPool } from "../paymaster/pool.js";
import type { KeyProvider, SpvProofProvider, SpvProofResult } from "../ports/index.js";
import { commitmentOfTx, findCommitment } from "../protocol/commitment.js";
import { withLockTxid } from "../protocol/locks.js";
import { listAttempts, setAttemptStatus, type Attempt } from "../store/attempts.js";
import {
  appendEvent,
  casUpdate,
  claimDue,
  getByCommitment,
  getTx,
  pinReservations,
  releaseReservations,
} from "../store/txs.js";
import { transition } from "../service/transactions.js";
import { bytesToHex, hexToBytes } from "../util/bytes.js";
import { btcObservation, observeBtc, stale } from "./observe.js";

export interface Logger {
  info(o: object, msg?: string): void;
  warn(o: object, msg?: string): void;
  error(o: object, msg?: string): void;
}

/** Check intervals by state (§6.2), seconds. */
const INTERVAL: Partial<Record<TxState, number>> = {
  built: 60,
  submitted: 15,
  btc_pending: 30,
  btc_confirmed: 15,
  ckb_pending: 5,
  ckb_committed: 30,
  completed: 600,
  expired: 600,
  cancelled: 600,
};

const FAR_FUTURE = new Date("9999-01-01T00:00:00Z");
const MAX_ATTEMPTS = 12;
/** How long the SPV service may refuse a proof request before an operator is called. */
const SPV_REJECT_GRACE_MS = 30 * 60_000;

export interface TrackerDeps extends Deps {
  spv: SpvProofProvider;
  keys: KeyProvider;
  log: Logger;
}

type StepResult = { next?: number; patch?: Partial<Record<keyof TxRecord, unknown>> } | void;

/**
 * Drives every record from evidence to evidence (§6). Each round: claim (short tx),
 * execute without locks, write back with CAS. Each step makes at most one state
 * transition; a version mismatch means another worker got there first.
 */
export class Tracker {
  private readonly finalizer: Finalizer;
  private readonly pool: PaymasterPool;
  private stopped = false;

  constructor(private readonly d: TrackerDeps) {
    this.finalizer = new Finalizer(d.config, d.db, d.ckb, d.keys);
    this.pool = new PaymasterPool(d.db, d.config.network);
  }

  async runForever(): Promise<void> {
    while (!this.stopped) {
      const n = await this.tick().catch((e) => {
        this.d.log.error({ err: String(e) }, "tracker tick failed");
        return 0;
      });
      if (n === 0) await new Promise((r) => setTimeout(r, this.d.config.tracker.pollIntervalMs));
    }
  }

  stop() {
    this.stopped = true;
  }

  /** One claim-execute-write round. Returns how many rows were processed. */
  async tick(): Promise<number> {
    const { config } = this.d;
    const claimed = await claimDue(this.d.db, TRACKED_STATES, config.tracker.batchSize, config.tracker.leaseSecs);
    // Broadcast transactions first: they hold user value in flight (§6.2).
    claimed.sort((a, b) => Number(a.state === "built") - Number(b.state === "built"));
    let i = 0;
    const workers = Array.from({ length: Math.min(config.tracker.concurrency, claimed.length) }, async () => {
      while (i < claimed.length) {
        const c = claimed[i++]!;
        await this.process(c.id);
      }
    });
    await Promise.all(workers);
    return claimed.length;
  }

  async process(id: string): Promise<void> {
    const rec = await getTx(this.d.db, id);
    if (!rec || !TRACKED_STATES.includes(rec.state)) return;
    try {
      const r = await this.step(rec);
      if (r) {
        await casUpdate(this.d.db, rec.id, rec.version, {
          ...(r.next === undefined ? {} : { next_check_at: new Date(Date.now() + r.next * 1000) }),
          ...r.patch,
          check_failures: 0,
          lease_until: null,
        });
      }
    } catch (e) {
      // Upstream trouble: keep the claim-time backoff, mark observations stale.
      if (e instanceof GatewayError) {
        this.d.log.warn({ id, state: rec.state, err: e.message }, "step deferred");
        await casUpdate(this.d.db, rec.id, rec.version, {
          btc_observation: stale(rec.btc_observation),
          lease_until: null,
        }).catch(() => undefined);
        return;
      }
      this.d.log.error({ id, state: rec.state, err: e instanceof Error ? e.stack : String(e) }, "step crashed");
    }
  }

  private async step(rec: TxRecord): Promise<StepResult> {
    switch (rec.state) {
      case "built":
        return this.stepBuilt(rec);
      case "submitted":
        return this.stepSubmitted(rec);
      case "btc_pending":
        return this.stepBtcPending(rec);
      case "btc_confirmed":
        return this.stepBtcConfirmed(rec);
      case "ckb_pending":
        return this.stepCkbPending(rec);
      case "ckb_committed":
        return this.stepCkbCommitted(rec);
      case "completed":
        return this.stepCompletedWatch(rec);
      case "expired":
      case "cancelled":
        return this.stepAbandonedWatch(rec);
      default:
        return { next: 3600 };
    }
  }

  private next(state: TxState) {
    return INTERVAL[state] ?? 60;
  }

  // ---------------------------------------------------------------------------
  // built: watch the seals; adopt, conflict or expire (§6.2, §6.3)
  // ---------------------------------------------------------------------------

  private async stepBuilt(rec: TxRecord): Promise<StepResult> {
    const seals = rec.btc_template.inputs.filter((i) => i.role === "seal");
    let allUnspent = true;
    for (const s of seals) {
      const o = await this.d.btc.outspend(s.txid, s.vout);
      if (o.status === "spent") return this.onSealSpent(rec, o.txid, o.confirmed);
      if (o.status !== "unspent") allUnspent = false;
    }
    if (allUnspent && Date.now() > rec.expires_at.getTime()) {
      await this.d.db.tx(async (q) => {
        if (await transition(q, rec, "expired", {
          waiting_for: null,
          watch_until: new Date(Date.now() + this.d.config.builder.expiredWatchSecs * 1000),
          next_check_at: new Date(Date.now() + this.next("expired") * 1000),
        })) {
          await releaseReservations(q, rec.id);
          await q.query("UPDATE paymaster_ledger SET reserved = false WHERE tx_id = $1", [rec.id]);
        }
      });
      return;
    }
    return { next: this.next("built") };
  }

  /**
   * A seal of this record was spent (§6.3). Found by commitment, accepted only by
   * the validator: the commitment does not bind who the BTC outputs pay.
   */
  private async onSealSpent(rec: TxRecord, spender: string, confirmed: boolean): Promise<StepResult> {
    if (spender === rec.btc_txid) return { next: this.next(rec.state) };
    const hex = await this.d.btc.getTxHex(spender);
    if (!hex) return { next: 30 };
    const tx = parseTxHex(hex);
    const commitment = findCommitment(tx.outs.map((o) => o.script));
    if (commitment !== rec.commitment) {
      if (!confirmed) return { next: 30 }; // a mempool conflict proves nothing yet
      await this.d.db.tx(async (q) => {
        if (await transition(q, rec, "conflicted", { waiting_for: null, next_check_at: FAR_FUTURE }, { spender })) {
          await releaseReservations(q, rec.id);
          await q.query("UPDATE paymaster_ledger SET reserved = false WHERE tx_id = $1", [rec.id]);
        }
      });
      this.d.log.warn({ id: rec.id, spender }, "seal spent by a different transaction");
      return;
    }

    const attempts = await listAttempts(this.d.db, rec.id);
    if (attempts.length > 0 && rec.btc_txid && rec.btc_txid !== spender) {
      // Re-binding after a CKB attempt exists is a cross-chain recovery event (§6.3).
      return this.attention(rec, `BTC tx replaced by ${spender} after a CKB attempt was signed`);
    }

    try {
      const exact = bytesToHex(tx.toBuffer()) === (rec.btc_raw_tx ? bytesToHex(rec.btc_raw_tx) : "");
      await validateBtcTx(tx, rec.btc_template, {
        mode: exact ? "strict" : "relaxed",
        resolvePrevout: async (txid, vout) => {
          const t = await this.d.btc.getTx(txid);
          const out = t?.vout[vout];
          if (!out) throw new GatewayError("upstream_unavailable", `prevout ${txid}:${vout} not visible`);
          return { script: hexToBytes(out.scriptpubkey), value: BigInt(out.value) };
        },
        checkFeeInput: async (txid, vout) => (await checkFeeUtxo(this.d, { txid, vout }, undefined)).ok,
      });
    } catch (e) {
      if (e instanceof GatewayError && e.kind === "mismatch") {
        return this.attention(rec, `a BTC tx with this commitment does not match the record: ${e.message}`, { spender });
      }
      throw e;
    }

    const via = rec.btc_txid ? "rbf" : "adopted";
    await this.d.db.tx(async (q) => {
      if (
        await transition(
          q,
          rec,
          "btc_pending",
          {
            btc_txid: spender,
            btc_raw_tx: tx.toBuffer(),
            waiting_for: { what: "btc_confirmations", have: 0, need: rec.required_confirmations },
            next_check_at: new Date(),
          },
          { btc_txid: spender, via },
        )
      ) {
        await pinReservations(q, rec.id);
        await q.query("UPDATE paymaster_ledger SET reserved = true WHERE tx_id = $1", [rec.id]);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // submitted / btc_pending
  // ---------------------------------------------------------------------------

  private async stepSubmitted(rec: TxRecord): Promise<StepResult> {
    const v = await observeBtc(this.d.btc, rec.btc_txid!);
    if (v.seen) {
      await this.d.db.tx((q) =>
        transition(q, rec, "btc_pending", {
          btc_observation: btcObservation(this.d.btc.name, v),
          waiting_for: { what: "btc_confirmations", have: v.confirmations, need: rec.required_confirmations },
          next_check_at: new Date(),
        }, { btc_txid: rec.btc_txid }),
      );
      return;
    }
    return this.rebroadcastOrResolve(rec);
  }

  /** Never reassemble: re-send the stored bytes, or find out who spent the seals. */
  private async rebroadcastOrResolve(rec: TxRecord): Promise<StepResult> {
    for (const s of rec.btc_template.inputs.filter((i) => i.role === "seal")) {
      const o = await this.d.btc.outspend(s.txid, s.vout);
      if (o.status === "spent" && o.txid !== rec.btc_txid) return this.onSealSpent(rec, o.txid, o.confirmed);
    }
    if (rec.btc_raw_tx) {
      await this.d.btc.broadcast(bytesToHex(rec.btc_raw_tx)).catch((e: unknown) => {
        this.d.log.warn({ id: rec.id, err: String(e) }, "rebroadcast failed");
      });
    }
    return { next: this.next(rec.state) };
  }

  private async stepBtcPending(rec: TxRecord): Promise<StepResult> {
    const v = await observeBtc(this.d.btc, rec.btc_txid!);
    if (!v.seen) return this.rebroadcastOrResolve(rec);
    const obs = btcObservation(this.d.btc.name, v);
    if (v.confirmed && v.confirmations >= rec.required_confirmations) {
      await this.d.db.tx((q) =>
        transition(q, rec, "btc_confirmed", { btc_observation: obs, waiting_for: { what: "spv_proof" }, next_check_at: new Date() }, {
          block_height: v.blockHeight,
          block_hash: v.blockHash,
        }),
      );
      return;
    }
    return {
      next: this.next("btc_pending"),
      patch: { btc_observation: obs, waiting_for: { what: "btc_confirmations", have: v.confirmations, need: rec.required_confirmations } },
    };
  }

  // ---------------------------------------------------------------------------
  // btc_confirmed: proof → finalise → send (§7.3)
  // ---------------------------------------------------------------------------

  private async stepBtcConfirmed(rec: TxRecord): Promise<StepResult> {
    const txid = rec.btc_txid!;
    const v = await observeBtc(this.d.btc, txid);
    if (!v.confirmed || v.confirmations < rec.required_confirmations) {
      // BTC reorg: back off, old proofs are void (§6.5).
      await this.d.db.tx((q) =>
        transition(q, rec, "btc_pending", { btc_observation: btcObservation(this.d.btc.name, v), next_check_at: new Date() }, { via: "reorg" }),
      );
      return;
    }
    const obs = btcObservation(this.d.btc.name, v);

    const index = await this.d.btc.getTxIndexInBlock(txid);
    const res = await this.d.spv.getTxProof(txid, index, rec.required_confirmations);
    if (res.kind !== "ready") return this.waitForProof(rec, obs, res);
    const proof = res.proof;

    const raw = rec.btc_raw_tx ? bytesToHex(rec.btc_raw_tx) : await this.d.btc.getTxHex(txid);
    if (!raw) return { next: 30 };
    const attempts = await listAttempts(this.d.db, rec.id);
    if (attempts.length >= MAX_ATTEMPTS) return this.attention(rec, "too many CKB finalisation attempts");

    const out = await this.finalizer.finalize(rec, raw, proof);
    switch (out.kind) {
      case "no_fee_cell":
        this.d.log.warn({ id: rec.id }, "paymaster pool exhausted");
        return { next: 30, patch: { btc_observation: obs, waiting_for: { what: "paymaster_cell" } } };
      case "fee_over_cap":
        return this.attention(rec, `CKB fee exceeds the authorised cap: ${out.reason}`);
      case "script_error":
      case "invariant":
        this.d.log.error({ id: rec.id, reason: out.reason }, `finalisation refused (${out.kind})`);
        return this.attention(rec, `${out.kind}: ${out.reason}`);
      case "input_dead":
        return this.onInputConsumed(rec, out.outPoint);
      case "prepared": {
        const sent = await this.send(rec, out.seq, out.tx);
        if (sent === "rejected") return { next: 15, patch: { btc_observation: obs } };
        await this.d.db.tx((q) =>
          transition(q, rec, "ckb_pending", {
            btc_observation: obs,
            ckb_tx_hash: out.hash,
            waiting_for: { what: "ckb_commit" },
            next_check_at: new Date(Date.now() + 5000),
          }, { ckb_tx_hash: out.hash, attempt: out.seq }),
        );
        return;
      }
    }
  }

  /**
   * The service has no proof for us. While it is catching up, keep polling. A refusal
   * can also be transient (bitcoind behind the BTC data source, a reorg in between),
   * so poll more slowly, and call an operator only once it has persisted.
   */
  private async waitForProof(
    rec: TxRecord,
    obs: ChainObservation,
    res: Exclude<SpvProofResult, { kind: "ready" }>,
  ): Promise<StepResult> {
    const { code, message: reason } = res;
    if (res.kind === "pending") {
      return { next: this.next("btc_confirmed"), patch: { btc_observation: obs, waiting_for: { what: "spv_proof", code, reason } } };
    }
    const prev = rec.waiting_for;
    const since = prev?.what === "spv_proof" && prev.rejected_since ? prev.rejected_since : new Date().toISOString();
    this.d.log.error({ id: rec.id, txid: rec.btc_txid, code, reason, since }, "SPV service rejects the proof request");
    if (Date.now() - Date.parse(since) >= SPV_REJECT_GRACE_MS) {
      return this.attention(rec, `SPV service rejects the proof request (${code ?? "no code"}): ${reason}`, { code, since });
    }
    return { next: 60, patch: { btc_observation: obs, waiting_for: { what: "spv_proof", code, reason, rejected_since: since } } };
  }

  /** Step 10: send the committed bytes. An unclear result is not a failure (§7.3). */
  private async send(rec: TxRecord, seq: number, tx: ccc.Transaction): Promise<"sent" | "unknown" | "rejected"> {
    try {
      await this.d.ckb.sendTransaction(tx);
      await setAttemptStatus(this.d.db, rec.id, seq, "sent", { sent: true });
      return "sent";
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/Duplicated|already exist/i.test(msg)) {
        await setAttemptStatus(this.d.db, rec.id, seq, "sent", { sent: true });
        return "sent";
      }
      if (e instanceof GatewayError && e.kind === "upstream_unavailable" && !/Verification|Resolve|Reject|PoolRejected|TransactionFailedToVerify/i.test(msg)) {
        await setAttemptStatus(this.d.db, rec.id, seq, "send_unknown", { sent: true });
        return "unknown";
      }
      // The node refused it: never entered the pool. Keep the fee cell bound to the
      // attempt until another attempt commits (only then is it provably dead).
      await setAttemptStatus(this.d.db, rec.id, seq, "rejected", { reason: msg.slice(0, 500) });
      this.d.log.warn({ id: rec.id, seq, err: msg }, "CKB node rejected attempt");
      return "rejected";
    }
  }

  /**
   * An RGB++ input is already consumed — usually because someone else sent the CKB
   * side of the same commitment (§6.4). Equivalent → accept; otherwise escalate.
   */
  private async onInputConsumed(rec: TxRecord, outPoint: string): Promise<StepResult> {
    const st = await this.d.indexer.transaction(rec.btc_txid!).catch(() => null);
    let hash: string | undefined;
    if (st?.resolution.state === "indexed") hash = st.resolution.ckb_tx_hash;
    if (st?.resolution.state === "ckb_seen_above_lag") hash = st.resolution.cells[0]?.tx_hash;
    if (!hash) return { next: 60, patch: { waiting_for: { what: "ckb_commit" } } };

    const res = await this.d.ckb.client.getTransactionNoCache(hash);
    if (!res || res.status !== "committed") return { next: 30 };
    const v = txFromJson(rec.ckb_virtual_tx);
    const k = v.inputs.length;
    const m = v.outputs.length;
    const other = res.transaction;
    const equivalent =
      other.inputs.length >= k &&
      other.outputs.length >= m &&
      commitmentOfTx(this.d.config.protocol, other, k, m) === rec.commitment &&
      other.outputs.slice(0, m).every((o, i) => o.lock.eq(withLockTxid(this.d.config.protocol, v.outputs[i]!.lock, rec.btc_txid!)));
    if (!equivalent) return this.attention(rec, `input ${outPoint} was consumed by a non-equivalent transaction ${hash}`);

    await this.d.db.tx(async (q) => {
      if (await transition(q, rec, "ckb_committed", {
        ckb_tx_hash: hash,
        ckb_observation: { source: "ckb", observed_at: new Date().toISOString(), stale: false, confirmations: 0, block_height: Number(res.blockNumber ?? 0), block_hash: res.blockHash ?? null },
        waiting_for: null,
        next_check_at: new Date(),
      }, { ckb_tx_hash: hash, via: "external" })) {
        await releaseReservations(q, rec.id);
        await q.query("UPDATE paymaster_ledger SET reserved = false, settled_fee = 0, settled_at = now() WHERE tx_id = $1", [rec.id]);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // ckb_pending: watch every attempt, not just the last (§6.4)
  // ---------------------------------------------------------------------------

  private async stepCkbPending(rec: TxRecord): Promise<StepResult> {
    const attempts = await listAttempts(this.d.db, rec.id);
    for (const a of attempts) {
      if (a.status === "dead") continue;
      const o = await this.d.ckb.getTransaction(a.ckb_tx_hash);
      if (o?.status === "committed") return this.onAttemptCommitted(rec, a, attempts, o.blockNumber!, o.blockHash!);
    }

    const btcV = await observeBtc(this.d.btc, rec.btc_txid!);
    const btcOk = btcV.confirmed && btcV.confirmations >= rec.required_confirmations;
    const latest = attempts[attempts.length - 1];
    if (!latest) return this.attention(rec, "ckb_pending without an attempt");
    const o = await this.d.ckb.getTransaction(latest.ckb_tx_hash);
    if (o && (o.status === "pending" || o.status === "proposed")) {
      await setAttemptStatus(this.d.db, rec.id, latest.seq, "pending");
      return { next: this.next("ckb_pending"), patch: { btc_observation: btcObservation(this.d.btc.name, btcV) } };
    }
    if (!btcOk) {
      // BTC moved under us: stop sending, keep watching what is already out (§6.5).
      return { next: 30, patch: { btc_observation: btcObservation(this.d.btc.name, btcV), waiting_for: { what: "btc_confirmations", have: btcV.confirmations, need: rec.required_confirmations } } };
    }
    if (o?.status === "rejected" || latest.status === "rejected") {
      const reason = o?.reason ?? latest.reject_reason ?? "";
      if (/ValidationFailure|script|Verification/i.test(reason) && !/Dead|Unknown|Resolve/i.test(reason)) {
        return this.attention(rec, `CKB script verification failed: ${reason.slice(0, 300)}`);
      }
      // Dead SPV client dep, dead fee cell, low fee: re-finalise from the virtual tx.
      await setAttemptStatus(this.d.db, rec.id, latest.seq, "rejected", { reason });
      await this.d.db.tx((q) => transition(q, rec, "btc_confirmed", { next_check_at: new Date(), waiting_for: { what: "spv_proof" } }, { via: "refinalise", attempt: latest.seq }));
      return;
    }
    // Unknown to the node (never arrived, or evicted): resend the very same bytes.
    const r = await this.send(rec, latest.seq, txFromJson(latest.raw_tx));
    if (r === "rejected") return { next: 1 };
    return { next: this.next("ckb_pending") };
  }

  private async onAttemptCommitted(rec: TxRecord, a: Attempt, all: Attempt[], blockNumber: bigint, blockHash: string): Promise<StepResult> {
    await this.d.db.tx(async (q) => {
      const ok = await transition(q, rec, "ckb_committed", {
        ckb_tx_hash: a.ckb_tx_hash,
        ckb_observation: { source: "ckb", observed_at: new Date().toISOString(), stale: false, confirmations: 1, block_height: Number(blockNumber), block_hash: blockHash },
        waiting_for: { what: "success_confirmations", btc: { have: rec.btc_observation?.confirmations ?? 0, need: rec.btc_success_confirmations }, ckb: { have: 1, need: rec.ckb_success_confirmations } },
        next_check_at: new Date(Date.now() + 30_000),
      }, { ckb_tx_hash: a.ckb_tx_hash, block_number: Number(blockNumber), attempt: a.seq });
      if (!ok) return;
      await setAttemptStatus(q, rec.id, a.seq, "committed", { blockNumber, blockHash });
      await this.pool.settleCommitted(q, a.paymaster_cells, a.ckb_tx_hash);
      // Every other attempt spends the same RGB++ inputs: now provably dead.
      for (const other of all.filter((x) => x.seq !== a.seq && x.status !== "dead")) {
        await setAttemptStatus(q, rec.id, other.seq, "dead");
        await this.pool.dropPendingChange(q, other.ckb_tx_hash);
        await q.query(
          `UPDATE paymaster_cells SET state = 'free', leased_by = NULL, leased_attempt = NULL, updated_at = now()
            WHERE network = $1 AND out_point = ANY($2) AND state = 'leased'`,
          [this.d.config.network, other.paymaster_cells],
        );
      }
      await releaseReservations(q, rec.id);
      await q.query("UPDATE paymaster_ledger SET reserved = false, settled_fee = $2, settled_at = now() WHERE tx_id = $1", [rec.id, a.fee]);
    });
  }

  // ---------------------------------------------------------------------------
  // ckb_committed → completed, and the post-completion watch
  // ---------------------------------------------------------------------------

  private async stepCkbCommitted(rec: TxRecord): Promise<StepResult> {
    const blockNumber = BigInt(rec.ckb_observation?.block_height ?? 0);
    const [canonical, tip] = await Promise.all([this.d.ckb.getBlockHash(blockNumber), this.d.ckb.tipNumber()]);
    if (canonical !== rec.ckb_observation?.block_hash) {
      return this.onCkbReorg(rec);
    }
    const ckbConf = Number(tip - blockNumber + 1n);
    const btcV = await observeBtc(this.d.btc, rec.btc_txid!);
    if (!btcV.confirmed) return this.attention(rec, "BTC transaction lost its confirmation after the CKB side committed");

    const indexer = await this.observeIndexer(rec);
    const btcObs = btcObservation(this.d.btc.name, btcV);
    const ckbObs = { ...rec.ckb_observation!, observed_at: new Date().toISOString(), stale: false, confirmations: ckbConf };
    if (btcV.confirmations >= rec.btc_success_confirmations && ckbConf >= rec.ckb_success_confirmations) {
      const watchHeight = (btcV.blockHeight ?? 0) + rec.btc_success_confirmations - 1 + this.d.config.btc.postCompletionWatch;
      await this.d.db.tx((q) =>
        transition(q, rec, "completed", {
          btc_observation: btcObs,
          ckb_observation: ckbObs,
          indexer_observation: indexer ?? rec.indexer_observation,
          waiting_for: null,
          settlement: rec.settlement,
          watch_until: new Date(Date.now() + 24 * 3600 * 1000),
          error: null,
          next_check_at: new Date(Date.now() + this.next("completed") * 1000),
          action_required: null,
          resume_state: null,
          watch_btc_height: watchHeight,
        }),
      );
      return;
    }
    return {
      next: this.next("ckb_committed"),
      patch: {
        btc_observation: btcObs,
        ckb_observation: ckbObs,
        indexer_observation: indexer ?? rec.indexer_observation,
        waiting_for: {
          what: "success_confirmations",
          btc: { have: btcV.confirmations, need: rec.btc_success_confirmations },
          ckb: { have: ckbConf, need: rec.ckb_success_confirmations },
        },
      },
    };
  }

  private async onCkbReorg(rec: TxRecord): Promise<StepResult> {
    // Dependants built on our outputs (§5.3 overlay) are handled with us (§6.5).
    const children = await this.d.db.query<{ id: string; state: string; version: number }>(
      "SELECT id, state, version FROM rgbpp_txs WHERE $1 = ANY(parent_tx_ids) AND state NOT IN ('completed','failed','conflicted','expired','cancelled')",
      [rec.id],
    );
    await this.d.db.tx(async (q) => {
      await transition(q, rec, "ckb_pending", { next_check_at: new Date(), waiting_for: { what: "ckb_commit" } }, { via: "reorg" });
      for (const c of children.rows) {
        const child = await getTx(q, c.id);
        if (!child) continue;
        if (child.state === "built") {
          if (await transition(q, child, "cancelled", { watch_until: new Date(Date.now() + this.d.config.builder.expiredWatchSecs * 1000) }, { via: "reorg", parent: rec.id })) {
            await releaseReservations(q, child.id);
          }
        } else {
          await transition(q, child, "needs_attention", { resume_state: child.state, action_required: { party: "operator", reason: `parent ${rec.id} reorged out of CKB`, allowed_actions: ["resume", "fail"] } }, { via: "reorg", parent: rec.id });
        }
      }
    });
  }

  private async stepCompletedWatch(rec: TxRecord): Promise<StepResult> {
    const watchHeight = rec.watch_btc_height ?? undefined;
    const v = await observeBtc(this.d.btc, rec.btc_txid!);
    if (!v.confirmed) return this.attention(rec, "BTC transaction reorganised out after completion");
    const blockNumber = BigInt(rec.ckb_observation?.block_height ?? 0);
    if ((await this.d.ckb.getBlockHash(blockNumber)) !== rec.ckb_observation?.block_hash) {
      return this.attention(rec, "CKB transaction reorganised out after completion");
    }
    const indexer = await this.observeIndexer(rec);
    const done = watchHeight !== undefined && (v.blockHeight ?? 0) + v.confirmations - 1 >= watchHeight;
    return {
      next: done ? undefined : this.next("completed"),
      patch: {
        btc_observation: btcObservation(this.d.btc.name, v),
        indexer_observation: indexer ?? rec.indexer_observation,
        ...(done ? { next_check_at: FAR_FUTURE, watch_until: null } : {}),
      },
    };
  }

  /** Expired / cancelled records still watch for a late broadcast (§5.9). */
  private async stepAbandonedWatch(rec: TxRecord): Promise<StepResult> {
    if (!rec.watch_until || Date.now() > rec.watch_until.getTime()) return { patch: { next_check_at: FAR_FUTURE } };
    // A newer live record owns this commitment: it adopts any late broadcast instead.
    const owner = await getByCommitment(this.d.db, this.d.config.network, rec.commitment);
    if (owner && owner.id !== rec.id) return { patch: { next_check_at: FAR_FUTURE, watch_until: null } };
    for (const s of rec.btc_template.inputs.filter((i) => i.role === "seal")) {
      const o = await this.d.btc.outspend(s.txid, s.vout);
      if (o.status === "spent") {
        const hex = await this.d.btc.getTxHex(o.txid);
        if (hex && findCommitment(parseTxHex(hex).outs.map((x) => x.script)) === rec.commitment) {
          return this.onSealSpent(rec, o.txid, o.confirmed);
        }
      }
    }
    return { next: this.next(rec.state) };
  }

  /** Display-only; never gates state (§6.1). A `mismatch` is an alert, not a transition. */
  private async observeIndexer(rec: TxRecord) {
    try {
      const st = await this.d.indexer.transaction(rec.btc_txid!);
      if (!st) return undefined;
      let commitment_status: string | undefined;
      const t = st.transitions.find((x) => x.ckb_tx_hash === rec.ckb_tx_hash);
      if (t) {
        commitment_status = t.commitment_status;
        if (t.commitment_status === "mismatch") {
          this.d.log.error({ id: rec.id, ckb_tx_hash: rec.ckb_tx_hash }, "indexer reports commitment mismatch: encoding drift between gateway and indexer");
        }
      }
      return { resolution: st.resolution, observed_at: new Date().toISOString(), ...(commitment_status ? { commitment_status } : {}) };
    } catch {
      return undefined;
    }
  }

  private async attention(rec: TxRecord, reason: string, detail: Record<string, unknown> = {}): Promise<StepResult> {
    this.d.log.error({ id: rec.id, state: rec.state, reason }, "needs_attention");
    await this.d.db.tx((q) =>
      transition(q, rec, "needs_attention", {
        resume_state: rec.state,
        action_required: { party: "operator", reason, allowed_actions: ["resume", "fail"] },
        waiting_for: { what: "operator", reason },
        error: { kind: "needs_attention", message: reason, detail },
        next_check_at: FAR_FUTURE,
      }, { reason, ...detail }),
    );
  }
}

/** Operator recovery (§12): bound to id, version, operator and reason; never edits intent. */
export async function operatorAction(
  deps: Deps,
  id: string,
  version: number,
  action: "resume" | "fail",
  operator: string,
  reason: string,
): Promise<void> {
  await deps.db.tx(async (q) => {
    const rec = await getTx(q, id);
    if (!rec || rec.version !== version) throw new GatewayError("conflict", "record changed; reload and retry");
    if (rec.state !== "needs_attention") throw new GatewayError("conflict", `record is ${rec.state}`);
    const to: TxState = action === "resume" ? (rec.resume_state ?? "btc_confirmed") : "failed";
    await casUpdate(q, id, version, {
      state: to,
      action_required: null,
      waiting_for: null,
      next_check_at: action === "resume" ? new Date() : FAR_FUTURE,
      check_failures: 0,
    });
    await appendEvent(q, id, "needs_attention", to, { via: "operator", operator, reason });
  });
}
