import { decodeBase58, encodeBase58, type BurnerSigner } from '../wallet/burner.ts';

export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const MAX_TRANSACTION_BYTES = 1_232;
const SIGNATURE_BYTES = 64;
const PUBKEY_BYTES = 32;
const BLOCKHASH_BYTES = 32;
const EMPTY_SIGNATURE = new Uint8Array(SIGNATURE_BYTES);

export function encodeCompactU16(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new Error('Compact-u16 value out of range');
  }
  const bytes: number[] = [];
  let remaining = value;
  while (true) {
    let elem = remaining & 0x7f;
    remaining >>= 7;
    if (remaining === 0) {
      bytes.push(elem);
      break;
    }
    elem |= 0x80;
    bytes.push(elem);
  }
  return Uint8Array.from(bytes);
}

export function decodeCompactU16(bytes: Uint8Array, offset: number): Readonly<{
  value: number;
  nextOffset: number;
}> {
  let value = 0;
  let size = 0;
  while (true) {
    if (offset + size >= bytes.length) {
      throw new Error('Truncated compact-u16');
    }
    const elem = bytes[offset + size];
    value |= (elem & 0x7f) << (size * 7);
    size++;
    if ((elem & 0x80) === 0) {
      break;
    }
    if (size >= 3) {
      throw new Error('Compact-u16 exceeds 3 bytes');
    }
  }
  if (value > 0xffff) throw new Error('Compact-u16 overflow');
  return { value, nextOffset: offset + size };
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function decodePubkey(address: string): Uint8Array {
  const bytes = decodeBase58(address);
  if (bytes.byteLength !== PUBKEY_BYTES) {
    throw new Error('Invalid Solana public key length');
  }
  return bytes;
}

function decodeBlockhash(blockhash: string): Uint8Array {
  const bytes = decodeBase58(blockhash);
  if (bytes.byteLength !== BLOCKHASH_BYTES) {
    throw new Error('Invalid Solana blockhash length');
  }
  return bytes;
}

export function buildSystemTransferTransaction(params: Readonly<{
  signer: BurnerSigner;
  to: string;
  lamports: bigint;
  recentBlockhash: string;
}>): Readonly<{
  transactionBase64: string;
  signatureBase58: string;
  messageBytes: Uint8Array;
}> {
  if (typeof params.lamports !== 'bigint' || params.lamports <= 0n || params.lamports > 0xffff_ffff_ffff_ffffn) {
    throw new Error('Invalid transfer lamports amount');
  }
  const fromBytes = params.signer.publicKeyBytes;
  const toBytes = decodePubkey(params.to);
  if (bytesEqual(fromBytes, toBytes)) {
    throw new Error('Cannot build self-transfer');
  }
  const systemBytes = decodePubkey(SYSTEM_PROGRAM_ID);
  const blockhashBytes = decodeBlockhash(params.recentBlockhash);

  // SystemProgram::Transfer instruction data: u32 LE index (2) + u64 LE lamports.
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true);
  view.setBigUint64(4, params.lamports, true);

  // Legacy message: header(3), accountKeys(3), recentBlockhash, 1 instruction.
  const header = Uint8Array.from([
    1, // numRequiredSignatures
    0, // numReadonlySignedAccounts
    1  // numReadonlyUnsignedAccounts (SystemProgram)
  ]);
  const accountKeys = concatBytes([
    encodeCompactU16(3),
    fromBytes,
    toBytes,
    systemBytes
  ]);
  const instruction = concatBytes([
    Uint8Array.from([2]), // programIdIndex -> SystemProgram
    encodeCompactU16(2),  // account count
    Uint8Array.from([0, 1]), // [from, to]
    encodeCompactU16(data.byteLength),
    data
  ]);
  const messageBytes = concatBytes([
    header,
    accountKeys,
    blockhashBytes,
    encodeCompactU16(1),
    instruction
  ]);

  const signature = params.signer.signMessage(messageBytes);
  if (signature.byteLength !== SIGNATURE_BYTES) {
    throw new Error('Invalid Ed25519 signature length');
  }
  const txBytes = concatBytes([
    encodeCompactU16(1),
    signature,
    messageBytes
  ]);
  if (txBytes.byteLength > MAX_TRANSACTION_BYTES) {
    throw new Error('Serialized transaction exceeds Solana size limit');
  }
  return {
    transactionBase64: Buffer.from(txBytes).toString('base64'),
    signatureBase58: encodeBase58(signature),
    messageBytes
  };
}

export type InspectedTransaction = Readonly<{
  version: 'legacy' | 0;
  numRequiredSignatures: number;
  staticAccountKeys: readonly string[];
  signerIndex: number;
  alreadySignedSlots: readonly number[];
  byteLength: number;
}>;

export type SignedTransactionResult = Readonly<{
  signedTransactionBase64: string;
  signatureBase58: string;
  inspected: InspectedTransaction;
}>;

