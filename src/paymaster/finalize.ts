import { ccc } from "@ckb-ccc/shell";
import { parseTxHex, txWithoutWitness } from "../btc/bitcoin.js";
import { txFromJson, txToJson } from "../ckb/json.js";
import type { Config } from "../config.js";
import type { TxRecord } from "../domain.js";
import type { CkbNode, KeyProvider, SpvProof } from "../ports/index.js";
import { protocolLockKind, withLockTxid } from "../protocol/locks.js";
import { encodeRgbppUnlock } from "../protocol/unlock.js";
import { insertAttempt } from "../store/attempts.js";
import type { Db } from "../store/db.js";
import { assertSponsorInvariants, InvariantViolation } from "./invariants.js";
import { PaymasterPool } from "./pool.js";

export type FinalizeOutcome =
  | { kind: "prepared"; seq: number; tx: ccc.Transaction; hash: ccc.Hex; fee: bigint; leased: string[] }
  | { kind: "no_fee_cell" }
  | { kind: "fee_over_cap"; fee?: bigint; reason: string }
  | { kind: "input_dead"; outPoint: string }
  | { kind: "script_error"; reason: string }
  | { kind: "invariant"; reason: string };

const opk = (o: ccc.OutPointLike) => {
  const p = ccc.OutPoint.from(o);
  return `${p.txHash}:${Number(p.index)}`;
};

/**
 * One finalisation attempt (§7.3), steps 1–9. Step 10 (send) is the caller's, after
 * the signed bytes are committed. On failure before step 9 the lease is released.
 */
export class Finalizer {
  private readonly pool: PaymasterPool;

  constructor(
    private readonly config: Config,
    private readonly db: Db,
    private readonly ckb: CkbNode,
    private readonly keys: KeyProvider,
  ) {
    this.pool = new PaymasterPool(db, config.network);
  }

  async paymasterLock(): Promise<ccc.Script> {
    const signer = await this.keys.paymasterSigner(this.ckb.client);
    return (await signer.getRecommendedAddressObj()).script;
  }

