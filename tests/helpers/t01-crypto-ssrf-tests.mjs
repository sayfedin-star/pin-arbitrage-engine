/**
 * tests/helpers/t01-crypto-ssrf-tests.mjs
 *
 * Suite 01: AES-256-GCM Secret Crypto and SSRF Net-Guard behavioral tests.
 */

import assert from 'node:assert/strict';
import {
  ENCRYPTED_SECRET_PREFIX,
  buildWorkspaceCookieAad,
  assertNoHeaderInjection,
  isEncryptedSecret,
  parseEncryptionKey,
  resolveEncryptionKeys,
  encryptSecret,
  decryptSecret,
  decryptSecretWithMeta
} from '../../src/lib/secret-crypto.mjs';
import {
  SsrfBlockedError,
  IPV4_BLOCKLIST,
  IPV6_BLOCKLIST,
  normalizeHostLiteral,
  isBlockedIp,
  isBlockedHostname,
  validateSafeExternalUrl,
  resolveAndValidateHost,
  createPinnedSafeFetch
} from '../../src/lib/net-guard.mjs';
import { normalizePinterestCookie } from '../../src/utils.mjs';
import { TEST_ENCRYPTION_KEY_HEX, TEST_PREV_ENCRYPTION_KEY_HEX } from './mock-harness.mjs';

export function runSecretCryptoRotationTests() {
  const aad1 = buildWorkspaceCookieAad(1);
  const aad2 = buildWorkspaceCookieAad(2);
  assert.equal(aad1, 'workspace:1:pinterest_cookie');
  assert.equal(parseEncryptionKey(TEST_ENCRYPTION_KEY_HEX).length, 32);

  const b64Key = Buffer.from(TEST_ENCRYPTION_KEY_HEX, 'hex').toString('base64');
  assert.equal(parseEncryptionKey(b64Key).length, 32);
  assert.throws(() => parseEncryptionKey('too-short'), (err) => err.code === 'INVALID_ENCRYPTION_KEY');

  const envPrimary = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
  const envRotated = {
    COOKIE_ENCRYPTION_KEY: TEST_PREV_ENCRYPTION_KEY_HEX,
    COOKIE_ENCRYPTION_KEY_PREV: TEST_ENCRYPTION_KEY_HEX
  };
  assert.equal(resolveEncryptionKeys(envRotated).keys.length, 2);

  const plaintext = '_pinterest_sess=TWc9PSZtestToken12345; csrftoken=abc123; _auth=1';
  const ciphertext = encryptSecret(plaintext, { aad: aad1, env: envPrimary });
  assert.ok(ciphertext.startsWith(ENCRYPTED_SECRET_PREFIX));
  assert.equal(ciphertext.split(':').length, 5, 'enc:v1 format must be colon-delimited enc:v1:<iv>:<tag>:<ct>');
  assert.equal(isEncryptedSecret(ciphertext), true);

  assert.equal(decryptSecret(ciphertext, { aad: aad1, env: envPrimary }), plaintext);

  // Wrong AAD fails authentication
  assert.throws(
    () => decryptSecret(ciphertext, { aad: aad2, env: envPrimary }),
    (err) => err.code === 'SECRET_DECRYPT_FAILED' && err.status === 500
  );

  // Key rotation via COOKIE_ENCRYPTION_KEY_PREV succeeds and flags usedPrevKey
  const meta = decryptSecretWithMeta(ciphertext, { aad: aad1, env: envRotated });
  assert.equal(meta.plaintext, plaintext);
  assert.equal(meta.encrypted, true);
  assert.equal(meta.usedPrevKey, true);
}

