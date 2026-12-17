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
import { getCampaignFoldersPageHtml, getCampaignSettingsPageHtml } from '../../src/ui/folders/index.mjs';
import { getNewbornPageHtml } from '../../src/ui/newborn/index.mjs';
import { getWatchlistPageHtml } from '../../src/ui/watchlist/index.mjs';
import { getSettingsPageHtml } from '../../src/ui/settings/index.mjs';
import { getLoginPageHtml } from '../../src/ui/login/index.mjs';
import { renderPinRowTemplate } from '../../src/ui/pin-row.mjs';
import { invalidateEdgeCache } from '../../src/http/security-and-response.mjs';
import {
  crossoverCache,
  campaignTaxonomyCache,
  campaignTaxonomyPinsCache,
  keywordTaxonomyCache,
  keywordTaxonomyPinsCache,
  folderTrendsCache,
  trendsCache,
  relatedInterestsCache,
  typeaheadCache,
  pulseMemoryCache,
  pinDossierCache,
  domainIntelligenceCache,
  creatorIntelligenceCache,
  searchAutocompleteCache,
  registerWorkspaceCache,
  invalidateWorkspaceCaches
} from '../../src/lib/cache-registry.mjs';
import { TtlSingleflightCache } from '../../src/lib/ttl-cache.mjs';
import { runSyntaxAndTemplateChecks } from '../../scripts/check-syntax-and-templates.mjs';
import { verifyAcyclicModuleDag } from '../../scripts/check-module-dag.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp, withTempSyntheticRepo } from './mock-harness.mjs';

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
      ['GET', '/keywords/new'],
      ['GET', '/keywords/edit'],
      ['GET', '/keywords/taxonomy'],
      ['GET', '/keywords/search'],
      ['GET', '/keywords/import'],
      ['GET', '/keywords/api'],
      ['GET', '/keywords/assets'],
      ['GET', '/folders/42/pulse'],
      ['GET', '/campaigns/42/pulse'],
      ['GET', '/campaigns/42/inbox'],
      ['POST', '/campaigns/42/inbox'],
      ['GET', '/pulse'],
      ['POST', '/pulse'],
      ['GET', '/pins/900000001234'],
      ['POST', '/pins/900000001234'],
      ['GET', '/accounts'],
      ['GET', '/newborn'],
      ['GET', '/admin']
    ]) {
      const res = await app.inject({ method, url, headers: authHeaders });
      assert.equal(res.statusCode, 404, `${method} ${url} must return 404`);
    }

    const phase4bAndCoreSsr = [
      '/domains/example.com', '/radar', '/pin/900000001234', '/creators',
      '/keywords', '/keywords/high-protein-dinner', '/campaigns', '/campaigns/42',
      '/campaigns/42?scope=newborn', '/campaigns/42/settings', '/discover', '/discover/trends', '/settings'
    ];
    for (const ssrUrl of phase4bAndCoreSsr) {
      const res = await app.inject({ method: 'GET', url: ssrUrl, headers: authHeaders });
      assert.equal(res.statusCode, 200, `Authenticated GET ${ssrUrl} must return 200`);
      assert.match(String(res.headers['content-type'] || ''), /text\/html/i);
      const csp = String(res.headers['content-security-policy'] || '');
      assert.ok(csp.length > 0, `GET ${ssrUrl} must emit Content-Security-Policy header`);
      assert.equal(csp.includes('unpkg.com'), false, `CSP on ${ssrUrl} must omit unpkg.com`);
      assert.match(csp, /connect-src\s+'self'\s+https:\/\/cloudflareinsights\.com\s+https:\/\/static\.cloudflareinsights\.com(?:\s*;|$)/, `CSP on ${ssrUrl} must enforce connect-src 'self' + Cloudflare RUM`);
      assert.equal((res.body.match(/aria-label="Toggle Sidebar"/g) || []).length, 1, `SSR ${ssrUrl} must render strictly ONE desktop sidebar toggle`);
      if (ssrUrl === '/radar') assert.match(res.body, /\/assets\/js\/radar\.js\?v=/);
      if (ssrUrl === '/keywords/high-protein-dinner') assert.ok(res.body.includes('window.__INITIAL_KEYWORD_SLUG__ = "high-protein-dinner";'));
      if (ssrUrl === '/settings') {
        assert.equal(/<body[^>]*x-data="settingsApp\(\)"[^>]*x-init="init\(\)"/.test(res.body), false, '/settings <body> must not double-invoke init()');
      }
    }

    // Retired /campaigns/:id/inbox returns 404 (no-store); canonical /campaigns/:id?scope=newborn returns 200
    const inboxRetired = await app.inject({ method: 'GET', url: '/campaigns/42/inbox?sort=vel', headers: authHeaders });
    assert.equal(inboxRetired.statusCode, 404);
    assert.match(String(inboxRetired.headers['cache-control'] || ''), /no-store/i);
    const canonNewborn = await app.inject({ method: 'GET', url: '/campaigns/42?sort=vel&scope=newborn', headers: authHeaders });
    assert.equal(canonNewborn.statusCode, 200);

    // Legacy /keywords query & non-canonical slug redirects preserve unrelated query params
    const legacyQ = await app.inject({ method: 'GET', url: '/keywords?q=High+Protein+Dinner&tab=matrix&folder_id=42', headers: authHeaders });
    assert.equal(legacyQ.statusCode, 302);
    assert.equal(legacyQ.headers.location, '/keywords/high-protein-dinner?tab=matrix&folder_id=42');

    const legacyKw = await app.inject({ method: 'GET', url: '/keywords?keyword=Boho%20Lamp&tab=trends', headers: authHeaders });
    assert.equal(legacyKw.statusCode, 302);
    assert.equal(legacyKw.headers.location, '/keywords/boho-lamp?tab=trends');

    const nonCanon = await app.inject({ method: 'GET', url: '/keywords/High%20Protein%20Dinner?tab=matrix', headers: authHeaders });
    assert.equal(nonCanon.statusCode, 302);
    assert.equal(nonCanon.headers.location, '/keywords/high-protein-dinner?tab=matrix');

    // Malformed percent-encoding returns clean 400 (0 URIError 500 crashes)
    for (const badUrl of ['/keywords/%ZZ', '/keywords/%E0%A4%A', '/campaigns/%ZZ/inbox', '/keywords?q=%ZZ', '/keywords?q=%E0%A4%A']) {
      const badRes = await app.inject({ method: 'GET', url: badUrl, headers: authHeaders });
      assert.equal(badRes.statusCode, 400, `Malformed URL ${badUrl} must return 400`);
    }

    const slashXss = encodeURIComponent('</script><script>alert(1)</script><img src=x onerror=alert(1)>');
    const slashXssRes = await app.inject({ method: 'GET', url: `/keywords/${slashXss}`, headers: authHeaders });
    assert.equal(slashXssRes.statusCode, 400, 'Encoded %2F in path must be rejected with 400 by path-confusion guard');

    const safePathXss = encodeURIComponent('<script>alert(1)<img src=x onerror=alert(1)>');
    const xssKwRes = await app.inject({ method: 'GET', url: `/keywords/${safePathXss}`, headers: authHeaders });
    assert.equal(xssKwRes.statusCode, 302);
    assert.equal(String(xssKwRes.headers.location || '').includes('<script>'), false);
    assert.equal(String(xssKwRes.headers.location || '').includes('<img'), false);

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
    assert.equal(pctEncodedKw.statusCode, 302);
    assert.equal(pctEncodedKw.headers.location, '/keywords/50-off');

    const qMarkEncodedKw = await app.inject({ method: 'GET', url: '/keywords/a%3Fb', headers: authHeaders });
    assert.equal(qMarkEncodedKw.statusCode, 302);
    assert.equal(qMarkEncodedKw.headers.location, '/keywords/a-b');

    // Default renderPinRowTemplate omits Blueprint & Open arrow buttons and renders Day 1 / — on NULL velocity
    const defaultPinRow = renderPinRowTemplate();
    assert.equal(defaultPinRow.includes('openBlueprintModal'), false, 'Default pin-row must not render openBlueprintModal');
    assert.equal(defaultPinRow.includes('Blueprint'), false, 'Default pin-row must not render Blueprint button');
    assert.equal(defaultPinRow.includes('&#8599;'), false, 'Default pin-row must not render Open arrow button');
    assert.ok(defaultPinRow.includes('Day 1'), 'Default pin-row must support honest Day 1 velocity display');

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

    // Unified Central Workspace-Scoped Cache Registry: 0 cross-workspace collateral eviction across WS1/WS2/WS3
    const customRegCache = registerWorkspaceCache('w1bTestCache', new TtlSingleflightCache({ maxEntries: 20 }), { scope: 'custom', workspaceScoped: true });
    const allTenantCaches = [
      crossoverCache, campaignTaxonomyCache, campaignTaxonomyPinsCache,
      keywordTaxonomyCache, keywordTaxonomyPinsCache,
      pulseMemoryCache, pinDossierCache, domainIntelligenceCache,
      creatorIntelligenceCache, searchAutocompleteCache, customRegCache
    ];
    for (const c of allTenantCaches) {
      c.set('ws:1:probe', { ws: 1 });
      c.set('ws:2:probe', { ws: 2 });
      c.set('ws:3:probe', { ws: 3 });
    }
    for (const shared of [folderTrendsCache, trendsCache, relatedInterestsCache, typeaheadCache]) {
      shared.set('shared_term', { shared: true });
    }
    invalidateWorkspaceCaches(1);
    for (const c of allTenantCaches) {
      assert.equal(c.get('ws:1:probe'), undefined, 'WS1 key must be evicted');
      assert.deepEqual(c.get('ws:2:probe'), { ws: 2 }, 'WS2 key must survive WS1 eviction');
      assert.deepEqual(c.get('ws:3:probe'), { ws: 3 }, 'WS3 key must survive WS1 eviction');
    }
    for (const shared of [folderTrendsCache, trendsCache, relatedInterestsCache, typeaheadCache]) {
      assert.equal(shared.get('shared_term'), undefined, 'S7-4: global non-workspace-scoped cache must be evicted on full-workspace flush (scopes: null)');
    }
    invalidateWorkspaceCaches(null);
    for (const c of [...allTenantCaches, folderTrendsCache, trendsCache, relatedInterestsCache, typeaheadCache]) {
      assert.equal(c.size, 0, 'Global invalidation must clear all registered caches');
    }

    // Explicit ws:<wid>:<subprefix> via invalidateEdgeCache forwards to process-local registry caches without cross-tenant bleed
    crossoverCache.set('ws:1:folder:10', { ws: 1 });
    crossoverCache.set('ws:2:folder:10', { ws: 2 });
    crossoverCache.set('ws:3:folder:10', { ws: 3 });
    pinDossierCache.set('ws:1:pin:1234567890', { ws: 1 });
    pinDossierCache.set('ws:2:pin:1234567890', { ws: 2 });
    pinDossierCache.set('ws:3:pin:1234567890', { ws: 3 });
    domainIntelligenceCache.set('ws:1:domain:a.com', { ws: 1 });
    await invalidateEdgeCache('ws:1:folders', 'ws:1:pins');
    assert.equal(crossoverCache.get('ws:1:folder:10'), undefined, 'ws:1:folders must evict WS1 crossoverCache');
    assert.deepEqual(crossoverCache.get('ws:2:folder:10'), { ws: 2 }, 'ws:1:folders must preserve WS2 crossoverCache');
    assert.deepEqual(crossoverCache.get('ws:3:folder:10'), { ws: 3 }, 'ws:1:folders must preserve WS3 crossoverCache');
    assert.equal(pinDossierCache.get('ws:1:pin:1234567890'), undefined, 'ws:1:pins must evict WS1 pinDossierCache');
    assert.deepEqual(pinDossierCache.get('ws:2:pin:1234567890'), { ws: 2 }, 'ws:1:pins must preserve WS2 pinDossierCache');
    assert.deepEqual(pinDossierCache.get('ws:3:pin:1234567890'), { ws: 3 }, 'ws:1:pins must preserve WS3 pinDossierCache');
    assert.deepEqual(domainIntelligenceCache.get('ws:1:domain:a.com'), { ws: 1 }, 'ws:1:folders/pins must preserve unrelated WS1 domainIntelligenceCache');
    invalidateWorkspaceCaches(null);

    // DB-backed numeric /keywords?id= and /keywords/:numericId redirect cleanly & propagate transient PG outages as 503
    const dbApp = makeTestApp({
      sql: createMockSql((q, vals) => {
        if (q.includes('FROM tracked_keywords tk') && vals.includes(77)) {
          return [{ canonical_keyword: 'boho-bedroom-lamp', keyword: 'boho bedroom lamp' }];
        }
        if (q.includes('FROM tracked_keywords tk') && vals.includes(503)) {
          const err = new Error('Connection terminated unexpectedly');
          err.code = 'ECONNRESET';
          throw err;
        }
        return [];
      })
    });
    try {
      const byQueryId = await dbApp.inject({ method: 'GET', url: '/keywords?id=77&tab=serp', headers: authHeaders });
      assert.equal(byQueryId.statusCode, 302);
      assert.equal(byQueryId.headers.location, '/keywords/boho-bedroom-lamp?tab=serp');
      const byPathId = await dbApp.inject({ method: 'GET', url: '/keywords/77?folder_id=9', headers: authHeaders });
      assert.equal(byPathId.statusCode, 302);
      assert.equal(byPathId.headers.location, '/keywords/boho-bedroom-lamp?folder_id=9');
      const dbOutageRes = await dbApp.inject({ method: 'GET', url: '/keywords?id=503', headers: authHeaders });
      assert.equal(dbOutageRes.statusCode, 503, 'Transient PG error during keyword ID lookup must return 503 DB_UNAVAILABLE, not false 404');
    } finally {
      await dbApp.close();
    }
  } finally {
    await app.close();
  }
}

export async function runStaticAndDagGateTests() {
  const staticRes = await runSyntaxAndTemplateChecks(process.cwd());
  assert.ok(staticRes && staticRes.mjsCount >= 160);
  assert.equal(staticRes.clientAssetCount, 10);
  assert.equal(staticRes.ssrViews, 17, 'Expected strictly 17 active SSR views including campaign taxonomy, settings, and login page');

  const allSsrViews = [
    ['dashboard-ui', getDashboardHtml('test_folder_123')],
    ['keywords-ui', getKeywordsPageHtml()],
    ['keywords-ui (folder-scoped)', getKeywordsPageHtml('', '', 'test_folder_123')],
    ['pin-details-ui', getPinDetailPageHtml('1098245059167667976')],
    ['campaign-folders-ui', getCampaignFoldersPageHtml()],
    ['campaign-folders-ui (taxonomy)', getCampaignFoldersPageHtml('test_folder_123', 'taxonomy')],
    ['campaign-folders-ui (settings)', getCampaignFoldersPageHtml('test_folder_123', 'settings')],
    ['campaign-settings-ui', getCampaignSettingsPageHtml('test_folder_123')],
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
