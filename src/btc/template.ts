import { bitcoin, ecc, inputOutpoint, scriptType } from "./bitcoin.js";
import { findCommitment } from "../protocol/commitment.js";
import { bytesToHex, hexToBytes } from "../util/bytes.js";
import { err } from "../errors.js";

/**
 * The exact BTC transaction a record expects (§5.7). Stored alongside the PSBT so
 * that every entry path — submit, adoption, broadcast hook, RBF — is checked against
 * the same facts.
 */
export interface BtcTemplate {
  version: number;
  locktime: number;
  inputs: { txid: string; vout: number; sequence: number; value: string; script: string; role: "seal" | "fee" }[];
  outputs: { script: string; value: string; role: "commitment" | "binding" | "change" }[];
  /** Highest miner fee any accepted variant may pay (§9.3 `btc.max_fee`). */
  maxFee: string;
  commitment: string;
}

export function templateToTx(t: BtcTemplate): bitcoin.Transaction {
  const tx = new bitcoin.Transaction();
  tx.version = t.version;
  tx.locktime = t.locktime;
  for (const i of t.inputs) tx.addInput(Uint8Array.from(hexToBytes(i.txid)).reverse(), i.vout, i.sequence);
  for (const o of t.outputs) tx.addOutput(hexToBytes(o.script), BigInt(o.value));
  return tx;
}

export type PrevoutResolver = (txid: string, vout: number) => Promise<{ script: Uint8Array; value: bigint }>;

/** Extra checks on fee inputs the gateway did not choose (§6.3): the §5.6 four checks. */
export type FeeInputCheck = (txid: string, vout: number) => Promise<boolean>;

export interface ValidateOptions {
  /** strict: built by the gateway verbatim; relaxed: adopted / RBF variant (§6.3). */
  mode: "strict" | "relaxed";
  resolvePrevout?: PrevoutResolver;
  checkFeeInput?: FeeInputCheck;
}

const SIGHASH_DEFAULT = 0x00;
const SIGHASH_ALL = 0x01;

function mismatch(message: string, details?: Record<string, unknown>) {
  return err("mismatch", message, details);
}

/**
 * The single validator every BTC transaction passes before a record accepts it.
 * Throws `422 mismatch` on any deviation.
 */
export async function validateBtcTx(tx: bitcoin.Transaction, t: BtcTemplate, opts: ValidateOptions): Promise<void> {
  const commitment = findCommitment(tx.outs.map((o) => o.script));
  if (!tx.outs[0] || bytesToHex(tx.outs[0].script) !== t.outputs[0]!.script || commitment !== t.commitment) {
    throw mismatch("vout[0] does not carry this record's commitment");
  }

  const prevouts: { script: Uint8Array; value: bigint }[] = [];
  const templIn = new Map(t.inputs.map((i) => [`${i.txid}:${i.vout}`, i]));

  if (opts.mode === "strict") {
    if (tx.version !== t.version) throw mismatch("version differs");
    if (tx.locktime !== t.locktime) throw mismatch("locktime differs");
    if (tx.ins.length !== t.inputs.length) throw mismatch("input count differs");
    if (tx.outs.length !== t.outputs.length) throw mismatch("output count differs");
    tx.ins.forEach((input, i) => {
      const exp = t.inputs[i]!;
      const op = inputOutpoint(input);
      if (op.txid !== exp.txid || op.vout !== exp.vout) throw mismatch(`input ${i} differs`);
      if (input.sequence !== exp.sequence) throw mismatch(`input ${i} sequence differs`);
      prevouts.push({ script: hexToBytes(exp.script), value: BigInt(exp.value) });
    });
    tx.outs.forEach((o, i) => {
      const exp = t.outputs[i]!;
      if (bytesToHex(o.script) !== exp.script || o.value !== BigInt(exp.value)) throw mismatch(`output ${i} differs`);
    });
  } else {
    // Seals and bindings are frozen; fee inputs, change amount and the fee may move.
    const seals = t.inputs.filter((i) => i.role === "seal");
    const present = new Set(tx.ins.map((i) => {
      const o = inputOutpoint(i);
      return `${o.txid}:${o.vout}`;
    }));
    for (const s of seals) if (!present.has(`${s.txid}:${s.vout}`)) throw mismatch("a bound input is missing");
    const fixed = t.outputs.filter((o) => o.role !== "change");
    if (tx.outs.length < fixed.length) throw mismatch("binding outputs missing");
    fixed.forEach((exp, i) => {
      const o = tx.outs[i]!;
      if (bytesToHex(o.script) !== exp.script || o.value !== BigInt(exp.value)) {
        throw mismatch(`binding output ${i} changed`, { vout: i });
      }
    });
    const change = t.outputs.find((o) => o.role === "change");
    const extra = tx.outs.slice(fixed.length);
    if (extra.length > 1) throw mismatch("unexpected extra outputs");
    if (extra.length === 1 && (!change || bytesToHex(extra[0]!.script) !== change.script)) {
      throw mismatch("change goes to an unexpected script");
    }
    for (const input of tx.ins) {
      const op = inputOutpoint(input);
      const known = templIn.get(`${op.txid}:${op.vout}`);
      if (known) {
        prevouts.push({ script: hexToBytes(known.script), value: BigInt(known.value) });
        continue;
      }
      if (!opts.resolvePrevout || !opts.checkFeeInput) throw mismatch("unknown input and no way to verify it");
      // A new input may itself carry RGB++ cells the virtual tx does not consume.
      if (!(await opts.checkFeeInput(op.txid, op.vout))) {
        throw mismatch("an added input is not provably free of RGB++ bindings", { outpoint: `${op.txid}:${op.vout}` });
      }
      prevouts.push(await opts.resolvePrevout(op.txid, op.vout));
    }
  }

  const fee = prevouts.reduce((s, p) => s + p.value, 0n) - tx.outs.reduce((s, o) => s + o.value, 0n);
  if (fee < 0n) throw mismatch("outputs exceed inputs");
  if (fee > BigInt(t.maxFee)) throw mismatch("miner fee exceeds the authorised maximum", { fee: fee.toString(), max_fee: t.maxFee });

  verifySignatures(tx, prevouts);
}

