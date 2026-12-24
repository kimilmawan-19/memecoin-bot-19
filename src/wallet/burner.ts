import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { mkdir, open, readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { validSolanaAddress } from '../core/address.ts';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const ISO_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;

export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) + BigInt(byte);
  const chars: string[] = [];
  while (value > 0n) {
    const remainder = Number(value % 58n);
    chars.push(ALPHABET[remainder]);
    value /= 58n;
  }
  for (let i = 0; i < zeroes; i++) chars.push('1');
  return chars.reverse().join('');
}

export function decodeBase58(encoded: string): Uint8Array {
  if (typeof encoded !== 'string' || encoded.length === 0 || encoded.length > 256) {
    throw new Error('Invalid base58 string');
  }
  let zeroes = 0;
  while (zeroes < encoded.length && encoded[zeroes] === '1') zeroes++;
  let value = 0n;
  for (const char of encoded) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) throw new Error('Invalid base58 character');
    value = value * 58n + BigInt(index);
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  bytes.reverse();
  const output = new Uint8Array(zeroes + bytes.length);
  output.set(bytes, zeroes);
  return output;
}

type StoredBurnerDocument = Readonly<{
  schemaVersion: 1;
  createdAt: string;
  publicKey: string;
  jwkD: string;
  jwkX: string;
}>;

export interface BurnerSigner {
  readonly publicKey: string;
  readonly publicKeyBytes: Uint8Array;
  signMessage(message: Uint8Array): Uint8Array;
}

function buildSigner(jwkD: string, jwkX: string): BurnerSigner {
  const seed = Buffer.from(jwkD, 'base64url');
  const pubBytes = Uint8Array.from(Buffer.from(jwkX, 'base64url'));
  if (seed.byteLength !== 32 || pubBytes.byteLength !== 32) {
    throw new Error('Invalid Ed25519 key length');
  }
  let privateKey: KeyObject;
  let publicKeyObj: KeyObject;
  try {
    privateKey = createPrivateKey({
      key: { kty: 'OKP', crv: 'Ed25519', d: jwkD, x: jwkX },
      format: 'jwk'
    });
    publicKeyObj = createPublicKey(privateKey);
  } catch {
    throw new Error('Invalid Ed25519 key material');
  }
  const derivedJwk = publicKeyObj.export({ format: 'jwk' }) as { x?: string };
  if (derivedJwk.x !== jwkX) {
    throw new Error('Burner public key mismatch');
  }
  const publicKey = encodeBase58(pubBytes);
  if (!validSolanaAddress(publicKey)) {
    throw new Error('Invalid derived Solana address');
  }
  // Self-test signature before returning the signer.
  const probe = Buffer.from('memecoin-bot-burner-self-test', 'utf8');
  const sig = sign(null, probe, privateKey);
  if (sig.byteLength !== 64 || !verify(null, probe, publicKeyObj, sig)) {
    throw new Error('Burner Ed25519 self-test failed');
  }
  return Object.freeze({
    publicKey,
    publicKeyBytes: new Uint8Array(pubBytes),
    signMessage(message: Uint8Array): Uint8Array {
      if (!(message instanceof Uint8Array) || message.byteLength === 0) {
        throw new Error('Cannot sign empty message');
      }
      return new Uint8Array(sign(null, message, privateKey));
    }
  });
}

export function generateBurnerKeypair(now = new Date()): Readonly<{
  signer: BurnerSigner;
  document: StoredBurnerDocument;
}> {
  if (!Number.isFinite(now.getTime())) throw new Error('Invalid wallet creation time');
  const { privateKey } = generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' }) as { d?: string; x?: string };
  if (typeof jwk.d !== 'string' || typeof jwk.x !== 'string') {
    throw new Error('Failed to export Ed25519 JWK');
  }
  const signer = buildSigner(jwk.d, jwk.x);
  return {
    signer,
    document: {
      schemaVersion: 1,
      createdAt: now.toISOString(),
      publicKey: signer.publicKey,
      jwkD: jwk.d,
      jwkX: jwk.x
    }
  };
}

export async function loadBurnerSigner(path: string): Promise<Readonly<{
  signer: BurnerSigner;
  createdAt: string;
}>> {
  const info = await stat(path);
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    throw new Error('Burner wallet file permissions are too open; expected chmod 600');
  }
  const raw = await readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Invalid burner wallet file');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid burner wallet file');
  }
  const doc = parsed as Record<string, unknown>;
  if (doc.schemaVersion !== 1 ||
      typeof doc.createdAt !== 'string' || !ISO_PATTERN.test(doc.createdAt) ||
      typeof doc.publicKey !== 'string' ||
      typeof doc.jwkD !== 'string' ||
      typeof doc.jwkX !== 'string') {
    throw new Error('Invalid burner wallet schema');
  }
  const signer = buildSigner(doc.jwkD, doc.jwkX);
  if (signer.publicKey !== doc.publicKey) {
    throw new Error('Burner wallet publicKey does not match key material');
  }
  return { signer, createdAt: doc.createdAt };
}

// Idempotent initializer: creates the wallet with mode 0600 (exclusive wx) if
// absent; loads and verifies it if already present, never overwriting a funded key.
export async function initOrLoadBurnerWallet(
  path: string,
  now = new Date()
): Promise<Readonly<{
  status: 'created' | 'existing';
  publicKey: string;
  createdAt: string;
}>> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const generated = generateBurnerKeypair(now);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(generated.document)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    return {
      status: 'created',
      publicKey: generated.signer.publicKey,
      createdAt: generated.document.createdAt
    };
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      const existing = await loadBurnerSigner(path);
      return {
        status: 'existing',
        publicKey: existing.signer.publicKey,
        createdAt: existing.createdAt
      };
    }
    throw new Error('Unable to initialize burner wallet');
  }
}

export function walletMonitorUrls(publicKey: string): Readonly<{
  gmgnWalletUrl: string;
  solscanWalletUrl: string;
}> {
  return {
    gmgnWalletUrl: `https://gmgn.ai/sol/address/${encodeURIComponent(publicKey)}`,
    solscanWalletUrl: `https://solscan.io/account/${encodeURIComponent(publicKey)}`
  };
}
