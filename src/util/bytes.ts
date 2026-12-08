import { createHash } from "node:crypto";

export function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) {
    throw new Error(`invalid hex: ${hex.slice(0, 20)}`);
  }
  return Uint8Array.from(Buffer.from(h, "hex"));
}

export function bytesToHex(bytes: Uint8Array, prefix = false): string {
  const h = Buffer.from(bytes).toString("hex");
  return prefix ? `0x${h}` : h;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  return Uint8Array.from(Buffer.concat(parts.map((p) => Buffer.from(p))));
}

export function sha256(data: Uint8Array): Uint8Array {
  return Uint8Array.from(createHash("sha256").update(data).digest());
}

export function doubleSha256(data: Uint8Array): Uint8Array {
  return sha256(sha256(data));
}

export function reverseBytes(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(bytes).reverse();
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
}

export function u32le(n: number): Uint8Array {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return Uint8Array.from(b);
}

export function u128le(n: bigint): Uint8Array {
  if (n < 0n || n >= 1n << 128n) throw new Error("u128 out of range");
  const out = new Uint8Array(16);
  let v = n;
  for (let i = 0; i < 16; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function readU128le(bytes: Uint8Array): bigint {
  if (bytes.length < 16) throw new Error("need 16 bytes for u128");
  let v = 0n;
  for (let i = 15; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i]!);
  return v;
}

/** Display-order txid hex (no prefix) to the 32 internal (consensus) bytes. */
export function txidToInternal(txid: string): Uint8Array {
  const b = hexToBytes(txid);
  if (b.length !== 32) throw new Error(`txid must be 32 bytes: ${txid}`);
  return reverseBytes(b);
}

/** 32 internal bytes to the display-order txid hex (no prefix). */
export function txidFromInternal(bytes: Uint8Array): string {
  if (bytes.length !== 32) throw new Error("txid must be 32 bytes");
  return bytesToHex(reverseBytes(bytes));
}

export const ZERO_TXID = "0".repeat(64);
