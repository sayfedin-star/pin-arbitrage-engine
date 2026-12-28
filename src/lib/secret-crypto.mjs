/**
 * src/lib/secret-crypto.mjs
 *
 * Strict zero-dependency AES-256-GCM authenticated encryption helper for workspace secrets
 * (e.g. `workspace_settings.pinterest_cookie_enc`).
 *
 * Format: `enc:v1:<12B_iv_b64url>:<16B_tag_b64url>:<ct_b64url>`
 * - Mandatory AAD binding (e.g. `workspace:${workspaceId}:pinterest_cookie`)
 * - Zero-downtime key rotation via `COOKIE_ENCRYPTION_KEY` + optional `COOKIE_ENCRYPTION_KEY_PREV`
 * - Strict CRLF / NUL rejection (`\r`, `\n`, `\0`)
 * - Fail-closed writes (503 `COOKIE_ENCRYPTION_KEY_MISSING`) whenever `COOKIE_ENCRYPTION_KEY` is absent
 * - Strict `enc:v1:`-only reads (500 `UNENCRYPTED_SECRET_REJECTED` on any legacy plaintext value)
 */

import { randomBytes, createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync } from 'node:crypto';

const ENCRYPTED_SECRET_PREFIX = 'enc:v1:';
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const KEY_LENGTH_BYTES = 32;
const COOKIE_FINGERPRINT_HKDF_INFO = Buffer.from('pae:cookie-fingerprint:v1', 'utf8');
const COOKIE_FINGERPRINT_HKDF_SALT = Buffer.alloc(0);

/**
 * Builds the canonical workspace cookie AAD string (`workspace:${workspaceId}:pinterest_cookie`).
 */
export function buildWorkspaceCookieAad(workspaceId) {
  const num = Number(workspaceId);
  if (!Number.isInteger(num) || num <= 0) {
    const err = new Error('A valid positive integer workspaceId is required for cookie AAD.');
    err.status = 400;
    err.code = 'INVALID_WORKSPACE_ID';
    throw err;
  }
  return `workspace:${num}:pinterest_cookie`;
}

/**
 * Rejects CR, LF, and NUL bytes to prevent HTTP header injection via cookie values.
 */
export function assertNoHeaderInjection(rawValue) {
  if (typeof rawValue !== 'string' || /[\r\n\0]/.test(rawValue)) {
    const err = new Error('Cookie value must not contain CR, LF, or NUL characters.');
    err.status = 400;
    err.code = 'INVALID_SECRET_CHARS';
    throw err;
  }
}

/**
 * Returns true if the stored value uses the `enc:v1:` AES-256-GCM envelope.
 */
export function isEncryptedSecret(value) {
  return typeof value === 'string' && value.trim().startsWith(ENCRYPTED_SECRET_PREFIX);
}

/**
 * Decodes a 32-byte encryption key from 64-char hex or base64/base64url.
 * Throws a 500 error if non-empty input does not decode cleanly to 32 bytes.
 */
function parseEncryptionKey(rawKey) {
  if (rawKey === null || rawKey === undefined) return null;
  const trimmed = String(rawKey).trim();
  if (!trimmed) return null;

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  // Strict base64 / base64url decoding (exact 32 bytes)
  if (/^[A-Za-z0-9+/_-]{42,44}={0,2}$/.test(trimmed)) {
    const normalizedB64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalizedB64.length % 4)) % 4;
    const padded = normalizedB64 + '='.repeat(padLen);
    const decoded = Buffer.from(padded, 'base64');
    if (decoded.length === KEY_LENGTH_BYTES) {
      return decoded;
    }
  }

  const err = new Error('COOKIE_ENCRYPTION_KEY must be a valid 32-byte key encoded as 64-char hex or base64/base64url.');
  err.status = 500;
  err.code = 'INVALID_ENCRYPTION_KEY';
  throw err;
}

function readEnvProp(env, name) {
  if (env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, name)) {
    return env[name];
  }
  if (typeof process !== 'undefined' && process.env && Object.prototype.hasOwnProperty.call(process.env, name)) {
    return process.env[name];
  }
  return undefined;
}

/**
 * Resolves primary (`COOKIE_ENCRYPTION_KEY`) and optional previous (`COOKIE_ENCRYPTION_KEY_PREV`)
 * 32-byte keys from `env` (preferred when explicitly provided) or `process.env`.
 */
export function resolveEncryptionKeys(env = null) {
  const rawPrimary = readEnvProp(env, 'COOKIE_ENCRYPTION_KEY');
  const rawPrev = readEnvProp(env, 'COOKIE_ENCRYPTION_KEY_PREV');
  const primaryKey = parseEncryptionKey(rawPrimary);
  const prevKey = parseEncryptionKey(rawPrev);
  const keys = [];
  if (primaryKey) keys.push(primaryKey);
  if (prevKey) keys.push(prevKey);
  return { primaryKey, prevKey, keys };
}

