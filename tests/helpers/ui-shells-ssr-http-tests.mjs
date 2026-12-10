/**
 * tests/helpers/ui-shells-ssr-http-tests.mjs
 *
 * Extracted live Fastify `app.inject()` SSR/CSP/ETag/304/404/405/XSS suite
 * and live static/DAG fail-closed verification tests.
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';

import { getClientJsAsset } from '../../src/ui/client-assets.mjs';
import { getRadarPageHtml } from '../../src/ui/radar/index.mjs';
import { getDashboardHtml } from '../../src/ui/dashboard/index.mjs';
import { getKeywordsPageHtml } from '../../src/ui/keywords/index.mjs';
import { getDomainsPageHtml } from '../../src/ui/domains/index.mjs';
import { getPinDetailPageHtml } from '../../src/ui/pin-details/index.mjs';
import { getCampaignFoldersPageHtml } from '../../src/ui/folders/index.mjs';
import { getNewbornPageHtml } from '../../src/ui/newborn/index.mjs';
import { getWatchlistPageHtml } from '../../src/ui/watchlist/index.mjs';
import { getSettingsPageHtml } from '../../src/ui/settings/index.mjs';
import { getLoginPageHtml } from '../../src/ui/login/index.mjs';
import { runSyntaxAndTemplateChecks } from '../../scripts/check-syntax-and-templates.mjs';
import { verifyAcyclicModuleDag } from '../../scripts/check-module-dag.mjs';
import { TEST_API_KEY, makeTestApp, withTempSyntheticRepo } from './mock-harness.mjs';

export async function runFastifySsrAndAssetHttpTests() {
  const app = makeTestApp();
  const authHeaders = { 'x-api-key': TEST_API_KEY };
  try {
    for (const [method, url] of [
      ['GET', '/api/crawl-status'],
      ['GET', '/api/settings/cookie'],
      ['POST', '/api/settings/cookie'],
      ['GET', '/api/newborn/cookie'],
      ['POST', '/api/newborn/cookie'],
      ['GET', '/api/newborn/profiles'],
      ['GET', '/api/creators/pinarchive-overview'],
      ['GET', '/assets/js/pulse.js'],
      ['GET', '/keywords/discovery'],
      ['GET', '/folders/42/pulse'],
      ['GET', '/campaigns/42/pulse'],
      ['GET', '/accounts'],
      ['GET', '/newborn'],
      ['GET', '/admin']
    ]) {
      const res = await app.inject({ method, url, headers: authHeaders });
      assert.equal(res.statusCode, 404, `${method} ${url} must return 404`);
    }

    const phase4bAndCoreSsr = [
      '/domains/example.com', '/radar', '/pulse', '/creators',
      '/keywords', '/campaigns', '/campaigns/42',
      '/campaigns/42/inbox', '/campaigns/42/settings',
      '/discover', '/discover/trends', '/settings'
    ];
    for (const ssrUrl of phase4bAndCoreSsr) {
      const res = await app.inject({ method: 'GET', url: ssrUrl, headers: authHeaders });
      assert.equal(res.statusCode, 200, `Authenticated GET ${ssrUrl} must return 200`);
      assert.match(String(res.headers['content-type'] || ''), /text\/html/i);
      const csp = String(res.headers['content-security-policy'] || '');
      assert.ok(csp.length > 0, `GET ${ssrUrl} must emit Content-Security-Policy header`);
      assert.equal(csp.includes('unpkg.com'), false, `CSP on ${ssrUrl} must omit unpkg.com`);
      assert.match(csp, /connect-src\s+'self'\s+https:\/\/cloudflareinsights\.com\s+https:\/\/static\.cloudflareinsights\.com(?:\s*;|$)/, `CSP on ${ssrUrl} must enforce connect-src 'self' + Cloudflare RUM`);
      if (ssrUrl === '/radar' || ssrUrl === '/pulse') assert.match(res.body, /\/assets\/js\/radar\.js\?v=/);
      if (ssrUrl === '/campaigns/42/inbox') assert.match(res.body, /\/assets\/js\/folders\.js\?v=/);
      if (ssrUrl === '/settings') {
        assert.equal(/<body[^>]*x-data="settingsApp\(\)"[^>]*x-init="init\(\)"/.test(res.body), false, '/settings <body> must not double-invoke init()');
      }
    }

    const slashXss = encodeURIComponent('</script><script>alert(1)</script><img src=x onerror=alert(1)>');
    const slashXssRes = await app.inject({ method: 'GET', url: `/keywords/${slashXss}`, headers: authHeaders });
    assert.equal(slashXssRes.statusCode, 400, 'Encoded %2F in path must be rejected with 400 by path-confusion guard');

    const safePathXss = encodeURIComponent('<script>alert(1)<img src=x onerror=alert(1)>');
    const xssKwRes = await app.inject({ method: 'GET', url: `/keywords/${safePathXss}`, headers: authHeaders });
    assert.equal(xssKwRes.statusCode, 200);
    assert.equal(xssKwRes.body.includes('<script>alert(1)'), false);
    assert.equal(xssKwRes.body.includes('<img src=x onerror=alert(1)>'), false);

    const xssDirectHtml = getKeywordsPageHtml({
      initialActiveSlug: '</script><script>alert(1)</script><img src=x onerror=alert(1)>'
    });
    assert.equal(xssDirectHtml.includes('</script><script>alert(1)</script>'), false);
    assert.equal(xssDirectHtml.includes('<img src=x onerror=alert(1)>'), false);

    const faviconRes = await app.inject({ method: 'GET', url: '/favicon.svg' });
    assert.equal(faviconRes.statusCode, 200);
    assert.match(String(faviconRes.headers['content-type'] || ''), /image\/svg\+xml/i);
    assert.equal(/\p{Extended_Pictographic}/u.test(faviconRes.body), false, 'Favicon SVG must not contain raw emoji');
    assert.ok(faviconRes.body.includes('<svg') && faviconRes.body.includes('#0f172a'));

    assert.equal((await app.inject({ method: 'GET', url: '/no/such/nested/page/here', headers: authHeaders })).statusCode, 404);

    const postRadar = await app.inject({ method: 'POST', url: '/radar', headers: authHeaders });
    assert.equal(postRadar.statusCode, 405);
    assert.equal(postRadar.headers.allow, 'GET, HEAD, OPTIONS');

    const pctEncodedKw = await app.inject({ method: 'GET', url: '/keywords/50%25%20off', headers: authHeaders });
    assert.equal(pctEncodedKw.statusCode, 200);
    assert.ok(pctEncodedKw.body.includes('window.__INITIAL_KEYWORD_SLUG__ = "50% off";'));

    const qMarkEncodedKw = await app.inject({ method: 'GET', url: '/keywords/a%3Fb', headers: authHeaders });
    assert.equal(qMarkEncodedKw.statusCode, 200);
    assert.ok(qMarkEncodedKw.body.includes('window.__INITIAL_KEYWORD_SLUG__ = "a?b";'));

    const shellRes = await app.inject({ method: 'GET', url: '/pae-shell.js' });
    assert.equal(shellRes.statusCode, 200);
    assert.match(String(shellRes.headers.etag || ''), /^W\/"[a-f0-9]{64}"$/);

    const jsAsset = getClientJsAsset('radar');
    const assetRes = await app.inject({ method: 'GET', url: jsAsset.url });
    assert.equal(assetRes.statusCode, 200);
    assert.match(String(assetRes.headers['cache-control'] || ''), /immutable/i);
    assert.match(String(assetRes.headers.etag || ''), /^W\/"[a-f0-9]{64}"$/);
    assert.equal(assetRes.headers.etag, jsAsset.etag);

    const notModified = await app.inject({
      method: 'GET',
      url: jsAsset.url,
      headers: { 'if-none-match': jsAsset.etag }
    });
    assert.equal(notModified.statusCode, 304);
  } finally {
    await app.close();
  }
}

export async function runStaticAndDagGateTests() {
  const staticRes = await runSyntaxAndTemplateChecks(process.cwd());
  assert.ok(staticRes && staticRes.mjsCount >= 160);
  assert.equal(staticRes.clientAssetCount, 10);
  assert.equal(staticRes.ssrViews, 17, 'Expected strictly 17 SSR views including campaign taxonomy, inbox, and login page');

  const allSsrViews = [
    ['dashboard-ui', getDashboardHtml('test_folder_123')],
    ['keywords-ui', getKeywordsPageHtml()],
    ['keywords-ui (folder-scoped)', getKeywordsPageHtml('', '', 'test_folder_123')],
    ['pin-details-ui', getPinDetailPageHtml('1098245059167667976')],
    ['campaign-folders-ui', getCampaignFoldersPageHtml()],
    ['campaign-folders-ui (inbox)', getCampaignFoldersPageHtml('test_folder_123', 'inbox')],
    ['campaign-folders-ui (taxonomy)', getCampaignFoldersPageHtml('test_folder_123', 'taxonomy')],
    ['campaign-folders-ui (settings)', getCampaignFoldersPageHtml('test_folder_123', 'settings')],
    ['domains-ui', getDomainsPageHtml('example.com')],
    ['newborn-ui', getNewbornPageHtml()],
    ['newborn-ui (folder-scoped)', getNewbornPageHtml('test_folder_123')],
    ['newborn-ui (settings)', getNewbornPageHtml('', 'settings')],
    ['radar-ui', getRadarPageHtml()],
    ['radar-ui (folder-scoped)', getRadarPageHtml('pulse', 'test_folder_123')],
    ['watchlist-ui', getWatchlistPageHtml()],
    ['settings-ui', getSettingsPageHtml()],
    ['login-ui', getLoginPageHtml()]
  ];
  assert.equal(allSsrViews.length, 17);
  for (const [label, html] of allSsrViews) {
    assert.equal(typeof html, 'string');
    assert.ok(html.length > 100, `Rendered SSR view ${label} must be non-empty`);
    assert.equal(/\bx-html\b/i.test(html), false, `SSR view ${label} must contain 0 occurrences of x-html`);
  }

  const dagRes = verifyAcyclicModuleDag(process.cwd());
  assert.equal(dagRes.ok, true);
  assert.equal(dagRes.totalDeadExportCount, 0);
  assert.equal(dagRes.missingImports.length, 0);
  assert.equal(dagRes.nonLiteralDynamicImports.length, 0);
  assert.equal(dagRes.sccs.length, 0);
  assert.equal(dagRes.testReadFileSyncViolations.length, 0);
  assert.equal(dagRes.testPublicIpViolations.length, 0);
  assert.equal(dagRes.anchorTableViolations.length, 0);

  await withTempSyntheticRepo('pae-dag-neg-', {
    'src/dynamic-bad.mjs': 'export async function loadMod(p) { return await import(p); }\n',
    'tests/use-dynamic.test.mjs': "import { loadMod } from '../src/dynamic-bad.mjs';\nvoid loadMod;\n",
    'tests/bad-fs.test.mjs': `import { ${'read' + 'File'} } from '${'node:' + 'fs/promises'}';\nvoid ${'read' + 'File'};\n`,
    'tests/bad-ip.test.mjs': `const target = '${'http://' + '8.8.' + '8.8/api'}';\nvoid target;\n`
  }, (tmpRoot) => {
    const negRes = verifyAcyclicModuleDag(tmpRoot);
    assert.equal(negRes.ok, false, 'Synthetic bad repo must fail closed');
    assert.equal(negRes.nonLiteralDynamicImports.length, 1, 'Non-literal dynamic import(p) must be caught');
    assert.ok(negRes.testReadFileSyncViolations.some((f) => f.includes('bad-fs.test.mjs')), 'Async fs read import in test must be caught');
    assert.ok(negRes.testPublicIpViolations.some((f) => f.includes('bad-ip.test.mjs')), 'Public IPv4 URL literal in test must be caught');
  });
}
