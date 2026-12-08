import { ccc } from "@ckb-ccc/shell";
import { ckbChainOf, type Network } from "../config.js";
import { occupiedCapacity, rgbppCellMinCapacity } from "../builder/capacity.js";
import type { ProtocolDeployment, ScriptDeployment } from "../protocol/deployment.js";
import { btcTimeLockScript, PLACEHOLDER_TXID, rgbppLockScript, type BtcOutPoint } from "../protocol/locks.js";
import { readU128le, u128le } from "../util/bytes.js";

/**
 * On-chain layouts of the RGB++ operations, as plain functions over ccc types. They
 * produce the *virtual* CKB transaction: committed inputs and outputs only, protocol
 * locks carrying the zero txid. Fees, deps and witnesses are added at finalisation.
 *
 * The layouts are the ones RGB++ wallets and rgbpp-sdk produce, so the indexer and
 * explorers read the results the usual way.
 */

/** Unique type (a CKB chain script): one live cell per args, used for token info. */
export const UNIQUE_TYPE: Record<"mainnet" | "testnet", ScriptDeployment> = {
  testnet: {
    codeHash: "0x8e341bcfec6393dcd41e635733ff2dca00a6af546949f70c57a706c0f344df8b",
    hashType: "type",
    cellDep: ccc.CellDep.from({ outPoint: { txHash: "0xff91b063c78ed06f10a1ed436122bd7d671f9a72ef5f5fa28d05252c17cf4cef", index: 0 }, depType: "code" }),
  },
  mainnet: {
    codeHash: "0x2c8c11c985da60b0a330c61a85507416d6382c130ba67f0c47ab071e00aec628",
    hashType: "data1",
    cellDep: ccc.CellDep.from({ outPoint: { txHash: "0x67524c01c0cb5492e499c7c7e406f2f9d823e162d6b0cf432eacde0c9808c2ad", index: 0 }, depType: "code" }),
  },
};

export function uniqueTypeFor(network: Network): ScriptDeployment {
  return UNIQUE_TYPE[ckbChainOf(network)];
}

/** A lock nobody can satisfy: the token info cell under it is frozen once unlocked. */
export const UNLOCKABLE_LOCK = ccc.Script.from({ codeHash: `0x${"00".repeat(32)}`, hashType: "data", args: "0x" });

export interface TokenInfo {
  decimals: number;
  name: string;
  symbol: string;
}

/** u8 decimals ‖ u8 len ‖ name ‖ u8 len ‖ symbol (UTF-8). */
export function encodeTokenInfo(t: TokenInfo): ccc.Hex {
  const name = new TextEncoder().encode(t.name);
  const symbol = new TextEncoder().encode(t.symbol);
  if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 255) throw new Error("decimals must be 0..255");
  if (name.length === 0 || name.length > 255 || symbol.length === 0 || symbol.length > 255) throw new Error("name and symbol must be 1..255 bytes");
  return ccc.hexFrom(new Uint8Array([t.decimals, name.length, ...name, symbol.length, ...symbol]));
}

export function decodeTokenInfo(data: ccc.HexLike): TokenInfo {
  const b = ccc.bytesFrom(data);
  const nameLen = b[1]!;
  const symLen = b[2 + nameLen]!;
  const dec = new TextDecoder();
  return { decimals: b[0]!, name: dec.decode(b.subarray(2, 2 + nameLen)), symbol: dec.decode(b.subarray(3 + nameLen, 3 + nameLen + symLen)) };
}

/** Type ID-style args, cut to 20 bytes: blake2b(first input ‖ u64le(output index)). */
export function uniqueTypeArgs(firstInput: ccc.CellInputLike, outputIndex: number): ccc.Hex {
  return ccc.hexFrom(ccc.bytesFrom(ccc.hashTypeId(firstInput, outputIndex)).subarray(0, 20));
}

export function xudtType(deployment: ProtocolDeployment, args: ccc.HexLike): ccc.Script {
  const x = deployment.xudt[0];
  if (!x) throw new Error("no xUDT deployment configured");
  return ccc.Script.from({ codeHash: x.codeHash, hashType: x.hashType, args });
}

export function udtAmount(data: ccc.HexLike): bigint {
  return readU128le(ccc.bytesFrom(data).subarray(0, 16));
}

