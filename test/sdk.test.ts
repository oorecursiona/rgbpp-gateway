import { ccc } from "@ckb-ccc/shell";
import { describe, expect, it } from "vitest";
import { bitcoin, ecc } from "../src/btc/bitcoin.js";
import { loadConfig } from "../src/config.js";
import { commitmentOfTx } from "../src/protocol/commitment.js";
import { decodeBtcTimeLockArgs, decodeRgbppLockArgs, lockTxid, PLACEHOLDER_TXID, rgbppLockScript, withLockTxid } from "../src/protocol/locks.js";
import { BtcWallet } from "../src/sdk/btc-wallet.js";
import {
  btcTimeUnlockTx,
  decodeTokenInfo,
  encodeTokenInfo,
  launchVirtualTx,
  leapToBtcTx,
  leapToCkbVirtualTx,
  rgbppXudtCapacity,
  tokenInfoCapacity,
  udtAmount,
  uniqueTypeArgs,
  UNLOCKABLE_LOCK,
  xudtType,
} from "../src/sdk/layouts.js";
import { bytesToHex, u128le } from "../src/util/bytes.js";
import { CKB, ECPair, FakeBtc, FakeCkb, FakeIndexer, FakeSpv, testConfig } from "./helpers/world.js";

const cfg = loadConfig("config/testnet4.toml", {});
const d = cfg.protocol;
const SECRET = `0x${"42".repeat(32)}`;
const secpLock = ccc.Script.from({ codeHash: `0x${"9b".repeat(32)}`, hashType: "type", args: `0x${"aa".repeat(20)}` });

let n = 0;
function cell(output: ccc.CellOutputLike, data: ccc.HexLike = "0x"): ccc.Cell {
  return ccc.Cell.from({ outPoint: { txHash: `0x${(++n).toString(16).padStart(64, "0")}`, index: 0 }, cellOutput: output, outputData: data });
}

