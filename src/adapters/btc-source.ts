import type { Config } from "../config.js";
import type { BtcSource } from "../ports/index.js";
import { BlockbookBtcSource } from "./blockbook.js";
import { EsploraBtcSource } from "./esplora.js";

/** The BTC data source `[btc]` selects. */
export function openBtcSource(config: Config): BtcSource {
  return config.btc.source === "blockbook"
    ? new BlockbookBtcSource(config.btc.baseUrl, config.btc.timeoutMs)
    : new EsploraBtcSource(config.btc.baseUrl, config.btc.timeoutMs);
}
