/**
 * src/lib/safe-callback-url.mjs
 *
 * Pure L0 leaf (Node core + `ci-redaction.mjs` only, 0 third-party deps, 0 cycles):
 * Enforces TLS (`https:` / `wss:`) for all authenticated non-loopback callback and
 * WebSocket bridge URLs while permitting explicit loopback (`localhost`, `127.0.0.0/8`, `[::1]`)
 * for local development and offline test harnesses.
 */

import net from 'node:net';
import { redactCredentialSecrets } from './ci-redaction.mjs';

function isLoopbackHostname(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '::1' || host === '127.0.0.1') return true;
  return net.isIPv4(host) && host.startsWith('127.');
}

/**
 * Validates that an authenticated callback or WebSocket bridge URL uses `https:`
 * (or `wss:` when `allowWs` is true) for all non-loopback hosts. Cleartext `http:`
 * (or `ws:` when `allowWs` is true) is allowed strictly for explicit loopback hosts.
 */
export function assertSafeAuthenticatedUrl(rawUrl, { allowWs = false, label = 'callback URL' } = {}) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error(`Missing ${label}.`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    throw new Error(`Invalid ${label}: ${redactCredentialSecrets(trimmed)}`);
  }
  const proto = parsed.protocol.toLowerCase();
  const isTls = proto === 'https:' || (allowWs && proto === 'wss:');
  const isCleartext = proto === 'http:' || (allowWs && proto === 'ws:');
  if (!isTls && !isCleartext) {
    throw new Error(`Unsupported ${label} protocol "${proto}" (requires https:${allowWs ? '/wss:' : ''}).`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (parsed.username || parsed.password) {
    throw new Error(`Refusing ${label} with embedded URL credentials (host="${redactCredentialSecrets(hostname)}").`);
  }
  if (isCleartext && !isLoopbackHostname(hostname)) {
    throw new Error(
      `Refusing cleartext "${proto}" ${label} for non-loopback host "${redactCredentialSecrets(hostname)}" (https:${allowWs ? '/wss:' : ''} required).`
    );
  }
  return parsed;
}
