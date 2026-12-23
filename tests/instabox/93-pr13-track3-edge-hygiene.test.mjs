/**
 * tests/instabox/93-pr13-track3-edge-hygiene.test.mjs
 *
 * PR #13 Track 3 Behavioral & Hygiene Regression Suite (< 498 LOC, zero node:fs):
 *   1. 6-module acyclic ESM decomposition of `workers/wake-shield/src/` (each < 400 lines),
 *      exact `ShieldRateLimiter` DO class name, and all 8 named exports + `default` preserved.
 *   2. Unconditional anti-spoofing `x-pae-edge-auth` provenance header overwrite on EVERY
 *      proxied origin request (`cookie` vs `api_key`, defeating forged client headers) while
 *      preserving Edge CSRF defense and legitimate browser studio mutations.
 *   3. Internal `shield_probe` provenance marker stamped on BOTH internal origin `/api/health`
 *      polls (wake-status poll AND tunnel-readiness poll), while rejecting client-spoofed
 *      `shield_probe` headers on direct `/api/health` requests.
 *   4. `scripts/instabox/boot-sync.sh` compacted < 465 lines, LF-only, Git executable mode
 *      `100755`, valid bash syntax (`bash -n`), updated internal paths, and strict mode allowlist.
 *   5. Universal zero-exemption LOC hygiene enforcement (`< 400` LOC on `workers/wake-shield/src/*.mjs`,
 *      `< 500` LOC on `.github/actions/` and shell scripts under `scripts/`), while SQL migrations & `public/vendor/` stay LOC-exempt.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import vm from 'node:vm';

import wakeShieldDefault, {
  ShieldRateLimiter,
  _resetWakeShieldState,
  issueShieldCookieToken,
  verifyShieldCookieToken,
  serializeSafeJsonForScript,
  renderWakingHtml,
  renderLogoutConfirmHtml,
  renderOriginTimeoutHtml
} from '../../workers/wake-shield/src/index.mjs';
import { ShieldRateLimiter as DirectDoClass } from '../../workers/wake-shield/src/rate-limiter.mjs';
import {
  issueShieldCookieToken as directIssueCookie,
  verifyShieldCookieToken as directVerifyCookie
} from '../../workers/wake-shield/src/crypto-auth.mjs';
import {
  serializeSafeJsonForScript as directSerializeJson,
  renderAuthGateHtml,
  renderWakingHtml as directRenderWaking,
  renderLogoutConfirmHtml as directRenderLogout,
  renderOriginTimeoutHtml as directRenderTimeout
} from '../../workers/wake-shield/src/templates.mjs';
import {
  handleWakeStatusRequest,
  forwardAuthorizedOriginRequest
} from '../../workers/wake-shield/src/origin-proxy.mjs';
import { inspectRepositoryFileHygiene } from '../../scripts/lib/dag-file-hygiene.mjs';
import { verifyAcyclicModuleDag } from '../../scripts/check-module-dag.mjs';
import { TEST_API_KEY, TEST_SHIELD_PIN, makeTestApp, withMockedGlobalFetch, withTempSyntheticRepo } from '../helpers/mock-harness.mjs';

const WORKER_ENV = {
  SHIELD_PIN: 'track3-browser-pin-7741',
  API_SECRET_KEY: 'track3-origin-machine-secret-9920',
  INSTABOX_API_KEY: 'ibk_track3_test_token',
  INSTABOX_MACHINE_ID: 'm_track3_vm'
};

function resolveBashExecutable() {
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe', 'bash']
    : ['bash', '/bin/bash'];
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return bin;
  }
  return null;
}

function compileInlineScripts(html, label) {
  const matches = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
  let count = 0;
  for (const raw of matches) {
    const code = raw.replace(/^<script\b[^>]*>/i, '').replace(/<\/script>$/i, '');
    new vm.Script(code, { filename: `${label}-${count}.js` });
    count += 1;
  }
  return count;
}

describe('93. PR #13 Track 3 — Edge Worker 6-Module Split, Provenance Stamping & Universal 498-LOC Gate', () => {
  it('1. decomposes workers/wake-shield/src into 6 acyclic ESM modules (< 400 LOC each) preserving all 8 named exports + default', async () => {
    // Verify exact export surface & referential identity across all 6 modules
    assert.equal(typeof wakeShieldDefault?.fetch, 'function');
    assert.equal(typeof wakeShieldDefault?.scheduled, 'function');
    assert.equal(ShieldRateLimiter, DirectDoClass);
    assert.equal(ShieldRateLimiter.name, 'ShieldRateLimiter');
    assert.equal(typeof _resetWakeShieldState, 'function');
    assert.equal(issueShieldCookieToken, directIssueCookie);
    assert.equal(verifyShieldCookieToken, directVerifyCookie);
    assert.equal(serializeSafeJsonForScript, directSerializeJson);
    assert.equal(renderWakingHtml, directRenderWaking);
    assert.equal(renderLogoutConfirmHtml, directRenderLogout);
    assert.equal(renderOriginTimeoutHtml, directRenderTimeout);
    assert.equal(typeof handleWakeStatusRequest, 'function');
    assert.equal(typeof forwardAuthorizedOriginRequest, 'function');

    // Verify crypto token issuance, verification, expiry & tamper rejection
    const nowMs = 1_760_000_000_000;
    const token = await issueShieldCookieToken(WORKER_ENV.SHIELD_PIN, nowMs, 3600);
    assert.equal(await verifyShieldCookieToken(token, [WORKER_ENV.SHIELD_PIN], nowMs + 1000), true);
    assert.equal(await verifyShieldCookieToken(token, [WORKER_ENV.SHIELD_PIN], nowMs + 4_000_000), false);
    assert.equal(await verifyShieldCookieToken(token, ['wrong-secret'], nowMs + 1000), false);
    const tampered = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
    assert.equal(await verifyShieldCookieToken(tampered, [WORKER_ENV.SHIELD_PIN], nowMs + 1000), false);

    // Verify safe script JSON serializer & all 4 interstitial HTML templates + inline scripts
    const safeJson = serializeSafeJsonForScript({ xss: '</script><img&>' });
    assert.equal(safeJson.includes('<'), false);
    assert.equal(safeJson.includes('>'), false);
    assert.equal(safeJson.includes('&'), false);

    const authHtml = renderAuthGateHtml();
    assert.equal(compileInlineScripts(authHtml, 'wake-auth'), 1);
    const wakingHtml = renderWakingHtml({ state: 'resuming', phase: 'booting' });
    assert.equal(compileInlineScripts(wakingHtml, 'wake-screen'), 1);
    const logoutHtml = renderLogoutConfirmHtml();
    assert.ok(logoutHtml.includes('method="POST" action="/logout"'));
    const timeoutHtml = renderOriginTimeoutHtml(12345);
    assert.ok(timeoutHtml.includes('12345ms'));

    // Verify exact 6 modules under workers/wake-shield/src/, each < 400 lines, 0 SCCs, 0 CRLF/BOM
    const hygiene = inspectRepositoryFileHygiene(process.cwd());
    const workerModules = Object.keys(hygiene.firstPartyLineCounts)
      .filter((rel) => rel.startsWith('workers/wake-shield/src/'))
      .sort();
    assert.deepEqual(workerModules, [
      'workers/wake-shield/src/crypto-auth.mjs',
      'workers/wake-shield/src/index.mjs',
      'workers/wake-shield/src/origin-proxy.mjs',
      'workers/wake-shield/src/rate-limiter.mjs',
      'workers/wake-shield/src/scheduled-cron.mjs',
      'workers/wake-shield/src/templates.mjs'
    ]);
    for (const mod of workerModules) {
      const counts = hygiene.firstPartyLineCounts[mod];
      assert.ok(counts.newlines < 400 && counts.splitLines < 400, `${mod} must be strictly < 400 lines (got ${JSON.stringify(counts)})`);
    }

    const dagReport = verifyAcyclicModuleDag(process.cwd());
    assert.equal(dagReport.ok, true);
    assert.equal(dagReport.sccs.length, 0);
    assert.equal(dagReport.totalDeadExportCount, 0);
  });

  it('2. unconditionally overwrites x-pae-edge-auth on every proxied origin request while preserving Edge CSRF & studio mutations', async () => {
    _resetWakeShieldState();
    const validCookie = await issueShieldCookieToken(WORKER_ENV.SHIELD_PIN);
    const recorded = [];

    await withMockedGlobalFetch(async (reqOrUrl) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
      recorded.push({
        url: req.url,
        method: req.method,
        edgeAuth: req.headers.get('x-pae-edge-auth'),
        apiKey: req.headers.get('x-api-key'),
        cookie: req.headers.get('cookie')
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }, async () => {
      // (a) Browser cookie auth with forged x-pae-edge-auth: api_key -> overwritten to cookie
      const cookieGetRes = await wakeShieldDefault.fetch(
        new Request('https://app.hymum.com/api/folders', {
          method: 'GET',
          headers: {
            Cookie: `pae_shield_auth=${validCookie}`,
            'x-pae-edge-auth': 'api_key',
            'x-api-key': 'attacker-spoofed-key'
          }
        }),
        WORKER_ENV,
        {}
      );
      assert.equal(cookieGetRes.status, 200);
      assert.equal(recorded.at(-1).edgeAuth, 'cookie');
      assert.equal(recorded.at(-1).apiKey, WORKER_ENV.API_SECRET_KEY);

      // (b) Legitimate same-origin browser studio mutation with forged api_key header -> CSRF passes, stamped cookie
      const studioMutationRes = await wakeShieldDefault.fetch(
        new Request('https://app.hymum.com/api/folders', {
          method: 'POST',
          headers: {
            Cookie: `pae_shield_auth=${validCookie}`,
            Origin: 'https://app.hymum.com',
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/json',
            'x-pae-edge-auth': 'api_key'
          },
          body: JSON.stringify({ name: 'Spring Decor' })
        }),
        WORKER_ENV,
        {}
      );
      assert.equal(studioMutationRes.status, 200);
      assert.equal(recorded.at(-1).method, 'POST');
      assert.equal(recorded.at(-1).edgeAuth, 'cookie');
      assert.equal(recorded.at(-1).apiKey, WORKER_ENV.API_SECRET_KEY);

      // (c) Cross-origin browser mutation -> rejected 403 BEFORE reaching origin
      const beforeCsrfCount = recorded.length;
      const crossOriginRes = await wakeShieldDefault.fetch(
        new Request('https://app.hymum.com/api/folders', {
          method: 'POST',
          headers: {
            Cookie: `pae_shield_auth=${validCookie}`,
            Origin: 'https://evil.example',
            'Sec-Fetch-Site': 'cross-site',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ name: 'Evil' })
        }),
        WORKER_ENV,
        {}
      );
      assert.equal(crossOriginRes.status, 403);
      assert.equal(recorded.length, beforeCsrfCount);

      // (d) Machine x-api-key auth with forged x-pae-edge-auth: cookie -> overwritten to api_key
      const machineKeyRes = await wakeShieldDefault.fetch(
        new Request('https://app.hymum.com/api/cache/post-crawl-fanout', {
          method: 'POST',
          headers: {
            'x-api-key': WORKER_ENV.API_SECRET_KEY,
            'x-pae-edge-auth': 'cookie',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ workspace_id: 1 })
        }),
        WORKER_ENV,
        {}
      );
      assert.equal(machineKeyRes.status, 200);
      assert.equal(recorded.at(-1).edgeAuth, 'api_key');

      // (e) Machine Authorization Bearer auth with forged x-pae-edge-auth: cookie -> overwritten to api_key
      const bearerRes = await wakeShieldDefault.fetch(
        new Request('https://app.hymum.com/api/cache/invalidate', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${WORKER_ENV.API_SECRET_KEY}`,
            'x-pae-edge-auth': 'cookie',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ scopes: ['pins'] })
        }),
        WORKER_ENV,
        {}
      );
      assert.equal(bearerRes.status, 200);
      assert.equal(recorded.at(-1).edgeAuth, 'api_key');

      // (f) Direct client request to /api/health spoofing shield_probe -> overwritten to cookie / api_key
      const spoofedHealthCookie = await wakeShieldDefault.fetch(
        new Request('https://app.hymum.com/api/health', {
          method: 'GET',
          headers: {
            Cookie: `pae_shield_auth=${validCookie}`,
            'x-pae-edge-auth': 'shield_probe'
          }
        }),
        WORKER_ENV,
        {}
      );
      assert.equal(spoofedHealthCookie.status, 200);
      assert.equal(recorded.at(-1).edgeAuth, 'cookie');
    });

    // (g) End-to-end Wake-Shield -> live Fastify origin anti-spoofing verification on POST /api/cache/post-crawl-fanout
    const originApp = makeTestApp();
    const e2eEnv = { SHIELD_PIN: TEST_SHIELD_PIN, API_SECRET_KEY: TEST_API_KEY };
    const e2eCookie = await issueShieldCookieToken(TEST_SHIELD_PIN);
    try {
      await withMockedGlobalFetch(async (reqOrUrl) => {
        const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
        const u = new URL(req.url);
        const hdrs = Object.fromEntries(req.headers.entries());
        const bodyText = req.method !== 'GET' && req.method !== 'HEAD' ? await req.text() : undefined;
        const inj = await originApp.inject({ method: req.method, url: `${u.pathname}${u.search}`, headers: hdrs, payload: bodyText });
        return new Response(inj.body, { status: inj.statusCode, headers: { 'content-type': 'application/json' } });
      }, async () => {
        const forgedBrowser = await wakeShieldDefault.fetch(
          new Request('https://app.hymum.com/api/cache/post-crawl-fanout', {
            method: 'POST',
            headers: {
              Cookie: `pae_shield_auth=${e2eCookie}`,
              Origin: 'https://app.hymum.com',
              'Sec-Fetch-Site': 'same-origin',
              'Content-Type': 'application/json',
              'x-pae-edge-auth': 'api_key'
            },
            body: JSON.stringify({ workspace_id: 1 })
          }),
          e2eEnv,
          {}
        );
        assert.equal(forgedBrowser.status, 403, 'Origin must reject cookie-auth browser even when browser forged x-pae-edge-auth: api_key');

        const forgedMachine = await wakeShieldDefault.fetch(
          new Request('https://app.hymum.com/api/cache/post-crawl-fanout', {
            method: 'POST',
            headers: {
              'x-api-key': TEST_API_KEY,
              'x-pae-edge-auth': 'cookie',
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ workspace_id: 1 })
          }),
          e2eEnv,
          {}
        );
        assert.equal(forgedMachine.status, 200, 'Origin must accept API-key machine caller after edge overwrites forged cookie header to api_key');
      });
    } finally {
      await originApp.close();
    }
  });

  it('3. stamps x-pae-edge-auth: shield_probe on BOTH internal origin health polls (wake-status AND tunnel-readiness)', async () => {
    _resetWakeShieldState();
    const validCookie = await issueShieldCookieToken(WORKER_ENV.SHIELD_PIN);

    // Poll 1: Wake-status poll (GET /api/shield-wake-status)
    const wakeStatusPolls = [];
    await withMockedGlobalFetch(async (reqOrUrl) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
      wakeStatusPolls.push({
        url: req.url,
        edgeAuth: req.headers.get('x-pae-edge-auth'),
        apiKey: req.headers.get('x-api-key'),
        cookie: req.headers.get('cookie'),
        accept: req.headers.get('accept')
      });
      return new Response(JSON.stringify({ status: 'healthy' }), { status: 200 });
    }, async () => {
      const res = await wakeShieldDefault.fetch(
        new Request('https://app.hymum.com/api/shield-wake-status', {
          headers: {
            Cookie: `pae_shield_auth=${validCookie}`,
            'x-pae-edge-auth': 'api_key'
          }
        }),
        WORKER_ENV,
        {}
      );
      assert.equal(res.status, 200);
      assert.equal((await res.json()).ready, true);
    });
    assert.equal(wakeStatusPolls.length, 1);
    assert.ok(wakeStatusPolls[0].url.endsWith('/api/health'));
    assert.equal(wakeStatusPolls[0].edgeAuth, 'shield_probe');
    assert.equal(wakeStatusPolls[0].apiKey, WORKER_ENV.API_SECRET_KEY);
    assert.equal(wakeStatusPolls[0].cookie, null);
    assert.equal(wakeStatusPolls[0].accept, 'application/json');

    // Poll 2: Tunnel-readiness poll after initial 502 + safe GET retry preserves cookie provenance
    _resetWakeShieldState();
    let radarAttempts = 0;
    const tunnelFlow = [];
    await withMockedGlobalFetch(async (reqOrUrl) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
      tunnelFlow.push({
        url: req.url,
        edgeAuth: req.headers.get('x-pae-edge-auth'),
        apiKey: req.headers.get('x-api-key'),
        cookie: req.headers.get('cookie')
      });
      if (req.url.endsWith('/api/health')) {
        return new Response(JSON.stringify({ status: 'healthy' }), { status: 200 });
      }
      radarAttempts += 1;
      if (radarAttempts === 1) {
        return new Response('Bad Gateway', { status: 502 });
      }
      return new Response('<html>ok</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }, async () => {
      const res = await wakeShieldDefault.fetch(
        new Request('https://app.hymum.com/radar', {
          method: 'GET',
          headers: {
            Accept: 'text/html',
            Cookie: `pae_shield_auth=${validCookie}`,
            'x-pae-edge-auth': 'api_key'
          }
        }),
        WORKER_ENV,
        {}
      );
      assert.equal(res.status, 200);
    });
    assert.equal(tunnelFlow.length, 3);
    assert.equal(tunnelFlow[0].edgeAuth, 'cookie');
    assert.ok(tunnelFlow[1].url.endsWith('/api/health'));
    assert.equal(tunnelFlow[1].edgeAuth, 'shield_probe');
    assert.equal(tunnelFlow[1].apiKey, WORKER_ENV.API_SECRET_KEY);
    assert.equal(tunnelFlow[1].cookie, null);
    assert.equal(tunnelFlow[2].edgeAuth, 'cookie');
  });

  it('4. verifies scripts/instabox/boot-sync.sh is < 465 lines, LF-only, Git mode 100755, valid bash syntax, and self-consistent paths', () => {
    const hygiene = inspectRepositoryFileHygiene(process.cwd());
    const bootCounts = hygiene.firstPartyLineCounts['scripts/instabox/boot-sync.sh'];
    assert.ok(bootCounts, 'scripts/instabox/boot-sync.sh must be scanned under first-party LOC hygiene');
    assert.ok(bootCounts.newlines < 465 && bootCounts.splitLines <= 465, `scripts/instabox/boot-sync.sh must be < 465 lines (got ${JSON.stringify(bootCounts)})`);
    assert.equal(hygiene.crlfViolations.includes('scripts/instabox/boot-sync.sh'), false);
    assert.equal(hygiene.bomViolations.includes('scripts/instabox/boot-sync.sh'), false);

    const gitWorkTree = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
    if (gitWorkTree.status === 0 && gitWorkTree.stdout.trim() === 'true') {
      const lsOut = execFileSync('git', ['ls-files', '-s', 'scripts/instabox/boot-sync.sh'], { encoding: 'utf8' }).trim();
      assert.match(lsOut, /^100755\s+[0-9a-f]{40,64}\s+0\tscripts\/instabox\/boot-sync\.sh$/, `Expected Git mode 100755, got: ${lsOut}`);
    }

    const bashBin = resolveBashExecutable();
    assert.ok(bashBin, 'Bash executable must be available for shell syntax verification');
    const syntaxCheck = spawnSync(bashBin, ['-n', 'scripts/instabox/boot-sync.sh'], { encoding: 'utf8' });
    assert.equal(syntaxCheck.status, 0, `bash -n failed: ${syntaxCheck.stderr}`);

    const staleRefCheck = spawnSync(bashBin, ['-c', 'grep -n "instabox-boot-sync\\.sh" scripts/instabox/boot-sync.sh'], { encoding: 'utf8' });
    assert.equal(staleRefCheck.status, 1, `Found stale scripts/instabox-boot-sync.sh references:\n${staleRefCheck.stdout}`);

    const relocatedRefCheck = spawnSync(bashBin, ['-c', 'grep -c "scripts/instabox/boot-sync\\.sh" scripts/instabox/boot-sync.sh'], { encoding: 'utf8' });
    assert.equal(relocatedRefCheck.status, 0);
    assert.ok(Number(relocatedRefCheck.stdout.trim()) >= 7, 'Expected all internal self-references updated to scripts/instabox/boot-sync.sh');

    const uptimeCheck = spawnSync(bashBin, ['scripts/instabox/boot-sync.sh', '--check-uptime'], { encoding: 'utf8' });
    assert.equal(uptimeCheck.status, 0, `--check-uptime failed: ${uptimeCheck.stderr}`);

    const invalidMode = spawnSync(bashBin, ['scripts/instabox/boot-sync.sh', '--unknown-flag'], { encoding: 'utf8' });
    assert.equal(invalidMode.status, 2, 'Invalid mode must fail closed with exit code 2');
  });

  it('5. enforces < 400 LOC on workers/wake-shield/src/*.mjs and <= 418 NL on .github/actions/** & scripts/**/*.sh while keeping SQL migrations & public/vendor/** LOC-exempt', async () => {
    const makeMjs = (n) => `${Array.from({ length: n }, (_, i) => `const x${i} = ${i};`).join('\n')}\n`;
    const makeSh = (n) => `#!/usr/bin/env bash\n${Array.from({ length: n - 1 }, (_, i) => `echo "${i}"`).join('\n')}\n`;
    const longSql = `${Array.from({ length: 700 }, (_, i) => `-- sql ${i}`).join('\n')}\n`;
    const longVendor = `${Array.from({ length: 700 }, (_, i) => `/* v ${i} */`).join('\n')}\n`;

    await withTempSyntheticRepo('pae-track3-hygiene-', {
      'workers/wake-shield/src/ok.mjs': makeMjs(398),
      'workers/wake-shield/src/too-big.mjs': makeMjs(399),
      '.github/actions/local/ok.mjs': makeMjs(418),
      '.github/actions/local/too-big.mjs': makeMjs(419),
      'scripts/ok-hook.sh': makeSh(418),
      'scripts/too-big-hook.sh': makeSh(419),
      'scripts/nested/too-big-nested.sh': makeSh(419),
      'scripts/migrations/001_big.sql': longSql,
      'scripts/migrations/002_crlf.sql': 'SELECT 1;\r\n',
      'public/vendor/big.js': longVendor,
      'public/vendor/bom.js': '\uFEFFwindow.z = 1;\n'
    }, (tmpRoot) => {
      const report = inspectRepositoryFileHygiene(tmpRoot);
      assert.equal(report.locViolations.some((v) => v.startsWith('workers/wake-shield/src/ok.mjs')), false);
      assert.ok(report.locViolations.some((v) => v.startsWith('workers/wake-shield/src/too-big.mjs')));
      assert.equal(report.locViolations.some((v) => v.startsWith('.github/actions/local/ok.mjs')), false);
      assert.ok(report.locViolations.some((v) => v.startsWith('.github/actions/local/too-big.mjs')));
      assert.equal(report.locViolations.some((v) => v.startsWith('scripts/ok-hook.sh')), false);
      assert.ok(report.locViolations.some((v) => v.startsWith('scripts/too-big-hook.sh')));
      assert.ok(report.locViolations.some((v) => v.startsWith('scripts/nested/too-big-nested.sh')));
      assert.equal(report.locViolations.some((v) => v.includes('scripts/migrations/')), false);
      assert.equal(report.locViolations.some((v) => v.includes('public/vendor/')), false);
      assert.ok(report.crlfViolations.includes('scripts/migrations/002_crlf.sql'));
      assert.ok(report.bomViolations.includes('public/vendor/bom.js'));
    });
  });
});
