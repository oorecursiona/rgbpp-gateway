import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ccc } from "@ckb-ccc/shell";
import { parseTxHex, txWithoutWitness } from "../btc/bitcoin.js";
import { txFromJson, txToJson } from "../ckb/json.js";
import type { Config } from "../config.js";
import { commitmentOfTx, findCommitment, opReturnScript } from "../protocol/commitment.js";
import { findXudt, isBtcTimeLock } from "../protocol/deployment.js";
import { decodeBtcTimeLockArgs, formatBtcOutPoint, parseBtcOutPoint, protocolLockKind, rgbppLockScript, withLockTxid, type BtcOutPoint } from "../protocol/locks.js";
import { encodeBtcTimeUnlock, encodeRgbppUnlock } from "../protocol/unlock.js";
import type { BtcSource, IndexerClient, SpvProof, SpvProofProvider } from "../ports/index.js";
import { bytesToHex } from "../util/bytes.js";
import type { BtcOutput, BtcWallet, Utxo } from "./btc-wallet.js";
import {
  btcTimeUnlockTx,
  launchCellLock,
  launchVirtualTx,
  leapToBtcTx,
  leapToCkbVirtualTx,
  tokenInfoCapacity,
  udtAmount,
  uniqueTypeFor,
  UNLOCKABLE_LOCK,
  type TokenInfo,
} from "./layouts.js";

export interface SdkDeps {
  config: Config;
  client: ccc.Client;
  btc: BtcSource;
  spv: SpvProofProvider;
  indexer: IndexerClient;
  btcWallet: BtcWallet;
  ckbSigner: ccc.Signer;
  /** Where in-flight operations are recorded so they can be resumed. */
  stateDir: string;
  log: (msg: string) => void;
  /** Poll interval while waiting for Bitcoin or the SPV service. */
  pollMs?: number;
}

/** An RGB++ operation whose BTC side is (about to be) broadcast. */
export interface PendingOp {
  kind: "launch" | "leap_to_ckb";
  network: string;
  btcTxid: string;
  btcTxHex: string;
  virtualTx: unknown;
  /** Extra deps the CKB side needs beyond the RGB++ lock, SPV client and BTC time lock. */
  extraDeps: { txHash: string; index: number }[];
  ckbTxHash?: string;
  /** Set for leap_to_ckb once the CKB side is committed. */
  unlockCkbTxHash?: string;
  note?: string;
  createdAt: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CKB = 100_000_000n;

/**
 * A small RGB++ client over the gateway's own adapters and protocol code: no
 * rgbpp-sdk, no btc-assets-api. BTC is paid by `btcWallet`; every CKB fee, and any
 * capacity a new cell needs, by `ckbSigner`.
 */
export class RgbppSdk {
  constructor(private readonly d: SdkDeps) {
    mkdirSync(d.stateDir, { recursive: true });
  }

  private get dep() {
    return this.d.config.protocol;
  }

  private get pollMs() {
    return this.d.pollMs ?? 30_000;
  }

  async ckbLock(): Promise<ccc.Script> {
    return (await this.d.ckbSigner.getRecommendedAddressObj()).script;
  }

  // -------------------------------------------------------------------------
  // BTC helpers
  // -------------------------------------------------------------------------

  async feeRate(override?: number): Promise<number> {
    if (override !== undefined) return override;
    const r = await this.d.btc.feeRates();
    const rate = r.half_hour ?? r.hour ?? r.fastest ?? r.economy ?? 2;
    const capped = Math.min(Math.max(rate, 1), this.d.config.btc.maxFeeRate);
    return capped;
  }