describe("sdk layouts", () => {
  // Vectors from a launch made by rgbpp-sdk on CKB testnet:
  // 0x8e3fdb9c1c77ffa2d237af9d274f822a3b71ced10f4df98cdf804933eb46ec25, output 1.
  it("matches an on-chain token info cell: data, unique args and capacity", () => {
    const info = { decimals: 8, name: "Just xUDT", symbol: "jxUDT" };
    expect(encodeTokenInfo(info)).toBe("0x08094a7573742078554454056a78554454");
    expect(decodeTokenInfo("0x08094a7573742078554454056a78554454")).toEqual(info);
    const input = { previousOutput: { txHash: "0x41c3baf3e3741b26f2c07dca413f9146c2ad2ffe42479d2e367865ab9c5fd417", index: 0 }, since: 0 };
    expect(uniqueTypeArgs(input, 1)).toBe("0xffc9a1005e647e3724cc96f6834d38ade474fcb3");
    expect(tokenInfoCapacity(d, "testnet4", info)).toBe(216n * CKB);
  });

  it("launch: supply on vout 1, token info under the unlockable lock, capacity-neutral", () => {
    const seal = { txid: "ab".repeat(32), vout: 3 };
    const info = { decimals: 6, name: "Test", symbol: "TST" };
    const launch = cell({ capacity: 1000n * CKB + tokenInfoCapacity(d, "testnet4", info), lock: rgbppLockScript(d, seal) });
    const { tx, xudtType: type } = launchVirtualTx({ deployment: d, network: "testnet4", launchCell: launch, amount: 21_000_000n, info });

    expect(type.args).toBe(launch.cellOutput.lock.hash()); // owner mode: the launch cell is the mint authority
    expect(tx.inputs).toHaveLength(1);
    expect(tx.outputs).toHaveLength(2);
    expect(decodeRgbppLockArgs(tx.outputs[0]!.lock.args)).toEqual({ txid: PLACEHOLDER_TXID, vout: 1 });
    expect(udtAmount(tx.outputsData[0]!)).toBe(21_000_000n);
    const t = decodeBtcTimeLockArgs(tx.outputs[1]!.lock.args);
    expect(t.targetLock.eq(UNLOCKABLE_LOCK)).toBe(true);
    expect(t.after).toBe(6);
    expect(tx.outputs[1]!.type!.args).toBe(uniqueTypeArgs(tx.inputs[0]!, 1));
    expect(tx.outputs[0]!.capacity + tx.outputs[1]!.capacity).toBe(launch.cellOutput.capacity);

    // Finalisation rewrites the txid in both protocol locks; the commitment does not move.
    const before = commitmentOfTx(d, tx, 1, 2);
    const fin = tx.clone();
    fin.outputs = fin.outputs.map((o) => ccc.CellOutput.from({ ...o, lock: withLockTxid(d, o.lock, "cd".repeat(32)) }));
    expect(fin.outputs.map((o) => lockTxid(d, o.lock))).toEqual(["cd".repeat(32), "cd".repeat(32)]);
    expect(commitmentOfTx(d, fin, 1, 2)).toBe(before);
  });

  it("launch refuses a launch cell too small for the xUDT cell", () => {
    const info = { decimals: 8, name: "X", symbol: "X" };
    const small = cell({ capacity: 100n * CKB + tokenInfoCapacity(d, "testnet4", info), lock: rgbppLockScript(d, { txid: "ab".repeat(32), vout: 0 }) });
    expect(() => launchVirtualTx({ deployment: d, network: "testnet4", launchCell: small, amount: 1n, info })).toThrow(/too small/);
  });

  const type = xudtType(d, `0x${"11".repeat(32)}`);
  const rgbppCell = (amount: bigint, capacity: bigint) =>
    cell({ capacity, lock: rgbppLockScript(d, { txid: "ef".repeat(32), vout: 1 }), type }, ccc.hexFrom(u128le(amount)));

  it("leap to CKB: BTC time cell first, change on vout 1, capacity-neutral", () => {
    const cells = [rgbppCell(600n, 600n * CKB)];
    const { tx, hasChange } = leapToCkbVirtualTx({ deployment: d, cells, amount: 250n, targetLock: secpLock });
    expect(hasChange).toBe(true);
    const t = decodeBtcTimeLockArgs(tx.outputs[0]!.lock.args);
    expect(t.targetLock.eq(secpLock)).toBe(true);
    expect(t.after).toBe(6);
    expect(udtAmount(tx.outputsData[0]!)).toBe(250n);
    expect(decodeRgbppLockArgs(tx.outputs[1]!.lock.args).vout).toBe(1);
    expect(udtAmount(tx.outputsData[1]!)).toBe(350n);
    expect(tx.outputs.reduce((s, o) => s + o.capacity, 0n)).toBe(600n * CKB);
  });

  it("leap to CKB of the whole balance has no change and keeps all capacity", () => {
    const { tx, hasChange } = leapToCkbVirtualTx({ deployment: d, cells: [rgbppCell(5n, 300n * CKB)], amount: 5n, targetLock: secpLock });
    expect(hasChange).toBe(false);
    expect(tx.outputs).toHaveLength(1);
    expect(tx.outputs[0]!.capacity).toBe(300n * CKB);
  });

  it("leap to CKB refuses to strand change without capacity for its cell", () => {
    expect(() => leapToCkbVirtualTx({ deployment: d, cells: [rgbppCell(10n, 300n * CKB)], amount: 5n, targetLock: secpLock })).toThrow(/change cell/);
  });

  it("unlock moves each BTC time cell to its target, unchanged otherwise", () => {
    const { tx: leap } = leapToCkbVirtualTx({ deployment: d, cells: [rgbppCell(5n, 300n * CKB)], amount: 5n, targetLock: secpLock });
    const timeCell = cell(leap.outputs[0]!, leap.outputsData[0]!);
    const tx = btcTimeUnlockTx([timeCell], (c) => decodeBtcTimeLockArgs(c.cellOutput.lock.args).targetLock);
    expect(tx.outputs[0]!.lock.eq(secpLock)).toBe(true);
    expect(tx.outputs[0]!.capacity).toBe(timeCell.cellOutput.capacity);
    expect(tx.outputs[0]!.type!.eq(type)).toBe(true);
    expect(tx.outputsData[0]).toBe(timeCell.outputData);
  });

  it("leap to BTC binds to the real seal and returns change to the CKB lock", () => {
    const cells = [cell({ capacity: 200n * CKB, lock: secpLock, type }, ccc.hexFrom(u128le(100n)))];
    const seal = { txid: "12".repeat(32), vout: 0 };
    const tx = leapToBtcTx({ deployment: d, cells, amount: 40n, seal, changeLock: secpLock });
    expect(decodeRgbppLockArgs(tx.outputs[0]!.lock.args)).toEqual(seal);
    expect(tx.outputs[0]!.capacity).toBe(rgbppXudtCapacity(type));
    expect(udtAmount(tx.outputsData[0]!)).toBe(40n);
    expect(tx.outputs[1]!.lock.eq(secpLock)).toBe(true);
    expect(udtAmount(tx.outputsData[1]!)).toBe(60n);
    expect(() => leapToBtcTx({ deployment: d, cells, amount: 101n, seal, changeLock: secpLock })).toThrow(/amount/);
  });
});

