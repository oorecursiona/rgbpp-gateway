import { ccc } from "@ckb-ccc/shell";
import { describe, expect, it } from "vitest";
import { bitcoin } from "../src/btc/bitcoin.js";
import { GatewayError } from "../src/errors.js";
import { rgbppLockScript } from "../src/protocol/locks.js";
import { listAttempts } from "../src/store/attempts.js";
import { getTx } from "../src/store/txs.js";
import { bytesToHex, u128le } from "../src/util/bytes.js";
import { setup, step } from "./e2e.test.js";
import { CKB, ECPair, FakeCkb, NET, signPsbt, type World } from "./helpers/world.js";

type Svc = Awaited<ReturnType<typeof setup>>["service"];

function req(w: World, amount = "700", over: Record<string, any> = {}) {
  return {
    kind: "udt_transfer" as const,
    from: { btc_address: w.sender.address },
    asset: { type_hash: w.xudtType.hash() },
    to: [{ btc_address: w.recipient.address, amount }],
    btc: { fee_rate: 2 },
    ...over,
  };
}

async function fails(p: Promise<unknown>): Promise<GatewayError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GatewayError) return e;
    throw e;
  }
  throw new Error("expected a GatewayError");
}

async function standard(over: Record<string, any> = {}) {
  const s = await setup(over);
  s.w.seal([{ amount: 600n, capacityCkb: 300n }]);
  s.w.seal([{ amount: 400n, capacityCkb: 300n }]);
  s.w.btc.fund([{ script: s.w.sender.script, value: 100_000 }]);
  return s;
}

async function built(service: Svc, w: World, key = "k", amount = "700") {
  return (await service.create(w.app, key, req(w, amount))).body as any;
}

// ---------------------------------------------------------------------------

describe("input selection (§5.3)", () => {
  it("takes every cell on a UTXO and returns unrelated xUDT to the sender's change vout", async () => {
    const { w, service } = await setup();
    const other = ccc.Script.from({ ...w.xudtType, args: `0x${"bb".repeat(32)}` });
    w.seal([
      { amount: 1000n, capacityCkb: 600n },
      { amount: 5n, capacityCkb: 254n, type: other },
    ]);
    w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
    const b = await built(service, w, "k", "100");
    expect(b.summary.rgbpp_inputs).toHaveLength(2);
    const carried = b.summary.rgbpp_outputs.filter((o: any) => o.carried);
    expect(carried).toHaveLength(1);
    expect(carried[0]).toMatchObject({ btc_vout: 2, amount: "5", btc_address: w.sender.address, capacity: (254n * CKB).toString() });
    const change = b.summary.rgbpp_outputs.find((o: any) => o.change);
    expect(change).toMatchObject({ btc_vout: 2, amount: "900" });
  });

  it("refuses before any PSBT when the only UTXO also holds an unsupported asset", async () => {
    const { w, service } = await setup();
    const spore = ccc.Script.from({ codeHash: `0x${"68".repeat(32)}`, hashType: "data1", args: `0x${"01".repeat(32)}` });
    w.seal([
      { amount: 1000n, capacityCkb: 600n },
      { amount: 0n, capacityCkb: 300n, type: spore, data: "0x0102" },
    ]);
    w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
    const e = await fails(service.create(w.app, "k", req(w, "100")));
    expect(e.kind).toBe("unsupported_asset");
    expect((await w.db.query("SELECT 1 FROM rgbpp_txs")).rows).toHaveLength(0);
  });

  it("does not trust an empty answer from a syncing indexer", async () => {
    const { w, service } = await standard();
    w.indexer.syncing = true;
    const e = await fails(service.create(w.app, "k", req(w)));
    expect(e.kind).toBe("indexer_syncing");
    expect(e.status).toBe(503);
  });

  it("reports insufficient_asset with what is available", async () => {
    const { w, service } = await standard();
    const e = await fails(service.create(w.app, "k", req(w, "5000")));
    expect(e.kind).toBe("insufficient_asset");
    expect(e.details).toMatchObject({ available: "1000" });
  });
});

