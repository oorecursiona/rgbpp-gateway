import { ccc } from "@ckb-ccc/shell";
import { createHash } from "node:crypto";
import { ECPairFactory } from "ecpair";
import { bitcoin, ecc } from "../../src/btc/bitcoin.js";
import { configFromToml, type Config } from "../../src/config.js";
import type {
  BtcFeeRates,
  BtcOutspend,
  BtcSource,
  BtcTx,
  BtcTxStatus,
  BtcUtxo,
  CellDto,
  CkbNode,
  CkbTxObservation,
  IndexerClient,
  KeyProvider,
  SpvProofResult,
  SpvProofProvider,
} from "../../src/ports/index.js";
import { findCommitment } from "../../src/protocol/commitment.js";
import { decodeRgbppLockArgs, rgbppLockScript } from "../../src/protocol/locks.js";
import { createApp } from "../../src/store/apps.js";
import { bytesToHex, hexToBytes, readU128le, u128le } from "../../src/util/bytes.js";
import { testnetDeployment } from "./deployment.js";
import { testDb, type PgliteDb } from "./pglite.js";

export const ECPair = ECPairFactory(ecc);
const NET = bitcoin.networks.testnet;
const h256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function testConfig(over: Record<string, any> = {}): Config {
  const c = configFromToml({
    general: { network: "testnet" },
    protocol: {
      rgbpp_lock: { code_hash: testnetDeployment.rgbppLock.codeHash, hash_type: "type", cell_dep: { tx_hash: `0x${"01".repeat(32)}`, index: 0 }, config_cell_dep: { tx_hash: `0x${"01".repeat(32)}`, index: 1 } },
      btc_time_lock: { code_hash: testnetDeployment.btcTimeLock.codeHash, hash_type: "type", cell_dep: { tx_hash: `0x${"02".repeat(32)}`, index: 0 }, config_cell_dep: { tx_hash: `0x${"02".repeat(32)}`, index: 1 } },
    },
    assets: { xudt: [{ code_hash: testnetDeployment.xudt[0]!.codeHash, hash_type: "type", cell_dep: { tx_hash: `0x${"03".repeat(32)}`, index: 0 } }] },
    btc: { fee_utxo_confirmed_only: true, required_confirmations: 1, success_confirmations: 1, post_completion_watch: 2 },
    ckb: { success_confirmations: 3 },
    paymaster: { max_fee_rate: 5000 },
    ...over,
  }, {});
  return c;
}

// ---------------------------------------------------------------------------
// Bitcoin
// ---------------------------------------------------------------------------

interface BtcTxEntry {
  tx: bitcoin.Transaction;
  height?: number;
}

export class FakeBtc implements BtcSource {
  readonly name = "fake";
  txs = new Map<string, BtcTxEntry>();
  height = 100;
  blockHashes = new Map<number, string>();
  broadcasts: string[] = [];
  failBroadcast = false;
  feeRate = 2;

  constructor() {
    for (let i = 0; i <= this.height; i++) this.blockHashes.set(i, h256(`b${i}`));
  }

  /** Fund `script` with a confirmed coinbase-like tx; returns its txid. */
  fund(outs: { script: Uint8Array; value: number }[], opts: { opReturn?: string; confirmed?: boolean } = {}): string {
    const tx = new bitcoin.Transaction();
    tx.version = 2;
    tx.addInput(hexToBytes(h256(`in${this.txs.size}${Math.random()}`)), 0);
    if (opts.opReturn) tx.addOutput(Uint8Array.from([0x6a, 0x20, ...hexToBytes(opts.opReturn)]), 0n);
    for (const o of outs) tx.addOutput(o.script, BigInt(o.value));
    this.txs.set(tx.getId(), { tx, height: opts.confirmed === false ? undefined : this.height });
    return tx.getId();
  }

  mine(blocks = 1): void {
    for (let i = 0; i < blocks; i++) {
      this.height++;
      this.blockHashes.set(this.height, h256(`b${this.height}`));
      for (const e of this.txs.values()) if (e.height === undefined) e.height = this.height;
    }
  }

