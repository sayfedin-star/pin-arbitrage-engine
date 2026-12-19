/**
 * tests/17-phase5-release-hardening.test.mjs
 *
 * Phase 5 V5 Release Hardening regression suite:
 *   (a) `POST /campaigns/:folderId/keywords` -> 405 (`Allow: GET, HEAD, OPTIONS`), retired aliases
 *       (`/campaigns/:id/inbox`, `/pulse`, `/pins/:id`) & invalid room -> 404, and HTTP 415 -> `UNSUPPORTED_MEDIA_TYPE`
 *   (b) `/vendor/*` local assets return 200 with immutable cache headers, weak ETags, `Vary: Accept-Encoding`,
 *       304, `HEAD` parity, real Brotli & Gzip decompression parity, AuthGate boundaries, all 10 SSR pages
 *       emit 0 third-party CDN tags & 0 `tailwind.config`, and `verifyVendorTailwindCoverage()` passes
 *   (c) CSP header allows `'self'`, `'unsafe-inline'`, `'unsafe-eval'`, Google Fonts, and `pinimg.com` images
 *       while omitting `cdn.tailwindcss.com`, `cdn.jsdelivr.net`, and `unpkg.com`
 *   (d) `src/lib/ci-redaction.mjs` + fleet step summaries strip plaintext keywords/handles/folders/domains
 *   (e) `verifyAcyclicModuleDag()` universal `< 500 LOC` + `0-CRLF` + `0-BOM` gate across all scopes & boundaries
 *   (f) Stage 2 remediation regressions (CSS selector boundary, CI matrix & src log privacy, ci.yml contract,
 *       creator barrier retry, strict workspace ID validation, NULL velocity & signed delta preservation)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

import {
  buildPageHtmlHeaders,
  RESERVED_KEYWORD_SLUGS,
  jsonResponse
} from '../src/http/security-and-response.mjs';
import { renderSharedDocumentHead } from '../src/ui/shared-head.mjs';
import { getVendorAsset, getVendorAssetUrl } from '../src/ui/shell-asset.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getLoginPageHtml } from '../src/ui/login/index.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { getWatchlistPageHtml } from '../src/ui/watchlist/index.mjs';
import { verifyVendorTailwindCoverage, verifyVendorIconSprite } from '../scripts/build-ui-css.mjs';
import { verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import { buildDispatchStepSummaryMarkdown } from '../scripts/lib/creator-fleet-reports.mjs';
import {
  isCiRedactionEnabled,
  formatOpaqueIdList,
  formatOpaqueShardLabel,
  redactKeyword,
  redactCreator,
  redactFolder,
  redactDomain,
  redactText
} from '../src/lib/ci-redaction.mjs';
import { TEST_API_KEY, makeTestApp, withTempSyntheticRepo } from './helpers/mock-harness.mjs';
import {
  runTailwindSelectorBoundaryTests,
  runCiPrivacyMatrixAndWorkflowContractTests,
  runCreatorBarrierRetryTest,
  runNullVelocityAndSignedDeltaTests
} from './helpers/t17-phase5-remediation-tests.mjs';
import { runStage2Round2RegressionTests } from './helpers/t17-phase5-round2-tests.mjs';
import {
  runLiveVerifierEmptyAndPopulatedTests,
  runCreatorTargetRoutingRegressionTests
} from './helpers/t17-commit8-verifier-and-routing-tests.mjs';
import { runCommit8AuditClosureTests } from './helpers/t17-commit8-audit-closure-tests.mjs';

describe('17. Phase 5 Release Hardening — HTTP 405/415, Vendored UI Assets, CSP, CI Redaction & Universal Hygiene Gate', () => {
  it('(a) returns 405 with Allow: GET, HEAD, OPTIONS on POST /campaigns/:folderId/keywords, 404 on retired aliases & bogus room, and 415 UNSUPPORTED_MEDIA_TYPE', async () => {
    let capturedCode = null;
    let capturedPayload = null;
    const mockReply = {
      sent: false,
      code(c) { capturedCode = c; return this; },
      header() { return this; },
      getHeader() { return undefined; },
      send(p) { capturedPayload = p; this.sent = true; return this; }
    };
    jsonResponse({ message: 'Unsupported media type' }, 415, 0, null, mockReply);
    assert.equal(capturedCode, 415);
    assert.equal(capturedPayload?.success, false);
    assert.equal(capturedPayload?.error, 'UNSUPPORTED_MEDIA_TYPE');

    const app = makeTestApp();
    const authHeaders = { 'x-api-key': TEST_API_KEY };
    try {
      const activeRoomPost = await app.inject({
        method: 'POST',
        url: '/campaigns/42/keywords',
        headers: authHeaders
      });
      assert.equal(activeRoomPost.statusCode, 405, 'POST /campaigns/42/keywords must return 405 Method Not Allowed');
      assert.equal(activeRoomPost.headers.allow, 'GET, HEAD, OPTIONS');
      assert.equal(activeRoomPost.json().error, 'METHOD_NOT_ALLOWED');
      assert.match(String(activeRoomPost.headers['cache-control'] || ''), /no-store/i);

      for (const [method, url] of [
        ['GET', '/campaigns/42/inbox'],
        ['POST', '/campaigns/42/inbox'],
        ['GET', '/pulse'],
        ['GET', '/pins/900000001234']
      ]) {
        const retiredRes = await app.inject({ method, url, headers: authHeaders });
        assert.equal(retiredRes.statusCode, 404, `Retired SSR alias ${method} ${url} must return 404`);
        assert.match(String(retiredRes.headers['cache-control'] || ''), /no-store/i);
      }

      const bogusRoom = await app.inject({
        method: 'POST',
        url: '/campaigns/42/bogus',
        headers: authHeaders
      });
      assert.equal(bogusRoom.statusCode, 404, 'Unsupported campaign room must return 404, not 405');

      const unsupportedRes = await app.inject({
        method: 'POST',
        url: '/api/folders',
        headers: {
          ...authHeaders,
          'content-type': 'application/xml'
        },
        payload: '<folder name="bad"/>'
      });
      assert.equal(unsupportedRes.statusCode, 415, 'Non-JSON POST to JSON route must return 415');
      const body = unsupportedRes.json();
      assert.equal(body.success, false);
      assert.equal(body.error, 'UNSUPPORTED_MEDIA_TYPE');
    } finally {
      await app.close();
    }
  });

  it('(b) serves /vendor/* with immutable cache, Vary, ETags, 304, HEAD, real Brotli/Gzip parity, AuthGate bounds, and 0 external CDNs across all 10 SSR pages', async () => {
    assert.equal(RESERVED_KEYWORD_SLUGS.has('vendor'), true, 'RESERVED_KEYWORD_SLUGS must include vendor');

    const tailwindCoverage = verifyVendorTailwindCoverage(process.cwd());
    assert.equal(tailwindCoverage.ok, true, `Vendored Tailwind CSS missing utilities: ${JSON.stringify(tailwindCoverage.missingUtilities)}`);
    assert.equal(tailwindCoverage.hasCR, false);
    assert.equal(tailwindCoverage.hasBom, false);
    assert.equal(tailwindCoverage.hasGeist, true);
    assert.equal(tailwindCoverage.hasJetBrainsMono, true);
    assert.equal(tailwindCoverage.hasDarkSelector, true);

    const iconCoverage = verifyVendorIconSprite(process.cwd());
    assert.equal(iconCoverage.ok, true, `Vendored SVG icon sprite failed: ${JSON.stringify(iconCoverage)}`);
    assert.equal(iconCoverage.legacyLucideRefs.length, 0);
    assert.equal(iconCoverage.legacyLucideFilePresent, false);

    const headHtml = renderSharedDocumentHead({
      title: 'Hardening Test'
    });
    assert.equal(headHtml.includes('cdn.tailwindcss.com'), false);
    assert.equal(headHtml.includes('cdn.jsdelivr.net'), false);
    assert.equal(headHtml.includes('unpkg.com'), false);
    assert.equal(headHtml.includes('tailwind.config'), false);
    assert.equal(headHtml.includes('lucide.min.js'), false);
    assert.ok(headHtml.includes(getVendorAssetUrl('tailwind.css')));
    assert.ok(headHtml.includes(getVendorAssetUrl('pae-icons.svg')));
    assert.ok(headHtml.includes(getVendorAssetUrl('alpine.min.js')));

    for (const [label, html] of [
      ['radar', getRadarPageHtml()],
      ['dashboard', getDashboardHtml()],
      ['keywords', getKeywordsPageHtml()],
      ['login', getLoginPageHtml()],
      ['domains', getDomainsPageHtml()],
      ['folders', getCampaignFoldersPageHtml()],
      ['newborn', getNewbornPageHtml()],
      ['pin-details', getPinDetailPageHtml('1098245059167667976')],
      ['settings', getSettingsPageHtml()],
      ['watchlist', getWatchlistPageHtml()]
    ]) {
      assert.equal(html.includes('cdn.tailwindcss.com'), false, `${label} HTML must not include cdn.tailwindcss.com`);
      assert.equal(html.includes('cdn.jsdelivr.net'), false, `${label} HTML must not include cdn.jsdelivr.net`);
      assert.equal(html.includes('unpkg.com'), false, `${label} HTML must not include unpkg.com`);
      assert.equal(html.includes('tailwind.config'), false, `${label} HTML must not include inline tailwind.config`);
    }

    const app = makeTestApp();
    try {
      const unauthRadar = await app.inject({ method: 'GET', url: '/radar' });
      assert.equal(unauthRadar.statusCode, 302);
      assert.ok(String(unauthRadar.headers.location || '').startsWith('/login'));

      const unauthLogin = await app.inject({ method: 'GET', url: '/login' });
      assert.equal(unauthLogin.statusCode, 200);
      assert.ok(String(unauthLogin.headers['content-security-policy'] || '').includes("script-src 'self'"));
      assert.ok(unauthLogin.body.includes('/vendor/tailwind.css'));

      const unauthApi = await app.inject({ method: 'GET', url: '/api/folders' });
      assert.equal(unauthApi.statusCode, 401);

      const unauthVendorPost = await app.inject({ method: 'POST', url: '/vendor/tailwind.css' });
      assert.equal(unauthVendorPost.statusCode, 401, 'POST /vendor/* must remain auth-gated');

      const nestedVendor = await app.inject({ method: 'GET', url: '/vendor/tailwind.css/extra' });
      assert.equal(nestedVendor.statusCode, 302, 'Nested /vendor/* path must not bypass AuthGate');

      for (const [fileName, expectedContentType] of [
        ['tailwind.css', /text\/css/i],
        ['pae-icons.svg', /image\/svg\+xml/i],
        ['alpine.min.js', /application\/javascript/i]
      ]) {
        const meta = getVendorAsset(fileName);
        assert.ok(meta && meta.byteLength > 1024, `${fileName} must be preloaded in memory`);

        const brRes = await app.inject({
          method: 'GET',
          url: meta.url,
          headers: { 'accept-encoding': 'br, gzip' }
        });
        assert.equal(brRes.statusCode, 200);
        assert.match(String(brRes.headers['content-type'] || ''), expectedContentType);
        assert.equal(brRes.headers['cache-control'], 'public, max-age=31536000, immutable');
        assert.equal(brRes.headers.etag, meta.etag);
        assert.equal(brRes.headers['content-encoding'], 'br');
        assert.match(String(brRes.headers.vary || ''), /Accept-Encoding/i);
        assert.equal(Buffer.compare(zlib.brotliDecompressSync(brRes.rawPayload), meta.buf), 0, `${fileName} br payload must match disk`);

        const gzRes = await app.inject({
          method: 'GET',
          url: meta.url,
          headers: { 'accept-encoding': 'gzip' }
        });
        assert.equal(gzRes.statusCode, 200);
        assert.equal(gzRes.headers['content-encoding'], 'gzip');
        assert.match(String(gzRes.headers.vary || ''), /Accept-Encoding/i);
        assert.equal(Buffer.compare(zlib.gunzipSync(gzRes.rawPayload), meta.buf), 0, `${fileName} gzip payload must match disk`);

        const unpinnedRes = await app.inject({ method: 'GET', url: `/vendor/${fileName}` });
        assert.equal(unpinnedRes.statusCode, 200);
        assert.match(String(unpinnedRes.headers['cache-control'] || ''), /must-revalidate/i);
        assert.equal(Buffer.compare(unpinnedRes.rawPayload, meta.buf), 0, `${fileName} identity payload must match disk`);

        const staleVersionRes = await app.inject({ method: 'GET', url: `/vendor/${fileName}?v=wrong` });
        assert.equal(staleVersionRes.statusCode, 200);
        assert.match(String(staleVersionRes.headers['cache-control'] || ''), /must-revalidate/i);

        const notModRes = await app.inject({
          method: 'GET',
          url: meta.url,
          headers: { 'if-none-match': meta.etag, 'accept-encoding': 'br' }
        });
        assert.equal(notModRes.statusCode, 304);
        assert.match(String(notModRes.headers.vary || ''), /Accept-Encoding/i, '304 must preserve Vary: Accept-Encoding');

        const headRes = await app.inject({
          method: 'HEAD',
          url: meta.url,
          headers: { 'accept-encoding': 'br' }
        });
        assert.equal(headRes.statusCode, 200);
        assert.equal(headRes.rawPayload.length, 0);
        assert.match(String(headRes.headers.vary || ''), /Accept-Encoding/i, 'HEAD must emit Vary: Accept-Encoding');
        assert.equal(headRes.headers['content-encoding'], 'br');
        assert.equal(Number(headRes.headers['content-length']), brRes.rawPayload.length, 'HEAD Content-Length must match GET br length');
      }

      const missingVendor = await app.inject({ method: 'GET', url: '/vendor/does-not-exist.js' });
      assert.equal(missingVendor.statusCode, 404);
    } finally {
      await app.close();
    }
  });

  it('(c) enforces browser-safe CSP allowing self/unsafe-inline/unsafe-eval, Google Fonts, and pinimg images while blocking third-party script CDNs', async () => {
    const staticCsp = String(buildPageHtmlHeaders()['Content-Security-Policy'] || '');
    assert.equal(staticCsp.includes('cdn.tailwindcss.com'), false);
    assert.equal(staticCsp.includes('cdn.jsdelivr.net'), false);
    assert.equal(staticCsp.includes('unpkg.com'), false);
    assert.match(staticCsp, /script-src 'self' 'unsafe-inline' 'unsafe-eval' https:\/\/static\.cloudflareinsights\.com;/);
    assert.match(staticCsp, /style-src 'self' 'unsafe-inline' https:\/\/fonts\.googleapis\.com;/);
    assert.match(staticCsp, /font-src 'self' https:\/\/fonts\.gstatic\.com data:;/);
    assert.match(staticCsp, /img-src 'self' data: blob: https:;/);
    assert.match(staticCsp, /connect-src 'self' https:\/\/cloudflareinsights\.com https:\/\/static\.cloudflareinsights\.com;/);

    const app = makeTestApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/radar',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(res.statusCode, 200);
      assert.equal(String(res.headers['content-security-policy'] || ''), staticCsp);
    } finally {
      await app.close();
    }
  });

  it('(d) strips plaintext keywords, handles, folders, and publisher domains across ci-redaction.mjs and fleet step summaries', () => {
    const ciEnv = { GITHUB_ACTIONS: 'true' };
    const explicitEnv = { PAE_CI_REDACT: 'true' };
    const localEnv = { GITHUB_ACTIONS: '', PAE_CI_REDACT: '' };

    assert.equal(isCiRedactionEnabled(ciEnv), true);
    assert.equal(isCiRedactionEnabled(explicitEnv), true);
    assert.equal(isCiRedactionEnabled(localEnv), false);

    assert.equal(formatOpaqueIdList([128, 312, 419, 501], { label: 'Keywords', maxVisible: 2 }), 'Keywords: 4 (#128, #312, +2)');
    assert.equal(
      formatOpaqueShardLabel({ slot: 1, total: 20, count: 6, unit: 'kw', extra: 'Top 20' }),
      'Shard 01/20 (6 kw · Top 20)'
    );

    assert.equal(redactKeyword('secret patio recipe', { id: 42, env: ciEnv }), 'Keyword #42');
    assert.equal(redactKeyword('secret patio recipe', { env: explicitEnv }), '[redacted-keyword]');
    assert.equal(redactKeyword('secret patio recipe', { force: true }), '[redacted-keyword]');
    assert.equal(redactKeyword('secret patio recipe', { id: 42, env: localEnv }), '"secret patio recipe" (#42)');
    assert.equal(redactCreator('@secretCreator99', { id: 7, env: ciEnv }), 'Creator #7');
    assert.equal(redactCreator('@secretCreator99', { env: ciEnv }), '[redacted-creator]');
    assert.equal(redactFolder('Q4 Secret Niche', { id: 9, env: ciEnv }), 'Folder #9');
    assert.equal(redactFolder('Q4 Secret Niche', { env: ciEnv }), '[redacted-folder]');
    assert.equal(redactDomain('my-secret-money-blog.com', { id: 15, env: ciEnv }), 'Domain #15');
    assert.equal(redactDomain('my-secret-money-blog.com', { env: ciEnv }), '[redacted-domain]');

    const explicitScrubbed = redactText('Crawling "keto crockpot" in "Secret Niche Q4" for @nichecreator on myblog.com via i.pinimg.com', {
      keywords: ['keto crockpot'],
      folders: ['Secret Niche Q4'],
      handles: ['nichecreator'],
      domains: ['myblog.com'],
      env: ciEnv
    });
    assert.equal(explicitScrubbed.includes('keto crockpot'), false);
    assert.equal(explicitScrubbed.includes('Secret Niche Q4'), false);
    assert.equal(explicitScrubbed.includes('nichecreator'), false);
    assert.equal(explicitScrubbed.includes('myblog.com'), false);
    assert.equal(explicitScrubbed.includes('i.pinimg.com'), true);

    const genericScrubbed = redactText(
      'Failed @hidden_creator on hidden.co.uk, secret.nl, amzn.to, bit.ly, recipes.food, pinterest.com.evil.com via api.pinterest.com',
      { env: ciEnv }
    );
    for (const leak of ['@hidden_creator', 'hidden.co.uk', 'secret.nl', 'amzn.to', 'bit.ly', 'recipes.food', 'evil.com']) {
      assert.equal(genericScrubbed.includes(leak), false, `Generic redactText must scrub "${leak}"`);
    }
    assert.equal(genericScrubbed.includes('[redacted-domain].uk'), false, 'Multi-part .co.uk must redact as one token');
    assert.equal(genericScrubbed.includes('api.pinterest.com'), true);

    const dispatchMd = buildDispatchStepSummaryMarkdown({
      mode: 'single_account_swarm',
      matrixTasks: [{ worker_slot: 1, worker_total: 2, display_label: 'Shard 01/02 (Creator #7 · sharded_boards)', mode: 'single_account_swarm', accounts_count: 1 }],
      summaryDetails: { mode: 'Single-Account Distributed Swarm', targetAccount: 'Creator #7', accountId: 7, runnersAssigned: 1 }
    });
    assert.ok(dispatchMd.includes('Creator #7'));
    assert.equal(dispatchMd.includes('@secretCreator99'), false);
  });

  it('(e) enforces permanently locked Wave-4 <= 418 NL (prod/scripts/shell) / <= 490 NL (tests), 0-CRLF, and 0-BOM gate with exact 418/419 & 490/491 boundaries', async () => {
    const makeLines = (newlineCount, exportName) =>
      `${Array.from({ length: newlineCount - 1 }, (_, i) => `const line${i} = ${i};`).join('\n')}\nexport const ${exportName} = line0;\n`;
    const passBoundary = makeLines(418, 'ok418'); // 418 newlines -> PASS
    const failBoundary = makeLines(419, 'bad419'); // 419 newlines -> FAIL
    const shellPassBoundary = `#!/usr/bin/env bash\n${Array.from({ length: 417 }, (_, i) => `echo "ok_${i}"`).join('\n')}\n`;
    const shellFailBoundary = `#!/usr/bin/env bash\n${Array.from({ length: 418 }, (_, i) => `echo "bad_${i}"`).join('\n')}\n`;
    const vendorLongLfOnly = `${Array.from({ length: 650 }, (_, i) => `/* vendor ${i} */`).join('\n')}\n`;
    const migrationLongLfOnly = `${Array.from({ length: 650 }, (_, i) => `-- migration line ${i}`).join('\n')}\n`;

    await withTempSyntheticRepo('pae-phase5-hygiene-', {
      'src/boundary-ok.mjs': passBoundary,
      'src/boundary-fail.mjs': failBoundary,
      'scripts/script-too-big.mjs': failBoundary,
      'scripts/boot-ok.sh': shellPassBoundary,
      'scripts/boot-too-big.sh': shellFailBoundary,
      'scripts/boot-crlf.sh': '#!/usr/bin/env bash\r\necho crlf\r\n',
      'scripts/migrations/001_immutable_long.sql': migrationLongLfOnly,
      'scripts/migrations/002_bad_crlf.sql': 'SELECT 1;\r\n',
      'public/pae-shell.js': `${Array.from({ length: 419 }, (_, i) => `var s${i} = ${i};`).join('\n')}\n`,
      'public/extra.js': `${Array.from({ length: 419 }, (_, i) => `var e${i} = ${i};`).join('\n')}\n`,
      'workers/custom/index.mjs': failBoundary,
      'workers/wake-shield/src/index.mjs': `${Array.from({ length: 399 }, (_, i) => `const w${i} = ${i};`).join('\n')}\n`,
      'tests/test-ok.test.mjs': `${Array.from({ length: 490 }, (_, i) => `const tok${i} = ${i};`).join('\n')}\n`,
      'tests/test-too-big.test.mjs': `${Array.from({ length: 491 }, (_, i) => `const t${i} = ${i};`).join('\n')}\n`,
      'src/crlf-bad.mjs': 'export const a = 1;\r\n',
      'src/bom-bad.mjs': '\uFEFFexport const b = 2;\n',
      '.github/workflows/bad.yml': 'name: Bad\r\n',
      'public/vendor/long-ok.css': vendorLongLfOnly,
      'public/vendor/bad-crlf.js': 'window.x = 1;\r\n',
      'public/vendor/bad-bom.js': '\uFEFFwindow.y = 2;\n',
      'tests/use-all.test.mjs': "import { ok418 } from '../src/boundary-ok.mjs';\nimport { bad419 } from '../src/boundary-fail.mjs';\nimport { a } from '../src/crlf-bad.mjs';\nimport { b } from '../src/bom-bad.mjs';\nvoid ok418; void bad419; void a; void b;\n"
    }, (tmpRoot) => {
      const report = verifyAcyclicModuleDag(tmpRoot);
      assert.equal(report.ok, false);
      assert.equal(report.locViolations.some((v) => v.startsWith('src/boundary-ok.mjs')), false, '418 newlines must pass');
      assert.ok(report.locViolations.some((v) => v.startsWith('src/boundary-fail.mjs')), '419 newlines must fail');
      assert.ok(report.locViolations.some((v) => v.startsWith('scripts/script-too-big.mjs')), 'scripts/ > 418 NL must fail');
      assert.equal(report.locViolations.some((v) => v.startsWith('scripts/boot-ok.sh')), false, '418-newline shell script must pass');
      assert.ok(report.locViolations.some((v) => v.startsWith('scripts/boot-too-big.sh')), 'scripts/*.sh > 418 NL must fail (zero exemptions)');
      assert.ok(report.locViolations.some((v) => v.startsWith('public/pae-shell.js')), 'public/pae-shell.js > 418 NL must fail');
      assert.ok(report.locViolations.some((v) => v.startsWith('public/extra.js')), 'public/extra.js > 418 NL must fail');
      assert.ok(report.locViolations.some((v) => v.startsWith('workers/custom/index.mjs')), 'workers/custom/ > 418 NL must fail');
      assert.ok(report.locViolations.some((v) => v.startsWith('workers/wake-shield/src/index.mjs')), 'workers/wake-shield/* > 398 NL must fail (zero exemptions)');
      assert.equal(report.locViolations.some((v) => v.startsWith('tests/test-ok.test.mjs')), false, 'tests/ 490 NL must pass');
      assert.ok(report.locViolations.some((v) => v.startsWith('tests/test-too-big.test.mjs')), 'tests/ > 490 NL must fail');
      assert.equal(report.locViolations.some((v) => v.includes('public/vendor/')), false, 'public/vendor/* must stay exempt from LOC cap');
      assert.equal(report.locViolations.some((v) => v.includes('scripts/migrations/')), false, 'immutable SQL migrations must stay exempt from LOC cap');
      assert.ok(report.crlfViolations.includes('src/crlf-bad.mjs'));
      assert.ok(report.crlfViolations.includes('scripts/boot-crlf.sh'));
      assert.ok(report.crlfViolations.includes('scripts/migrations/002_bad_crlf.sql'));
      assert.ok(report.crlfViolations.includes('public/vendor/bad-crlf.js'));
      assert.ok(report.crlfViolations.includes('.github/workflows/bad.yml'));
      assert.ok(report.bomViolations.includes('src/bom-bad.mjs'));
      assert.ok(report.bomViolations.includes('public/vendor/bad-bom.js'));
    });

    const liveReport = verifyAcyclicModuleDag(process.cwd());
    assert.equal(liveReport.locViolations.length, 0, `Live repo LOC violations: ${liveReport.locViolations.join(', ')}`);
    assert.equal(liveReport.crlfViolations.length, 0, `Live repo CRLF violations: ${liveReport.crlfViolations.join(', ')}`);
    assert.equal(liveReport.bomViolations.length, 0, `Live repo BOM violations: ${liveReport.bomViolations.join(', ')}`);
    assert.equal(liveReport.ok, true);
  });

  it('(f) enforces Tailwind selector boundaries, CI matrix/log redaction, ci.yml contract, barrier retry, and NULL velocity preservation', async () => {
    runTailwindSelectorBoundaryTests();
    await runCiPrivacyMatrixAndWorkflowContractTests();
    await runCreatorBarrierRetryTest();
    await runNullVelocityAndSignedDeltaTests();
  });

  it('(g) enforces Stage 2 Round 2 SQL-shape, NOT NULL rollup safety, hydration KPI parity, null-last sorting, and auto_cycle forwarding', async () => {
    await runStage2Round2RegressionTests();
  });

  it('(h) enforces Commit #8 live verifier empty+populated DB parity, Stage 0 empty-DB fleet dispatch, creator target routing, and all P1/P2/P3 closures', async () => {
    await runLiveVerifierEmptyAndPopulatedTests();
    await runCreatorTargetRoutingRegressionTests();
    await runCommit8AuditClosureTests();
  });
});
