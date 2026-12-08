import { ccc } from "@ckb-ccc/shell";
import { cellOccupied } from "../builder/capacity.js";
import { commitmentOfTx } from "../protocol/commitment.js";
import type { ProtocolDeployment } from "../protocol/deployment.js";
import { lockTxid, protocolLockKind, withPlaceholderTxid } from "../protocol/locks.js";

export class InvariantViolation extends Error {
  constructor(
    readonly rule: number,
    message: string,
  ) {
    super(`paymaster invariant ${rule}: ${message}`);
  }
}

export interface SponsorCheckInput {
  deployment: ProtocolDeployment;
  /** The finalised transaction about to be signed. */
  tx: ccc.Transaction;
  /** The stored virtual tx (placeholder txids). */
  virtualTx: ccc.Transaction;
  /** Committed prefix lengths. */
  inputLen: number;
  outputLen: number;
  /** Non-paymaster input cells resolved from the chain, in input order. */
  resolvedInputs: { lock: ccc.Script; capacity: bigint }[];
  paymasterLock: ccc.Script;
  leased: { outPoint: ccc.OutPoint; capacity: bigint }[];
  btcTxid: string;
  commitment: string;
  feeCap: bigint;
  capacityDelta: bigint;
  allowedCellDeps: ccc.CellDep[];
  expectedWitnesses: ccc.Hex[];
}

const opk = (o: ccc.OutPointLike) => {
  const p = ccc.OutPoint.from(o);
  return `${p.txHash}:${Number(p.index)}`;
};

/**
 * §7.4. The paymaster's signature is sighash-all over the whole transaction, so it
 * only signs "a transaction the gateway finalised, spending exactly the fee". Every
 * rule is checked; the first violation aborts and is alerted on. Returns the fee.
 */
export function assertSponsorInvariants(p: SponsorCheckInput): bigint {
  const { tx, deployment } = p;
  const k = p.inputLen;

  // 1. Non-paymaster inputs are all RGB++ / BTC time lock.
  if (p.resolvedInputs.length !== k) throw new InvariantViolation(1, "resolved inputs do not match the committed prefix");
  for (const [i, c] of p.resolvedInputs.entries()) {
    if (!protocolLockKind(deployment, c.lock)) throw new InvariantViolation(1, `input ${i} is not a protocol lock`);
  }

  // 2. Paymaster inputs are exactly the leased ones.
  const extraInputs = tx.inputs.slice(k).map((i) => opk(i.previousOutput));
  const leasedKeys = p.leased.map((l) => opk(l.outPoint));
  if (extraInputs.length !== leasedKeys.length || extraInputs.some((x, i) => x !== leasedKeys[i])) {
    throw new InvariantViolation(2, "paymaster inputs differ from the leased cells");
  }

  // 3. Exactly one paymaster output: own lock, no type, no data.
  const extraOutputs = tx.outputs.slice(p.outputLen);
  if (extraOutputs.length !== 1) throw new InvariantViolation(3, `expected exactly one paymaster output, found ${extraOutputs.length}`);
  const change = extraOutputs[0]!;
  if (!change.lock.eq(p.paymasterLock) || change.type || (tx.outputsData[p.outputLen] ?? "0x") !== "0x") {
    throw new InvariantViolation(3, "paymaster output is not a plain cell under the paymaster lock");
  }

  // 4. What the paymaster gives = fee + approved subsidy, and the fee is within the cap.
  const leasedIn = p.leased.reduce((s, l) => s + l.capacity, 0n);
  const rgbppIn = p.resolvedInputs.reduce((s, c) => s + c.capacity, 0n);
  const committedOut = tx.outputs.slice(0, p.outputLen).reduce((s, o) => s + o.capacity, 0n);
  const fee = rgbppIn + leasedIn - committedOut - change.capacity;
  if (fee <= 0n) throw new InvariantViolation(4, "non-positive fee");
  if (fee > p.feeCap) throw new InvariantViolation(4, `fee ${fee} exceeds the authorised cap ${p.feeCap}`);
  if (leasedIn - change.capacity !== fee + p.capacityDelta) {
    // The committed outputs need more capacity than the RGB++ inputs bring: the
    // difference would silently come out of the paymaster's cell.
    throw new InvariantViolation(4, `paymaster contributes ${leasedIn - change.capacity}, fee is ${fee}, approved subsidy ${p.capacityDelta}`);
  }

  // 5. Commitment of the finalised prefix equals the confirmed OP_RETURN.
  if (commitmentOfTx(deployment, tx, k, p.outputLen) !== p.commitment) {
    throw new InvariantViolation(5, "commitment of the final transaction differs from the BTC OP_RETURN");
  }

  // 6. Against the stored virtual tx only the txid placeholder changed.
  const v = p.virtualTx;
  if (v.inputs.length !== k || v.outputs.length !== p.outputLen) throw new InvariantViolation(6, "prefix size differs from the virtual tx");
  for (let i = 0; i < k; i++) {
    if (opk(v.inputs[i]!.previousOutput) !== opk(tx.inputs[i]!.previousOutput)) throw new InvariantViolation(6, `input ${i} differs`);
  }
  for (let i = 0; i < p.outputLen; i++) {
    const a = tx.outputs[i]!;
    const b = v.outputs[i]!;
    if (a.capacity !== b.capacity) throw new InvariantViolation(6, `output ${i} capacity differs`);
    if (!!a.type !== !!b.type || (a.type && !a.type.eq(b.type!))) throw new InvariantViolation(6, `output ${i} type differs`);
    if ((tx.outputsData[i] ?? "0x") !== (v.outputsData[i] ?? "0x")) throw new InvariantViolation(6, `output ${i} data differs`);
    if (!withPlaceholderTxid(deployment, a.lock).eq(withPlaceholderTxid(deployment, b.lock))) {
      throw new InvariantViolation(6, `output ${i} lock differs beyond the txid`);
    }
    const t = lockTxid(deployment, a.lock);
    if (t !== undefined && t !== p.btcTxid) throw new InvariantViolation(6, `output ${i} is bound to ${t}, not ${p.btcTxid}`);
  }

  // 7. Every output holds at least its occupied capacity.
  tx.outputs.forEach((o, i) => {
    if (o.capacity < cellOccupied(o, tx.outputsData[i] ?? "0x")) throw new InvariantViolation(7, `output ${i} below occupied capacity`);
  });

  // 8. Cell deps and witnesses come only from configuration and this proof.
  const allowed = new Set(p.allowedCellDeps.map((d) => `${opk(d.outPoint)}:${d.depType}`));
  for (const d of tx.cellDeps) {
    if (!allowed.has(`${opk(d.outPoint)}:${d.depType}`)) throw new InvariantViolation(8, `unexpected cell dep ${opk(d.outPoint)}`);
  }
  if (tx.headerDeps.length) throw new InvariantViolation(8, "unexpected header deps");
  for (let i = 0; i < k; i++) {
    if ((tx.witnesses[i] ?? "0x") !== (p.expectedWitnesses[i] ?? "0x")) throw new InvariantViolation(8, `witness ${i} is not the one built from this proof`);
  }
  return fee;
}