describe("capacity (§5.5)", () => {
  it("names the shortfall when a split cannot be paid for", async () => {
    const { w, service } = await setup();
    w.seal([{ amount: 1000n, capacityCkb: 300n }]);
    w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
    const e = await fails(service.create(w.app, "k", req(w, "100")));
    expect(e.kind).toBe("insufficient_capacity");
    expect(BigInt((e.details as any).shortfall)).toBe(2n * 254n * CKB - 300n * CKB);
  });

  it("keeps surplus with the sender on a full transfer, never with the paymaster", async () => {
    const { w, service } = await setup();
    w.seal([{ amount: 1000n, capacityCkb: 600n }]);
    w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
    const b = await built(service, w, "k", "1000");
    const zeroChange = b.summary.rgbpp_outputs.find((o: any) => o.change);
    expect(zeroChange).toMatchObject({ amount: "0", capacity: (346n * CKB).toString(), btc_address: w.sender.address });
    expect(b.summary.capacity.inputs).toBe(b.summary.capacity.outputs);
  });

  it("folds a sub-cell surplus into the first recipient and says so", async () => {
    const { w, service } = await setup();
    w.seal([{ amount: 1000n, capacityCkb: 300n }]);
    w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
    const b = await built(service, w, "k", "1000");
    expect(b.summary.rgbpp_outputs).toHaveLength(1);
    expect(b.summary.rgbpp_outputs[0]).toMatchObject({ capacity: (300n * CKB).toString(), absorbed_capacity: (46n * CKB).toString() });
  });
});

describe("fee UTXO selection (§5.6)", () => {
  it("skips a UTXO the index reports as bound", async () => {
    const { w, service } = await setup();
    w.seal([{ amount: 1000n, capacityCkb: 600n }]);
    // A bound UTXO with a large value: must never be used for fees.
    const bound = w.seal([{ amount: 1n, capacityCkb: 254n, type: ccc.Script.from({ ...w.xudtType, args: `0x${"cc".repeat(32)}` }) }], 500_000);
    const free = w.btc.fund([{ script: w.sender.script, value: 50_000 }]);
    const b = await built(service, w, "k", "100");
    const ins = bitcoin.Psbt.fromHex(b.psbt.hex, { network: NET }).txInputs.map((i) => `${bytesToHex(Uint8Array.from(i.hash).reverse())}:${i.index}`);
    expect(ins).not.toContain(`${bound.txid}:1`);
    expect(ins).toContain(`${free}:0`);
  });

  it("skips a UTXO bound only on the CKB tip (inside REORG_LAG)", async () => {
    const { w, service } = await setup();
    w.seal([{ amount: 1000n, capacityCkb: 600n }]);
    const big = w.btc.fund([{ script: w.sender.script, value: 900_000 }]);
    const hidden = w.ckb.addCell({ capacity: 254n * CKB, lock: rgbppLockScript(w.config.protocol, { txid: big, vout: 0 }), type: w.xudtType }, ccc.hexFrom(u128le(1n)));
    w.indexer.hidden.add(FakeCkb.key(hidden));
    w.btc.fund([{ script: w.sender.script, value: 40_000 }]);
    const b = await built(service, w, "k", "100");
    const ins = bitcoin.Psbt.fromHex(b.psbt.hex, { network: NET }).txInputs.map((i) => bytesToHex(Uint8Array.from(i.hash).reverse()));
    expect(ins).not.toContain(big);
  });

  it("skips outputs of a foreign tx whose commitment is not indexed yet", async () => {
    const { w, service } = await setup();
    w.seal([{ amount: 1000n, capacityCkb: 600n }]);
    w.btc.fund([{ script: w.sender.script, value: 900_000 }], { opReturn: "ee".repeat(32) });
    const e = await fails(service.create(w.app, "k", req(w, "100")));
    expect(e.kind).toBe("insufficient_btc");
    expect(JSON.stringify(e.details)).toContain("unindexed commitment");
  });

  it("treats a lagging CKB indexer as 'cannot tell', not as 'unbound'", async () => {
    const { w, service } = await standard();
    w.ckb.indexerLag = 3n;
    const e = await fails(service.create(w.app, "k", req(w)));
    expect(["upstream_unavailable", "insufficient_btc"]).toContain(e.kind);
    expect((await w.db.query("SELECT 1 FROM rgbpp_txs")).rows).toHaveLength(0);
  });
});