/**
 * Encrypts a secret string using AES-256-GCM with mandatory AAD.
 * Always fails closed with 503 (`COOKIE_ENCRYPTION_KEY_MISSING`) if `COOKIE_ENCRYPTION_KEY` is absent.
 */
export function encryptSecret(plaintext, { aad, env = null } = {}) {
  assertNoHeaderInjection(plaintext);
  const cleanPlaintext = plaintext.trim();
  if (!cleanPlaintext) {
    const err = new Error('Secret plaintext must be a non-empty string.');
    err.status = 400;
    err.code = 'INVALID_SECRET_PLAINTEXT';
    throw err;
  }
  if (typeof aad !== 'string' || !aad.trim()) {
    const err = new Error('A non-empty AAD string is required for secret encryption.');
    err.status = 500;
    err.code = 'MISSING_SECRET_AAD';
    throw err;
  }

  const { primaryKey } = resolveEncryptionKeys(env);
  if (!primaryKey) {
    const err = new Error('COOKIE_ENCRYPTION_KEY is not configured; refusing to store plaintext secrets.');
    err.status = 503;
    err.code = 'COOKIE_ENCRYPTION_KEY_MISSING';
    throw err;
  }

  const iv = randomBytes(IV_LENGTH_BYTES);
  const cipher = createCipheriv('aes-256-gcm', primaryKey, iv, { authTagLength: AUTH_TAG_LENGTH_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(cleanPlaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTED_SECRET_PREFIX}${iv.toString('base64url')}:${authTag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

/**
 * Strictly decrypts an `enc:v1:` AES-256-GCM secret using `COOKIE_ENCRYPTION_KEY` or `COOKIE_ENCRYPTION_KEY_PREV`
 * with mandatory AAD verification. Rejects any non-empty unencrypted value with `UNENCRYPTED_SECRET_REJECTED`.
 */
export function decryptSecretWithMeta(storedValue, { aad, env = null } = {}) {
  if (!storedValue || typeof storedValue !== 'string') {
    return { plaintext: '', encrypted: false, usedPrevKey: false };
  }
  const trimmed = storedValue.trim();
  if (!trimmed) {
    return { plaintext: '', encrypted: false, usedPrevKey: false };
  }
  if (typeof aad !== 'string' || !aad.trim()) {
    const err = new Error('A non-empty AAD string is required for secret decryption.');
    err.status = 500;
    err.code = 'MISSING_SECRET_AAD';
    throw err;
  }

  if (!isEncryptedSecret(trimmed)) {
    const err = new Error('Stored secret is not encrypted with enc:v1: envelope. Run scripts/encrypt-workspace-cookies.mjs before reading.');
    err.status = 500;
    err.code = 'UNENCRYPTED_SECRET_REJECTED';
    throw err;
  }

  const parts = trimmed.split(':');
  if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') {
    const err = new Error('Malformed encrypted secret envelope.');
    err.status = 500;
    err.code = 'SECRET_DECRYPT_FAILED';
    throw err;
  }

  const iv = Buffer.from(parts[2], 'base64url');
  const authTag = Buffer.from(parts[3], 'base64url');
  const ciphertext = Buffer.from(parts[4], 'base64url');
  if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES || ciphertext.length === 0) {
    const err = new Error('Corrupted encrypted secret envelope dimensions.');
    err.status = 500;
    err.code = 'SECRET_DECRYPT_FAILED';
    throw err;
  }

  const { primaryKey, prevKey } = resolveEncryptionKeys(env);
  const candidates = [];
  if (primaryKey) candidates.push({ key: primaryKey, isPrev: false });
  if (prevKey) candidates.push({ key: prevKey, isPrev: true });

  if (candidates.length === 0) {
    const err = new Error('COOKIE_ENCRYPTION_KEY is not configured; unable to decrypt workspace secret.');
    err.status = 503;
    err.code = 'COOKIE_ENCRYPTION_KEY_MISSING';
    throw err;
  }

  const aadBuf = Buffer.from(aad, 'utf8');
  for (const { key, isPrev } of candidates) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_LENGTH_BYTES });
      decipher.setAAD(aadBuf);
      decipher.setAuthTag(authTag);
      const plainBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      const plaintext = plainBuf.toString('utf8');
      assertNoHeaderInjection(plaintext);
      return { plaintext, encrypted: true, usedPrevKey: isPrev };
    } catch (err) {
      if (err?.code === 'INVALID_SECRET_CHARS') throw err;
      // Try next candidate key (e.g. COOKIE_ENCRYPTION_KEY_PREV)
    }
  }

  const err = new Error('Failed to authenticate and decrypt workspace secret (key or AAD mismatch).');
  err.status = 500;
  err.code = 'SECRET_DECRYPT_FAILED';
  throw err;
}