  /** A UTXO of this wallet, checked to exist and to be unspent. */
  async ownUtxo(o: BtcOutPoint): Promise<Utxo> {
    const tx = await this.d.btc.getTx(o.txid);
    const out = tx?.vout[o.vout];
    if (!tx || !out) throw new Error(`${formatBtcOutPoint(o)} not found on Bitcoin`);
    if (out.scriptpubkey !== bytesToHex(this.d.btcWallet.script)) throw new Error(`${formatBtcOutPoint(o)} does not belong to ${this.d.btcWallet.address}`);
    const spent = await this.d.btc.outspend(o.txid, o.vout);
    if (spent.status !== "unspent") throw new Error(`${formatBtcOutPoint(o)} is ${spent.status === "spent" ? `spent by ${spent.txid}` : "of unknown spend status"}`);
    return { ...o, value: BigInt(out.value), confirmed: tx.status.confirmed };
  }

  /** A fresh dust-sized UTXO to bind RGB++ cells to: output 0 of a new BTC tx. */
  async makeSeal(feeRate?: number): Promise<Utxo> {
    const w = this.d.btcWallet;
    const value = BigInt(this.d.config.btc.rgbppDustSats);
    const funding = await w.freeUtxos(this.d.btc, this.d.indexer, { minSats: this.d.config.btc.feeUtxoMinSats });
    const { tx, fee } = w.buildTx({ seals: [], outputs: [{ script: w.script, value }], funding, feeRate: await this.feeRate(feeRate) });
    const txid = await this.d.btc.broadcast(tx.toHex());
    this.d.log(`seal created: ${txid}:0 (${value} sats, fee ${fee} sats)`);
    return { txid, vout: 0, value, confirmed: false };
  }

  async waitBtcConfirmations(txid: string, confirmations: number): Promise<void> {
    let last = -1;
    for (;;) {
      const s = await this.d.btc.getTxStatus(txid);
      let n = 0;
      if (s?.confirmed && s.block_height !== undefined) n = (await this.d.btc.tip()).height - s.block_height + 1;
      if (n >= confirmations) return;
      if (n !== last) this.d.log(s ? `BTC ${txid}: ${n}/${confirmations} confirmations` : `BTC ${txid}: not seen by the BTC source yet`);
      last = n;
      await sleep(this.pollMs);
    }
  }

  /**
   * Wait for the SPV service to prove `txid` with `confirmations`.
   *
   * The tx's block, and so its position in it, can change while we wait: testnet4
   * reorgs often. Confirmations and position are read again before every attempt,
   * never carried over from an earlier one.
   */
  async waitProof(txid: string, confirmations: number): Promise<SpvProof> {
    let rejections = 0;
    let lastMsg = "";
    for (;;) {
      await this.waitBtcConfirmations(txid, confirmations);
      const index = await this.d.btc.getTxIndexInBlock(txid);
      const r = await this.d.spv.getTxProof(txid, index, confirmations);
      if (r.kind === "ready") {
        this.d.log(`SPV proof ready (client cell ${r.proof.spvClientOutPoint.txHash}:${Number(r.proof.spvClientOutPoint.index)})`);
        return r.proof;
      }
      const msg = `SPV service ${r.kind} (tx index ${index}): ${r.code ?? ""} ${r.message}`;
      if (msg !== lastMsg) this.d.log(msg);
      lastMsg = msg;
      if (r.kind === "rejected" && ++rejections >= 10) throw new Error(`the SPV service keeps refusing the proof for ${txid}: ${r.code ?? ""} ${r.message}`);
      await sleep(this.pollMs);
    }
  }

  // -------------------------------------------------------------------------
  // CKB helpers
  // -------------------------------------------------------------------------

  private async sendCkb(tx: ccc.Transaction, what: string): Promise<ccc.Hex> {
    await tx.completeFeeBy(this.d.ckbSigner);
    const hash = await this.d.client.sendTransaction(await this.d.ckbSigner.signTransaction(tx));
    this.d.log(`${what}: CKB tx ${hash} sent, waiting for it to commit`);
    await this.waitCkb(hash);
    return hash;
  }

  private async waitCkb(hash: string): Promise<void> {
    for (;;) {
      const r = await this.d.client.getTransactionNoCache(hash);
      if (r?.status === "committed") return;
      if (r?.status === "rejected") throw new Error(`CKB tx ${hash} rejected: ${r.reason ?? ""}`);
      await sleep(3000);
    }
  }