describe("submit validator (§5.7)", () => {
  async function tampered(mutate: (p: bitcoin.Psbt) => void, sighash?: number) {
    const { w, service } = await standard();
    const b = await built(service, w);
    const psbt = bitcoin.Psbt.fromHex(b.psbt.hex, { network: NET });
    const tx = (psbt as any).__CACHE.__TX as bitcoin.Transaction;
    mutate(psbt);
    void tx;
    const signed = signPsbt(psbt.toHex(), w.sender.key, sighash);
    return { e: await fails(service.submit(w.app, b.id, "s", { signed_psbt: signed })), w, b };
  }
  const outAt = (p: bitcoin.Psbt, i: number) => ((p as any).__CACHE.__TX as bitcoin.Transaction).outs[i]!;

  it("rejects a changed recipient script", async () => {
    const other = bitcoin.payments.p2wpkh({ pubkey: ECPair.makeRandom({ network: NET }).publicKey, network: NET }).output!;
    const { e } = await tampered((p) => {
      outAt(p, 1).script = other;
    });
    expect(e.kind).toBe("mismatch");
  });
  it("rejects a changed binding amount", async () => {
    const { e } = await tampered((p) => {
      outAt(p, 1).value = 1000n;
    });
    expect(e.kind).toBe("mismatch");
  });
  it("rejects a changed commitment", async () => {
    const { e } = await tampered((p) => {
      outAt(p, 0).script = Uint8Array.from([0x6a, 0x20, ...new Uint8Array(32)]);
    });
    expect(e.kind).toBe("mismatch");
  });
  it("rejects a changed BTC change amount", async () => {
    const { e } = await tampered((p) => {
      const tx = (p as any).__CACHE.__TX as bitcoin.Transaction;
      tx.outs[tx.outs.length - 1]!.value -= 100n;
    });
    expect(e.kind).toBe("mismatch");
  });
  it("rejects SIGHASH_NONE", async () => {
    const { e } = await tampered(() => undefined, bitcoin.Transaction.SIGHASH_NONE);
    expect(e.kind).toBe("mismatch");
  });
  it("rejects ANYONECANPAY", async () => {
    const { e } = await tampered(() => undefined, bitcoin.Transaction.SIGHASH_ALL | bitcoin.Transaction.SIGHASH_ANYONECANPAY);
    expect(e.kind).toBe("mismatch");
  });
  it("rejects a reordered input", async () => {
    const { e } = await tampered((p) => {
      const tx = (p as any).__CACHE.__TX as bitcoin.Transaction;
      const [a, b] = [tx.ins[0]!, tx.ins[1]!];
      tx.ins[0] = b;
      tx.ins[1] = a;
      const [x, y] = [p.data.inputs[0]!, p.data.inputs[1]!];
      p.data.inputs[0] = y;
      p.data.inputs[1] = x;
    });
    expect(e.kind).toBe("mismatch");
  });

  it("accepts a correctly signed PSBT and is idempotent by txid", async () => {
    const { w, service } = await standard();
    const b = await built(service, w);
    const signed = signPsbt(b.psbt.hex, w.sender.key);
    const r1 = await service.submit(w.app, b.id, "s1", { signed_psbt: signed });
    const r2 = await service.submit(w.app, b.id, "s2", { signed_psbt: signed });
    expect(r2.body.btc.txid).toBe(r1.body.btc.txid);
    expect(w.btc.broadcasts).toHaveLength(1);
  });
});

describe("adoption (§6.3)", () => {
  async function broadcastVariant(mutate: (tx: bitcoin.Transaction, w: World) => void) {
    const { w, service, tracker } = await standard();
    const b = await built(service, w);
    const psbt = bitcoin.Psbt.fromHex(b.psbt.hex, { network: NET });
    const tx = (psbt as any).__CACHE.__TX as bitcoin.Transaction;
    mutate(tx, w);
    psbt.signAllInputs(w.sender.key);
    psbt.finalizeAllInputs();
    await w.btc.broadcast(psbt.extractTransaction(true).toHex());
    return { rec: await step(w, tracker, b.id), w, b };
  }

  it("adopts a wallet broadcast the app never submitted", async () => {
    const { rec } = await broadcastVariant(() => undefined);
    expect(rec.state).toBe("btc_pending");
    expect(rec.btc_txid).not.toBeNull();
  });

  it("does not adopt a same-commitment tx that pays the binding vout to someone else", async () => {
    const thief = bitcoin.payments.p2wpkh({ pubkey: ECPair.makeRandom({ network: NET }).publicKey, network: NET }).output!;
    const { rec } = await broadcastVariant((tx) => {
      tx.outs[1]!.script = thief;
    });
    expect(rec.state).toBe("needs_attention");
    expect(rec.action_required?.party).toBe("operator");
  });

  it("refuses an RBF variant that adds an input carrying RGB++ assets", async () => {
    const { rec } = await broadcastVariant((tx, w) => {
      const extra = w.seal([{ amount: 9n, capacityCkb: 254n, type: ccc.Script.from({ ...w.xudtType, args: `0x${"dd".repeat(32)}` }) }], 20_000);
      tx.addInput(Uint8Array.from(Buffer.from(extra.txid, "hex")).reverse(), 1, 0xfffffffd);
    });
    expect(rec.state).toBe("needs_attention");
  });

  it("picks up a late broadcast after cancellation", async () => {
    const { w, service, tracker } = await standard();
    const b = await built(service, w);
    await service.cancel(w.app, b.id);
    await w.btc.broadcast(bitcoin.Psbt.fromHex(signPsbt(b.psbt.hex, w.sender.key), { network: NET }).extractTransaction(true).toHex());
    const rec = await step(w, tracker, b.id);
    expect(rec.state).toBe("btc_pending");
  });

  it("marks conflicted only once a different spender confirms", async () => {
    const { w, service, tracker } = await standard();
    const b = await built(service, w);
    const seal = b.summary.rgbpp_inputs[0].btc_out_point;
    const spend = new bitcoin.Transaction();
    spend.addInput(Uint8Array.from(Buffer.from(seal.txid, "hex")).reverse(), seal.vout);
    spend.addOutput(w.sender.script, 500n);
    w.btc.txs.set(spend.getId(), { tx: spend });
    expect((await step(w, tracker, b.id)).state).toBe("built");
    w.btc.mine();
    expect((await step(w, tracker, b.id)).state).toBe("conflicted");
  });
});

