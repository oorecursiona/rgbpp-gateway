import { ccc } from "@ckb-ccc/shell";
import type { ProtocolDeployment } from "../../src/protocol/deployment.js";

const dep = (n: number) =>
  ccc.CellDep.from({ outPoint: { txHash: `0x${n.toString(16).padStart(64, "0")}`, index: 0 }, depType: "code" });

/** The CKB testnet RGB++ deployment the indexer fixtures were captured from. Cell deps are dummies. */
export const testnetDeployment: ProtocolDeployment = {
  deploymentId: "test",
  rgbppLock: {
    codeHash: "0x61ca7a4796a4eb19ca4f0d065cb9b10ddcf002f10f7cbb810c706cb6bb5c3248",
    hashType: "type",
    cellDep: dep(1),
    configCellDep: ccc.CellDep.from({ outPoint: { txHash: `0x${"1".padStart(64, "0")}`, index: 1 }, depType: "code" }),
  },
  btcTimeLock: {
    codeHash: "0x00cdf8fab0f8ac638758ebf5ea5e4052b1d71e8a77b9f43139718621f6849326",
    hashType: "type",
    cellDep: dep(2),
    configCellDep: ccc.CellDep.from({ outPoint: { txHash: `0x${"2".padStart(64, "0")}`, index: 1 }, depType: "code" }),
    defaultAfter: 6,
  },
  xudt: [
    {
      codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
      hashType: "type",
      cellDep: dep(3),
    },
  ],
};