/** xUDT cell under an RGB++ lock, sized so it can later leap without a top-up. */
export function rgbppXudtCapacity(type: ccc.ScriptLike, floorCkb = 254n): bigint {
  return rgbppCellMinCapacity(type, 16, floorCkb * 100_000_000n);
}

// ---------------------------------------------------------------------------
// Launch: issue a new xUDT on an RGB++ seal
// ---------------------------------------------------------------------------

/**
 * Capacity of the token info cell: BTC time lock args with the unlockable lock as
 * target (4 + 3×4 + 33 + 4 + 32 = 85), unique type with 20-byte args, info data.
 */
export function tokenInfoCapacity(deployment: ProtocolDeployment, network: Network, info: TokenInfo): bigint {
  const lock = btcTimeLockScript(deployment, { targetLock: UNLOCKABLE_LOCK, after: deployment.btcTimeLock.defaultAfter, btcTxid: PLACEHOLDER_TXID });
  const u = uniqueTypeFor(network);
  const type = ccc.Script.from({ codeHash: u.codeHash, hashType: u.hashType, args: `0x${"00".repeat(20)}` });
  return occupiedCapacity(ccc.bytesFrom(lock.args).length, type, ccc.bytesFrom(encodeTokenInfo(info)).length);
}

/** The cell the launch spends: empty, RGB++-locked to the seal, carrying all capacity. */
export function launchCellLock(deployment: ProtocolDeployment, seal: BtcOutPoint): ccc.Script {
  return rgbppLockScript(deployment, seal);
}

/**
 * Inputs: the launch cell. Outputs:
 *   0  the whole supply, RGB++-locked to vout 1; xUDT args = hash of the launch lock,
 *      so the launch cell's presence is the minting authority (owner mode)
 *   1  token info, BTC-time-locked to the unlockable lock, unique type
 * Capacity-neutral: output 0 gets whatever the token info cell does not need.
 */
export function launchVirtualTx(o: {
  deployment: ProtocolDeployment;
  network: Network;
  launchCell: ccc.Cell;
  amount: bigint;
  info: TokenInfo;
}): { tx: ccc.Transaction; xudtType: ccc.Script } {
  const { deployment: d } = o;
  if (o.amount <= 0n) throw new Error("amount must be positive");
  const ownerLockHash = o.launchCell.cellOutput.lock.hash();
  const type = xudtType(d, ownerLockHash);
  const infoCap = tokenInfoCapacity(d, o.network, o.info);
  const xudtCap = o.launchCell.cellOutput.capacity - infoCap;
  const need = rgbppXudtCapacity(type);
  if (xudtCap < need) throw new Error(`launch cell too small: xUDT cell would get ${xudtCap} shannons, needs ${need}`);

  const input = ccc.CellInput.from({ previousOutput: o.launchCell.outPoint, since: 0 });
  const u = uniqueTypeFor(o.network);
  const tx = ccc.Transaction.from({
    version: 0,
    inputs: [input],
    outputs: [
      { capacity: xudtCap, lock: rgbppLockScript(d, { txid: PLACEHOLDER_TXID, vout: 1 }), type },
      {
        capacity: infoCap,
        lock: btcTimeLockScript(d, { targetLock: UNLOCKABLE_LOCK, after: d.btcTimeLock.defaultAfter, btcTxid: PLACEHOLDER_TXID }),
        type: { codeHash: u.codeHash, hashType: u.hashType, args: uniqueTypeArgs(input, 1) },
      },
    ],
    outputsData: [ccc.hexFrom(u128le(o.amount)), encodeTokenInfo(o.info)],
  });
  return { tx, xudtType: type };
}

// ---------------------------------------------------------------------------
// Leap BTC → CKB
// ---------------------------------------------------------------------------

/**
 * Inputs: RGB++ xUDT cells of one type. Outputs:
 *   0  `amount` under a BTC time lock that releases to `targetLock` after `after` blocks
 *   1  the change, RGB++-locked to vout 1, when there is any
 * Capacity-neutral: output 0 gets the minimum, the change cell the rest.
 */