describe("idempotency and concurrency (§5.9)", () => {
  it("same key with a different request is a conflict", async () => {
    const { w, service } = await standard();
    await built(service, w, "same");
    const e = await fails(service.create(w.app, "same", req(w, "701")));
    expect(e.kind).toBe("conflict");
  });

  it("two builds never share an input", async () => {
    const { w, service } = await setup();
    w.seal([{ amount: 1000n, capacityCkb: 600n }]);
    w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
    w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
    const results = await Promise.allSettled([service.create(w.app, "a", req(w, "100")), service.create(w.app, "b", req(w, "100"))]);
    const ok = results.filter((r) => r.status === "fulfilled");
    expect(ok).toHaveLength(1);
    const bad = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    if (!(bad.reason instanceof GatewayError)) throw bad.reason;
    expect(["conflict", "insufficient_asset"]).toContain((bad.reason as GatewayError).kind);
  });

  it("cancel releases the reservation for the next build", async () => {
    const { w, service } = await setup();
    w.seal([{ amount: 1000n, capacityCkb: 600n }]);
    w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
    const a = await built(service, w, "a", "100");
    expect((await fails(service.create(w.app, "b", req(w, "100")))).kind).toBe("conflict");
    await service.cancel(w.app, a.id);
    const b = await built(service, w, "b", "100");
    expect(b.state).toBe("built");
  });
});

