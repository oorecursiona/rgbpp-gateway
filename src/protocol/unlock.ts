import { ccc } from "@ckb-ccc/shell";

/**
 * Witness structures of the RGB++ lock and the BTC time lock.
 *
 *   struct ExtraCommitmentData { input_len: byte, output_len: byte }
 *   table  RGBPPUnlock { version: Uint16, extra_data: ExtraCommitmentData, btc_tx: Bytes, btc_tx_proof: Bytes }
 *   table  BTCTimeUnlock { btc_tx_proof: Bytes }
 */
export const ExtraCommitmentDataCodec = ccc.mol.struct({
  inputLen: ccc.mol.Uint8,
  outputLen: ccc.mol.Uint8,
});

export const RGBPPUnlockCodec = ccc.mol.table({
  version: ccc.mol.Uint16,
  extraData: ExtraCommitmentDataCodec,
  btcTx: ccc.mol.Bytes,
  btcTxProof: ccc.mol.Bytes,
});

export const BTCTimeUnlockCodec = ccc.mol.table({
  btcTxProof: ccc.mol.Bytes,
});

export interface RgbppUnlockArgs {
  inputLen: number;
  outputLen: number;
  /** BTC raw transaction without witnesses. */
  btcTx: ccc.HexLike;
  btcTxProof: ccc.HexLike;
}

export function encodeRgbppUnlock(u: RgbppUnlockArgs): ccc.Hex {
  return ccc.hexFrom(
    RGBPPUnlockCodec.encode({
      version: 0,
      extraData: { inputLen: u.inputLen, outputLen: u.outputLen },
      btcTx: u.btcTx,
      btcTxProof: u.btcTxProof,
    }),
  );
}

export function decodeRgbppUnlock(witnessLock: ccc.HexLike) {
  const d = RGBPPUnlockCodec.decode(witnessLock);
  return {
    version: Number(d.version),
    inputLen: Number(d.extraData.inputLen),
    outputLen: Number(d.extraData.outputLen),
    btcTx: ccc.hexFrom(d.btcTx),
    btcTxProof: ccc.hexFrom(d.btcTxProof),
  };
}

export function encodeBtcTimeUnlock(btcTxProof: ccc.HexLike): ccc.Hex {
  return ccc.hexFrom(BTCTimeUnlockCodec.encode({ btcTxProof }));
}

/** Full witness bytes (WitnessArgs with only `lock` set). */
export function rgbppWitness(u: RgbppUnlockArgs): ccc.Hex {
  return ccc.hexFrom(ccc.WitnessArgs.from({ lock: encodeRgbppUnlock(u) }).toBytes());
}
