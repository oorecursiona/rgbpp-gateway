import { ccc } from "@ckb-ccc/shell";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { commitmentOfTx, computeCommitment, findCommitment, opReturnScript } from "../src/protocol/commitment.js";
import {
  decodeBtcTimeLockArgs,
  decodeRgbppLockArgs,
  encodeBtcTimeLockArgs,
  encodeRgbppLockArgs,
  withLockTxid,
} from "../src/protocol/locks.js";
import { txFromJson, type JsonRpcTransaction } from "../src/ckb/json.js";
import { decodeRgbppUnlock, encodeRgbppUnlock } from "../src/protocol/unlock.js";
import { testnetDeployment as D } from "./helpers/deployment.js";

interface Fixture {
  expected_commitment: string;
  rgbpp_input_count: number;
  rgbpp_output_count: number;
  transaction: JsonRpcTransaction;
}

const load = (name: string): Fixture => {
  const f = JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as Fixture;
  // The indexer fixtures keep only what the commitment needs.
  f.transaction = Object.assign({ cell_deps: [], header_deps: [], witnesses: [] }, f.transaction);
  return f;
};

describe("commitment vectors (shared with rgbpp-indexer)", () => {
  for (const name of ["testnet_transfer.json", "testnet_leap_to_ckb.json"]) {
    it(`matches the published commitment: ${name}`, () => {
      const f = load(name);
      const tx = txFromJson(f.transaction);
      expect(commitmentOfTx(D, tx, f.rgbpp_input_count, f.rgbpp_output_count)).toBe(f.expected_commitment);
    });
  }

  it("is independent of which txid the outputs carry", () => {
    const f = load("testnet_transfer.json");
    const tx = txFromJson(f.transaction);
    tx.outputs = tx.outputs.map((o) => ccc.CellOutput.from({ ...o, lock: withLockTxid(D, o.lock, "ab".repeat(32)) }));
    expect(commitmentOfTx(D, tx, f.rgbpp_input_count, f.rgbpp_output_count)).toBe(f.expected_commitment);
  });

  it("does not change when non-committed fee inputs/outputs are appended", () => {
    const f = load("testnet_transfer.json");
    const tx = txFromJson(f.transaction);
    tx.addInput({ previousOutput: { txHash: `0x${"ee".repeat(32)}`, index: 3 } });
    tx.addOutput({ capacity: 1000n, lock: { codeHash: `0x${"11".repeat(32)}`, hashType: "type", args: "0x" } });
    expect(commitmentOfTx(D, tx, f.rgbpp_input_count, f.rgbpp_output_count)).toBe(f.expected_commitment);
  });

  it("changes when an output's vout changes", () => {
    const f = load("testnet_transfer.json");
    const tx = txFromJson(f.transaction);
    const o = decodeRgbppLockArgs(tx.outputs[0]!.lock.args);
    tx.outputs[0]!.lock.args = encodeRgbppLockArgs({ ...o, vout: o.vout + 1 });
    expect(commitmentOfTx(D, tx, f.rgbpp_input_count, f.rgbpp_output_count)).not.toBe(f.expected_commitment);
  });
});

describe("lock args", () => {
  it("RGB++ lock args round-trip with internal txid byte order", () => {
    const f = load("testnet_transfer.json");
    const args = f.transaction.outputs[0]!.lock.args;
    const o = decodeRgbppLockArgs(args);
    expect(o.vout).toBe(1);
    // fixture note: committed by BTC tx 2996c435…
    expect(o.txid.startsWith("2996c435")).toBe(true);
    expect(encodeRgbppLockArgs(o)).toBe(args);
  });

  it("BTC time lock args round-trip", () => {
    const f = load("testnet_leap_to_ckb.json");
    const args = f.transaction.outputs[0]!.lock.args;
    const a = decodeBtcTimeLockArgs(args);
    expect(a.after).toBeGreaterThan(0);
    expect(encodeBtcTimeLockArgs(a)).toBe(args);
  });
});

describe("OP_RETURN and witness", () => {
  it("finds the commitment it wrote", () => {
    const c = "1f194caefedd691bdf267e7d06aa38509401f96be83245307ee4c86372fd2dfc";
    expect(findCommitment([new Uint8Array([0x00, 0x14]), opReturnScript(c)])).toBe(c);
  });

  it("RGBPPUnlock round-trips", () => {
    const w = encodeRgbppUnlock({ inputLen: 2, outputLen: 3, btcTx: "0x0102", btcTxProof: "0xabcdef" });
    expect(decodeRgbppUnlock(w)).toEqual({ version: 0, inputLen: 2, outputLen: 3, btcTx: "0x0102", btcTxProof: "0xabcdef" });
  });

  it("computeCommitment rejects >255 inputs", () => {
    const inputs = Array.from({ length: 256 }, (_, i) => ({ txHash: `0x${"00".repeat(32)}`, index: i }));
    expect(() => computeCommitment(D, { inputs, outputs: [] })).toThrow();
  });
});
