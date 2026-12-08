import type { Network } from "../config.js";
import { bitcoin, btcNetwork, dustLimit, ecc, estimateVsize } from "../btc/bitcoin.js";
import { formatBtcOutPoint, type BtcOutPoint } from "../protocol/locks.js";
import type { BtcSource, IndexerClient } from "../ports/index.js";
import { bytesToHex, hexToBytes } from "../util/bytes.js";

/** Opt-in replace-by-fee, like the gateway's own builds. */
export const SEQUENCE_RBF = 0xfffffffd;

export interface Utxo extends BtcOutPoint {
  value: bigint;
  confirmed: boolean;
}

export interface BtcOutput {
  script: Uint8Array;
  value: bigint;
}

/**
 * A single-key P2WPKH wallet: enough to fund, sign and broadcast the BTC side of an
 * RGB++ transaction. The key is a 32-byte hex secret or a WIF.
 */
export class BtcWallet {
  readonly address: string;
  readonly script: Uint8Array;
  readonly publicKey: Uint8Array;
  private readonly net: bitcoin.Network;

  constructor(
    private readonly secret: Uint8Array,
    readonly network: Network,
  ) {
    if (secret.length !== 32 || !ecc.isPrivate(secret)) throw new Error("BTC private key must be a valid 32-byte secp256k1 secret");
    this.net = btcNetwork(network);
    const pub = ecc.pointFromScalar(secret, true);
    if (!pub) throw new Error("invalid BTC private key");
    this.publicKey = Uint8Array.from(pub);
    const p = bitcoin.payments.p2wpkh({ pubkey: this.publicKey, network: this.net });
    this.address = p.address!;
    this.script = Uint8Array.from(p.output!);
  }

  /** `0x…`/bare hex, or a WIF. */
  static fromKey(key: string, network: Network): BtcWallet {
    const k = key.trim();
    if (/^(0x)?[0-9a-fA-F]{64}$/.test(k)) return new BtcWallet(hexToBytes(k), network);
    return new BtcWallet(decodeWif(k, network), network);
  }

  /** bitcoinjs signer for this key's P2WPKH inputs. */
  private signer(): bitcoin.Signer {
    return {
      publicKey: this.publicKey,
      sign: (hash: Uint8Array) => Uint8Array.from(ecc.sign(hash, this.secret)),
    } as unknown as bitcoin.Signer;
  }

  /** Sign every input this key owns. Throws if none matched. */
  signPsbt(psbt: bitcoin.Psbt): bitcoin.Psbt {
    let signed = 0;
    const own = bytesToHex(this.script);
    for (let i = 0; i < psbt.inputCount; i++) {
      const w = psbt.data.inputs[i]!.witnessUtxo;
      if (w && bytesToHex(Uint8Array.from(w.script)) === own) {
        psbt.signInput(i, this.signer());
        signed++;
      }
    }
    if (signed === 0) throw new Error("no PSBT input belongs to this wallet");
    return psbt;
  }

  /**
   * Spendable UTXOs: above `minSats`, not in `exclude`, and not bound to any RGB++ cell
   * according to the indexer. Dust-sized outputs are never offered, because RGB++
   * seals are dust-sized and the indexer may not have seen a fresh binding yet.
   */
  async freeUtxos(btc: BtcSource, indexer: IndexerClient, opts: { minSats: number; exclude?: string[] }): Promise<Utxo[]> {
    const exclude = new Set(opts.exclude ?? []);
    const all = (await btc.addressUtxos(this.address))
      .map((u) => ({ txid: u.txid, vout: u.vout, value: BigInt(u.value), confirmed: u.status.confirmed }))
      .filter((u) => u.value > BigInt(opts.minSats) && !exclude.has(formatBtcOutPoint(u)));
    if (all.length === 0) return [];
    const bound = await indexer.cellsBatch(all.map((u) => formatBtcOutPoint(u)));
    return all
      .filter((_, i) => (bound[i]?.length ?? 0) === 0)
      .sort((a, b) => (Number(b.confirmed) - Number(a.confirmed)) || (b.value > a.value ? 1 : b.value < a.value ? -1 : 0));
  }

  /**
   * Build and sign a transaction: `seals` first (in order), then fee UTXOs picked from
   * `funding`, outputs as given, and change back to this wallet last.
   */
  buildTx(o: { seals: Utxo[]; outputs: BtcOutput[]; funding: Utxo[]; feeRate: number }): { tx: bitcoin.Transaction; fee: bigint; inputs: Utxo[] } {
    const outSum = o.outputs.reduce((s, x) => s + x.value, 0n);
    const picked: Utxo[] = [];
    const queue = [...o.funding];
    const types = () => Array.from({ length: o.seals.length + picked.length }, () => "p2wpkh" as const);
    for (;;) {
      const inSum = [...o.seals, ...picked].reduce((s, u) => s + u.value, 0n);
      const vWith = estimateVsize(types(), [...o.outputs.map((x) => x.script), this.script]);
      const feeWith = BigInt(Math.ceil(vWith * o.feeRate));
      const change = inSum - outSum - feeWith;
      if (change >= BigInt(dustLimit(this.script))) return this.sign([...o.seals, ...picked], [...o.outputs, { script: this.script, value: change }], feeWith);
      const vNo = estimateVsize(types(), o.outputs.map((x) => x.script));
      const feeNo = BigInt(Math.ceil(vNo * o.feeRate));
      if (inSum - outSum >= feeNo) return this.sign([...o.seals, ...picked], o.outputs, inSum - outSum);
      const next = queue.shift();
      if (!next) {
        throw new Error(`not enough free BTC in ${this.address}: need about ${outSum + feeNo - inSum} more sats (fund it from a testnet4 faucet)`);
      }
      picked.push(next);
    }
  }

  private sign(inputs: Utxo[], outputs: BtcOutput[], fee: bigint): { tx: bitcoin.Transaction; fee: bigint; inputs: Utxo[] } {
    const psbt = new bitcoin.Psbt({ network: this.net });
    psbt.setVersion(2);
    for (const i of inputs) {
      psbt.addInput({ hash: i.txid, index: i.vout, sequence: SEQUENCE_RBF, witnessUtxo: { script: this.script, value: i.value } });
    }
    for (const out of outputs) psbt.addOutput({ script: out.script, value: out.value });
    this.signPsbt(psbt);
    psbt.finalizeAllInputs();
    return { tx: psbt.extractTransaction(), fee, inputs };
  }
}

function decodeWif(wif: string, network: Network): Uint8Array {
  const bytes = base58check(wif);
  const prefix = network === "mainnet" ? 0x80 : 0xef;
  if (bytes[0] !== prefix) throw new Error(`WIF is not for ${network}`);
  if (bytes.length === 34 && bytes[33] === 0x01) return bytes.subarray(1, 33);
  if (bytes.length === 33) throw new Error("uncompressed WIF keys are not supported");
  throw new Error("malformed WIF");
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58check(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) {
    const d = B58.indexOf(ch);
    if (d < 0) throw new Error("not a base58 string");
    n = n * 58n + BigInt(d);
  }
  const hex = n.toString(16);
  const body = hexToBytes(hex.length % 2 ? `0${hex}` : hex);
  const zeros = s.match(/^1*/)![0].length;
  const full = Uint8Array.from([...new Uint8Array(zeros), ...body]);
  const payload = full.subarray(0, full.length - 4);
  const check = bitcoin.crypto.hash256(payload).subarray(0, 4);
  if (bytesToHex(check) !== bytesToHex(full.subarray(full.length - 4))) throw new Error("bad WIF checksum");
  return payload;
}