  async finalize(rec: TxRecord, btcRawHex: string, proof: SpvProof): Promise<FinalizeOutcome> {
    const d = this.config.protocol;
    const btcTx = parseTxHex(btcRawHex);
    const btcTxid = btcTx.getId();
    const virtualTx = txFromJson(rec.ckb_virtual_tx);
    const k = virtualTx.inputs.length;
    const m = virtualTx.outputs.length;

    // 1. Inject the BTC txid into every protocol lock among the outputs.
    const tx = virtualTx.clone();
    tx.outputs = tx.outputs.map((o) => ccc.CellOutput.from({ ...o, lock: withLockTxid(d, o.lock, btcTxid) }));

    // Resolve the RGB++ inputs from the tip: they must still be live (§6.4).
    const resolved: { lock: ccc.Script; capacity: bigint }[] = [];
    for (const i of tx.inputs) {
      const cell = await this.ckb.getCellLive(i.previousOutput);
      if (!cell) return { kind: "input_dead", outPoint: opk(i.previousOutput) };
      resolved.push({ lock: cell.cellOutput.lock, capacity: cell.cellOutput.capacity });
      // Known input cells keep ccc's fee completion and signing off the network.
      i.cellOutput = cell.cellOutput;
      i.outputData = cell.outputData;
    }

    // 3. Cell deps.
    const usesTimeLock = tx.outputs.some((o) => protocolLockKind(d, o.lock) === "btc_time");
    const spvDep = ccc.CellDep.from({ outPoint: proof.spvClientOutPoint, depType: "code" });
    tx.addCellDeps(d.rgbppLock.cellDep, d.rgbppLock.configCellDep, spvDep);
    if (usesTimeLock) tx.addCellDeps(d.btcTimeLock.cellDep, d.btcTimeLock.configCellDep);

    // 4. One RGBPPUnlock per lock group, on the group's first input.
    const btcNoWitness = txWithoutWitness(btcTx);
    const unlock = ccc.hexFrom(
      ccc.WitnessArgs.from({ lock: encodeRgbppUnlock({ inputLen: k, outputLen: m, btcTx: `0x${btcNoWitness}`, btcTxProof: proof.proof }) }).toBytes(),
    );
    const seen = new Set<string>();
    const witnesses: ccc.Hex[] = resolved.map((c) => {
      const key = c.lock.hash();
      if (seen.has(key)) return "0x";
      seen.add(key);
      return unlock;
    });
    tx.witnesses = [...witnesses];

    // 5. Lease a fee cell; complete the fee without letting ccc pick inputs.
    const signer = await this.keys.paymasterSigner(this.ckb.client);
    const paymasterLock = (await signer.getRecommendedAddressObj()).script;
    const feeCap = BigInt(rec.sponsor_fee_cap);
    const minLease = feeCap + BigInt(8 + 32 + 1 + ccc.bytesFrom(paymasterLock.args).length) * 100_000_000n;
    const cell = await this.db.tx((q) => this.pool.lease(q, rec.id, minLease));
    if (!cell) return { kind: "no_fee_cell" };
    const leasedKey = opk(cell.outPoint);
    const releaseLease = () => this.db.tx((q) => this.pool.release(q, [leasedKey]));

    try {
      tx.addInput({ previousOutput: cell.outPoint, since: 0, cellOutput: { capacity: cell.capacity, lock: paymasterLock }, outputData: "0x" });
      const before = tx.inputs.length;
      const feeRate = await this.ckb.feeRate();
      const rate = feeRate > this.config.paymaster.maxFeeRate ? this.config.paymaster.maxFeeRate : feeRate;
      await tx.completeFeeChangeToLock(signer, paymasterLock, rate, undefined, {
        shouldAddInputs: false,
        maxFeeRate: this.config.paymaster.maxFeeRate,
      });
      if (tx.inputs.length !== before) throw new InvariantViolation(2, "fee completion added inputs");

      // 6. §7.4, before signing.
      const allowedCellDeps = [
        d.rgbppLock.cellDep,
        d.rgbppLock.configCellDep,
        d.btcTimeLock.cellDep,
        d.btcTimeLock.configCellDep,
        spvDep,
        ...d.xudt.map((x) => x.cellDep),
        ...(await this.signerDeps(signer, paymasterLock)),
      ];
      const check = {
        deployment: d,
        virtualTx,
        inputLen: k,
        outputLen: m,
        resolvedInputs: resolved,
        paymasterLock,
        leased: [{ outPoint: cell.outPoint, capacity: cell.capacity }],
        btcTxid,
        commitment: rec.commitment,
        feeCap,
        capacityDelta: BigInt(rec.capacity_delta),
        allowedCellDeps,
        expectedWitnesses: witnesses,
      };
      assertSponsorInvariants({ ...check, tx });

      // 7. Sign; the signed transaction is never modified afterwards.
      const signed = await signer.signOnlyTransaction(tx);
      // Independent re-check by the key holder on what was actually signed (§7.6).
      const fee = assertSponsorInvariants({ ...check, tx: signed });

      // 8. estimate_cycles runs the lock scripts, so only the signed tx is meaningful.
      try {
        await this.ckb.estimateCycles(signed);
      } catch (e) {
        await releaseLease();
        return { kind: "script_error", reason: e instanceof Error ? e.message : String(e) };
      }

      // 9. Commit the attempt (signed bytes, hash, fee cell) before any send.
      const hash = signed.hash();
      const changeIdx = signed.outputs.length - 1;
      const seq = await this.db.tx(async (q) => {
        const s = await insertAttempt(q, {
          tx_id: rec.id,
          ckb_tx_hash: hash,
          raw_tx: txToJson(signed),
          btc_txid: btcTxid,
          spv_client_out_point: opk(proof.spvClientOutPoint),
          paymaster_cells: [leasedKey],
          fee: fee.toString(),
          fee_rate: rate.toString(),
          status: "created",
        });
        await this.pool.bindToAttempt(q, [leasedKey], rec.id, s);
        await this.pool.addPendingChange(q, `${hash}:${changeIdx}`, signed.outputs[changeIdx]!.capacity, hash);
        return s;
      });
      return { kind: "prepared", seq, tx: signed, hash, fee, leased: [leasedKey] };
    } catch (e) {
      await releaseLease();
      if (e instanceof InvariantViolation) {
        return e.rule === 4 && /exceeds the authorised cap/.test(e.message)
          ? { kind: "fee_over_cap", reason: e.message }
          : { kind: "invariant", reason: e.message };
      }
      if (e instanceof ccc.ErrorClientMaxFeeRateExceeded) return { kind: "fee_over_cap", reason: e.message };
      throw e;
    }
  }

  /** The deps the paymaster's own lock needs, as its signer would add them. */
  private async signerDeps(signer: ccc.Signer, lock: ccc.Script): Promise<ccc.CellDep[]> {
    const probe = ccc.Transaction.from({
      inputs: [{ previousOutput: { txHash: `0x${"00".repeat(32)}`, index: 0 }, cellOutput: { capacity: 0n, lock }, outputData: "0x" }],
    });
    return (await signer.prepareTransaction(probe)).cellDeps;
  }
}