describe("sdk BTC wallet", () => {
  it("accepts the same key as hex or WIF", () => {
    const w = BtcWallet.fromKey(SECRET, "testnet4");
    const wif = ECPair.fromPrivateKey(Buffer.from("42".repeat(32), "hex"), { network: bitcoin.networks.testnet }).toWIF();
    expect(BtcWallet.fromKey(wif, "testnet4").address).toBe(w.address);
    expect(w.address.startsWith("tb1q")).toBe(true);
    expect(() => BtcWallet.fromKey(wif, "mainnet")).toThrow(/not for mainnet/);
  });

  it("builds [seal…, fee…] → [outputs…, change] with valid signatures", () => {
    const w = BtcWallet.fromKey(SECRET, "testnet4");
    const seal = { txid: "aa".repeat(32), vout: 1, value: 546n, confirmed: true };
    const fund = { txid: "bb".repeat(32), vout: 0, value: 100_000n, confirmed: true };
    const op = { script: Uint8Array.from([0x6a, 0x20, ...new Uint8Array(32)]), value: 0n };
    const { tx, fee } = w.buildTx({ seals: [seal], outputs: [op, { script: w.script, value: 546n }], funding: [fund], feeRate: 2 });

    expect(tx.ins.map((i) => bytesToHex(Uint8Array.from(i.hash).reverse()))).toEqual(["aa".repeat(32), "bb".repeat(32)]);
    expect(tx.outs).toHaveLength(3);
    expect(tx.outs[2]!.value).toBe(100_546n - 546n - fee);
    expect(Number(fee)).toBeGreaterThanOrEqual(tx.virtualSize() * 2 - 2);

    const values = [546n, 100_000n];
    tx.ins.forEach((input, i) => {
      const [sig, pub] = input.witness;
      const pkh = bitcoin.payments.p2pkh({ pubkey: pub! }).output!;
      const hash = tx.hashForWitnessV0(i, pkh, values[i]!, bitcoin.Transaction.SIGHASH_ALL);
      const { signature } = bitcoin.script.signature.decode(sig!);
      expect(ecc.verify(hash, pub!, signature)).toBe(true);
    });
  });

  it("reports the shortfall when funding runs out", () => {
    const w = BtcWallet.fromKey(SECRET, "testnet4");
    expect(() => w.buildTx({ seals: [], outputs: [{ script: w.script, value: 546n }], funding: [], feeRate: 2 })).toThrow(/not enough free BTC/);
  });

  it("never offers dust or RGB++-bound UTXOs as fee inputs", async () => {
    const config = testConfig();
    const btc = new FakeBtc();
    const ckb = new FakeCkb();
    const indexer = new FakeIndexer(ckb, btc, config);
    const w = BtcWallet.fromKey(SECRET, "testnet");
    const txid = btc.fund([
      { script: w.script, value: 50_000 },
      { script: w.script, value: 546 },
      { script: w.script, value: 40_000 },
    ]);
    ckb.addCell({ capacity: 300n * CKB, lock: rgbppLockScript(config.protocol, { txid, vout: 2 }) }, "0x");
    const free = await w.freeUtxos(btc, indexer, { minSats: config.btc.feeUtxoMinSats });
    expect(free.map((u) => u.vout)).toEqual([0]);
    expect(await w.freeUtxos(btc, indexer, { minSats: config.btc.feeUtxoMinSats, exclude: [`${txid}:0`] })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// End to end over the fakes: the CKB side through a ccc client backed by FakeCkb.
// ---------------------------------------------------------------------------

/** ccc client over FakeCkb; every sent tx commits at once. */
class FakeCccClient extends ccc.ClientPublicTestnet {
  sentTxs: ccc.Transaction[] = [];
  constructor(private readonly chain: FakeCkb) {
    super();
    // A property, not a method, on the JSON-RPC client.
    (this as { getTransactionNoCache: unknown }).getTransactionNoCache = async (hash: ccc.HexLike) => {
      const t = this.chain.txs.get(ccc.hexFrom(hash));
      return t ? ccc.ClientTransactionResponse.from({ transaction: t.tx, status: t.status }) : undefined;
    };
  }
  private cellOf(o: ccc.OutPointLike): ccc.Cell | undefined {
    const c = this.chain.cells.get(FakeCkb.key(o));
    if (c) return ccc.Cell.from({ outPoint: c.outPoint, cellOutput: c.output, outputData: c.data });
    const p = ccc.OutPoint.from(o);
    const t = this.chain.txs.get(p.txHash);
    const out = t?.tx.outputs[Number(p.index)];
    return out ? ccc.Cell.from({ outPoint: p, cellOutput: out, outputData: t!.tx.outputsData[Number(p.index)] ?? "0x" }) : undefined;
  }
  override async getCell(o: ccc.OutPointLike) {
    return this.cellOf(o);
  }
  override async getCellLive(o: ccc.OutPointLike) {
    return this.chain.getCellLive(o);
  }
  override async getCellLiveNoCache(o: ccc.OutPointLike) {
    return this.chain.getCellLive(o);
  }
  override async *findCells(key: ccc.ClientIndexerSearchKeyLike): AsyncGenerator<ccc.Cell> {
    const k = ccc.ClientIndexerSearchKey.from(key);
    for (const c of [...this.chain.cells.values()]) {
      if (!c.output.lock.eq(k.script)) continue;
      const f = k.filter;
      if (f?.script && !(c.output.type && c.output.type.eq(f.script))) continue;
      const typeLen = c.output.type ? c.output.type.occupiedSize : 0;
      if (f?.scriptLenRange && !(typeLen >= Number(f.scriptLenRange[0]) && typeLen < Number(f.scriptLenRange[1]))) continue;
      const dataLen = ccc.bytesFrom(c.data).length;
      if (f?.outputDataLenRange && !(dataLen >= Number(f.outputDataLenRange[0]) && dataLen < Number(f.outputDataLenRange[1]))) continue;
      yield ccc.Cell.from({ outPoint: c.outPoint, cellOutput: c.output, outputData: c.data });
    }
  }
  override async getTransaction(hash: ccc.HexLike) {
    return this.getTransactionNoCache(hash);
  }
  override async sendTransaction(tx: ccc.TransactionLike) {
    const t = ccc.Transaction.from(tx);
    this.sentTxs.push(t);
    const h = await this.chain.sendTransaction(t);
    this.chain.commitPending();
    return h;
  }
  override async getFeeRate() {
    return 1000n;
  }
}

/** What the CKB scripts would check that the fakes can: capacity and xUDT amounts. */
function checkCkbTx(tx: ccc.Transaction, inputs: ccc.Cell[]) {
  const capIn = inputs.reduce((s, c) => s + c.cellOutput.capacity, 0n);
  const capOut = tx.outputs.reduce((s, o) => s + o.capacity, 0n);
  expect(capIn - capOut).toBeGreaterThan(0n); // a fee is paid
  expect(capIn - capOut).toBeLessThan(CKB); // and it is small
  tx.outputs.forEach((o, i) => expect(o.capacity).toBeGreaterThanOrEqual(BigInt(o.occupiedSize + ccc.bytesFrom(tx.outputsData[i] ?? "0x").length) * CKB));
  const sums = new Map<string, bigint>();
  for (const c of inputs) if (c.cellOutput.type && ccc.bytesFrom(c.outputData).length >= 16) sums.set(c.cellOutput.type.hash(), (sums.get(c.cellOutput.type.hash()) ?? 0n) + udtAmount(c.outputData));
  const outs = new Map<string, bigint>();
  tx.outputs.forEach((o, i) => {
    if (o.type && ccc.bytesFrom(tx.outputsData[i]!).length >= 16 && o.type.codeHash === d.xudt[0]!.codeHash) outs.set(o.type.hash(), (outs.get(o.type.hash()) ?? 0n) + udtAmount(tx.outputsData[i]!));
  });
  for (const [k, v] of sums) expect(outs.get(k) ?? 0n).toBe(v);
}

describe("sdk operations end to end (fakes)", () => {
  async function setupSdk() {
    const config = testConfig();
    const btc = new FakeBtc();
    const chain = new FakeCkb();
    const indexer = new FakeIndexer(chain, btc, config);
    const spv = new FakeSpv();
    const client = new FakeCccClient(chain);
    const ckbSigner = new ccc.SignerCkbPrivateKey(client, `0x${"07".repeat(32)}`);
    const ckbLock = (await ckbSigner.getRecommendedAddressObj()).script;
    for (let i = 0; i < 3; i++) chain.addCell({ capacity: 5000n * CKB, lock: ckbLock }, "0x");
    const btcWallet = BtcWallet.fromKey(SECRET, "testnet");
    btc.fund([{ script: btcWallet.script, value: 1_000_000 }]);
    const logs: string[] = [];
    const { RgbppSdk } = await import("../src/sdk/rgbpp.js");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const sdk = new RgbppSdk({
      config, client, btc, spv, indexer, btcWallet, ckbSigner,
      stateDir: mkdtempSync(`${tmpdir()}/rgbpp-sdk-test-`),
      log: (m) => logs.push(m),
      pollMs: 1,
    });
    const miner = setInterval(() => btc.mine(), 2);
    return { config, btc, chain, indexer, spv, client, ckbSigner, ckbLock, btcWallet, sdk, logs, stop: () => clearInterval(miner) };
  }

  const inputsOf = (w: Awaited<ReturnType<typeof setupSdk>>, tx: ccc.Transaction) =>
    tx.inputs.map((i) => {
      const p = i.previousOutput;
      const t = w.chain.txs.get(p.txHash);
      if (t) return ccc.Cell.from({ outPoint: p, cellOutput: t.tx.outputs[Number(p.index)]!, outputData: t.tx.outputsData[Number(p.index)]! });
      throw new Error(`unknown input ${p.txHash}`);
    });

  it("reads the tx's block position again on every proof attempt (BTC reorg)", async () => {
    const w = await setupSdk();
    try {
      // Confirmed first in a block where the tx sits at 22; a reorg moves it to 44.
      w.btc.getTxStatus = async () => ({ confirmed: true, block_height: 100, block_hash: "00".repeat(32) });
      w.btc.tip = async () => ({ height: 101, hash: "11".repeat(32) });
      const positions = [22, 44];
      w.btc.getTxIndexInBlock = async () => (positions.length > 1 ? positions.shift()! : positions[0]!);
      const ready = await new FakeSpv().getTxProof();
      const asked: number[] = [];
      Object.assign(w.spv, {
        getTxProof: async (_txid: string, index: number) => {
          asked.push(index);
          return index === 44 ? ready : { kind: "rejected", code: -32602, message: `not the transaction at index ${index}` };
        },
      });
      const proof = await w.sdk.waitProof("ab".repeat(32), 1);
      expect(asked).toEqual([22, 44]);
      expect(proof).toEqual((ready as { proof: unknown }).proof);
    } finally {
      w.stop();
    }
  });

  it("launches, leaps to CKB, unlocks and leaps back", async () => {
    const w = await setupSdk();
    try {
      const dd = w.config.protocol;
      // Seed cells come from addCell, not a tx: remember them for the checker.
      const seeded = new Map([...w.chain.cells.values()].map((c) => [FakeCkb.key(c.outPoint), ccc.Cell.from({ outPoint: c.outPoint, cellOutput: c.output, outputData: c.data })]));
      const resolve = (tx: ccc.Transaction) =>
        tx.inputs.map((i) => seeded.get(FakeCkb.key(i.previousOutput)) ?? inputsOf(w, ccc.Transaction.from({ inputs: [i] }))[0]!);

      // ---- launch --------------------------------------------------------------
      const info = { decimals: 8, name: "Fake Coin", symbol: "FAKE" };
      const { op, typeScript } = await w.sdk.launch({ info, amount: 1_000_000n, xudtCapacityCkb: 1000n });
      expect(w.client.sentTxs).toHaveLength(2); // launch cell, then the launch itself
      const [prep, launch] = w.client.sentTxs;
      checkCkbTx(prep!, resolve(prep!));
      checkCkbTx(launch!, resolve(launch!));

      const btcTx = bitcoin.Transaction.fromHex(op.btcTxHex);
      expect(btcTx.outs[0]!.script[0]).toBe(0x6a);
      expect(bytesToHex(btcTx.outs[1]!.script)).toBe(bytesToHex(w.btcWallet.script));
      // The seal (the launch cell's outpoint) is spent by the launch BTC tx.
      const seal = decodeRgbppLockArgs(resolve(launch!)[0]!.cellOutput.lock.args);
      expect(btcTx.ins.some((i) => bytesToHex(Uint8Array.from(i.hash).reverse()) === seal.txid && i.index === seal.vout)).toBe(true);
      // Committed prefix = the virtual tx; the fee cell and change come after it.
      expect(commitmentOfTx(dd, launch!, 1, 2)).toBe(bytesToHex(btcTx.outs[0]!.script.subarray(2)));
      expect(launch!.inputs.length).toBeGreaterThan(1);
      expect(lockTxid(dd, launch!.outputs[0]!.lock)).toBe(op.btcTxid);
      expect(lockTxid(dd, launch!.outputs[1]!.lock)).toBe(op.btcTxid);
      const wa = ccc.WitnessArgs.fromBytes(launch!.witnesses[0]!);
      const { decodeRgbppUnlock } = await import("../src/protocol/unlock.js");
      const u = decodeRgbppUnlock(wa.lock!);
      expect([u.inputLen, u.outputLen]).toEqual([1, 2]);
      const deps = launch!.cellDeps.map((c) => c.outPoint.txHash);
      expect(deps).toContain(dd.rgbppLock.cellDep.outPoint.txHash);
      expect(deps).toContain(`0x${"5a".repeat(32)}`); // SPV client
      expect(deps).toContain("0xff91b063c78ed06f10a1ed436122bd7d671f9a72ef5f5fa28d05252c17cf4cef"); // unique type
      expect(typeScript.args).toBe(resolve(launch!)[0]!.cellOutput.lock.hash());

      // ---- leap BTC → CKB ------------------------------------------------------
      const leap = await w.sdk.leapToCkb({ typeHash: typeScript.hash(), amount: 300_000n });
      const leapTx = w.client.sentTxs.at(-1)!;
      checkCkbTx(leapTx, resolve(leapTx));
      expect(decodeBtcTimeLockArgs(leapTx.outputs[0]!.lock.args).targetLock.eq(w.ckbLock)).toBe(true);
      expect(udtAmount(leapTx.outputsData[1]!)).toBe(700_000n);

      // ---- unlock ----------------------------------------------------------------
      await w.sdk.unlock({ btcTxid: leap.btcTxid });
      const unlockTx = w.client.sentTxs.at(-1)!;
      checkCkbTx(unlockTx, resolve(unlockTx));
      expect(unlockTx.outputs[0]!.lock.eq(w.ckbLock)).toBe(true);
      expect(udtAmount(unlockTx.outputsData[0]!)).toBe(300_000n);
      expect(unlockTx.cellDeps.map((c) => c.outPoint.txHash)).toContain(dd.btcTimeLock.cellDep.outPoint.txHash);
      expect(w.sdk.load(leap.btcTxid)?.unlockCkbTxHash).toBe(unlockTx.hash());
      await expect(w.sdk.unlock({ btcTxid: leap.btcTxid })).rejects.toThrow(/no live BTC time cells/);

      // ---- leap CKB → BTC ------------------------------------------------------
      const back = await w.sdk.leapToBtc({ typeHash: typeScript.hash(), amount: 100_000n });
      const backTx = w.client.sentTxs.at(-1)!;
      checkCkbTx(backTx, resolve(backTx));
      expect(decodeRgbppLockArgs(backTx.outputs[0]!.lock.args)).toEqual({ txid: back.seal.txid, vout: back.seal.vout });

      // The indexer now sees 700k (launch change) + 100k (leapt back) on the BTC address.
      const assets = await w.indexer.assetsByBtcAddress(w.btcWallet.address);
      const total = assets.cells.filter((c) => c.type_hash === typeScript.hash() && c.status === "live").reduce((s, c) => s + BigInt(c.amount!), 0n);
      expect(total).toBe(800_000n);
    } finally {
      w.stop();
    }
  });

  it("resumes after an interruption without sending twice", async () => {
    const w = await setupSdk();
    try {
      w.spv.ready = false; // the SPV service lags: launch blocks waiting for the proof
      const info = { decimals: 0, name: "R", symbol: "R" };
      const running = w.sdk.launch({ info, amount: 5n });
      await new Promise((r) => setTimeout(r, 50));
      const [op] = w.sdk.list();
      expect(op?.kind).toBe("launch");
      expect(op?.ckbTxHash).toBeUndefined();
      w.spv.ready = true;
      await running;
      const sent = w.client.sentTxs.length;
      // A second `resume` finds the CKB side committed and sends nothing.
      await w.sdk.complete(w.sdk.load(op!.btcTxid)!);
      expect(w.client.sentTxs.length).toBe(sent);
      expect(w.logs.some((l) => /SPV service pending/.test(l))).toBe(true);
    } finally {
      w.stop();
    }
  });
});