export function runSecretCryptoFailClosedTests() {
  const aad = buildWorkspaceCookieAad(7);
  const emptyEnv = { COOKIE_ENCRYPTION_KEY: '', COOKIE_ENCRYPTION_KEY_PREV: '' };

  assert.throws(
    () => encryptSecret('_pinterest_sess=abc; _auth=1', { aad, env: emptyEnv }),
    (err) => err.status === 503 && err.code === 'COOKIE_ENCRYPTION_KEY_MISSING'
  );

  assert.throws(
    () => decryptSecretWithMeta('_pinterest_sess=legacyPlaintext; _auth=1', {
      aad,
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
    }),
    (err) => err.status === 500 && err.code === 'UNENCRYPTED_SECRET_REJECTED'
  );

  assert.equal(normalizePinterestCookie('_pinterest_sess=abc1234567890\r\nX-Injected: 1'), '');
  assert.equal(
    normalizePinterestCookie('TW9ja0Jhc2U2NFRva2VuMTIzNDU2Nzg5MDEyMzQ1Njc4OTA=='),
    '_auth=0; _pinterest_sess="TW9ja0Jhc2U2NFRva2VuMTIzNDU2Nzg5MDEyMzQ1Njc4OTA=="'
  );
  assert.throws(
    () => assertNoHeaderInjection('_pinterest_sess=abc\r\nX-Injected: 1'),
    (err) => err.status === 400 && err.code === 'INVALID_SECRET_CHARS'
  );

  const emptyMeta = decryptSecretWithMeta('   ', { aad, env: emptyEnv });
  assert.deepEqual(emptyMeta, { plaintext: '', encrypted: false, usedPrevKey: false });
}

export function runSsrfBlockedLiteralsTests() {
  assert.ok(IPV4_BLOCKLIST.check('169.254.169.254', 'ipv4'));
  assert.ok(IPV6_BLOCKLIST.check('::ffff:127.0.0.1', 'ipv6'));
  assert.equal(normalizeHostLiteral('[::1]'), '::1');
  assert.equal(normalizeHostLiteral('Example.COM.'), 'example.com');

  for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1']) {
    assert.equal(isBlockedIp(ip), true, `Expected ${ip} blocked`);
  }
  assert.equal(isBlockedIp('1.1.1.1'), false);
  assert.equal(isBlockedIp('2606:4700:4700::1111'), false);

  assert.equal(isBlockedHostname('localhost'), true);
  assert.equal(isBlockedHostname('metadata.google.internal'), true);
  assert.equal(isBlockedHostname('db.corp.local'), true);
  assert.equal(isBlockedHostname('example.com'), false);

  assert.equal(validateSafeExternalUrl('http://169.254.169.254/latest/meta-data/').safe, false);
  assert.equal(validateSafeExternalUrl('ftp://example.com/file.txt').safe, false);
  const safeExt = validateSafeExternalUrl('https://example.com/ads.txt');
  assert.equal(safeExt.safe, true);
  assert.equal(safeExt.host, 'example.com');
  assert.equal(safeExt.parsed.hostname, 'example.com');
}

export async function runSsrfPinnedFetchTests() {
  await assert.rejects(
    () => resolveAndValidateHost('rebind.example.org', {
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }]
    }),
    SsrfBlockedError
  );

  const resolved = await resolveAndValidateHost('publisher.example.org', {
    lookupFn: async () => [{ address: '198.51.100.10', family: 4 }]
  }).catch((err) => err);
  assert.ok(resolved instanceof SsrfBlockedError, 'RFC 5737 TEST-NET-2 must be blocked');

  const okResolved = await resolveAndValidateHost('publisher.example.org', {
    lookupFn: async () => [{ address: '1.1.1.1', family: 4 }]
  });
  assert.equal(okResolved[0].address, '1.1.1.1');

  const safeFetch = createPinnedSafeFetch({
    lookupFn: async (host) => {
      if (host === 'evil-internal.org') return [{ address: '10.20.30.40', family: 4 }];
      return [{ address: '169.254.169.254', family: 4 }];
    }
  });

  await assert.rejects(() => safeFetch('https://evil-internal.org/secret'), SsrfBlockedError);
  await assert.rejects(() => safeFetch('http://127.0.0.1/admin'), SsrfBlockedError);
  await assert.rejects(() => safeFetch('https://metadata-rebind.example.org/latest'), SsrfBlockedError);
}
