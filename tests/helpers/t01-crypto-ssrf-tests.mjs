/**
 * tests/helpers/t01-crypto-ssrf-tests.mjs
 *
 * Suite 01: AES-256-GCM Secret Crypto, SSRF Net-Guard, Phase 4A.3 workflow choice enums,
 * GITHUB_PAT fleet parity, and pulse boundary sanitizers.
 */

import assert from 'node:assert/strict';
import {
  buildWorkspaceCookieAad,
  assertNoHeaderInjection,
  isEncryptedSecret,
  resolveEncryptionKeys,
  encryptSecret,
  decryptSecret,
  decryptSecretWithMeta
} from '../../src/lib/secret-crypto.mjs';
import {
  normalizeHostLiteral,
  resolveAndValidateHost
} from '../../src/lib/net-guard-policy.mjs';
import {
  SsrfBlockedError,
  validateSafeExternalUrl,
  safeExternalFetch,
  closeSafeExternalFetch
} from '../../src/lib/net-guard.mjs';
import {
  validateWorkflowChoiceInputs,
  dispatchGitHubWorkflow
} from '../../src/http/github-workflow.mjs';
import { sanitizeWinningPinRow } from '../../src/modules/pulse/pulse-single-pass-helpers.mjs';
import { querySinglePassBreakoutRadar } from '../../src/modules/pulse/pulse-single-pass-sql.mjs';
import { normalizePinterestCookie } from '../../src/utils.mjs';
import {
  TEST_API_KEY,
  TEST_ENCRYPTION_KEY_HEX,
  TEST_PREV_ENCRYPTION_KEY_HEX,
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export function runSecretCryptoRotationTests() {
  const aad1 = buildWorkspaceCookieAad(1);
  const aad2 = buildWorkspaceCookieAad(2);
  assert.equal(aad1, 'workspace:1:pinterest_cookie');
  assert.equal(resolveEncryptionKeys({ COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }).primaryKey.length, 32);

  const b64Key = Buffer.from(TEST_ENCRYPTION_KEY_HEX, 'hex').toString('base64');
  assert.equal(resolveEncryptionKeys({ COOKIE_ENCRYPTION_KEY: b64Key }).primaryKey.length, 32);
  assert.throws(() => resolveEncryptionKeys({ COOKIE_ENCRYPTION_KEY: 'too-short' }), (err) => err.code === 'INVALID_ENCRYPTION_KEY');

  const envPrimary = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
  const envRotated = {
    COOKIE_ENCRYPTION_KEY: TEST_PREV_ENCRYPTION_KEY_HEX,
    COOKIE_ENCRYPTION_KEY_PREV: TEST_ENCRYPTION_KEY_HEX
  };
  assert.equal(resolveEncryptionKeys(envRotated).keys.length, 2);

  const plaintext = '_pinterest_sess=TWc9PSZtestToken12345; csrftoken=abc123; _auth=1';
  const ciphertext = encryptSecret(plaintext, { aad: aad1, env: envPrimary });
  assert.ok(ciphertext.startsWith('enc:v1:'));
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
  assert.equal(normalizeHostLiteral('[::1]'), '::1');
  assert.equal(normalizeHostLiteral('Example.COM.'), 'example.com');

  for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1']) {
    const u = ip.includes(':') ? `https://[${ip}]/` : `https://${ip}/`;
    assert.equal(validateSafeExternalUrl(u).safe, false, `Expected ${ip} blocked`);
  }
  assert.equal(validateSafeExternalUrl('https://example.com/').safe, true);
  assert.equal(validateSafeExternalUrl('https://[2606:4700:4700::1111]/').safe, true);

  assert.equal(validateSafeExternalUrl('https://localhost/').safe, false);
  assert.equal(validateSafeExternalUrl('https://metadata.google.internal/').safe, false);
  assert.equal(validateSafeExternalUrl('https://db.corp.local/').safe, false);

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

  await closeSafeExternalFetch();
  await assert.rejects(() => safeExternalFetch('https://10.20.30.40/secret'), SsrfBlockedError);
  await assert.rejects(() => safeExternalFetch('http://127.0.0.1/admin'), SsrfBlockedError);
  await assert.rejects(() => safeExternalFetch('https://169.254.169.254/latest'), SsrfBlockedError);
  await closeSafeExternalFetch();
}

