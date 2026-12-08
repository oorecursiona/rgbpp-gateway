import { ccc } from "@ckb-ccc/shell";
import { bytesToHex, concatBytes, doubleSha256 } from "../util/bytes.js";
import type { ProtocolDeployment } from "./deployment.js";
import { withPlaceholderTxid } from "./locks.js";

export const RGBPP_TAG = new TextEncoder().encode("RGB++");
export const COMMITMENT_VERSION = 0;
export const MAX_COMMITTED = 255;

export interface CommitmentInput {
  inputs: ccc.OutPointLike[];
  outputs: { cellOutput: ccc.CellOutputLike; data: ccc.HexLike }[];
}

/**
 * Pre-image (§5.1, indexer docs/commitments.md):
 *   "RGB++" ‖ version (u16 BE) ‖ input_len (u8) ‖ output_len (u8)
 *   ‖ OutPoint × input_len ‖ (CellOutput ‖ Bytes(data)) × output_len
 *
 * Protocol locks in the committed outputs are rewritten to the zero txid here, so the
 * caller may pass either the placeholder form or the finalised form.
 */
export function commitmentPreimage(deployment: ProtocolDeployment, c: CommitmentInput): Uint8Array {
  if (c.inputs.length > MAX_COMMITTED || c.outputs.length > MAX_COMMITTED) {
    throw new Error("commitment covers at most 255 inputs and 255 outputs");
  }
  const version = new Uint8Array([(COMMITMENT_VERSION >> 8) & 0xff, COMMITMENT_VERSION & 0xff]);
  const parts: Uint8Array[] = [RGBPP_TAG, version, new Uint8Array([c.inputs.length, c.outputs.length])];
  for (const i of c.inputs) parts.push(ccc.OutPoint.from(i).toBytes());
  for (const o of c.outputs) {
    const out = ccc.CellOutput.from(o.cellOutput);
    const placeholdered = ccc.CellOutput.from({
      capacity: out.capacity,
      lock: withPlaceholderTxid(deployment, out.lock),
      type: out.type,
    });
    parts.push(placeholdered.toBytes());
    parts.push(ccc.mol.Bytes.encode(o.data));
  }
  return concatBytes(...parts);
}

/** Commitment as lowercase hex without prefix, in the byte order the OP_RETURN carries. */
export function computeCommitment(deployment: ProtocolDeployment, c: CommitmentInput): string {
  return bytesToHex(doubleSha256(commitmentPreimage(deployment, c)));
}

/** Commitment over the first `inputLen` inputs and `outputLen` outputs of a transaction. */
export function commitmentOfTx(
  deployment: ProtocolDeployment,
  tx: ccc.TransactionLike,
  inputLen: number,
  outputLen: number,
): string {
  const t = ccc.Transaction.from(tx);
  if (inputLen > t.inputs.length || outputLen > t.outputs.length) {
    throw new Error("commitment prefix exceeds transaction");
  }
  return computeCommitment(deployment, {
    inputs: t.inputs.slice(0, inputLen).map((i) => i.previousOutput),
    outputs: t.outputs.slice(0, outputLen).map((o, idx) => ({
      cellOutput: o,
      data: t.outputsData[idx] ?? "0x",
    })),
  });
}

// ---------------------------------------------------------------------------
// OP_RETURN
// ---------------------------------------------------------------------------

const OP_RETURN = 0x6a;

export function opReturnScript(commitmentHex: string): Uint8Array {
  const payload = Buffer.from(commitmentHex, "hex");
  if (payload.length !== 32) throw new Error("commitment must be 32 bytes");
  return Uint8Array.from([OP_RETURN, 0x20, ...payload]);
}

export function opReturnPayload(script: Uint8Array): Uint8Array | undefined {
  if (script[0] !== OP_RETURN || script.length < 2) return undefined;
  const op = script[1]!;
  let len: number;
  let start: number;
  if (op >= 0x01 && op <= 0x4b) {
    len = op;
    start = 2;
  } else if (op === 0x4c) {
    if (script.length < 3) return undefined;
    len = script[2]!;
    start = 3;
  } else if (op === 0x4d) {
    if (script.length < 4) return undefined;
    len = Buffer.from(script.subarray(2, 4)).readUInt16LE(0);
    start = 4;
  } else {
    return undefined;
  }
  if (script.length < start + len) return undefined;
  return script.subarray(start, start + len);
}

/**
 * Find an RGB++ commitment among a transaction's output scripts. Mirrors the indexer:
 * a tagged "RGB++" ‖ 32-byte payload wins, else the first bare 32-byte payload.
 */
export function findCommitment(scripts: Uint8Array[]): string | undefined {
  let fallback: string | undefined;
  for (const s of scripts) {
    const p = opReturnPayload(s);
    if (!p) continue;
    if (p.length === 37 && Buffer.from(p.subarray(0, 5)).equals(Buffer.from(RGBPP_TAG))) {
      return bytesToHex(p.subarray(5));
    }
    if (p.length === 32 && fallback === undefined) fallback = bytesToHex(p);
  }
  return fallback;
}
