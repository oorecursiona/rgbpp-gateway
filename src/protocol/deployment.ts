import { ccc } from "@ckb-ccc/shell";

/**
 * The RGB++ deployment the gateway builds against (§13 `[protocol]`).
 *
 * Code hashes are configuration, never constants: an RGB++ stack pointed at the wrong
 * code hash starts cleanly and finds nothing. These come from the same deployment
 * manifest the indexer reads.
 */
export interface ScriptDeployment {
  codeHash: ccc.Hex;
  hashType: ccc.HashType;
  cellDep: ccc.CellDep;
}

export interface LockDeployment extends ScriptDeployment {
  /** The config cell, deployed as output 1 of the same transaction by convention. */
  configCellDep: ccc.CellDep;
}

export interface ProtocolDeployment {
  deploymentId: string;
  rgbppLock: LockDeployment;
  btcTimeLock: LockDeployment & { defaultAfter: number };
  xudt: ScriptDeployment[];
}

export function scriptMatches(
  script: ccc.ScriptLike | undefined | null,
  dep: { codeHash: ccc.HexLike; hashType: ccc.HashTypeLike },
): boolean {
  if (!script) return false;
  const s = ccc.Script.from(script);
  return s.codeHash === ccc.hexFrom(dep.codeHash) && s.hashType === ccc.hashTypeFrom(dep.hashType);
}

export function isRgbppLock(deployment: ProtocolDeployment, script: ccc.ScriptLike | undefined | null): boolean {
  return scriptMatches(script, deployment.rgbppLock);
}

export function isBtcTimeLock(deployment: ProtocolDeployment, script: ccc.ScriptLike | undefined | null): boolean {
  return scriptMatches(script, deployment.btcTimeLock);
}

export function findXudt(
  deployment: ProtocolDeployment,
  script: ccc.ScriptLike | undefined | null,
): ScriptDeployment | undefined {
  return deployment.xudt.find((d) => scriptMatches(script, d));
}