  /** Simulate a reorg that drops `txid` back to the mempool. */
  reorgOut(txid: string): void {
    const e = this.txs.get(txid)!;
    this.blockHashes.set(e.height!, h256(`reorg${e.height}`));
    e.height = undefined;
  }

  private status(e: BtcTxEntry): BtcTxStatus {
    return e.height === undefined
      ? { confirmed: false }
      : { confirmed: true, block_height: e.height, block_hash: this.blockHashes.get(e.height)! };
  }

  private toEsplora(e: BtcTxEntry): BtcTx {
    return {
      txid: e.tx.getId(),
      version: e.tx.version,
      locktime: e.tx.locktime,
      vin: e.tx.ins.map((i) => ({ txid: bytesToHex(Uint8Array.from(i.hash).reverse()), vout: i.index, sequence: i.sequence })),
      vout: e.tx.outs.map((o) => ({
        scriptpubkey: bytesToHex(o.script),
        scriptpubkey_address: (() => {
          try {
            return bitcoin.address.fromOutputScript(o.script, NET);
          } catch {
            return undefined;
          }
        })(),
        value: Number(o.value),
      })),
      status: this.status(e),
    };
  }

  async tip() {
    return { height: this.height, hash: this.blockHashes.get(this.height)! };
  }
  async blockHashAt(height: number) {
    return this.blockHashes.get(height)!;
  }
  async getTx(txid: string) {
    const e = this.txs.get(txid);
    return e ? this.toEsplora(e) : null;
  }
  async getTxHex(txid: string) {
    const e = this.txs.get(txid);
    return e ? e.tx.toHex() : null;
  }
  async getTxStatus(txid: string) {
    const e = this.txs.get(txid);
    return e ? this.status(e) : null;
  }
  async getTxIndexInBlock() {
    return 1;
  }
  spender(txid: string, vout: number): { txid: string; vin: number; entry: BtcTxEntry } | undefined {
    for (const [id, e] of this.txs) {
      const vin = e.tx.ins.findIndex((i) => bytesToHex(Uint8Array.from(i.hash).reverse()) === txid && i.index === vout);
      if (vin >= 0) return { txid: id, vin, entry: e };
    }
    return undefined;
  }
  async outspend(txid: string, vout: number): Promise<BtcOutspend> {
    const e = this.txs.get(txid);
    if (!e || vout >= e.tx.outs.length) return { status: "unknown" };
    const s = this.spender(txid, vout);
    if (!s) return { status: "unspent" };
    return { status: "spent", txid: s.txid, vin: s.vin, confirmed: s.entry.height !== undefined, block_height: s.entry.height };
  }
  async outspends(txid: string) {
    const e = this.txs.get(txid);
    if (!e) return [];
    return Promise.all(e.tx.outs.map((_, i) => this.outspend(txid, i)));
  }
  async addressUtxos(address: string): Promise<BtcUtxo[]> {
    const script = bytesToHex(bitcoin.address.toOutputScript(address, NET));
    const out: BtcUtxo[] = [];
    for (const [txid, e] of this.txs) {
      e.tx.outs.forEach((o, vout) => {
        if (bytesToHex(o.script) === script && !this.spender(txid, vout)) out.push({ txid, vout, value: Number(o.value), status: this.status(e) });
      });
    }
    return out;
  }
  async addressTxs() {
    return [];
  }
  async addressBalance(address: string) {
    const u = await this.addressUtxos(address);
    return { confirmed: u.reduce((s, x) => s + BigInt(x.value), 0n), unconfirmed: 0n, utxoCount: u.length };
  }
  async feeRates(): Promise<BtcFeeRates> {
    return { fastest: this.feeRate, half_hour: this.feeRate, hour: this.feeRate, economy: 1 };
  }
  async broadcast(hex: string) {
    if (this.failBroadcast) throw new Error("network down");
    const tx = bitcoin.Transaction.fromHex(hex);
    this.broadcasts.push(tx.getId());
    if (!this.txs.has(tx.getId())) this.txs.set(tx.getId(), { tx });
    return tx.getId();
  }
}

// ---------------------------------------------------------------------------
// CKB
// ---------------------------------------------------------------------------