/**
 * Every input must carry a valid signature that commits to the whole transaction:
 * SIGHASH_ALL (or Taproot's DEFAULT). ANYONECANPAY, NONE and SINGLE are refused.
 * "Same transaction" is judged by txid, never by signature bytes (§5.7).
 */
export function verifySignatures(tx: bitcoin.Transaction, prevouts: { script: Uint8Array; value: bigint }[]): void {
  const scripts = prevouts.map((p) => p.script);
  const values = prevouts.map((p) => p.value);
  tx.ins.forEach((input, i) => {
    const prev = prevouts[i]!;
    const type = scriptType(prev.script);
    const w = input.witness;
    if (input.script.length !== 0) throw mismatch(`input ${i} has a scriptSig`);
    if (type === "p2wpkh") {
      if (w.length !== 2) throw mismatch(`input ${i}: expected a P2WPKH witness`);
      const [sigBuf, pubkey] = [w[0]!, w[1]!];
      if (bytesToHex(bitcoin.crypto.hash160(pubkey)) !== bytesToHex(prev.script.subarray(2))) {
        throw mismatch(`input ${i}: public key does not control the input`);
      }
      let decoded: { signature: Uint8Array; hashType: number };
      try {
        decoded = bitcoin.script.signature.decode(sigBuf);
      } catch {
        throw mismatch(`input ${i}: malformed signature`);
      }
      if (decoded.hashType !== SIGHASH_ALL) throw mismatch(`input ${i}: sighash type must be ALL`);
      const scriptCode = bitcoin.payments.p2pkh({ hash: prev.script.subarray(2) }).output!;
      const hash = tx.hashForWitnessV0(i, scriptCode, prev.value, SIGHASH_ALL);
      if (!ecc.verify(hash, pubkey, decoded.signature)) throw mismatch(`input ${i}: invalid signature`);
    } else if (type === "p2tr") {
      if (w.length !== 1) throw mismatch(`input ${i}: only Taproot key-path spends are accepted`);
      const sig = w[0]!;
      let hashType: number;
      if (sig.length === 64) hashType = SIGHASH_DEFAULT;
      else if (sig.length === 65 && sig[64] === SIGHASH_ALL) hashType = SIGHASH_ALL;
      else throw mismatch(`input ${i}: sighash type must be DEFAULT or ALL`);
      const hash = tx.hashForWitnessV1(i, scripts, values, hashType);
      if (!ecc.verifySchnorr(hash, prev.script.subarray(2), sig.subarray(0, 64))) {
        throw mismatch(`input ${i}: invalid signature`);
      }
    } else {
      throw mismatch(`input ${i}: unsupported input type ${type}`);
    }
  });
}

/** Parse a signed PSBT (hex or base64), finalising inputs if the wallet did not. */
export function txFromSignedPsbt(psbtStr: string, network: bitcoin.Network): bitcoin.Transaction {
  let psbt: bitcoin.Psbt;
  try {
    psbt = /^[0-9a-fA-F]+$/.test(psbtStr)
      ? bitcoin.Psbt.fromHex(psbtStr, { network })
      : bitcoin.Psbt.fromBase64(psbtStr, { network });
  } catch {
    throw err("bad_request", "signed_psbt is neither a hex nor a base64 PSBT");
  }
  try {
    for (let i = 0; i < psbt.inputCount; i++) {
      const input = psbt.data.inputs[i]!;
      if (!input.finalScriptWitness && !input.finalScriptSig) psbt.finalizeInput(i);
    }
    return psbt.extractTransaction(true);
  } catch (e) {
    throw mismatch(`PSBT is not fully signed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