export function leapToCkbVirtualTx(o: {
  deployment: ProtocolDeployment;
  cells: ccc.Cell[];
  amount: bigint;
  targetLock: ccc.ScriptLike;
}): { tx: ccc.Transaction; hasChange: boolean } {
  const { deployment: d, cells } = o;
  const type = cells[0]?.cellOutput.type;
  if (!type) throw new Error("no xUDT cells given");
  const sum = cells.reduce((s, c) => s + udtAmount(c.outputData), 0n);
  if (o.amount <= 0n || o.amount > sum) throw new Error(`amount must be in 1..${sum}`);
  const capIn = cells.reduce((s, c) => s + c.cellOutput.capacity, 0n);
  const change = sum - o.amount;
  const minCap = rgbppXudtCapacity(type);
  const leapCap = change > 0n ? minCap : capIn;
  if (change > 0n && capIn - leapCap < minCap) {
    throw new Error(`not enough capacity for a change cell: have ${capIn}, need ${2n * minCap}; leap the whole balance or merge cells`);
  }
  const outputs: ccc.CellOutputLike[] = [
    { capacity: leapCap, lock: btcTimeLockScript(d, { targetLock: ccc.Script.from(o.targetLock), after: d.btcTimeLock.defaultAfter, btcTxid: PLACEHOLDER_TXID }), type },
  ];
  const data: ccc.Hex[] = [ccc.hexFrom(u128le(o.amount))];
  if (change > 0n) {
    outputs.push({ capacity: capIn - leapCap, lock: rgbppLockScript(d, { txid: PLACEHOLDER_TXID, vout: 1 }), type });
    data.push(ccc.hexFrom(u128le(change)));
  }
  const tx = ccc.Transaction.from({
    version: 0,
    inputs: cells.map((c) => ({ previousOutput: c.outPoint, since: 0 })),
    outputs,
    outputsData: data,
  });
  return { tx, hasChange: change > 0n };
}

/**
 * Spend matured BTC time cells: output i goes to the target lock in input i's args,
 * with the same capacity, type and data.
 */
export function btcTimeUnlockTx(cells: ccc.Cell[], targetLockOf: (c: ccc.Cell) => ccc.Script): ccc.Transaction {
  return ccc.Transaction.from({
    version: 0,
    inputs: cells.map((c) => ({ previousOutput: c.outPoint, since: 0, cellOutput: c.cellOutput, outputData: c.outputData })),
    outputs: cells.map((c) => ({ capacity: c.cellOutput.capacity, lock: targetLockOf(c), type: c.cellOutput.type })),
    outputsData: cells.map((c) => c.outputData),
  });
}

// ---------------------------------------------------------------------------
// Leap CKB → BTC
// ---------------------------------------------------------------------------

/**
 * Inputs: xUDT cells under an ordinary CKB lock. Outputs:
 *   0  `amount`, RGB++-locked to `seal` (a real outpoint: no BTC transaction needed)
 *   1  the change back to `changeLock`, when there is any
 * Not capacity-neutral: the caller tops up and pays the fee from the CKB wallet.
 */
export function leapToBtcTx(o: {
  deployment: ProtocolDeployment;
  cells: ccc.Cell[];
  amount: bigint;
  seal: BtcOutPoint;
  changeLock: ccc.ScriptLike;
}): ccc.Transaction {
  const type = o.cells[0]?.cellOutput.type;
  if (!type) throw new Error("no xUDT cells given");
  const sum = o.cells.reduce((s, c) => s + udtAmount(c.outputData), 0n);
  if (o.amount <= 0n || o.amount > sum) throw new Error(`amount must be in 1..${sum}`);
  const tx = ccc.Transaction.from({
    version: 0,
    inputs: o.cells.map((c) => ({ previousOutput: c.outPoint, since: 0, cellOutput: c.cellOutput, outputData: c.outputData })),
    outputs: [{ capacity: rgbppXudtCapacity(type), lock: rgbppLockScript(o.deployment, o.seal), type }],
    outputsData: [ccc.hexFrom(u128le(o.amount))],
  });
  if (sum > o.amount) {
    const lock = ccc.Script.from(o.changeLock);
    tx.addOutput({ lock, type, capacity: occupiedCapacity(ccc.bytesFrom(lock.args).length, type, 16) }, ccc.hexFrom(u128le(sum - o.amount)));
  }
  return tx;
}