  private async liveCell(o: ccc.OutPointLike): Promise<ccc.Cell> {
    const c = await this.d.client.getCellLive(o, true, false);
    if (!c) {
      const p = ccc.OutPoint.from(o);
      throw new Error(`CKB cell ${p.txHash}:${Number(p.index)} is not live`);
    }
    return c;
  }

  // -------------------------------------------------------------------------
  // RGB++ finalisation: BTC side, then the CKB side once the SPV proof exists
  // -------------------------------------------------------------------------

  /**
   * Commit to `vtx`, build and sign the BTC tx — [OP_RETURN, dust × `rgbppVouts`,
   * change] — record it, then broadcast. The record is written before the broadcast so
   * an interrupted run can always be resumed.
   */
  private async sendBtcSide(o: { kind: PendingOp["kind"]; vtx: ccc.Transaction; seals: Utxo[]; rgbppVouts: number; extraDeps: ccc.CellDep[]; feeRate?: number; note?: string }): Promise<PendingOp> {
    const w = this.d.btcWallet;
    const commitment = commitmentOfTx(this.dep, o.vtx, o.vtx.inputs.length, o.vtx.outputs.length);
    const dust = BigInt(this.d.config.btc.rgbppDustSats);
    const outputs: BtcOutput[] = [
      { script: opReturnScript(commitment), value: 0n },
      ...Array.from({ length: o.rgbppVouts }, () => ({ script: w.script, value: dust })),
    ];
    const funding = await w.freeUtxos(this.d.btc, this.d.indexer, { minSats: this.d.config.btc.feeUtxoMinSats, exclude: o.seals.map((s) => formatBtcOutPoint(s)) });
    const { tx, fee } = w.buildTx({ seals: o.seals, outputs, funding, feeRate: await this.feeRate(o.feeRate) });
    const op: PendingOp = {
      kind: o.kind,
      network: this.d.config.network,
      btcTxid: tx.getId(),
      btcTxHex: tx.toHex(),
      virtualTx: txToJson(o.vtx),
      extraDeps: o.extraDeps.map((d) => ({ txHash: d.outPoint.txHash, index: Number(d.outPoint.index) })),
      note: o.note,
      createdAt: new Date().toISOString(),
    };
    this.save(op);
    const txid = await this.d.btc.broadcast(op.btcTxHex);
    this.d.log(`BTC tx ${txid} broadcast (fee ${fee} sats, commitment ${commitment})`);
    return op;
  }

