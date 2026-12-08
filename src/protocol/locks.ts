import { ccc } from "@ckb-ccc/shell";
import { bytesToHex, concatBytes, txidFromInternal, txidToInternal, u32le, ZERO_TXID } from "../util/bytes.js";
import type { ProtocolDeployment } from "./deployment.js";
import { isBtcTimeLock, isRgbppLock } from "./deployment.js";

/** A BTC outpoint with the txid in display order. */
export interface BtcOutPoint {
  txid: string;
  vout: number;
}

export function formatBtcOutPoint(o: BtcOutPoint): string {
  return `${o.txid}:${o.vout}`;
}

export function parseBtcOutPoint(s: string): BtcOutPoint {
  const m = /^([0-9a-fA-F]{64}):(\d+)$/.exec(s);
  if (!m) throw new Error(`invalid outpoint: ${s}`);
  return { txid: m[1]!.toLowerCase(), vout: Number(m[2]) };
}

// ---------------------------------------------------------------------------
// RGB++ lock: args = out_index (u32 LE) ‖ txid (32 bytes, internal byte order)
// ---------------------------------------------------------------------------

export function encodeRgbppLockArgs(o: BtcOutPoint): ccc.Hex {
  return ccc.hexFrom(concatBytes(u32le(o.vout), txidToInternal(o.txid)));
}

export function decodeRgbppLockArgs(args: ccc.HexLike): BtcOutPoint {
  const b = ccc.bytesFrom(args);
  if (b.length !== 36) throw new Error(`RGB++ lock args must be 36 bytes, got ${b.length}`);
  const vout = Buffer.from(b.subarray(0, 4)).readUInt32LE(0);
  return { vout, txid: txidFromInternal(b.subarray(4, 36)) };
}

export function rgbppLockScript(deployment: ProtocolDeployment, o: BtcOutPoint): ccc.Script {
  return ccc.Script.from({
    codeHash: deployment.rgbppLock.codeHash,
    hashType: deployment.rgbppLock.hashType,
    args: encodeRgbppLockArgs(o),
  });
}

// ---------------------------------------------------------------------------
// BTC time lock: args = molecule table BTCTimeLock { lock_script, after, btc_txid }
// btc_txid is in internal byte order, like the RGB++ lock.
// ---------------------------------------------------------------------------

export const BTCTimeLockCodec = ccc.mol.table({
  lockScript: ccc.Script,
  after: ccc.mol.Uint32,
  btcTxid: ccc.mol.Byte32,
});

export interface BtcTimeLockArgs {
  targetLock: ccc.Script;
  after: number;
  /** Display order. */
  btcTxid: string;
}

export function encodeBtcTimeLockArgs(a: BtcTimeLockArgs): ccc.Hex {
  return ccc.hexFrom(
    BTCTimeLockCodec.encode({
      lockScript: a.targetLock,
      after: a.after,
      btcTxid: txidToInternal(a.btcTxid),
    }),
  );
}

export function decodeBtcTimeLockArgs(args: ccc.HexLike): BtcTimeLockArgs {
  const d = BTCTimeLockCodec.decode(args);
  return {
    targetLock: ccc.Script.from(d.lockScript),
    after: Number(d.after),
    btcTxid: txidFromInternal(ccc.bytesFrom(d.btcTxid)),
  };
}

export function btcTimeLockScript(deployment: ProtocolDeployment, a: BtcTimeLockArgs): ccc.Script {
  return ccc.Script.from({
    codeHash: deployment.btcTimeLock.codeHash,
    hashType: deployment.btcTimeLock.hashType,
    args: encodeBtcTimeLockArgs(a),
  });
}

// ---------------------------------------------------------------------------
// Placeholder handling (§5.1): committed outputs carry a zeroed txid.
// ---------------------------------------------------------------------------

export type ProtocolLockKind = "rgbpp" | "btc_time";

export function protocolLockKind(
  deployment: ProtocolDeployment,
  lock: ccc.ScriptLike,
): ProtocolLockKind | undefined {
  if (isRgbppLock(deployment, lock)) return "rgbpp";
  if (isBtcTimeLock(deployment, lock)) return "btc_time";
  return undefined;
}

/** Rewrite the txid inside a protocol lock's args. Non-protocol locks are returned unchanged. */
export function withLockTxid(deployment: ProtocolDeployment, lock: ccc.ScriptLike, txid: string): ccc.Script {
  const s = ccc.Script.from(lock);
  const kind = protocolLockKind(deployment, s);
  if (kind === "rgbpp") {
    const o = decodeRgbppLockArgs(s.args);
    return ccc.Script.from({ ...s, args: encodeRgbppLockArgs({ vout: o.vout, txid }) });
  }
  if (kind === "btc_time") {
    const a = decodeBtcTimeLockArgs(s.args);
    return ccc.Script.from({ ...s, args: encodeBtcTimeLockArgs({ ...a, btcTxid: txid }) });
  }
  return s;
}

export function withPlaceholderTxid(deployment: ProtocolDeployment, lock: ccc.ScriptLike): ccc.Script {
  return withLockTxid(deployment, lock, ZERO_TXID);
}

export function lockTxid(deployment: ProtocolDeployment, lock: ccc.ScriptLike): string | undefined {
  const s = ccc.Script.from(lock);
  const kind = protocolLockKind(deployment, s);
  if (kind === "rgbpp") return decodeRgbppLockArgs(s.args).txid;
  if (kind === "btc_time") return decodeBtcTimeLockArgs(s.args).btcTxid;
  return undefined;
}

export const PLACEHOLDER_TXID = ZERO_TXID;
export { bytesToHex };
