import type { BtcSource } from "../ports/index.js";

/**
 * Read-only smoke test of the configured BTC source: what the builder and the tracker
 * will ask it. Prints one line per check; never broadcasts.
 *
 * With `txid` (a confirmed tx with an address output), also checks the tx view, the
 * raw hex, the position in its block and the spend status of every output.
 */
export async function btcCheck(btc: BtcSource, txid?: string): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  let ok = true;
  const check = async (name: string, f: () => Promise<string>) => {
    try {
      lines.push(`✓ ${name}: ${await f()}`);
    } catch (e) {
      ok = false;
      lines.push(`✗ ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  lines.push(`source: ${btc.name}`);
  let tipHeight = 0;
  await check("tip", async () => {
    const t = await btc.tip();
    tipHeight = t.height;
    return `${t.height} ${t.hash}`;
  });
  await check("block hash at tip", async () => {
    const h = await btc.blockHashAt(tipHeight);
    if (!/^[0-9a-f]{64}$/.test(h)) throw new Error(`unexpected ${h}`);
    return h;
  });
  await check("fee rates (sat/vB)", async () => JSON.stringify(await btc.feeRates()));

  if (txid) {
    await check("tx", async () => {
      const t = await btc.getTx(txid);
      if (!t) throw new Error("not found");
      return `${t.vin.length} in, ${t.vout.length} out, confirmed=${t.status.confirmed} height=${t.status.block_height ?? "-"}`;
    });
    await check("raw hex", async () => {
      const h = await btc.getTxHex(txid);
      if (!h || !/^[0-9a-f]+$/.test(h)) throw new Error("missing");
      return `${h.length / 2} bytes`;
    });
    await check("index in block", async () => String(await btc.getTxIndexInBlock(txid)));
    await check("outspends", async () =>
      (await btc.outspends(txid)).map((o, i) => `${i}:${o.status === "spent" ? `spent by ${o.txid.slice(0, 12)}…:${o.vin}${o.confirmed ? "" : " (mempool)"}` : o.status}`).join(", "),
    );
    await check("address utxos", async () => {
      const t = await btc.getTx(txid);
      const address = t?.vout.find((o) => o.scriptpubkey_address)?.scriptpubkey_address;
      if (!address) return "no address output; skipped";
      const u = await btc.addressUtxos(address);
      return `${address}: ${u.length} utxos`;
    });
  }
  return { ok, lines };
}
