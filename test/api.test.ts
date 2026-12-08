import { describe, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { setup } from "./e2e.test.js";
import { signPsbt } from "./helpers/world.js";

async function api() {
  const s = await setup();
  const { w } = s;
  w.seal([{ amount: 600n, capacityCkb: 300n }]);
  w.seal([{ amount: 400n, capacityCkb: 300n }]);
  w.btc.fund([{ script: w.sender.script, value: 100_000 }]);
  const app = await buildApp({ config: w.config, db: w.db, indexer: w.indexer, btc: w.btc, ckb: w.ckb, service: s.service });
  const auth = { authorization: `Bearer ${w.apiKey}` };
  const body = {
    kind: "udt_transfer",
    from: { btc_address: w.sender.address },
    asset: { type_hash: w.xudtType.hash() },
    to: [{ btc_address: w.recipient.address, amount: "700" }],
    btc: { fee_rate: 2 },
  };
  return { ...s, app, auth, body };
}

describe("HTTP API (§9)", () => {
  it("rejects a missing or wrong API key with the §9.1 error shape", async () => {
    const { app } = await api();
    const r = await app.inject({ method: "GET", url: "/v1/transactions" });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ error: { kind: "unauthorized", retryable: false }, request_id: expect.any(String) });
    const r2 = await app.inject({ method: "GET", url: "/v1/transactions", headers: { authorization: "Bearer nope" } });
    expect(r2.statusCode).toBe(401);
  });

  it("requires Idempotency-Key and validates the body", async () => {
    const { app, auth, body } = await api();
    expect((await app.inject({ method: "POST", url: "/v1/transactions", headers: auth, payload: body })).json().error.kind).toBe("bad_request");
    const bad = await app.inject({ method: "POST", url: "/v1/transactions", headers: { ...auth, "idempotency-key": "x" }, payload: { ...body, to: [{ btc_address: "x", amount: "-1" }] } });
    expect(bad.statusCode).toBe(400);
    const wrongNet = await app.inject({
      method: "POST",
      url: "/v1/transactions",
      headers: { ...auth, "idempotency-key": "y" },
      payload: { ...body, to: [{ btc_address: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", amount: "1" }] },
    });
    expect(wrongNet.statusCode).toBe(400);
    expect(wrongNet.json().error.kind).toBe("bad_request");
  });

  it("assembles, submits and reports status, events and a recovery bundle", async () => {
    const { app, auth, body, w } = await api();
    const c = await app.inject({ method: "POST", url: "/v1/transactions", headers: { ...auth, "idempotency-key": "k1" }, payload: body });
    expect(c.statusCode).toBe(201);
    const built = c.json();
    expect(built.psbt.inputs_to_sign.length).toBeGreaterThan(0);
    expect(built.paymaster.sponsored).toBe(true);

    const s = await app.inject({
      method: "POST",
      url: `/v1/transactions/${built.id}/submit`,
      headers: { ...auth, "idempotency-key": "s1" },
      payload: { signed_psbt: signPsbt(built.psbt.hex, w.sender.key) },
    });
    expect(s.statusCode).toBe(202);
    expect(s.json().state).toBe("submitted");
    const txid = s.json().btc.txid;

    const g = await app.inject({ method: "GET", url: `/v1/transactions/${built.id}`, headers: auth });
    expect(g.json()).toMatchObject({ id: built.id, state: "submitted", btc: { txid } });
    const byTxid = await app.inject({ method: "GET", url: `/v1/transactions/by-btc-txid/${txid}`, headers: auth });
    expect(byTxid.json().id).toBe(built.id);
    const list = await app.inject({ method: "GET", url: `/v1/transactions?state=submitted&state=built`, headers: auth });
    expect(list.json().transactions.map((t: any) => t.id)).toEqual([built.id]);
    const ev = await app.inject({ method: "GET", url: `/v1/transactions/${built.id}/events`, headers: auth });
    expect(ev.json().events.map((e: any) => e.to)).toEqual(["built", "submitted"]);
    const bundle = await app.inject({ method: "GET", url: `/v1/transactions/${built.id}/recovery-bundle`, headers: auth });
    expect(bundle.statusCode).toBe(200);
    expect(bundle.json().commitment).toBe(built.commitment);
    expect(JSON.stringify(bundle.json())).not.toMatch(/private/i);

    // Cancelling a broadcast transaction is refused.
    const cancel = await app.inject({ method: "POST", url: `/v1/transactions/${built.id}/cancel`, headers: auth });
    expect(cancel.statusCode).toBe(409);
  });

  it("does not leak records across applications", async () => {
    const { app, auth, body, w } = await api();
    const c = (await app.inject({ method: "POST", url: "/v1/transactions", headers: { ...auth, "idempotency-key": "k" }, payload: body })).json();
    const { createApp } = await import("../src/store/apps.js");
    const other = await createApp(w.db, { id: "app2", name: "other" });
    const r = await app.inject({ method: "GET", url: `/v1/transactions/${c.id}`, headers: { authorization: `Bearer ${other}` } });
    expect(r.statusCode).toBe(404);
  });

  it("labels UTXOs bound / unbound / unknown and never calls unknown unbound", async () => {
    const { app, auth, w } = await api();
    // A tx with an unindexed commitment funds the sender: its outputs are `unknown`.
    const pending = w.btc.fund([{ script: w.sender.script, value: 7_000 }], { opReturn: "ef".repeat(32) });
    const r = await app.inject({ method: "GET", url: `/v1/btc/address/${w.sender.address}/utxos`, headers: auth });
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(j.provider).toBe("fake");
    const byValue = (v: string) => j.utxos.filter((u: any) => u.value === v).map((u: any) => u.rgbpp);
    expect(byValue("546")).toEqual(["bound", "bound"]);
    expect(byValue("100000")).toEqual(["unbound"]);
    expect(j.utxos.find((u: any) => u.txid === pending).rgbpp).toBe("unknown");
    const unbound = await app.inject({ method: "GET", url: `/v1/btc/address/${w.sender.address}/utxos?rgbpp=unbound`, headers: auth });
    expect(unbound.json().utxos.every((u: any) => u.rgbpp === "unbound")).toBe(true);
    expect(j.rgbpp_view.not_checked).toContain("ckb_tip");
  });

  it("serves capabilities, health and the OpenAPI document without a key", async () => {
    const { app } = await api();
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    const cap = (await app.inject({ method: "GET", url: "/v1/capabilities" })).json();
    expect(cap.kinds ?? cap.transaction_kinds).toContain("udt_transfer");
    const spec = (await app.inject({ method: "GET", url: "/openapi.json" })).json();
    expect(spec.paths["/v1/transactions"]).toBeDefined();
  });

  it("does not expose indexer refresh or anomalies", async () => {
    const { app, auth } = await api();
    expect((await app.inject({ method: "POST", url: "/v1/rgbpp/refresh", headers: auth, payload: {} })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/v1/anomalies", headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/v1/rgbpp/assets", headers: auth })).statusCode).toBe(200);
  });
});