  /**
   * Finish an operation: wait for the proof, then build, pay and send the CKB tx.
   * Safe to call again on an interrupted run.
   */
  async complete(op: PendingOp): Promise<PendingOp> {
    if (op.ckbTxHash) {
      const r = await this.d.client.getTransactionNoCache(op.ckbTxHash);
      if (r?.status === "committed") {
        this.d.log(`CKB side already committed: ${op.ckbTxHash}`);
        return op;
      }
      if (r && r.status !== "rejected" && r.status !== "unknown") {
        await this.waitCkb(op.ckbTxHash);
        return op;
      }
    }
    if (!(await this.d.btc.getTx(op.btcTxid))) {
      await this.d.btc.broadcast(op.btcTxHex).catch((e: unknown) => this.d.log(`re-broadcast failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    const proof = await this.waitProof(op.btcTxid, this.d.config.btc.requiredConfirmations);
    const signed = await this.d.ckbSigner.signTransaction(await this.finalizeRgbpp(op, proof));
    op.ckbTxHash = signed.hash();
    this.save(op);
    const hash = await this.d.client.sendTransaction(signed);
    this.d.log(`CKB tx ${hash} sent, waiting for it to commit`);
    await this.waitCkb(hash);
    this.d.log(`${op.kind} done: BTC ${op.btcTxid}, CKB ${hash}`);
    return op;
  }

  /** The CKB tx of §7.3 steps 1–5, with the fee paid by `ckbSigner` instead of a paymaster. */
  private async finalizeRgbpp(op: PendingOp, proof: SpvProof): Promise<ccc.Transaction> {
    const d = this.dep;
    const btcTx = parseTxHex(op.btcTxHex);
    const btcTxid = btcTx.getId();
    const vtx = txFromJson(op.virtualTx as never);
    const k = vtx.inputs.length;
    const m = vtx.outputs.length;

    const tx = vtx.clone();
    tx.outputs = tx.outputs.map((o) => ccc.CellOutput.from({ ...o, lock: withLockTxid(d, o.lock, btcTxid) }));
    const committed = commitmentOfTx(d, tx, k, m);
    const onChain = findCommitment(btcTx.outs.map((o) => Uint8Array.from(o.script)));
    if (committed !== onChain) throw new Error(`commitment mismatch: CKB ${committed}, BTC ${onChain ?? "none"}`);

    const locks: ccc.Script[] = [];
    for (const i of tx.inputs) {
      const cell = await this.liveCell(i.previousOutput);
      i.cellOutput = cell.cellOutput;
      i.outputData = cell.outputData;
      locks.push(cell.cellOutput.lock);
    }

    tx.addCellDeps(d.rgbppLock.cellDep, d.rgbppLock.configCellDep, ccc.CellDep.from({ outPoint: proof.spvClientOutPoint, depType: "code" }));
    if (tx.outputs.some((o) => protocolLockKind(d, o.lock) === "btc_time")) tx.addCellDeps(d.btcTimeLock.cellDep, d.btcTimeLock.configCellDep);
    for (const e of op.extraDeps) tx.addCellDeps({ outPoint: e, depType: "code" });

    const unlock = ccc.hexFrom(
      ccc.WitnessArgs.from({ lock: encodeRgbppUnlock({ inputLen: k, outputLen: m, btcTx: `0x${txWithoutWitness(btcTx)}`, btcTxProof: proof.proof }) }).toBytes(),
    );
    const seen = new Set<string>();
    tx.witnesses = locks.map((l) => {
      if (seen.has(l.hash())) return "0x";
      seen.add(l.hash());
      return unlock;
    });

    await tx.completeFeeBy(this.d.ckbSigner);
    return tx;
  }

  // -------------------------------------------------------------------------
  // Operations
  // -------------------------------------------------------------------------

  /**
   * Issue a new xUDT. With no `seal`, a fresh one is created. The launch cell (an
   * empty RGB++ cell on the seal) is created first if it does not exist yet.
   */
  async launch(o: { seal?: string; info: TokenInfo; amount: bigint; xudtCapacityCkb?: bigint; feeRate?: number }): Promise<{ op: PendingOp; typeScript: ccc.Script }> {
    const net = this.d.config.network;
    const seal = o.seal ? await this.ownUtxo(parseBtcOutPoint(o.seal)) : await this.makeSeal(o.feeRate);
    const lock = launchCellLock(this.dep, seal);
    let cell = await this.findLaunchCell(lock);
    if (!cell) {
      const capacity = (o.xudtCapacityCkb ?? 1000n) * CKB + tokenInfoCapacity(this.dep, net, o.info);
      const tx = ccc.Transaction.from({ outputs: [{ capacity, lock }], outputsData: ["0x"] });
      const hash = await this.sendCkb(tx, `launch cell on seal ${formatBtcOutPoint(seal)}`);
      cell = await this.liveCell({ txHash: hash, index: 0 });
    } else {
      this.d.log(`reusing launch cell ${cell.outPoint.txHash}:${Number(cell.outPoint.index)}`);
    }
    const { tx, xudtType } = launchVirtualTx({ deployment: this.dep, network: net, launchCell: cell, amount: o.amount, info: o.info });
    this.d.log(`xUDT type hash ${xudtType.hash()} (args ${xudtType.args})`);
    const xudtDep = findXudt(this.dep, xudtType)!.cellDep;
    const op = await this.sendBtcSide({
      kind: "launch",
      vtx: tx,
      seals: [seal],
      rgbppVouts: 1,
      extraDeps: [xudtDep, uniqueTypeFor(net).cellDep],
      feeRate: o.feeRate,
      note: `${o.info.symbol} type_hash=${xudtType.hash()}`,
    });
    return { op: await this.complete(op), typeScript: xudtType };
  }

  private async findLaunchCell(lock: ccc.Script): Promise<ccc.Cell | undefined> {
    for await (const c of this.d.client.findCellsByLock(lock, null, true)) {
      if (!c.cellOutput.type && ccc.bytesFrom(c.outputData).length === 0) return c;
    }
    return undefined;
  }

  /** RGB++ xUDT cells of `typeHash` on this wallet, grouped by seal, enough for `amount`. */
  private async selectRgbppCells(typeHash: string, amount: bigint): Promise<{ cells: ccc.Cell[]; seals: Utxo[] }> {
    const assets = await this.d.indexer.assetsByBtcAddress(this.d.btcWallet.address);
    const bySeal = new Map<string, typeof assets.cells>();
    for (const c of assets.cells) {
      if (c.status !== "live" || !c.btc_out_point) continue;
      const key = formatBtcOutPoint(c.btc_out_point);
      bySeal.set(key, [...(bySeal.get(key) ?? []), c]);
    }
    const cells: ccc.Cell[] = [];
    const seals: Utxo[] = [];
    let sum = 0n;
    for (const [key, group] of bySeal) {
      if (!group.some((c) => c.type_hash === typeHash)) continue;
      const foreign = group.filter((c) => c.type_hash !== typeHash);
      if (foreign.length) {
        this.d.log(`skipping seal ${key}: it also carries ${foreign.length} cell(s) of other assets`);
        continue;
      }
      for (const c of group) {
        cells.push(await this.liveCell({ txHash: c.ckb_out_point.tx_hash, index: c.ckb_out_point.index }));
        sum += BigInt(c.amount ?? "0");
      }
      seals.push(await this.ownUtxo(parseBtcOutPoint(key)));
      if (sum >= amount) return { cells, seals };
    }
    throw new Error(`not enough ${typeHash} on ${this.d.btcWallet.address}: have ${sum}, need ${amount}`);
  }

  /**
   * Leap BTC → CKB. The leapt amount lands in a BTC time cell that releases to
   * `toCkbAddress` (default: the CKB wallet) once the BTC tx has 6 confirmations;
   * `unlock` finishes it.
   */
  async leapToCkb(o: { typeHash: string; amount: bigint; toCkbAddress?: string; feeRate?: number }): Promise<PendingOp> {
    const target = o.toCkbAddress ? (await ccc.Address.fromString(o.toCkbAddress, this.d.client)).script : await this.ckbLock();
    const { cells, seals } = await this.selectRgbppCells(o.typeHash, o.amount);
    const { tx, hasChange } = leapToCkbVirtualTx({ deployment: this.dep, cells, amount: o.amount, targetLock: target });
    const xudtDep = findXudt(this.dep, cells[0]!.cellOutput.type)!.cellDep;
    const op = await this.sendBtcSide({ kind: "leap_to_ckb", vtx: tx, seals, rgbppVouts: hasChange ? 1 : 0, extraDeps: [xudtDep], feeRate: o.feeRate });
    return this.complete(op);
  }

  /** Release the matured BTC time cells an earlier leap created. */
  async unlock(o: { btcTxid: string; ckbTxHash?: string }): Promise<ccc.Hex> {
    const d = this.dep;
    const ckbTxHash = o.ckbTxHash ?? this.load(o.btcTxid)?.ckbTxHash;
    if (!ckbTxHash) throw new Error(`no CKB tx known for BTC ${o.btcTxid}; pass --ckb-tx`);
    const res = await this.d.client.getTransactionNoCache(ckbTxHash);
    if (!res) throw new Error(`CKB tx ${ckbTxHash} not found`);
    const cells: ccc.Cell[] = [];
    let after = 0;
    for (let i = 0; i < res.transaction.outputs.length; i++) {
      const out = res.transaction.outputs[i]!;
      if (!isBtcTimeLock(d, out.lock)) continue;
      const a = decodeBtcTimeLockArgs(out.lock.args);
      if (a.btcTxid !== o.btcTxid || a.targetLock.eq(UNLOCKABLE_LOCK)) continue;
      const live = await this.d.client.getCellLive({ txHash: ckbTxHash, index: i }, true, false);
      if (!live) {
        this.d.log(`BTC time cell ${ckbTxHash}:${i} already spent`);
        continue;
      }
      cells.push(live);
      after = Math.max(after, a.after);
    }
    if (cells.length === 0) throw new Error("no live BTC time cells to unlock");
    const proof = await this.waitProof(o.btcTxid, after);

    const tx = btcTimeUnlockTx(cells, (c) => decodeBtcTimeLockArgs(c.cellOutput.lock.args).targetLock);
    tx.addCellDeps(d.btcTimeLock.cellDep, d.btcTimeLock.configCellDep, ccc.CellDep.from({ outPoint: proof.spvClientOutPoint, depType: "code" }));
    for (const c of cells) {
      const x = c.cellOutput.type && findXudt(d, c.cellOutput.type);
      if (x) tx.addCellDeps(x.cellDep);
    }
    const witness = ccc.hexFrom(ccc.WitnessArgs.from({ lock: encodeBtcTimeUnlock(proof.proof) }).toBytes());
    const seen = new Set<string>();
    tx.witnesses = cells.map((c) => {
      const h = c.cellOutput.lock.hash();
      if (seen.has(h)) return "0x";
      seen.add(h);
      return witness;
    });
    const hash = await this.sendCkb(tx, `unlock ${cells.length} BTC time cell(s)`);
    const op = this.load(o.btcTxid);
    if (op) {
      op.unlockCkbTxHash = hash;
      this.save(op);
    }
    return hash;
  }

  /**
   * Leap CKB → BTC: move xUDT from the CKB wallet onto an RGB++ seal. No BTC tx is
   * needed. With no `seal`, a fresh one is created.
   */
  async leapToBtc(o: { typeHash: string; amount: bigint; seal?: string; feeRate?: number }): Promise<{ hash: ccc.Hex; seal: BtcOutPoint }> {
    const lock = await this.ckbLock();
    const cells: ccc.Cell[] = [];
    let sum = 0n;
    for await (const c of this.d.client.findCellsByLock(lock, undefined, true)) {
      if (c.cellOutput.type?.hash() !== o.typeHash) continue;
      cells.push(c);
      sum += udtAmount(c.outputData);
      if (sum >= o.amount) break;
    }
    if (sum < o.amount) throw new Error(`the CKB wallet holds ${sum} of ${o.typeHash}, need ${o.amount}`);
    const seal = o.seal ? await this.ownUtxo(parseBtcOutPoint(o.seal)) : await this.makeSeal(o.feeRate);
    const tx = leapToBtcTx({ deployment: this.dep, cells, amount: o.amount, seal, changeLock: lock });
    tx.addCellDeps(findXudt(this.dep, cells[0]!.cellOutput.type)!.cellDep);
    await tx.completeInputsByCapacity(this.d.ckbSigner);
    const hash = await this.sendCkb(tx, `leap ${o.amount} to seal ${formatBtcOutPoint(seal)}`);
    this.d.log(`RGB++ lock ${rgbppLockScript(this.dep, seal).hash()}`);
    return { hash, seal };
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  private path(btcTxid: string) {
    return join(this.d.stateDir, `${btcTxid}.json`);
  }

  save(op: PendingOp): void {
    const p = this.path(op.btcTxid);
    writeFileSync(`${p}.tmp`, `${JSON.stringify(op, null, 2)}\n`);
    renameSync(`${p}.tmp`, p);
  }

  load(btcTxid: string): PendingOp | undefined {
    try {
      return JSON.parse(readFileSync(this.path(btcTxid), "utf8")) as PendingOp;
    } catch {
      return undefined;
    }
  }

  list(): PendingOp[] {
    return readdirSync(this.d.stateDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(readFileSync(join(this.d.stateDir, f), "utf8")) as PendingOp);
  }
}