export async function runWorkflowChoiceEnumGuardTests() {
  for (const mode of ['sharded_boards', 'discovery', 'refresh', 'pulse_only']) {
    assert.equal(validateWorkflowChoiceInputs('crawler-pipeline.yml', { crawl_mode: mode }).ok, true);
  }
  for (const mode of ['auto_cycle', 'discovery', 'db_run']) {
    assert.equal(validateWorkflowChoiceInputs('newborn-hunter.yml', { mode }).ok, true);
  }
  for (const mode of ['seed_deep', 'watchlist_pins']) {
    assert.equal(validateWorkflowChoiceInputs('related-pins-crawler.yml', { mode }).ok, true);
  }

  // Valid choices pass (including overnight-orchestrator.yml); unknown workflows fail closed (400 BAD_REQUEST)
  assert.deepEqual(validateWorkflowChoiceInputs('crawler-pipeline.yml', { crawl_mode: 'sharded_boards' }), { ok: true });
  assert.deepEqual(validateWorkflowChoiceInputs('.github/workflows/keyword-intelligence-velocity.yml', { intake_batch_id: 'intake_ws_2_abc123' }), { ok: true });
  assert.deepEqual(validateWorkflowChoiceInputs('newborn-hunter.yml', { mode: 'db_run' }), { ok: true });
  assert.deepEqual(validateWorkflowChoiceInputs('related-pins-crawler.yml', { mode: 'seed_deep' }), { ok: true });
  assert.deepEqual(validateWorkflowChoiceInputs('related-pins-crawler.yml', { mode: 'watchlist_pins' }), { ok: true });
  assert.deepEqual(validateWorkflowChoiceInputs('overnight-orchestrator.yml', { workspace_id: 'all' }), { ok: true });
  const unknownWf = validateWorkflowChoiceInputs('custom-unknown.yml', { mode: 'anything' });
  assert.deepEqual([unknownWf.ok, unknownWf.status, unknownWf.code], [false, 400, 'BAD_REQUEST']);
  assert.deepEqual(validateWorkflowChoiceInputs('crawler-pipeline.yml', {}), { ok: true });

  // Invalid choices across choice-guarded workflows fail with 400 BAD_REQUEST and 0 HTTP calls even without GITHUB_TOKEN
  let fetchCalls = 0;
  const invalidCases = [
    ['crawler-pipeline.yml', { crawl_mode: 'bogus_mode' }, 'crawl_mode'],
    ['newborn-hunter.yml', { mode: 'instant_scrape' }, 'mode'],
    ['related-pins-crawler.yml', { mode: 'full_graph' }, 'mode'],
    ['related-pins-crawler.yml', { mode: 'account_quick' }, 'mode']
  ];
  await withMockedGlobalFetch(
    async () => {
      fetchCalls++;
      return new Response(null, { status: 204 });
    },
    async () => {
      for (const [wf, inputs, field] of invalidCases) {
        const check = validateWorkflowChoiceInputs(wf, inputs);
        assert.equal(check.ok, false);
        assert.equal(check.status, 400);
        assert.equal(check.code, 'BAD_REQUEST');
        assert.equal(check.error, 'BAD_REQUEST');
        assert.match(check.message, new RegExp(`Invalid ${field}`));

        const dispatched = await dispatchGitHubWorkflow(
          { GITHUB_TOKEN: '', GITHUB_PAT: '' },
          { workflowFile: wf, inputs }
        );
        assert.equal(dispatched.ok, false);
        assert.equal(dispatched.status, 400);
        assert.equal(dispatched.code, 'BAD_REQUEST');
        assert.equal(dispatched.missingToken, false);
        assert.equal(dispatched.hasToken, false);
        assert.match(dispatched.error, new RegExp(`Invalid ${field}`));
      }
    }
  );
  assert.equal(fetchCalls, 0, 'Invalid workflow choices must never invoke fetch');
}