export class FakeCkb implements CkbNode {
  readonly client: ccc.Client = new ccc.ClientPublicTestnet();
  cells = new Map<string, { output: ccc.CellOutput; data: ccc.Hex; outPoint: ccc.OutPoint }>();
  txs = new Map<string, { tx: ccc.Transaction; status: ccc.TransactionStatus; block?: bigint }>();
  tip = 1000n;
  indexerLag = 0n;
  sent: string[] = [];
  rejectNext?: string;

  static key(o: ccc.OutPointLike) {
    const p = ccc.OutPoint.from(o);
    return `${p.txHash}:${Number(p.index)}`;
  }

  addCell(output: ccc.CellOutputLike, data: ccc.HexLike, txHash = `0x${h256(`c${this.cells.size}${Math.random()}`)}`, index = 0): ccc.OutPoint {
    const outPoint = ccc.OutPoint.from({ txHash, index });
    this.cells.set(FakeCkb.key(outPoint), { output: ccc.CellOutput.from(output), data: ccc.hexFrom(data), outPoint });
    return outPoint;
  }

  async tipNumber() {
    return this.tip;
  }
  async indexerTipNumber() {
    return this.tip - this.indexerLag;
  }
  async getCellLive(o: ccc.OutPointLike) {
    const c = this.cells.get(FakeCkb.key(o));
    return c ? ccc.Cell.from({ outPoint: c.outPoint, cellOutput: c.output, outputData: c.data }) : undefined;
  }
  async findAllCellsByLock(lock: ccc.ScriptLike) {
    if (this.indexerLag > 0n) throw new (await import("../../src/errors.js")).UpstreamError("ckb", "indexer behind");
    const l = ccc.Script.from(lock);
    return [...this.cells.values()]
      .filter((c) => c.output.lock.eq(l))
      .map((c) => ccc.Cell.from({ outPoint: c.outPoint, cellOutput: c.output, outputData: c.data }));
  }
  async getTransaction(hash: ccc.HexLike): Promise<CkbTxObservation | undefined> {
    const t = this.txs.get(ccc.hexFrom(hash));
    if (!t) return undefined;
    return { status: t.status, blockNumber: t.block, blockHash: t.block !== undefined ? `0x${h256(`ckb${t.block}`)}` : undefined };
  }
  async getBlockHash(n: bigint) {
    return `0x${h256(`ckb${n}`)}` as ccc.Hex;
  }
  async sendTransaction(tx: ccc.Transaction) {
    if (this.rejectNext) {
      const r = this.rejectNext;
      this.rejectNext = undefined;
      throw new (await import("../../src/errors.js")).UpstreamError("ckb", r);
    }
    for (const i of tx.inputs) {
      if (!this.cells.has(FakeCkb.key(i.previousOutput))) throw new (await import("../../src/errors.js")).UpstreamError("ckb", "TransactionFailedToResolve: Resolve failed Dead");
    }
    const hash = tx.hash();
    this.sent.push(hash);
    this.txs.set(hash, { tx, status: "pending" });
    return hash;
  }
  /** Commit every pending tx in a new block. */
  commitPending(): void {
    this.tip++;
    for (const [hash, t] of this.txs) {
      if (t.status !== "pending") continue;
      for (const i of t.tx.inputs) this.cells.delete(FakeCkb.key(i.previousOutput));
      t.tx.outputs.forEach((o, idx) => this.addCell(o, t.tx.outputsData[idx] ?? "0x", hash, idx));
      t.status = "committed";
      t.block = this.tip;
    }
  }
  async estimateCycles() {
    return 1_000_000n;
  }
  async feeRate() {
    return 1000n;
  }
}

// ---------------------------------------------------------------------------
// Indexer view derived from the fake chains (REORG_LAG = 0 unless `hidden` is used).
// ---------------------------------------------------------------------------

export class FakeIndexer implements IndexerClient {
  syncing = false;
  /** Cells the indexer has not reached yet (inside REORG_LAG). */
  hidden = new Set<string>();
  calls: string[] = [];

  constructor(
    private readonly ckb: FakeCkb,
    private readonly btc: FakeBtc,
    private readonly config: Config,
  ) {}

  /** The network the indexer claims to follow; defaults to the gateway's. */
  network?: string;