describe("tracker recovery (§6, §11)", () => {
  it("rebroadcasts only the stored bytes when the broadcast response is lost", async () => {
    const { w, service, tracker } = await standard();
    const b = await built(service, w);
    w.btc.failBroadcast = true;
    const sub = await service.submit(w.app, b.id, "s", { signed_psbt: signPsbt(b.psbt.hex, w.sender.key) });
    expect(sub.body.state).toBe("submitted");
    w.btc.failBroadcast = false;
    const rec = await step(w, tracker, b.id);
    expect(rec.state).toBe("submitted");
    expect(w.btc.broadcasts).toEqual([sub.body.btc.txid]);
    expect((await step(w, tracker, b.id)).state).toBe("btc_pending");
  });

  it("waits without loss while the SPV proof is not ready", async () => {
    const { w, service, tracker } = await standard();
    const b = await built(service, w);
    await service.submit(w.app, b.id, "s", { signed_psbt: signPsbt(b.psbt.hex, w.sender.key) });
    await step(w, tracker, b.id);
    w.btc.mine();
    await step(w, tracker, b.id);
    w.spv.ready = false;
    const rec = await step(w, tracker, b.id);
    expect(rec.state).toBe("btc_confirmed");
    expect(rec.waiting_for).toEqual({ what: "spv_proof", code: 25101, reason: "client not ready" });
    w.spv.ready = true;
    expect((await step(w, tracker, b.id)).state).toBe("ckb_pending");
  });

  it("keeps polling through a transient SPV refusal", async () => {
    const { w, service, tracker } = await standard();
    const b = await built(service, w);
    await service.submit(w.app, b.id, "s", { signed_psbt: signPsbt(b.psbt.hex, w.sender.key) });
    await step(w, tracker, b.id);
    w.btc.mine();
    await step(w, tracker, b.id);
    w.spv.reject = { code: 21101, message: "invalid txoutproof" };
    const first = await step(w, tracker, b.id);
    expect(first.state).toBe("btc_confirmed");
    expect(first.waiting_for).toMatchObject({ what: "spv_proof", code: 21101, rejected_since: expect.any(String) });
    // The refusal clock does not restart on every poll.
    const second = await step(w, tracker, b.id);
    expect((second.waiting_for as any).rejected_since).toBe((first.waiting_for as any).rejected_since);
    w.spv.reject = undefined;
    expect((await step(w, tracker, b.id)).state).toBe("ckb_pending");
  });

  it("calls an operator when the SPV service keeps refusing the proof", async () => {
    const { w, service, tracker } = await standard();
    const b = await built(service, w);
    await service.submit(w.app, b.id, "s", { signed_psbt: signPsbt(b.psbt.hex, w.sender.key) });
    await step(w, tracker, b.id);
    w.btc.mine();
    await step(w, tracker, b.id);
    w.spv.reject = { code: -32602, message: "InvalidParams" };
    await step(w, tracker, b.id);
    const since = new Date(Date.now() - 31 * 60_000).toISOString();
    await w.db.query(`UPDATE rgbpp_txs SET waiting_for = jsonb_set(waiting_for, '{rejected_since}', to_jsonb($2::text)) WHERE id = $1`, [b.id, since]);
    const rec = await step(w, tracker, b.id);
    expect(rec.state).toBe("needs_attention");
    expect(rec.resume_state).toBe("btc_confirmed");
    expect(rec.action_required?.reason).toMatch(/-32602/);
    expect(await listAttempts(w.db, b.id)).toHaveLength(0);
  });

  it("falls back to btc_pending when the confirming block is reorganised away", async () => {
    const { w, service, tracker } = await standard();
    const b = await built(service, w);
    const sub = await service.submit(w.app, b.id, "s", { signed_psbt: signPsbt(b.psbt.hex, w.sender.key) });
    await step(w, tracker, b.id);
    w.btc.mine();
    expect((await step(w, tracker, b.id)).state).toBe("btc_confirmed");
    w.btc.reorgOut(sub.body.btc.txid!);
    const rec = await step(w, tracker, b.id);
    expect(rec.state).toBe("btc_pending");
  });

  it("keeps the fee cell bound when the CKB send result is unknown, and resends the same bytes", async () => {
    const { w, service, tracker } = await standard();
    const b = await built(service, w);
    await service.submit(w.app, b.id, "s", { signed_psbt: signPsbt(b.psbt.hex, w.sender.key) });
    await step(w, tracker, b.id);
    w.btc.mine();
    await step(w, tracker, b.id);
    w.ckb.rejectNext = "socket hang up";
    const rec = await step(w, tracker, b.id);
    expect(rec.state).toBe("ckb_pending");
    const [a] = await listAttempts(w.db, b.id);
    expect(a!.status).toBe("send_unknown");
    const leased = await w.db.query<{ state: string }>("SELECT state FROM paymaster_cells WHERE leased_by = $1", [b.id]);
    expect(leased.rows.map((r) => r.state)).toEqual(["leased"]);
    await step(w, tracker, b.id);
    expect(w.ckb.sent).toEqual([a!.ckb_tx_hash]);
    expect(await listAttempts(w.db, b.id)).toHaveLength(1);
  });

  it("waits for a fee cell instead of failing when the pool is exhausted", async () => {
    const { w, service, tracker } = await standard();
    const b = await built(service, w);
    await service.submit(w.app, b.id, "s", { signed_psbt: signPsbt(b.psbt.hex, w.sender.key) });
    await step(w, tracker, b.id);
    w.btc.mine();
    await step(w, tracker, b.id);
    await w.db.query("UPDATE paymaster_cells SET state = 'leased', leased_by = 'someone'");
    const rec = await step(w, tracker, b.id);
    expect(rec.state).toBe("btc_confirmed");
    expect(rec.waiting_for).toEqual({ what: "paymaster_cell" });
  });

  it("expires an unsigned build and releases its inputs", async () => {
    const { w, service, tracker } = await standard();
    const b = await built(service, w);
    await w.db.query("UPDATE rgbpp_txs SET expires_at = now() - interval '1 second' WHERE id = $1", [b.id]);
    const rec = await step(w, tracker, b.id);
    expect(rec.state).toBe("expired");
    expect((await w.db.query("SELECT 1 FROM reservations WHERE active AND tx_id = $1", [b.id])).rows).toHaveLength(0);
    expect((await getTx(w.db, b.id))!.watch_until).not.toBeNull();
  });
});