/**
 * Convenience wrapper returning decrypted plaintext string.
 */
export function decryptSecret(storedValue, options = {}) {
  return decryptSecretWithMeta(storedValue, options).plaintext;
}

function deriveCookieFingerprintKey(keyBuf) {
  const buf = Buffer.isBuffer(keyBuf)
    ? keyBuf
    : (keyBuf instanceof Uint8Array ? Buffer.from(keyBuf) : null);
  if (!buf || buf.length !== KEY_LENGTH_BYTES) {
    const err = new Error('A valid 32-byte key buffer is required for HKDF cookie fingerprint derivation.');
    err.status = 500;
    err.code = 'INVALID_ENCRYPTION_KEY';
    throw err;
  }
  return Buffer.from(
    hkdfSync('sha256', buf, COOKIE_FINGERPRINT_HKDF_SALT, COOKIE_FINGERPRINT_HKDF_INFO, KEY_LENGTH_BYTES)
  );
}

/**
 * Computes a domain-separated, workspace-scoped 64-char lowercase hex HMAC-SHA256 fingerprint
 * using an HKDF-SHA256 subkey (`info = 'pae:cookie-fingerprint:v1'`, payload `ws:${wid}:${canonicalPlaintext}`).
 */
export function computeWorkspaceCookieHmac(canonicalPlaintext, workspaceId, keyBuf) {
  const wid = Number(workspaceId);
  if (!Number.isInteger(wid) || wid <= 0) {
    const err = new Error('A valid positive integer workspaceId is required for cookie fingerprint HMAC.');
    err.status = 400;
    err.code = 'INVALID_WORKSPACE_ID';
    throw err;
  }
  const canonical = typeof canonicalPlaintext === 'string' ? canonicalPlaintext.trim() : '';
  if (!canonical) return null;
  const fpKey = deriveCookieFingerprintKey(keyBuf);
  return createHmac('sha256', fpKey).update(`ws:${wid}:${canonical}`, 'utf8').digest('hex');
}

/**
 * Computes all deterministic fingerprint candidates for a canonical cookie plaintext in `workspaceId`:
 * current HKDF-HMAC (`primaryFingerprint`), optional rotated previous-key HKDF-HMAC (`prevFingerprint`),
 * legacy unsalted SHA-256 (`legacySha256Fingerprint`), and deduplicated `allCandidates`.
 * Fails closed (`503 COOKIE_ENCRYPTION_KEY_MISSING`) when `requirePrimary === true` and `primaryKey` is absent.
 */
export function computeWorkspaceCookieFingerprintCandidates(
  canonicalPlaintext,
  workspaceId,
  { env = process.env, requirePrimary = false } = {}
) {
  const wid = Number(workspaceId);
  if (!Number.isInteger(wid) || wid <= 0) {
    const err = new Error('A valid positive integer workspaceId is required for cookie fingerprint candidates.');
    err.status = 400;
    err.code = 'INVALID_WORKSPACE_ID';
    throw err;
  }
  const canonical = typeof canonicalPlaintext === 'string' ? canonicalPlaintext.trim() : '';
  if (!canonical) {
    return {
      primaryFingerprint: null,
      prevFingerprint: null,
      legacySha256Fingerprint: null,
      allCandidates: []
    };
  }
  const { primaryKey, prevKey } = resolveEncryptionKeys(env);
  if (requirePrimary && !primaryKey) {
    const err = new Error('COOKIE_ENCRYPTION_KEY is not configured; refusing to derive write cookie fingerprint.');
    err.status = 503;
    err.code = 'COOKIE_ENCRYPTION_KEY_MISSING';
    throw err;
  }
  const primaryFingerprint = primaryKey ? computeWorkspaceCookieHmac(canonical, wid, primaryKey) : null;
  const prevFingerprint = prevKey ? computeWorkspaceCookieHmac(canonical, wid, prevKey) : null;
  const legacySha256Fingerprint = createHash('sha256').update(canonical, 'utf8').digest('hex');
  const allCandidates = Array.from(
    new Set([primaryFingerprint, prevFingerprint, legacySha256Fingerprint].filter(Boolean))
  );
  return {
    primaryFingerprint,
    prevFingerprint,
    legacySha256Fingerprint,
    allCandidates
  };
}