export async function runWatchlistFolderFleetParityTests() {
  const fetchLog = [];
  const sql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
    }
    if (q.includes('INSERT INTO workspace_watchlist')) {
      return [{
        id: 91, workspace_id: 1, entity_type: vals[1], entity_key: vals[2],
        sweep_mode: vals[3], is_paused: Boolean(vals[4]), notes: ''
      }];
    }
    if (q.includes('INSERT INTO competitor_profiles')) return [{ id: 404, username: 'pat_creator' }];
    return [];
  });

  await withMockedGlobalFetch(
    async (url, init) => {
      fetchLog.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(null, { status: 204 });
    },
    async () => {
      // 1. Retired bulk-pulse-track returns 405 (matched by DELETE /:id/creators/:cid) with 0 outbound HTTP calls
      const noTokApp = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: '', GITHUB_PAT: '' } });
      try {
        const r405 = await noTokApp.inject({
          method: 'POST', url: '/api/folders/12/creators/bulk-pulse-track',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { usernames: ['pat_creator'], sync_now: true }
        });
        assert.equal(r405.statusCode, 405);
        assert.equal(fetchLog.length, 0);
      } finally { await noTokApp.close(); }

      // 2. GITHUB_PAT only -> watchlist full_sweep dispatches crawler-pipeline.yml with 0 Pinterest HTTP calls
      const patApp = await createPooledTestApp({
        sql, env: { GITHUB_TOKEN: '', GITHUB_PAT: 'ghp_pat_only_987654', GITHUB_REPOSITORY: 'org/repo' }
      });
      try {
        const wlRes = await patApp.inject({
          method: 'POST', url: '/api/watchlist',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { entity_type: 'creator', entity_key: '@pat_creator', sweep_mode: 'full_sweep' }
        });
        assert.equal(wlRes.statusCode, 201);
        assert.equal(wlRes.json().fleet_dispatched, true);
        assert.equal(fetchLog.length, 1);
        assert.ok(fetchLog[0].url.includes('api.github.com') && fetchLog[0].url.includes('crawler-pipeline.yml'));
      } finally { await patApp.close(); }
    }
  );
}

export async function runPulseCreatorBoundarySanitizerTests() {
  const singlePassSql = createMockSql(() => [{
    total_active_serp_pins: 1,
    pins_gaining_in_window: 1,
    winning_pins: [{
      pin_id: '1000000001',
      title: 'Damn Delicious&#174; &amp; Fresh',
      board_name: 'Quick &amp; Easy',
      destination_url: '&#106;avascript:alert(1)',
      image_url: 'https://i.pinimg.com/736x/ab.jpg',
      serp_keywords: [{
        keyword_id: 5, keyword_text: 'Soup &amp; Bread', keyword_slug: 'soup-bread',
        folders: [{ folder_id: 1, folder_name: 'Fall &amp; Winter' }]
      }],
      tracked_folders: [{ folder_id: 2, folder_name: 'Chef &amp; Co&#174;' }],
      matched_keyword_text: 'Quick &amp; Easy',
      save_count: 250, daily_save_velocity: 40, ws_win_gain: 40, is_hydrated: true
    }]
  }]);
  const singlePass = await querySinglePassBreakoutRadar(singlePassSql, { wid: 1, folderIdNum: null, windowParam: '24h' });
  assert.equal(singlePass.winningPins.length, 1);
  assert.equal(singlePass.winningPins[0].title, 'Damn Delicious® & Fresh');
  assert.equal(singlePass.winningPins[0].board_name, 'Quick & Easy');
  assert.equal(singlePass.winningPins[0].destination_url, '');
  assert.equal(singlePass.winningPins[0].image_url, 'https://i.pinimg.com/736x/ab.jpg');
  assert.equal(singlePass.winningPins[0].serp_keywords[0].keyword_text, 'Soup & Bread');
  assert.equal(singlePass.winningPins[0].serp_keywords[0].folders[0].folder_name, 'Fall & Winter');
  assert.equal(singlePass.winningPins[0].tracked_folders[0].folder_name, 'Chef & Co®');

  const sanitizedWinner = sanitizeWinningPinRow({
    pin_id: '1000000003', title: 'Cake &amp; Pie', board_name: 'Desserts &amp; More',
    destination_url: '&#106;avascript:alert(3)', image_url: 'https://i.pinimg.com/736x/cd.jpg'
  });
  assert.equal(sanitizedWinner.title, 'Cake & Pie');
  assert.equal(sanitizedWinner.board_name, 'Desserts & More');
  assert.equal(sanitizedWinner.destination_url, '');
  assert.equal(sanitizedWinner.image_url, 'https://i.pinimg.com/736x/cd.jpg');
}