  async status() {
    return {
      network: this.network ?? this.config.network,
      btc_source: "fake",
      counts: {} as any,
      last_sweep: null,
      ckb: {
        indexed_to: Number(this.ckb.tip) - (this.syncing ? 5000 : 0),
        target: Number(this.ckb.tip),
        chain_tip: Number(this.ckb.tip),
        blocks_behind: 24,
        reorg_lag: 24,
        last_error: null,
        updated_at: new Date().toISOString(),
      },
    };
  }

  private dto(c: { output: ccc.CellOutput; data: ccc.Hex; outPoint: ccc.OutPoint }): CellDto | undefined {
    if (!c.output.lock.eq(rgbppLockScript(this.config.protocol, decodeRgbppLockArgsSafe(c.output.lock.args) ?? { txid: "0".repeat(64), vout: 0 }))) return undefined;
    const seal = decodeRgbppLockArgs(c.output.lock.args);
    const spent = this.btc.spender(seal.txid, seal.vout);
    const t = c.output.type;
    return {
      amount: t && ccc.bytesFrom(c.data).length >= 16 ? readU128le(ccc.bytesFrom(c.data)).toString() : null,
      asset_kind: "xudt",
      btc_observation: null,
      btc_out_point: seal,
      btc_time: null,
      capacity: c.output.capacity.toString(),
      ckb_out_point: { tx_hash: c.outPoint.txHash, index: Number(c.outPoint.index) },
      consumed: null,
      created: { block_number: 1, tx_index: 0 } as any,
      data: c.data,
      lock_kind: "rgbpp",
      status: spent ? "pending_ckb" : "live",
      type_hash: t ? t.hash() : null,
      type_script: t ? { code_hash: t.codeHash, hash_type: t.hashType, args: t.args } : null,
    };
  }

  private visible() {
    return [...this.ckb.cells.values()].filter((c) => !this.hidden.has(FakeCkb.key(c.outPoint)));
  }

  async assetsByBtcAddress(address: string) {
    this.calls.push(`assets:${address}`);
    const script = bytesToHex(bitcoin.address.toOutputScript(address, NET));
    const cells = this.visible()
      .map((c) => this.dto(c))
      .filter((d): d is CellDto => !!d)
      .filter((d) => {
        const tx = this.btc.txs.get(d.btc_out_point!.txid);
        return tx && bytesToHex(tx.tx.outs[d.btc_out_point!.vout]!.script) === script;
      });
    return { address, cells: this.syncing ? [] : cells, reconciliation: null };
  }

  async cellsBatch(outpoints: string[]) {
    return outpoints.map((op) => {
      const [txid, vout] = op.split(":");
      return this.visible()
        .map((c) => this.dto(c))
        .filter((d): d is CellDto => !!d && d.btc_out_point!.txid === txid && d.btc_out_point!.vout === Number(vout));
    });
  }
  async cellsByBtcTxid() {
    return [];
  }
  async transaction(btcTxid: string) {
    return { btc_txid: btcTxid, cells: [], transitions: [], resolution: { state: "unknown_btc_tx" as const } };
  }
  async transition() {
    return null;
  }
  async refresh() {
    return [];
  }
  async forward() {
    return { status: 200, body: {} };
  }
}

function decodeRgbppLockArgsSafe(args: ccc.Hex) {
  try {
    return decodeRgbppLockArgs(args);
  } catch {
    return undefined;
  }
}

export class FakeSpv implements SpvProofProvider {
  ready = true;
  /** When set, every request is refused with this error. */
  reject?: { code: number; message: string };
  async getTxProof(): Promise<SpvProofResult> {
    if (this.reject) return { kind: "rejected", ...this.reject };
    if (!this.ready) return { kind: "pending", code: 25101, message: "client not ready" };
    return {
      kind: "ready",
      proof: { proof: `0x${"ab".repeat(200)}`, spvClientOutPoint: ccc.OutPoint.from({ txHash: `0x${"5a".repeat(32)}`, index: 1 }) },
    };
  }
}

export class TestKeys implements KeyProvider {
  constructor(readonly privateKey = `0x${"11".repeat(32)}`) {}
  async paymasterSigner(client: ccc.Client) {
    return new ccc.SignerCkbPrivateKey(client, this.privateKey);
  }
}