export function parseTransactionForSigner(
  base64Tx: string,
  expectedSignerPubkey: string,
  maxRequiredSignatures = 2
): Readonly<{
  txBytes: Uint8Array;
  messageOffset: number;
  messageBytes: Uint8Array;
  sigArrayOffset: number;
  inspected: InspectedTransaction;
}> {
  if (typeof base64Tx !== 'string' || base64Tx.trim().length === 0) {
    throw new Error('Empty transaction payload');
  }
  const normalized = base64Tx.trim();
  if (!/^[A-Za-z0-9+/=]+$/.test(normalized)) {
    throw new Error('Invalid transaction base64');
  }
  const txBytes = Uint8Array.from(Buffer.from(normalized, 'base64'));
  if (txBytes.byteLength === 0 || txBytes.byteLength > MAX_TRANSACTION_BYTES) {
    throw new Error('Transaction byte length out of range');
  }

  const sigCountInfo = decodeCompactU16(txBytes, 0);
  const sigCount = sigCountInfo.value;
  if (sigCount < 1 || sigCount > maxRequiredSignatures) {
    throw new Error('Unexpected required signature count in transaction');
  }
  const sigArrayOffset = sigCountInfo.nextOffset;
  const messageOffset = sigArrayOffset + sigCount * SIGNATURE_BYTES;
  if (messageOffset >= txBytes.byteLength) {
    throw new Error('Truncated transaction message');
  }

  const messageBytes = txBytes.subarray(messageOffset);
  let cursor = 0;
  let version: 'legacy' | 0;
  const firstByte = messageBytes[0];
  if ((firstByte & 0x80) !== 0) {
    const versionNum = firstByte & 0x7f;
    if (versionNum !== 0) {
      throw new Error(`Unsupported transaction version: ${versionNum}`);
    }
    version = 0;
    cursor = 1;
  } else {
    version = 'legacy';
  }

  if (cursor + 3 > messageBytes.byteLength) {
    throw new Error('Truncated transaction message header');
  }
  const numRequiredSignatures = messageBytes[cursor];
  // cursor+1 = numReadonlySignedAccounts, cursor+2 = numReadonlyUnsignedAccounts
  cursor += 3;
  if (numRequiredSignatures !== sigCount) {
    throw new Error('Transaction signature count does not match header');
  }

  const keyCountInfo = decodeCompactU16(messageBytes, cursor);
  const keyCount = keyCountInfo.value;
  cursor = keyCountInfo.nextOffset;
  if (keyCount < numRequiredSignatures || keyCount > 128) {
    throw new Error('Invalid static account key count');
  }
  if (cursor + keyCount * PUBKEY_BYTES + BLOCKHASH_BYTES > messageBytes.byteLength) {
    throw new Error('Truncated transaction account keys or blockhash');
  }

  const staticAccountKeys: string[] = [];
  for (let i = 0; i < keyCount; i++) {
    const slice = messageBytes.subarray(cursor + i * PUBKEY_BYTES, cursor + (i + 1) * PUBKEY_BYTES);
    staticAccountKeys.push(encodeBase58(slice));
  }

  const signerIndex = staticAccountKeys.slice(0, numRequiredSignatures).indexOf(expectedSignerPubkey);
  if (signerIndex < 0) {
    throw new Error('Burner wallet is not a required signer of this transaction');
  }

  const alreadySignedSlots: number[] = [];
  for (let i = 0; i < sigCount; i++) {
    const slot = txBytes.subarray(sigArrayOffset + i * SIGNATURE_BYTES, sigArrayOffset + (i + 1) * SIGNATURE_BYTES);
    if (!bytesEqual(slot, EMPTY_SIGNATURE)) {
      alreadySignedSlots.push(i);
    }
  }

  return {
    txBytes,
    messageOffset,
    messageBytes,
    sigArrayOffset,
    inspected: {
      version,
      numRequiredSignatures,
      staticAccountKeys,
      signerIndex,
      alreadySignedSlots,
      byteLength: txBytes.byteLength
    }
  };
}

// Partially signs ONLY the burner wallet's signature slot over the exact
// serialized message bytes, preserving any co-signer slot (e.g. JupiterZ RFQ
// market maker or gasless fee payer).
export function inspectAndPartiallySignTransaction(
  base64Tx: string,
  signer: BurnerSigner,
  options: Readonly<{
    maxRequiredSignatures?: number;
    allowGaslessCoSigner?: boolean;
  }> = {}
): SignedTransactionResult {
  const maxRequired = options.maxRequiredSignatures ?? (options.allowGaslessCoSigner ? 2 : 1);
  const parsed = parseTransactionForSigner(base64Tx, signer.publicKey, maxRequired);
  if (parsed.inspected.alreadySignedSlots.includes(parsed.inspected.signerIndex)) {
    throw new Error('Burner signature slot is already populated');
  }

  const signedBytes = new Uint8Array(parsed.txBytes);
  const signature = signer.signMessage(parsed.messageBytes);
  if (signature.byteLength !== SIGNATURE_BYTES) {
    throw new Error('Invalid Ed25519 signature length');
  }
  const writeAt = parsed.sigArrayOffset + parsed.inspected.signerIndex * SIGNATURE_BYTES;
  signedBytes.set(signature, writeAt);

  return {
    signedTransactionBase64: Buffer.from(signedBytes).toString('base64'),
    signatureBase58: encodeBase58(signature),
    inspected: parsed.inspected
  };
}
