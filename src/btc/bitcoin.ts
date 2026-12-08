import * as ecc from "@bitcoinerlab/secp256k1";
import * as bitcoin from "bitcoinjs-lib";
import { err } from "../errors.js";
import type { Network } from "../config.js";
import { bytesToHex, hexToBytes } from "../util/bytes.js";

bitcoin.initEccLib(ecc);

export { bitcoin, ecc };

export type AddressType = "p2wpkh" | "p2tr" | "p2sh" | "p2pkh" | "p2wsh" | "unknown";

/** testnet3 and testnet4 share address and key encodings. */
export function btcNetwork(network: Network): bitcoin.Network {
  return network === "mainnet" ? bitcoin.networks.bitcoin : bitcoin.networks.testnet;
}

/** scriptPubKey of an address on this network; malformed or foreign-network → 400. */
export function addressToScript(address: string, network: Network): Uint8Array {
  try {
    return bitcoin.address.toOutputScript(address, btcNetwork(network));
  } catch {
    throw err("bad_request", `not a ${network} bitcoin address: ${address}`, { address });
  }
}

export function scriptToAddress(script: Uint8Array, network: Network): string | undefined {
  try {
    return bitcoin.address.fromOutputScript(script, btcNetwork(network));
  } catch {
    return undefined;
  }
}

export function scriptType(script: Uint8Array): AddressType {
  if (script.length === 22 && script[0] === 0x00 && script[1] === 0x14) return "p2wpkh";
  if (script.length === 34 && script[0] === 0x51 && script[1] === 0x20) return "p2tr";
  if (script.length === 34 && script[0] === 0x00 && script[1] === 0x20) return "p2wsh";
  if (script.length === 23 && script[0] === 0xa9) return "p2sh";
  if (script.length === 25 && script[0] === 0x76) return "p2pkh";
  return "unknown";
}

/** Signing support (§5.6): P2WPKH and P2TR key path. */
export function assertSupportedSender(script: Uint8Array, address: string): "p2wpkh" | "p2tr" {
  const t = scriptType(script);
  if (t !== "p2wpkh" && t !== "p2tr") {
    throw err("bad_request", `sender address type ${t} is not supported; use P2WPKH or P2TR`, { address });
  }
  return t;
}

/** x-only internal key for P2TR key-path, checked against the address (§4 adapter checks). */
export function tapInternalKeyFor(address: string, pubkeyHex: string | undefined, network: Network): Uint8Array {
  if (!pubkeyHex) throw err("bad_request", "from.btc_pubkey is required for P2TR senders");
  let key: Uint8Array;
  try {
    key = hexToBytes(pubkeyHex);
  } catch {
    throw err("bad_request", "from.btc_pubkey is not hex");
  }
  const xonly = key.length === 33 ? key.subarray(1) : key.length === 32 ? key : undefined;
  if (!xonly) throw err("bad_request", "from.btc_pubkey must be a 33-byte compressed or 32-byte x-only key");
  let derived: string | undefined;
  try {
    derived = bitcoin.payments.p2tr({ internalPubkey: xonly, network: btcNetwork(network) }).address;
  } catch {
    throw err("bad_request", "from.btc_pubkey is not a valid public key");
  }
  if (derived !== address) throw err("bad_request", "from.btc_pubkey does not match from.btc_address");
  return Uint8Array.from(xonly);
}

// ---------------------------------------------------------------------------
// vsize estimation (no signatures needed)
// ---------------------------------------------------------------------------

const INPUT_VBYTES: Record<string, number> = { p2wpkh: 68, p2tr: 57.5, p2sh: 91, p2pkh: 148, p2wsh: 104, unknown: 148 };

export function outputVbytes(script: Uint8Array): number {
  return 8 + 1 + script.length;
}

export function estimateVsize(inputTypes: AddressType[], outputScripts: Uint8Array[]): number {
  const overhead = 10.5;
  const ins = inputTypes.reduce((s, t) => s + (INPUT_VBYTES[t] ?? 148), 0);
  const outs = outputScripts.reduce((s, sc) => s + outputVbytes(sc), 0);
  return Math.ceil(overhead + ins + outs);
}

export function dustLimit(script: Uint8Array): number {
  const t = scriptType(script);
  if (t === "p2tr" || t === "p2wsh") return 330;
  if (t === "p2wpkh") return 294;
  return 546;
}

export function txidOf(tx: bitcoin.Transaction): string {
  return tx.getId();
}

export function parseTxHex(hex: string): bitcoin.Transaction {
  try {
    return bitcoin.Transaction.fromHex(hex);
  } catch {
    throw err("bad_request", "not a valid bitcoin transaction");
  }
}

/** Raw tx without witness, as RGBPPUnlock.btc_tx expects. */
export function txWithoutWitness(tx: bitcoin.Transaction): string {
  const stripped = tx.clone();
  for (const i of stripped.ins) i.witness = [];
  return bytesToHex(stripped.toBuffer());
}

export function inputOutpoint(input: { hash: Uint8Array; index: number }): { txid: string; vout: number } {
  return { txid: bytesToHex(Uint8Array.from(input.hash).reverse()), vout: input.index };
}
