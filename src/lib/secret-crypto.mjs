/**
 * src/lib/secret-crypto.mjs
 *
 * Zero-dependency AES-256-GCM authenticated encryption helper for workspace secrets
 * (e.g. `workspace_settings.pinterest_cookie_enc`).
 *
 * Format: `enc:v1:<12B_iv_b64url>:<16B_tag_b64url>:<ct_b64url>`
 * - Mandatory AAD binding (e.g. `workspace:${workspaceId}:pinterest_cookie`)
 * - Zero-downtime key rotation via `COOKIE_ENCRYPTION_KEY` + optional `COOKIE_ENCRYPTION_KEY_PREV`
 * - Strict CRLF / NUL rejection (`\r`, `\n`, `\0`)
 * - Fail-closed writes when `COOKIE_ENCRYPTION_KEY` is absent in production or unset NODE_ENV
 * - Dual-read legacy plaintext support during Wave 1 transition with 1-time warning per AAD
 */

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

export const ENCRYPTED_SECRET_PREFIX = 'enc:v1:';
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const KEY_LENGTH_BYTES = 32;

const warnedPlaintextAads = new Set();
const warnedDevPlaintextWriteAads = new Set();

export function _resetSecretCryptoWarningsForTest() {
  warnedPlaintextAads.clear();
  warnedDevPlaintextWriteAads.clear();
}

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
export function parseEncryptionKey(rawKey) {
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
 * Returns true ONLY when NODE_ENV or ENVIRONMENT is explicitly 'test' or 'development'.
 * Unset NODE_ENV/ENVIRONMENT or 'production' returns false (fail-closed).
 */
export function isExplicitNonProdEnv(env = null) {
  const hasEnvNode = Boolean(env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'NODE_ENV'));
  const hasEnvEnvironment = Boolean(env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'ENVIRONMENT'));
  const hasExplicitEnv = hasEnvNode || hasEnvEnvironment;

  const resolvedNodeEnv = String(
    hasEnvNode
      ? (env.NODE_ENV ?? '')
      : (!hasExplicitEnv && typeof process !== 'undefined' ? (process.env?.NODE_ENV ?? '') : '')
  ).trim().toLowerCase();

  const resolvedEnvName = String(
    hasEnvEnvironment
      ? (env.ENVIRONMENT ?? '')
      : (!hasExplicitEnv && typeof process !== 'undefined' ? (process.env?.ENVIRONMENT ?? '') : '')
  ).trim().toLowerCase();

  if (resolvedNodeEnv === 'production' || resolvedEnvName === 'production') {
    return false;
  }
  const isTest = resolvedNodeEnv === 'test' || resolvedEnvName === 'test' || (!hasExplicitEnv && Boolean(globalThis.__PAE_TEST_MODE__));
  const isDev = resolvedNodeEnv === 'development' || resolvedEnvName === 'development';
  return isTest || isDev;
}

function isExplicitTestEnv(env = null) {
  const hasEnvNode = Boolean(env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'NODE_ENV'));
  const hasEnvEnvironment = Boolean(env && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, 'ENVIRONMENT'));
  const hasExplicitEnv = hasEnvNode || hasEnvEnvironment;
  const resolvedNodeEnv = String(
    hasEnvNode ? (env.NODE_ENV ?? '') : (!hasExplicitEnv && typeof process !== 'undefined' ? (process.env?.NODE_ENV ?? '') : '')
  ).trim().toLowerCase();
  const resolvedEnvName = String(
    hasEnvEnvironment ? (env.ENVIRONMENT ?? '') : (!hasExplicitEnv && typeof process !== 'undefined' ? (process.env?.ENVIRONMENT ?? '') : '')
  ).trim().toLowerCase();
  return resolvedNodeEnv === 'test' || resolvedEnvName === 'test' || (!hasExplicitEnv && Boolean(globalThis.__PAE_TEST_MODE__));
}

/**
 * Encrypts a secret string using AES-256-GCM with mandatory AAD.
 * Fails closed with 503 if `COOKIE_ENCRYPTION_KEY` is missing in production or unset NODE_ENV.
 */
export function encryptSecret(plaintext, { aad, env = null, allowPlaintextFallback = false } = {}) {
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
    if (allowPlaintextFallback && isExplicitNonProdEnv(env)) {
      if (!isExplicitTestEnv(env) && !warnedDevPlaintextWriteAads.has(aad)) {
        warnedDevPlaintextWriteAads.add(aad);
        console.warn(`[secret-crypto] COOKIE_ENCRYPTION_KEY unset in local development; storing plaintext for "${aad}".`);
      }
      return cleanPlaintext;
    }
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
 * Decrypts a stored secret (`enc:v1:...`) using `COOKIE_ENCRYPTION_KEY` or `COOKIE_ENCRYPTION_KEY_PREV`
 * with mandatory AAD verification, or dual-reads legacy plaintext with a 1-time warning per AAD.
 */
export function decryptSecretWithMeta(storedValue, { aad, env = null } = {}) {
  if (!storedValue || typeof storedValue !== 'string') {
    return { plaintext: '', encrypted: false, usedPrevKey: false, legacyPlaintext: false };
  }
  const trimmed = storedValue.trim();
  if (!trimmed) {
    return { plaintext: '', encrypted: false, usedPrevKey: false, legacyPlaintext: false };
  }
  if (typeof aad !== 'string' || !aad.trim()) {
    const err = new Error('A non-empty AAD string is required for secret decryption.');
    err.status = 500;
    err.code = 'MISSING_SECRET_AAD';
    throw err;
  }

  if (isEncryptedSecret(trimmed)) {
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
        return { plaintext, encrypted: true, usedPrevKey: isPrev, legacyPlaintext: false };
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

  // Dual-read legacy plaintext transition path with 1-time warning per AAD
  assertNoHeaderInjection(trimmed);
  if (!warnedPlaintextAads.has(aad)) {
    warnedPlaintextAads.add(aad);
    console.warn(`[secret-crypto] Legacy plaintext secret read for "${aad}". Run scripts/encrypt-workspace-cookies.mjs to encrypt at rest.`);
  }
  return { plaintext: trimmed, encrypted: false, usedPrevKey: false, legacyPlaintext: true };
}

/**
 * Convenience wrapper returning decrypted plaintext string.
 */
export function decryptSecret(storedValue, options = {}) {
  return decryptSecretWithMeta(storedValue, options).plaintext;
}