// ---------------------------------------------------------------------------
// A ready-made world: a sender holding xUDT in two UTXOs, a fee UTXO, a pool cell.
// ---------------------------------------------------------------------------

export interface World {
  config: Config;
  db: PgliteDb;
  btc: FakeBtc;
  ckb: FakeCkb;
  indexer: FakeIndexer;
  spv: FakeSpv;
  keys: TestKeys;
  sender: { key: ReturnType<typeof ECPair.makeRandom>; address: string; script: Uint8Array };
  recipient: { address: string; script: Uint8Array };
  xudtType: ccc.Script;
  apiKey: string;
  app: Awaited<ReturnType<typeof import("../../src/store/apps.js").appById>> & {};
  seal(cells: { amount: bigint; capacityCkb: bigint; type?: ccc.Script; data?: ccc.Hex }[], value?: number, owner?: Uint8Array): { txid: string; vout: number; cells: ccc.OutPoint[] };
  paymasterLock: ccc.Script;
}

export const CKB = 100_000_000n;

export async function makeWorld(cfgOver: Record<string, any> = {}): Promise<World> {
  const config = testConfig(cfgOver);
  const db = await testDb();
  const btc = new FakeBtc();
  const ckb = new FakeCkb();
  const indexer = new FakeIndexer(ckb, btc, config);
  const spv = new FakeSpv();
  const keys = new TestKeys();

  const key = ECPair.makeRandom({ network: NET });
  const pay = bitcoin.payments.p2wpkh({ pubkey: key.publicKey, network: NET });
  const sender = { key, address: pay.address!, script: pay.output! };
  const rkey = ECPair.makeRandom({ network: NET });
  const rpay = bitcoin.payments.p2wpkh({ pubkey: rkey.publicKey, network: NET });
  const recipient = { address: rpay.address!, script: rpay.output! };

  const xudtType = ccc.Script.from({ codeHash: config.protocol.xudt[0]!.codeHash, hashType: "type", args: `0x${"aa".repeat(32)}` });

  const seal: World["seal"] = (cells, value = 546, owner = sender.script) => {
    const txid = btc.fund([{ script: owner, value: 1000 }, { script: owner, value }]);
    const vout = 1;
    const ops = cells.map((c) =>
      ckb.addCell(
        { capacity: c.capacityCkb * CKB, lock: rgbppLockScript(config.protocol, { txid, vout }), type: c.type ?? xudtType },
        c.data ?? ccc.hexFrom(u128le(c.amount)),
      ),
    );
    return { txid, vout, cells: ops };
  };

  const apiKey = await createApp(db, { id: "app1", name: "test app", apiKey: "test-key" });
  const { appById } = await import("../../src/store/apps.js");
  const app = (await appById(db, "app1"))!;

  // Paymaster pool: one 500 CKB cell under the paymaster's secp256k1 lock.
  const signer = await keys.paymasterSigner(ckb.client);
  const paymasterLock = (await signer.getRecommendedAddressObj()).script;
  const poolOp = ckb.addCell({ capacity: 500n * CKB, lock: paymasterLock }, "0x");
  await db.query("INSERT INTO paymaster_cells (network, out_point, capacity, state) VALUES ($1, $2, $3, 'free')", [
    config.network,
    FakeCkb.key(poolOp),
    (500n * CKB).toString(),
  ]);

  return { config, db, btc, ckb, indexer, spv, keys, sender, recipient, xudtType, apiKey, app, seal, paymasterLock };
}

/** Sign every input of a PSBT with the sender's P2WPKH key. */
export function signPsbt(psbtHex: string, key: World["sender"]["key"], sighash?: number): string {
  const psbt = bitcoin.Psbt.fromHex(psbtHex, { network: NET });
  for (let i = 0; i < psbt.inputCount; i++) {
    if (sighash !== undefined) psbt.updateInput(i, { sighashType: sighash });
    psbt.signInput(i, key, sighash === undefined ? undefined : [sighash]);
  }
  psbt.finalizeAllInputs();
  return psbt.toHex();
}

export { findCommitment, NET };
