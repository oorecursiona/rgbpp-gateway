import { ccc } from "@ckb-ccc/shell";

/**
 * Occupied capacity of a cell in shannons: 8 (capacity) + lock + type + data, where a
 * script occupies 32 (code hash) + 1 (hash type) + args.
 */
export function occupiedCapacity(lockArgsLen: number, type: ccc.ScriptLike | null | undefined, dataLen: number): bigint {
  const lock = 32 + 1 + lockArgsLen;
  const typeSize = type ? 32 + 1 + ccc.bytesFrom(ccc.Script.from(type).args).length : 0;
  return BigInt(8 + lock + typeSize + dataLen) * 100_000_000n;
}

const RGBPP_LOCK_ARGS_LEN = 36;
/**
 * BTC time lock args: table { Script(32+1+Bytes(20)), Uint32, Byte32 } with a
 * 20-byte-args target lock = 4 + 3×4 + 73 + 4 + 32.
 */
const BTC_TIME_LOCK_ARGS_LEN = 125;

/**
 * Lower bound for an RGB++ output (§5.5): the larger of its RGB++-lock form and its
 * BTC-time-lock form, so the cell can later Leap without topping up, floored by the
 * configured convention (rgbpp-sdk: ~254 CKB for xUDT).
 */
export function rgbppCellMinCapacity(type: ccc.ScriptLike | null | undefined, dataLen: number, floor: bigint): bigint {
  const a = occupiedCapacity(RGBPP_LOCK_ARGS_LEN, type, dataLen);
  const b = occupiedCapacity(BTC_TIME_LOCK_ARGS_LEN, type, dataLen);
  const m = a > b ? a : b;
  return m > floor ? m : floor;
}

export function cellOccupied(output: ccc.CellOutputLike, data: ccc.HexLike): bigint {
  const o = ccc.CellOutput.from(output);
  return occupiedCapacity(ccc.bytesFrom(o.lock.args).length, o.type ?? null, ccc.bytesFrom(data).length);
}
