import { ccc } from "@ckb-ccc/shell";
import { describe, expect, it } from "vitest";
import { bitcoin } from "../src/btc/bitcoin.js";
import { txFromJson } from "../src/ckb/json.js";
import { assertSponsorInvariants, InvariantViolation, type SponsorCheckInput } from "../src/paymaster/invariants.js";
import { parseCkbOutPoint } from "../src/paymaster/pool.js";
import { listAttempts } from "../src/store/attempts.js";
import { getTx } from "../src/store/txs.js";
import { setup, step } from "./e2e.test.js";
import { CKB, ECPair, NET } from "./helpers/world.js";
import { signPsbt } from "./helpers/world.js";

/** Drive a real record to its first signed attempt and rebuild the check input. */
async function signedAttempt() {
  const { w, service, tracker } = await setup();
  w.seal([{ amount: 600n, capacityCkb: 300n }]);
  w.seal([{ amount: 400n, capacityCkb: 300n }]);
  w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
  const b = (await service.create(w.app, "k", {
    kind: "udt_transfer",
    from: { btc_address: w.sender.address },
    asset: { type_hash: w.xudtType.hash() },
    to: [{ btc_address: w.recipient.address, amount: "700" }],
    btc: { fee_rate: 2 },
  })).body as any;
  await service.submit(w.app, b.id, "s", { signed_psbt: signPsbt(b.psbt.hex, w.sender.key) });
  await step(w, tracker, b.id);
  w.btc.mine();
  await step(w, tracker, b.id);
  await step(w, tracker, b.id);
  const rec = (await getTx(w.db, b.id))!;
  const [a] = await listAttempts(w.db, b.id);
  const tx = txFromJson(a!.raw_tx);
  const vtx = txFromJson(rec.ckb_virtual_tx);
  const d = w.config.protocol;
  const base: SponsorCheckInput = {
    deployment: d,
    tx,
    virtualTx: vtx,
    inputLen: 2,
    outputLen: 2,
    resolvedInputs: b.summary.rgbpp_inputs.map((i: any) => ({
      lock: ccc.Script.from({ codeHash: d.rgbppLock.codeHash, hashType: "type", args: "0x" }).clone(),
      capacity: BigInt(i.capacity),
    })),
    paymasterLock: w.paymasterLock,
    leased: [{ outPoint: parseCkbOutPoint(a!.paymaster_cells[0]!), capacity: 500n * CKB }],
    btcTxid: rec.btc_txid!,
    commitment: rec.commitment,
    feeCap: BigInt(rec.sponsor_fee_cap),
    capacityDelta: 0n,
    allowedCellDeps: tx.cellDeps,
    expectedWitnesses: tx.witnesses.slice(0, 2) as ccc.Hex[],
  };
  return { base, w };
}

function rule(f: () => unknown): number {
  try {
    f();
  } catch (e) {
    if (e instanceof InvariantViolation) return e.rule;
    throw e;
  }
  return 0;
}

describe("paymaster signing invariants (§7.4)", () => {
  it("accept the transaction the gateway finalised", async () => {
    const { base } = await signedAttempt();
    expect(assertSponsorInvariants(base)).toBeGreaterThan(0n);
  });

  it("refuse when the committed outputs draw capacity from the paymaster", async () => {
    const { base } = await signedAttempt();
    const tx = base.tx.clone();
    tx.outputs[0]!.capacity += 10n * CKB;
    tx.outputs[2]!.capacity -= 10n * CKB;
    expect(rule(() => assertSponsorInvariants({ ...base, tx }))).toBe(4);
  });

  it("refuse an extra output", async () => {
    const { base } = await signedAttempt();
    const tx = base.tx.clone();
    tx.outputs[2]!.capacity -= 100n * CKB;
    tx.addOutput({ capacity: 100n * CKB, lock: base.paymasterLock });
    expect(rule(() => assertSponsorInvariants({ ...base, tx }))).toBe(3);
  });

  it("refuse a fee above the authorised cap", async () => {
    const { base } = await signedAttempt();
    expect(rule(() => assertSponsorInvariants({ ...base, feeCap: 1n }))).toBe(4);
  });

  it("refuse a foreign cell dep", async () => {
    const { base } = await signedAttempt();
    const tx = base.tx.clone();
    tx.addCellDeps({ outPoint: { txHash: `0x${"99".repeat(32)}`, index: 0 }, depType: "code" });
    expect(rule(() => assertSponsorInvariants({ ...base, tx }))).toBe(8);
  });

  it("refuse outputs bound to a different BTC txid", async () => {
    const { base } = await signedAttempt();
    expect(rule(() => assertSponsorInvariants({ ...base, btcTxid: "ab".repeat(32) }))).toBe(6);
  });

  it("refuse a changed committed output", async () => {
    const { base } = await signedAttempt();
    const tx = base.tx.clone();
    tx.outputsData[0] = "0x00000000000000000000000000000001";
    expect(rule(() => assertSponsorInvariants({ ...base, tx }))).toBe(5);
  });
});

describe("P2TR sender", () => {
  it("requires the matching internal key and produces a signable PSBT", async () => {
    const { w, service } = await setup();
    const key = ECPair.makeRandom({ network: NET });
    const xonly = key.publicKey.subarray(1, 33);
    const pay = bitcoin.payments.p2tr({ internalPubkey: xonly, network: NET });
    w.sender = { key, address: pay.address!, script: pay.output! };
    w.seal([{ amount: 1000n, capacityCkb: 600n }], 546, pay.output!);
    w.btc.fund([{ script: pay.output!, value: 100_000 }]);
    const req = (pubkey?: string) => ({
      kind: "udt_transfer" as const,
      from: { btc_address: pay.address!, ...(pubkey ? { btc_pubkey: pubkey } : {}) },
      asset: { type_hash: w.xudtType.hash() },
      to: [{ btc_address: w.recipient.address, amount: "10" }],
      btc: { fee_rate: 2 },
    });
    await expect(service.create(w.app, "a", req())).rejects.toMatchObject({ kind: "bad_request" });
    const other = Buffer.from(ECPair.makeRandom({ network: NET }).publicKey).toString("hex");
    await expect(service.create(w.app, "b", req(other))).rejects.toMatchObject({ kind: "bad_request" });

    const b = (await service.create(w.app, "c", req(Buffer.from(key.publicKey).toString("hex")))).body as any;
    const psbt = bitcoin.Psbt.fromHex(b.psbt.hex, { network: NET });
    const tweaked = key.tweak(bitcoin.crypto.taggedHash("TapTweak", xonly));
    psbt.signAllInputs(tweaked);
    psbt.finalizeAllInputs();
    const sub = await service.submit(w.app, b.id, "s", { signed_psbt: psbt.toBase64() });
    expect(sub.body.state).toBe("submitted");
  });
});
