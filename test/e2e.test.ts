import { ccc } from "@ckb-ccc/shell";
import { describe, expect, it } from "vitest";
import { txFromJson } from "../src/ckb/json.js";
import { commitmentOfTx } from "../src/protocol/commitment.js";
import { decodeRgbppLockArgs } from "../src/protocol/locks.js";
import { decodeRgbppUnlock } from "../src/protocol/unlock.js";
import { TransactionService } from "../src/service/transactions.js";
import { listAttempts } from "../src/store/attempts.js";
import { getTx } from "../src/store/txs.js";
import { Tracker } from "../src/tracker/tracker.js";
import { readU128le } from "../src/util/bytes.js";
import { CKB, makeWorld, signPsbt, type World } from "./helpers/world.js";

const silent = { info() {}, warn() {}, error() {} };

export async function setup(over: Record<string, any> = {}) {
  const w = await makeWorld(over);
  const deps = { config: w.config, db: w.db, indexer: w.indexer, btc: w.btc, ckb: w.ckb };
  const service = new TransactionService(deps);
  const tracker = new Tracker({ ...deps, spv: w.spv, keys: w.keys, log: silent });
  return { w, service, tracker };
}

/** Make the record due now and run one tracker round on it. */
export async function step(w: World, tracker: Tracker, id: string) {
  await w.db.query("UPDATE rgbpp_txs SET next_check_at = now(), lease_until = NULL WHERE id = $1", [id]);
  await tracker.process(id);
  return (await getTx(w.db, id))!;
}

describe("udt_transfer end to end (P1 acceptance, simulated chains)", () => {
  it("goes from built to completed with the user holding no CKB", async () => {
    const { w, service, tracker } = await setup();
    w.seal([{ amount: 600n, capacityCkb: 300n }]);
    w.seal([{ amount: 400n, capacityCkb: 300n }]);
    w.btc.fund([{ script: w.sender.script, value: 100_000 }]);

    const res = await service.create(w.app, "k1", {
      kind: "udt_transfer",
      from: { btc_address: w.sender.address },
      asset: { type_hash: w.xudtType.hash() },
      to: [{ btc_address: w.recipient.address, amount: "700" }],
      btc: { fee_rate: 2 },
    });
    expect(res.status).toBe(201);
    const body = res.body as any;
    expect(body.state).toBe("built");
    expect(body.waiting_for).toEqual({ what: "user_signature" });

    // Capacity-neutral: two inputs, recipient + change, nothing to the paymaster.
    expect(body.summary.rgbpp_inputs).toHaveLength(2);
    expect(body.summary.capacity.inputs).toBe(body.summary.capacity.outputs);
    const outs = body.summary.rgbpp_outputs;
    expect(outs[0]).toMatchObject({ btc_vout: 1, btc_address: w.recipient.address, amount: "700" });
    expect(outs[1]).toMatchObject({ btc_vout: 2, change: true, amount: "300" });

    // The client can verify the PSBT independently: the commitment of the virtual tx
    // is what vout[0] carries.
    const vtx = txFromJson(body.ckb_virtual_tx);
    expect(commitmentOfTx(w.config.protocol, vtx, vtx.inputs.length, vtx.outputs.length)).toBe(body.commitment);

    // Same key + same request → same record.
    const again = await service.create(w.app, "k1", {
      kind: "udt_transfer",
      from: { btc_address: w.sender.address },
      asset: { type_hash: w.xudtType.hash() },
      to: [{ btc_address: w.recipient.address, amount: "700" }],
      btc: { fee_rate: 2 },
    });
    expect((again.body as any).id).toBe(body.id);

    // Wallet signs; app submits.
    const signed = signPsbt(body.psbt.hex, w.sender.key);
    const sub = await service.submit(w.app, body.id, "s1", { signed_psbt: signed });
    expect(sub.body.state).toBe("submitted");
    expect(w.btc.broadcasts).toHaveLength(1);
    const btcTxid = sub.body.btc.txid!;

    let rec = await step(w, tracker, body.id);
    expect(rec.state).toBe("btc_pending");

    w.btc.mine();
    rec = await step(w, tracker, body.id);
    expect(rec.state).toBe("btc_confirmed");

    rec = await step(w, tracker, body.id);
    expect(rec.error).toBeNull();
    expect(rec.state).toBe("ckb_pending");
    const [attempt] = await listAttempts(w.db, body.id);
    expect(attempt!.status).toBe("sent");

    // The final CKB tx: txid injected, witness carries the BTC tx and proof, fee
    // paid from the pool cell only.
    const final = txFromJson(attempt!.raw_tx);
    expect(decodeRgbppLockArgs(final.outputs[0]!.lock.args)).toEqual({ txid: btcTxid, vout: 1 });
    expect(commitmentOfTx(w.config.protocol, final, 2, 2)).toBe(body.commitment);
    const unlock = decodeRgbppUnlock(ccc.WitnessArgs.fromBytes(final.witnesses[0]!).lock!);
    expect(unlock.inputLen).toBe(2);
    expect(unlock.outputLen).toBe(2);
    const fee = BigInt(attempt!.fee);
    expect(fee).toBeGreaterThan(0n);
    expect(fee).toBeLessThan(CKB);
    expect(final.outputs[2]!.lock.eq(w.paymasterLock)).toBe(true);
    expect(final.outputs[2]!.capacity).toBe(500n * CKB - fee);

    w.ckb.commitPending();
    rec = await step(w, tracker, body.id);
    expect(rec.state).toBe("ckb_committed");

    // Not enough CKB confirmations yet.
    rec = await step(w, tracker, body.id);
    expect(rec.state).toBe("ckb_committed");
    w.ckb.tip += 5n;
    rec = await step(w, tracker, body.id);
    expect(rec.state).toBe("completed");

    // The recipient's cell exists on CKB bound to vout 1 of the BTC tx.
    const recipientCell = [...w.ckb.cells.values()].find(
      (c) => c.output.type?.eq(w.xudtType) && decodeRgbppLockArgs(c.output.lock.args).txid === btcTxid && decodeRgbppLockArgs(c.output.lock.args).vout === 1,
    );
    expect(readU128le(ccc.bytesFrom(recipientCell!.data))).toBe(700n);

    // Pool: input spent, change is free again; ledger settled with the real fee.
    const pool = await w.db.query<{ state: string; capacity: string }>("SELECT state, capacity::text FROM paymaster_cells ORDER BY state");
    expect(pool.rows.map((r) => r.state).sort()).toEqual(["free", "spent"]);
    const ledger = await w.db.query<{ settled_fee: string; reserved: boolean }>("SELECT settled_fee::text, reserved FROM paymaster_ledger");
    expect(ledger.rows[0]).toEqual({ settled_fee: fee.toString(), reserved: false });

    // Reservations are released; event log tells the story.
    const active = await w.db.query("SELECT 1 FROM reservations WHERE active");
    expect(active.rows).toHaveLength(0);
    const events = await w.db.query<{ to_state: string }>("SELECT to_state FROM tx_events WHERE tx_id = $1 ORDER BY seq", [body.id]);
    expect(events.rows.map((e) => e.to_state)).toEqual(["built", "submitted", "btc_pending", "btc_confirmed", "ckb_pending", "ckb_committed", "completed"]);
  });
});
