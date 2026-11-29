/**
 * tests/39-wave5-studios-creators-api.test.mjs
 *
 * Wave 5 Behavioral Verification Suite (100% runtime / HTTP / VM behavioral tests —
 * zero fs.readFileSync source-regex assertions).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { createFastifyApp } from '../src/server.mjs';
import {
  isPinterestInternalDomain,
  buildDomainAggregationCtes,
  syncSingleDomainRollup
} from '../src/modules/domains/rollup-leaderboard-service.mjs';
import {
  parseAdsTxtContent,
  enrichNextUncheckedAdsBatch
} from '../src/modules/domains/ad-network-service.mjs';
import { enrichNextUncheckedBatch } from '../src/modules/domains/whois-age-service.mjs';
import {
  detectMarketingAngle,
  getDomainDeepDossier
} from '../src/modules/domains/dossier-blueprint-service.mjs';
import {
  pruneFolderPins,
  bulkPulseTrackFolderCreators
} from '../src/modules/keywords/folders-crud.mjs';
import { handleKeywordsRoutes } from '../src/routes/keywords.mjs';
import { handleFoldersRoutes } from '../src/routes/folders.mjs';
import { handleClusterRoutes } from '../src/routes/cluster.mjs';
import {
  createClusterSeedService,
  bulkCreateClusterSeedsService
} from '../src/modules/cluster/service.mjs';
import {
  pruneDeadZeroOneCreators,
  addCompetitorSeeds,
  qualifyPin
} from '../src/modules/creators/competitors-crud.mjs';
import { getCompetitorDetail } from '../src/modules/creators/creator-analytics.mjs';
import {
  auditSweepCompetitor,
  quickPulseCreator,
  deepHarvestCreator
} from '../src/modules/creators/creator-harvest-and-archive.mjs';
import { handleCreatorsRoutes } from '../src/routes/creators.mjs';
import {
  fastParseIsoDateMs,
  makeActivePinSortComparator,
  mergePinIntoMap
} from '../src/modules/pulse/pulse-normalizers.mjs';
import { queryActiveSerp } from '../src/modules/pulse/pulse-queries.mjs';
import {
  DEFAULT_NEWBORN_SETTINGS,
  normalizeNewbornSettings
} from '../src/modules/newborn/settings.mjs';
import { listNewbornCandidates } from '../src/modules/newborn/queries.mjs';
import { mergeCandidatePinRecords } from '../src/modules/newborn/surface-normalizers.mjs';
import { updateWatchlistItem } from '../src/modules/workspaces/service.mjs';
import { pruneOrphanCandidateGraphNodes } from '../src/modules/related-pins/graph-writer.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { getRadarClientAppScript } from '../src/ui/radar/radar-client-app.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { getDashboardClientAppScript } from '../src/ui/dashboard/dashboard-client-app.mjs';
import { getAppSidebarClientScriptCode } from '../src/ui/command-palette-client-app.mjs';
import { getDomainsClientAppScript } from '../src/ui/domains/domains-client-app.mjs';
import { getWatchlistClientAppJs } from '../src/ui/watchlist/watchlist-client-app.mjs';
import { getSettingsClientAppJs } from '../src/ui/settings/settings-client-app.mjs';

function createMockSql(handler) {
  const fn = async (strings, ...values) => {
    const query = Array.isArray(strings) ? strings.join('?') : String(strings || '');
    return handler(query, values);
  };
  fn.unsafe = async (rawSql, values = []) => handler(String(rawSql), values);
  fn.begin = async (cb) => cb(fn);
  fn.end = async () => {};
  return fn;
}

function flattenSqlFrag(frag) {
  if (!frag || !frag.__sqlFrag) return '';
  let out = frag.strings[0] || '';
  for (let i = 0; i < frag.values.length; i++) {
    const v = frag.values[i];
    out += (v && v.__sqlFrag ? flattenSqlFrag(v) : '?') + (frag.strings[i + 1] || '');
  }
  return out;
}

function stripScriptTags(raw) {
  return String(raw || '')
    .replace(/<script[^>]*>/gi, '')
    .replace(/<\/script>/gi, '');
}

test('Wave 5.1: /domains override keeps 100% of external domains visible and excludes ONLY Pinterest internal domains', async () => {
  const externalDomains = [
    'youtube.com',
    'facebook.com',
    'instagram.com',
    'tiktok.com',
    'amazon.com',
    'etsy.com',
    'amzn.to',
    'bit.ly',
    'myblog.example.com'
  ];
  for (const dom of externalDomains) {
    assert.equal(isPinterestInternalDomain(dom), false, `External domain ${dom} must remain visible`);
  }

  const pinterestInternalDomains = [
    'pinterest.com',
    'www.pinterest.com',
    'pinterest.co.uk',
    'fr.pinterest.com',
    'i.pinimg.com',
    'pinimg.com',
    'pin.it'
  ];
  for (const dom of pinterestInternalDomains) {
    assert.equal(isPinterestInternalDomain(dom), true, `Pinterest internal domain ${dom} must be excluded`);
  }

  const cteSql = flattenSqlFrag(buildDomainAggregationCtes({
    fId: null,
    kId: null,
    pillar: 'all',
    searchPattern: null,
    minPins: 1,
    preset: 'all',
    adNetwork: 'all',
    referenceTime: new Date().toISOString()
  }));
  assert.equal(cteSql.includes('youtube.com'), false, 'CTE must NOT blacklist external social domains');
  assert.equal(cteSql.includes('amazon.com'), false, 'CTE must NOT blacklist external commerce domains');

  // syncSingleDomainRollup persists external domains (e.g. youtube.com) and skips Pinterest internal domains
  const syncedDomains = [];
  const mockSql = createMockSql((q, vals) => {
    if (q.includes('FROM universal_master_pins')) {
      return [{ exists: 1 }];
    }
    if (q.includes('INSERT INTO domain_intelligence_rollup')) {
      syncedDomains.push(vals[0]);
      return [{ domain: vals[0] }];
    }
    return [];
  });
  await syncSingleDomainRollup(mockSql, 'youtube.com', { summary: { total_pins: 5, total_saves: 250, unique_urls: 2 } });
  await syncSingleDomainRollup(mockSql, 'pin.it', { summary: { total_pins: 5, total_saves: 250, unique_urls: 2 } });
  await syncSingleDomainRollup(mockSql, 'www.pinterest.co.uk', { summary: { total_pins: 5, total_saves: 250, unique_urls: 2 } });
  assert.deepEqual(syncedDomains, ['youtube.com']);
});

test('Wave 5.2: Carried Wave 3 follow-ups (workspaceId in pruneFolderPins, 409 SERP_TOMBSTONE_SHARED, cluster seed FK stub)', async () => {
  // 1. pruneFolderPins passes workspaceId: wid into ignoreAndRemoveSerpPin -> assertKeywordInWorkspace
  const kwWorkspaceChecks = [];
  const pruneSql = createMockSql((q, vals) => {
    if (/BOOL_OR\(kf\.workspace_id/i.test(q)) {
      kwWorkspaceChecks.push({ workspaceId: Number(vals[0]), keywordId: Number(vals[2]) });
      return [{ owned: true, other_workspace_count: 0 }];
    }
    if (/FROM keyword_folders\b/i.test(q)) {
      return [{ id: 12, workspace_id: 3, name: 'WS3 Folder' }];
    }
    if (/FROM keyword_folder_items i/i.test(q)) {
      return [{ keyword_id: 99, pin_id: '555000111222', save_count: 0, repin_count: 0, daily_save_velocity: 0 }];
    }
    if (/DELETE FROM keyword_serp_positions/i.test(q)) {
      return [{ keyword_id: 99, pin_id: '555000111222' }];
    }
    return [];
  });
  const pruneOut = await pruneFolderPins(pruneSql, 12, { dry_run: 'false', max_saves: 1 }, { workspaceId: 3 });
  assert.equal(pruneOut.pruned_count, 1);
  assert.ok(
    kwWorkspaceChecks.some((c) => c.keywordId === 99 && c.workspaceId === 3),
    'pruneFolderPins must forward workspaceId=3 to ignoreAndRemoveSerpPin'
  );

  // 2. DELETE /api/keywords/serp-pin surfaces 409 SERP_TOMBSTONE_SHARED cleanly
  const sharedErrSql = createMockSql((q) => {
    if (/BOOL_OR\(kf\.workspace_id/i.test(q)) {
      return [{ owned: true, other_workspace_count: 1 }];
    }
    if (/FROM keyword_serp_positions/i.test(q)) {
      return [{ pin_id: '123456789012' }];
    }
    return [];
  });
  const conflictRes = await handleKeywordsRoutes({
    pathname: '/api/keywords/44/pins/123456789012',
    method: 'DELETE',
    request: {
      json: async () => ({})
    },
    searchParams: new URLSearchParams(),
    env: {},
    ctx: {},
    sql: sharedErrSql,
    workspaceId: 2,
    jsonResponse: (payload, status = 200) => ({ status, payload }),
    methodNotAllowedResponse: () => ({ status: 405 }),
    invalidateEdgeCache: async () => {},
    buildCanonicalCacheKey: () => 'k',
    getCachedOrFetch: async (_k, fn) => fn(),
    clampLimit: (v, d) => Number(v) || d,
    isValidPinId: (id) => /^\d{10,30}$/.test(String(id || '')),
    safeWaitUntil: () => {},
    redactSecrets: (s) => s
  });
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.payload.error, 'SERP_TOMBSTONE_SHARED');

  // 3. createClusterSeedService & bulkCreateClusterSeedsService insert universal_master_pins stub before campaign_pin_graph_seeds
  const seedOps = [];
  const seedSql = createMockSql((q, vals) => {
    if (/FROM keyword_folders\b/i.test(q)) return [{ id: 7, workspace_id: 1 }];
    if (/INSERT INTO universal_master_pins/i.test(q)) {
      seedOps.push({ table: 'universal_master_pins', vals });
      return [{ pin_id: vals[0] }];
    }
    if (/INSERT INTO campaign_pin_graph_seeds/i.test(q)) {
      seedOps.push({ table: 'campaign_pin_graph_seeds', vals });
      return [{ id: 1, folder_id: 7, seed_pin_id: '987654321012', crawl_depth: 1 }];
    }
    return [];
  });
  await createClusterSeedService(seedSql, {
    pinId: '987654321012',
    label: 'Seed A',
    isCompetitor: false,
    folderId: 7,
    workspaceId: 1
  });
  assert.equal(seedOps[0].table, 'universal_master_pins', 'Must upsert universal_master_pins stub first');
  assert.equal(seedOps[1].table, 'campaign_pin_graph_seeds', 'Then insert into campaign_pin_graph_seeds');

  seedOps.length = 0;
  await bulkCreateClusterSeedsService(
    seedSql,
    [
      { pin_id: '987654321013', label: 'Seed B', is_competitor: false },
      { pin_id: '987654321014', label: 'Seed C', is_competitor: false }
    ],
    { folderId: 7, workspaceId: 1 }
  );
  assert.equal(seedOps[0].table, 'universal_master_pins');
  assert.equal(seedOps[1].table, 'campaign_pin_graph_seeds');
});

test('Wave 5.3: Retired endpoints return 404, pages.mjs enforces 302 redirects, weak ETags, 405 Allow & 404 unknown deep paths', async (t) => {
  const noopSql = createMockSql(() => []);
  const app = createFastifyApp({
    NODE_ENV: 'test',
    DATABASE_URL: '',
    SQL_CLIENT: noopSql
  });
  t.after(async () => {
    await app.close();
  });

  // Dead endpoints return 404
  const deadRoutes = [
    ['GET', '/api/crawl-status'],
    ['GET', '/api/settings/cookie'],
    ['POST', '/api/settings/cookie'],
    ['GET', '/api/newborn/cookie'],
    ['POST', '/api/newborn/cookie'],
    ['GET', '/api/newborn/profiles'],
    ['GET', '/api/creators/pinarchive-overview'],
    ['GET', '/assets/js/pulse.js']
  ];
  for (const [method, url] of deadRoutes) {
    const res = await app.inject({ method, url });
    assert.equal(res.statusCode, 404, `${method} ${url} must return 404 after Wave 5 purge`);
  }

  // Pulse redirects -> /radar?folder_id=:id
  for (const [src, expectedLoc] of [
    ['/campaigns/42/pulse', '/radar?folder_id=42'],
    ['/folders/42/pulse', '/radar?folder_id=42'],
    ['/campaigns/42/24h', '/radar?folder_id=42'],
    ['/keywords/pulse', '/radar']
  ]) {
    const res = await app.inject({ method: 'GET', url: src });
    assert.equal(res.statusCode, 302, `${src} must 302 redirect`);
    assert.equal(res.headers.location, expectedLoc);
  }

  // /domains/example.com is NOT hijacked by STATIC_ASSET_REGEX -> 200 HTML
  const domRes = await app.inject({ method: 'GET', url: '/domains/example.com' });
  assert.equal(domRes.statusCode, 200);
  assert.match(String(domRes.headers['content-type'] || ''), /text\/html/i);

  // Unknown multi-segment path returns 404 instead of SPA fallback
  const unknownRes = await app.inject({ method: 'GET', url: '/no/such/nested/page/here' });
  assert.equal(unknownRes.statusCode, 404);

  // Weak ETag on /pae-shell.js and /assets/js/radar.js
  const shellRes = await app.inject({ method: 'GET', url: '/pae-shell.js' });
  assert.equal(shellRes.statusCode, 200);
  assert.match(String(shellRes.headers.etag || ''), /^W\/"[a-f0-9]{64}"$/);

  // 405 on POST to HTML studio includes Allow: GET, HEAD, OPTIONS
  const postRadar = await app.inject({ method: 'POST', url: '/radar' });
  assert.equal(postRadar.statusCode, 405);
  assert.equal(postRadar.headers.allow, 'GET, HEAD, OPTIONS');
});

test('Wave 5.4: parseAdsTxtContent strips # comments before matching networks and validates managerdomain=', () => {
  // Commented-out Raptive/Mediavine line must NOT match as active ad network
  const commentedOnly = [
    '# Former network: raptive.com, 12345, DIRECT',
    '# mediavine.com, 99999, RESELLER',
    'google.com, pub-1122334455667788, DIRECT, f08c47fec0942fa0 # adsense comment'
  ].join('\n');
  const parsedCommented = parseAdsTxtContent(commentedOnly);
  assert.equal(parsedCommented.network, 'adsense');
  assert.equal(parsedCommented.primary_pub_id, 'pub-1122334455667788');

  // Invalid managerdomain= is rejected; valid managerdomain= is accepted
  const invalidMgr = 'managerdomain=not a valid domain!!/evil\nmediavine.com, 554433, DIRECT';
  const parsedInvalidMgr = parseAdsTxtContent(invalidMgr);
  assert.equal(parsedInvalidMgr.manager_domain, 'mediavine.com');
  assert.equal(parsedInvalidMgr.network, 'mediavine');

  const validMgr = 'managerdomain=scripts.custom-ad-mgr.com\ngoogle.com, pub-1122334455667788, DIRECT';
  const parsedValidMgr = parseAdsTxtContent(validMgr);
  assert.equal(parsedValidMgr.manager_domain, 'scripts.custom-ad-mgr.com');
});

test('Wave 5.5: Creators & Analytics hardening (last_synced_at guard, Snowflake seeds, explicit 0 velocity, negative deltas, WS2+ 503 fail-closed)', async () => {
  // 1. pruneDeadZeroOneCreators SQL enforces last_synced_at IS NOT NULL and multi-strike >= 2
  const pruneQueries = [];
  await pruneDeadZeroOneCreators(createMockSql((q) => {
    pruneQueries.push(q);
    return [];
  }));
  const deadSelect = pruneQueries.find((q) => /FROM competitor_profiles/i.test(q));
  assert.ok(deadSelect && /last_synced_at IS NOT NULL/i.test(deadSelect), 'Must guard unsynced creators with last_synced_at IS NOT NULL');
  assert.ok(/dead_zero_one_strikes/i.test(deadSelect), 'Must require multi-strike dead_zero_one_strikes >= 2');

  // 2. addCompetitorSeeds extracts 6-25 digit Snowflakes safely from URLs and ignores short numbers
  const insertedSeedPins = [];
  const seedSql = createMockSql((q, vals) => {
    if (/FROM competitor_profiles/i.test(q)) return [{ id: 15 }];
    if (/INSERT INTO competitor_seed_pins/i.test(q)) {
      const records = JSON.parse(String(vals[0] || '[]'));
      for (const r of records) insertedSeedPins.push(r.pin_id);
      return records.map((r) => ({ pin_id: r.pin_id }));
    }
    return [];
  });
  await addCompetitorSeeds(seedSql, 15, [
    'https://www.pinterest.com/pin/1098245059167667976/',
    '12345',
    '998877665544332211'
  ]);
  assert.deepEqual(insertedSeedPins, ['1098245059167667976', '998877665544332211']);

  // 3. qualifyPin preserves explicit 0 velocity (never falls through to saves/age fallback when 0 is passed)
  const twentyDaysAgo = new Date(Date.now() - 20 * 86400000).toISOString();
  const qRes = qualifyPin(
    { save_count: 80, daily_save_velocity: 0, created_at_pinterest: twentyDaysAgo },
    { min_saves: 100, min_velocity: 3.5 }
  );
  assert.equal(qRes.qualified, false, 'Explicit 0 daily_save_velocity must not fall back to saves/age (80/20=4.0) to pass tier2 min_velocity=3.5');
  const qFallback = qualifyPin(
    { save_count: 80, created_at_pinterest: twentyDaysAgo },
    { min_saves: 100, min_velocity: 3.5 }
  );
  assert.equal(qFallback.qualified, true, 'Omitted velocity should still derive saves/age (4.0 >= 3.5) and qualify via tier2');

  // 4. getCompetitorDetail preserves negative deltas (no Math.max(0, ...) clamping)
  const detail = await getCompetitorDetail(createMockSql((q) => {
    if (/FROM competitor_profiles/i.test(q)) {
      return [{
        id: 21,
        username: 'alpha_creator',
        monthly_reach: 1000,
        profile_views: 2000,
        total_pins: 50
      }];
    }
    if (/FROM competitor_history_snapshots/i.test(q)) {
      return [
        { id: 1, recorded_date: '2026-04-14', monthly_reach: 1500, profile_views: 2500, total_pins: 50, created_at: '2026-04-14T01:00:00Z' },
        { id: 2, recorded_date: '2026-04-15', monthly_reach: 1000, profile_views: 2000, total_pins: 50, created_at: '2026-04-15T01:00:00Z' }
      ];
    }
    return [];
  }), 'alpha_creator');
  assert.equal(detail.deltas.reach.change, -500, 'Negative 24h reach delta must be preserved');
  assert.equal(detail.deltas.views.change, -500, 'Negative 24h views delta must be preserved');

  // 5. GET /api/creators on WS2+ fails closed with 503 when workspace scope queries degrade
  const failingWs2Sql = createMockSql((q) => {
    if (/FROM workspace_watchlist|FROM folder_competitor_items|FROM keyword_folders/i.test(q)) {
      throw new Error('DB_SCOPE_QUERY_FAILED');
    }
    return [];
  });
  const ws2Res = await handleCreatorsRoutes({
    pathname: '/api/creators',
    method: 'GET',
    request: { headers: {} },
    searchParams: new URLSearchParams('limit=20'),
    env: {},
    ctx: {},
    sql: failingWs2Sql,
    workspaceId: 2,
    jsonResponse: (payload, status = 200) => ({ status, payload }),
    clampLimit: (v, d) => Number(v) || d,
    buildCanonicalCacheKey: (_n, p) => JSON.stringify(p),
    getCachedOrFetch: async (_k, fn) => fn(),
    invalidateEdgeCache: async () => {},
    safeWaitUntil: () => {},
    tripPinterestCircuitBreaker: () => {},
    redactSecrets: (s) => s
  });
  assert.equal(ws2Res.status, 503);
});

test('Wave 5.6: Pulse, Newborn, Watchlist tracking_mode sync & Related-Pins graph-writer protections', async () => {
  // 1. fastParseIsoDateMs preserves millisecond precision and handles invalid inputs
  const tsA = fastParseIsoDateMs('2026-04-15T12:34:56.789Z');
  const tsB = fastParseIsoDateMs('2026-04-15T12:34:57.123Z');
  assert.ok(tsB > tsA, 'fastParseIsoDateMs must preserve sub-minute/second precision');

  // 2. makeActivePinSortComparator('7d') prioritizes window_saves_gain over 24h gain
  const cmp7d = makeActivePinSortComparator('7d');
  const sorted = [
    { pin_id: 'a', is_hydrated_int: 1, window_saves_gain: 50, effective_24h_gain: 200, daily_save_velocity: 200, save_count: 1000 },
    { pin_id: 'b', is_hydrated_int: 1, window_saves_gain: 500, effective_24h_gain: 10, daily_save_velocity: 10, save_count: 800 }
  ].sort(cmp7d);
  assert.equal(sorted[0].pin_id, 'b');

  // 3. Newborn defaults & max_pin_age_days alias & queries invalid number handling & snowball hop preservation
  assert.equal(DEFAULT_NEWBORN_SETTINGS.discovery.hydration.auto_fetch_accounts, false);
  const normSettings = normalizeNewbornSettings({ qualification: { max_pin_age_days: 14 } });
  assert.equal(normSettings.qualification.max_age_days, 14);

  const queryVals = [];
  await listNewbornCandidates(createMockSql((q, vals) => {
    if (/FROM newborn_candidates/i.test(q)) queryVals.push(...vals);
    return [];
  }), { minGoldenScore: 'not-a-number', minRepins: 'NaN', maxAgeDays: 'bad' });
  assert.equal(queryVals.some((v) => typeof v === 'number' && Number.isNaN(v)), false, 'NaN must never be bound into SQL');

  const mergedHop = mergeCandidatePinRecords(
    { pin_id: '100', snowball_hop: 0, discovered_surfaces: ['pin_serp_capsules'] },
    { pin_id: '100', snowball_hop: 2, discovered_surfaces: ['related_pin_snowball'] }
  );
  assert.equal(mergedHop.snowball_hop, 2, 'Snowball hop >= 1 must not be clobbered to 0');

  // 4. updateWatchlistItem syncs competitor_profiles.tracking_mode
  const modeUpdates = [];
  await updateWatchlistItem(createMockSql((q, vals) => {
    if (/UPDATE workspace_watchlist/i.test(q)) {
      return [{ id: 8, workspace_id: 1, entity_type: 'creator', entity_key: 'alice_creator', creator_tracking_mode: 'metrics_full_catalog' }];
    }
    if (/UPDATE competitor_profiles/i.test(q)) {
      modeUpdates.push({ q, vals });
      return [{ id: 1 }];
    }
    return [];
  }), { workspaceId: 1, id: 8, creatorTrackingMode: 'metrics_full_catalog' });
  assert.equal(modeUpdates.length, 1);
  assert.equal(modeUpdates[0].vals[0], 'full');

  // 5. pruneOrphanCandidateGraphNodes protects campaign_pin_graph_seeds
  const pruneGraphQueries = [];
  await pruneOrphanCandidateGraphNodes(createMockSql((q) => {
    pruneGraphQueries.push(q);
    return [];
  }), ['999000111222']);
  assert.ok(
    pruneGraphQueries.some((q) => /campaign_pin_graph_seeds/i.test(q)),
    'pruneOrphanCandidateGraphNodes must protect active campaign_pin_graph_seeds'
  );
});

test('Wave 5.7: Client VM behavioral verification (pae-shell, Radar, Creator Hub, Domains, Watchlist, Settings)', async (t) => {
  const noopSql = createMockSql(() => []);
  const app = createFastifyApp({
    NODE_ENV: 'test',
    DATABASE_URL: '',
    SQL_CLIENT: noopSql
  });
  t.after(async () => {
    await app.close();
  });

  // 1. pae-shell.js VM runtime: decodeHtmlEntities, createRequestGate, createModalStack, handlePinImgError, safeApiFetch.clone()
  const shellHttpRes = await app.inject({ method: 'GET', url: '/pae-shell.js' });
  assert.equal(shellHttpRes.statusCode, 200);
  const shellWin = {
    location: { origin: 'http://localhost:3000', pathname: '/', search: '' },
    addEventListener: () => {},
    fetch: async () => new Response(JSON.stringify({ ok: true, value: 42 }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  };
  const shellCtx = {
    window: shellWin,
    globalThis: shellWin,
    document: { addEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout,
    clearTimeout,
    AbortController,
    AbortSignal
  };
  vm.createContext(shellCtx);
  vm.runInContext(shellHttpRes.body, shellCtx);

  assert.equal(shellWin.PAEFormatters.decodeHtmlEntities('Tom &amp; Jerry &#x2605;'), 'Tom & Jerry ★');
  assert.equal(shellWin.PAEFormatters.formatUniversalAge(730.5), '2.0y');

  const gate = shellWin.PAE.createRequestGate();
  const r1 = gate.next();
  assert.equal(r1.isCurrent(), true);
  const r2 = gate.next();
  assert.equal(r1.isCurrent(), false);
  assert.equal(r2.isCurrent(), true);

  const stack = shellWin.PAE.createModalStack();
  const closedOrder = [];
  stack.push('m1', () => closedOrder.push('m1'));
  stack.push('m2', () => closedOrder.push('m2'));
  stack.closeTop();
  stack.closeTop();
  assert.deepEqual(closedOrder, ['m2', 'm1']);

  const img = { src: 'https://i.pinimg.com/1200x/aa/bb/cc.jpg', dataset: {} };
  const visited = new Set([img.src]);
  for (let i = 0; i < 6; i++) {
    shellWin.handlePinImgError(img);
    if (img.src.startsWith('data:image/svg+xml')) break;
    assert.equal(visited.has(img.src), false, `Image fallback must never cycle back to ${img.src}`);
    visited.add(img.src);
  }
  assert.ok(img.src.startsWith('data:image/svg+xml'), 'Image fallback ladder must terminate cleanly on SVG placeholder');

  const safeRes = await shellWin.safeApiFetch('/api/test');
  const cloned = safeRes.clone();
  assert.deepEqual(await cloned.json(), { ok: true, value: 42 });

  // 2. Radar SSR + VM: folderId scope banner, 30d timeframe, folder_id forwarded to /api/pulse/24h & /api/creators with request-gate cancellation
  const radarHtml = getRadarPageHtml('pulse', '42');
  assert.ok(radarHtml.includes('scopedFolderId'));
  assert.ok(radarHtml.includes("'30d'"));

  const radarUrls = [];
  let resolveSlowCreators = null;
  let creatorsCallCount = 0;
  const radarWin = {
    __PAE_PAGE_DATA__: { initialTab: 'pulse', folderId: '42' },
    PAE: shellWin.PAE,
    addEventListener: () => {},
    apiFetch: async (url) => {
      const u = String(url);
      radarUrls.push(u);
      if (u.startsWith('/api/creators')) {
        creatorsCallCount++;
        if (creatorsCallCount === 1) {
          return await new Promise((resolve) => {
            resolveSlowCreators = () => resolve(new Response(JSON.stringify({
              creators: [{ id: 1, username: 'stale_creator' }],
              overview: { total_scoped_creators: 1 }
            }), { status: 200, headers: { 'content-type': 'application/json' } }));
          });
        }
        return new Response(JSON.stringify({
          creators: [{ id: 2, username: 'fresh_creator' }],
          overview: { total_scoped_creators: 1 }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ breakout_pins: [], kpis: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  };
  const radarCtx = { window: radarWin, globalThis: radarWin, document: { documentElement: { classList: { contains: () => false } } }, localStorage: { getItem: () => null }, setTimeout, clearTimeout };
  vm.createContext(radarCtx);
  vm.runInContext(stripScriptTags(getRadarClientAppScript()), radarCtx);
  const radarApp = radarWin.radarApp();
  radarApp.$nextTick = () => {};
  radarApp.timeframe = '30d';
  await radarApp.loadPulse();
  assert.ok(radarUrls.some((u) => u.includes('window=30d') && u.includes('folder_id=42')));

  const firstCreatorsPromise = radarApp.loadCreators();
  await radarApp.loadCreators();
  assert.equal(radarApp.creators[0]?.username, 'fresh_creator');
  resolveSlowCreators();
  await firstCreatorsPromise;
  assert.equal(radarApp.creators[0]?.username, 'fresh_creator', 'Stale loadCreators response must be ignored by request gate');
  assert.ok(
    radarUrls.some((u) => u.includes('/api/creators') && u.includes('folder_id=42')),
    'loadCreators must forward scopedFolderId as folder_id query param'
  );

  // 3. Creator Hub (getDashboardHtml() + dashboardApp()): VM Alpine bindings audit (zero ReferenceErrors on mount & Escape) + MoM chronological delta
  const dashHtml = getDashboardHtml();
  for (const deadSym of ['currentLightboxCapsule', 'closeLightbox', 'closeHubDrawer', 'getPixieResonance', 'openSeedDossier', 'inspectCandidate']) {
    assert.equal(dashHtml.includes(deadSym), false, `Dead V3 symbol ${deadSym} must not appear in rendered Creator Hub HTML`);
  }
  const dashWin = {
    location: { origin: 'http://localhost:3000', pathname: '/accounts', search: '' },
    addEventListener: () => {},
    history: { pushState: () => {}, replaceState: () => {} },
    navigator: { clipboard: { writeText: async () => {} } }
  };
  const dashCtx = {
    window: dashWin,
    globalThis: dashWin,
    document: { addEventListener: () => {}, documentElement: { classList: { contains: () => false } } },
    localStorage: { getItem: () => null, setItem: () => {} },
    setTimeout,
    clearTimeout,
    AbortController,
    AbortSignal,
    URLSearchParams
  };
  vm.createContext(dashCtx);
  vm.runInContext(shellHttpRes.body, dashCtx);
  vm.runInContext(stripScriptTags(getAppSidebarClientScriptCode()), dashCtx);
  vm.runInContext(stripScriptTags(getDashboardClientAppScript()), dashCtx);
  const dashApp = vm.runInContext('dashboardApp()', dashCtx);
  const wsSwitcherApp = vm.runInContext('window.paeWorkspaceSwitcher()', dashCtx);
  const cmdPaletteApp = vm.runInContext('window.paeCommandPalette()', dashCtx);
  dashApp.$nextTick = () => {};
  dashApp.activeCreatorSnapshots = [
    { recorded_date: '2026-03-10', monthly_reach: 1000, profile_views: 500, follower_count: 100, total_pins: 10 },
    { recorded_date: '2026-04-10', monthly_reach: 1500, profile_views: 800, follower_count: 120, total_pins: 15 }
  ];
  assert.equal(dashApp.creatorMoMStats.reach.diff, 500, 'MoM reach diff must be target(newer) - base(older) = +500');

  // Evaluate rendered getDashboardHtml() Alpine mount expressions & @keydown.escape.window handlers against real VM controllers
  const inlineLocalVars = new Set(['openFolderMenu', 'isRulesOpen', 'isMasterColumnsOpen']);
  const loopVars = new Set();
  for (const fm of dashHtml.matchAll(/\bx-for="([^"]+)"/gi)) {
    const lhs = fm[1].split(/\s+in\s+/)[0].replace(/[()]/g, '');
    for (const v of lhs.split(',')) {
      const clean = v.trim();
      if (clean) loopVars.add(clean);
    }
  }
  const decodeAttr = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  const evalScope = new Proxy(dashApp, {
    has(target, prop) {
      if (prop in target || prop in wsSwitcherApp || prop in cmdPaletteApp || prop in dashWin || prop in globalThis) return true;
      if (inlineLocalVars.has(String(prop)) || loopVars.has(String(prop))) return true;
      if (['window', 'document', 'localStorage', 'navigator', '$event', '$el', '$refs', '$nextTick', '$watch', '$dispatch'].includes(String(prop))) return true;
      return false;
    },
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop in wsSwitcherApp) {
        const val = wsSwitcherApp[prop];
        return typeof val === 'function' ? val.bind(wsSwitcherApp) : val;
      }
      if (prop in cmdPaletteApp) {
        const val = cmdPaletteApp[prop];
        return typeof val === 'function' ? val.bind(cmdPaletteApp) : val;
      }
      if (prop in dashWin) return dashWin[prop];
      if (inlineLocalVars.has(String(prop))) return false;
      if (loopVars.has(String(prop))) return {};
      if (prop === 'window') return dashWin;
      if (prop === 'document') return dashCtx.document;
      if (prop === 'localStorage') return dashCtx.localStorage;
      if (prop === 'navigator') return dashWin.navigator;
      if (prop === '$event') return { preventDefault: () => {}, stopPropagation: () => {}, target: { value: '' } };
      if (prop === '$el') return {};
      return globalThis[prop];
    }
  });

  const mountRefErrors = [];
  for (const m of dashHtml.matchAll(/(?<![a-z0-9-])(x-if|x-show|x-text|x-html|:[a-z0-9_-]+)="([^"]+)"/gi)) {
    const attr = m[1];
    const expr = decodeAttr(m[2]).trim();
    if (!expr || expr.includes('=>') || expr.includes('function')) continue;
    // Skip x-transition:* directives (CSS class strings)
    if (/^:(?:enter|leave)/i.test(attr)) continue;
    try {
      const fn = new Function('scope', `with (scope) { return (${expr}); }`);
      fn(evalScope);
    } catch (err) {
      if (err instanceof ReferenceError) {
        mountRefErrors.push(`${attr}="${expr}" -> ${err.message}`);
      }
    }
  }
  assert.deepEqual(mountRefErrors, [], `Rendered getDashboardHtml() must have zero Alpine ReferenceErrors on mount: ${mountRefErrors.join('; ')}`);

  const escapeRefErrors = [];
  for (const m of dashHtml.matchAll(/@keydown\.escape(?:\.[a-z]+)*="([^"]+)"/gi)) {
    const expr = decodeAttr(m[1]).trim();
    if (!expr) continue;
    try {
      const fn = new Function('scope', `with (scope) { ${expr}; }`);
      fn(evalScope);
    } catch (err) {
      if (err instanceof ReferenceError) {
        escapeRefErrors.push(`@keydown.escape="${expr}" -> ${err.message}`);
      }
    }
  }
  assert.deepEqual(escapeRefErrors, [], `Rendered getDashboardHtml() Escape keydown handlers must have zero ReferenceErrors: ${escapeRefErrors.join('; ')}`);

  // 4. Domains client: filteredDossierAccounts matches both role and role_label
  const domWin = {
    location: { origin: 'http://localhost:3000', pathname: '/domains', search: '' },
    addEventListener: () => {},
    PAE: shellWin.PAE,
    PAEFormatters: shellWin.PAEFormatters
  };
  const domCtx = { window: domWin, globalThis: domWin, document: { addEventListener: () => {} }, localStorage: { getItem: () => null, setItem: () => {} }, AbortController, URLSearchParams };
  vm.createContext(domCtx);
  vm.runInContext(stripScriptTags(getDomainsClientAppScript()), domCtx);
  const domApp = vm.runInContext('domainsApp()', domCtx);
  domApp.dossierData = {
    accounts: [
      { username: 'a1', role: 'primary_publisher', role_label: 'Official', sister_domains: [] },
      { username: 'a2', role: 'curator', role_label: 'Community', sister_domains: [] }
    ]
  };
  domApp.dossierSearch = 'primary_publisher';
  assert.deepEqual(Array.from(domApp.filteredDossierAccounts(), (a) => a.username), ['a1']);

  // 5. Watchlist client: preserves null age_days (sorted last, rendered as '—') & aligns velocity_desc sort
  const wlWin = {
    location: { origin: 'http://localhost:3000', pathname: '/watchlist', search: '' },
    PAE: shellWin.PAE,
    PAEFormatters: shellWin.PAEFormatters
  };
  const wlCtx = { window: wlWin, globalThis: wlWin, document: { documentElement: { classList: { contains: () => false } } }, localStorage: { getItem: () => null }, URLSearchParams };
  vm.createContext(wlCtx);
  vm.runInContext(getWatchlistClientAppJs(), wlCtx);
  const wlApp = wlWin.watchlistApp();
  assert.equal(wlApp.formatCatalogAge(null), '—');
  wlApp.catalogPins = [
    { pin_id: 'p_null_age', saves: 100, delta_saves_24h: 5, age_days: null },
    { pin_id: 'p_young', saves: 100, delta_saves_24h: 50, age_days: 3 },
    { pin_id: 'p_old', saves: 100, delta_saves_24h: 20, age_days: 40 }
  ];
  wlApp.pinSortBy = 'newest';
  assert.deepEqual(Array.from(wlApp.filteredCatalogPins, (p) => p.pin_id), ['p_young', 'p_old', 'p_null_age']);
  wlApp.pinSortBy = 'velocity_desc';
  assert.deepEqual(Array.from(wlApp.filteredCatalogPins, (p) => p.pin_id), ['p_young', 'p_old', 'p_null_age']);

  // 6. Settings client: editRuleProfile preserves existing qualification_config keys & emits both max_age_days and max_pin_age_days
  const sentRuleBodies = [];
  const setWin = {
    PAE: shellWin.PAE,
    apiFetch: async (url, opts) => {
      if (String(url).startsWith('/api/newborn/rules/') && opts?.method === 'PUT') {
        sentRuleBodies.push(JSON.parse(opts.body));
        return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ success: true, settings: {}, profiles: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  };
  const setCtx = { window: setWin, globalThis: setWin, document: { documentElement: { classList: { contains: () => false } } }, localStorage: { getItem: () => null }, setTimeout, clearTimeout };
  vm.createContext(setCtx);
  vm.runInContext(getSettingsClientAppJs(), setCtx);
  const setApp = setWin.settingsApp();
  setApp.$nextTick = () => {};
  setApp.editRuleProfile({
    id: 9,
    name: 'Fast Winners',
    description: 'desc',
    is_default: false,
    qualification_config: {
      max_age_days: 14,
      min_repin_count: 25,
      resolve_root_pin: true,
      custom_flag: 'preserve_me'
    }
  });
  setApp.ruleForm.max_age_days = 21;
  await setApp.submitRuleProfile();
  assert.equal(sentRuleBodies.length, 1);
  assert.equal(sentRuleBodies[0].qualification_config.max_age_days, 21);
  assert.equal(sentRuleBodies[0].qualification_config.max_pin_age_days, 21);
  assert.equal(sentRuleBodies[0].qualification_config.resolve_root_pin, true);
  assert.equal(sentRuleBodies[0].qualification_config.custom_flag, 'preserve_me');
});

test('Wave 5.8: Review Fix Pass behavioral coverage (Findings #2-#9)', async () => {
  // Finding #2: WS2 -> WS1 watchlist downgrade isolation
  const state = {
    ws1WatchlistFull: true,
    ws1FolderLinked: false,
    competitorTrackingMode: 'full'
  };
  const downgradeQueries = [];
  const downgradeSql = createMockSql((q, vals) => {
    if (/UPDATE workspace_watchlist/i.test(q)) {
      return [{ id: 12, workspace_id: 2, entity_type: 'creator', entity_key: 'alice', creator_tracking_mode: 'metrics_only' }];
    }
    if (/UPDATE competitor_profiles/i.test(q)) {
      downgradeQueries.push({ q, vals });
      const guardsWatchlist = /NOT EXISTS\s*\([\s\S]*FROM workspace_watchlist\s+ww2[\s\S]*ww2\.workspace_id\s*<>\s*\?[\s\S]*ww2\.creator_tracking_mode\s*=\s*'metrics_full_catalog'/i.test(q);
      const guardsFolders = /NOT EXISTS\s*\([\s\S]*FROM folder_competitor_items\s+fci[\s\S]*JOIN keyword_folders\s+kf[\s\S]*kf\.workspace_id\s*<>\s*\?/i.test(q);
      const blockedByOtherWs = (guardsWatchlist && state.ws1WatchlistFull) || (guardsFolders && state.ws1FolderLinked);
      if (!blockedByOtherWs) {
        state.competitorTrackingMode = vals[0];
      }
      return blockedByOtherWs ? [] : [{ id: 1 }];
    }
    return [];
  });

  await updateWatchlistItem(downgradeSql, { workspaceId: 2, id: 12, creatorTrackingMode: 'metrics_only' });
  assert.equal(state.competitorTrackingMode, 'full', 'WS2 metrics_only downgrade must NOT overwrite competitor_profiles when WS1 tracks in metrics_full_catalog');
  assert.match(downgradeQueries[0].q, /FROM workspace_watchlist ww2/i);
  assert.match(downgradeQueries[0].q, /FROM folder_competitor_items fci/i);

  state.ws1WatchlistFull = false;
  state.ws1FolderLinked = true;
  await updateWatchlistItem(downgradeSql, { workspaceId: 2, id: 12, creatorTrackingMode: 'metrics_only' });
  assert.equal(state.competitorTrackingMode, 'full', 'WS2 metrics_only downgrade must NOT overwrite competitor_profiles when WS1 links creator in a campaign folder');

  state.ws1FolderLinked = false;
  await updateWatchlistItem(downgradeSql, { workspaceId: 2, id: 12, creatorTrackingMode: 'metrics_only' });
  assert.equal(state.competitorTrackingMode, 'pulse_only', 'WS2 metrics_only downgrade should succeed when no other workspace requires full tracking');

  // Finding #3A: /quick-pulse, /deep-harvest, /audit-sweep reject cross-workspace creators with 404 before any Pinterest fetch
  let outboundFetches = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    outboundFetches++;
    return new Response(JSON.stringify({ resource_response: { data: { username: 'dead_shared', monthly_views: 0, follower_count: 0, pin_count: 0, board_count: 0 } } }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  try {
    const foreignSql = createMockSql((q) => {
      if (/BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: false, other_workspace_count: 1 }];
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 77, username: 'ws1_only_creator', source_folder_id: 1 }];
      return [];
    });
    const baseCreatorsCtx = {
      method: 'POST',
      searchParams: new URLSearchParams(),
      env: {},
      ctx: {},
      sql: foreignSql,
      workspaceId: 2,
      jsonResponse: (payload, status = 200) => ({ status, payload }),
      clampLimit: (v, d) => Number(v) || d,
      buildCanonicalCacheKey: () => 'k',
      getCachedOrFetch: async (_k, fn) => fn(),
      invalidateEdgeCache: async () => {},
      safeWaitUntil: () => {},
      tripPinterestCircuitBreaker: () => {}
    };

    const qpForeign = await handleCreatorsRoutes({
      ...baseCreatorsCtx,
      pathname: '/api/creators/quick-pulse',
      request: { json: async () => ({ id: 77 }) }
    });
    assert.equal(qpForeign.status, 404, '/api/creators/quick-pulse must return 404 for creator outside workspace');

    const dhForeign = await handleCreatorsRoutes({
      ...baseCreatorsCtx,
      pathname: '/api/creators/deep-harvest',
      request: { json: async () => ({ id: 77 }) }
    });
    assert.equal(dhForeign.status, 404, '/api/creators/deep-harvest must return 404 for creator outside workspace');

    const asSingleForeign = await handleCreatorsRoutes({
      ...baseCreatorsCtx,
      pathname: '/api/creators/audit-sweep',
      request: { json: async () => ({ competitor_id: 77 }) }
    });
    assert.equal(asSingleForeign.status, 404, '/api/creators/audit-sweep single target must return 404 outside workspace');

    const asBatchForeign = await handleCreatorsRoutes({
      ...baseCreatorsCtx,
      pathname: '/api/creators/audit-sweep',
      request: { json: async () => ({ competitor_ids: [77] }) }
    });
    assert.equal(asBatchForeign.status, 404, '/api/creators/audit-sweep batch must return 404 when all targets are outside workspace');
    assert.equal(outboundFetches, 0, 'Zero outbound fetches may execute for cross-workspace rejected creators');

    // Finding #3B: auditSweepCompetitor, quickPulseCreator, deepHarvestCreator short-circuit on pruned:true & thread workspaceId into deleteCompetitor
    const makeDeadSharedSql = (log) => createMockSql((q, vals) => {
      log.push({ q, vals });
      if (/BOOL_OR\(wid\s*=/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
      if (/FROM competitor_profiles/i.test(q)) {
        return [{
          id: 88,
          username: 'dead_shared',
          account_type: 'competitor',
          monthly_reach: 0,
          profile_views: 0,
          total_pins: 0,
          total_boards: 0,
          follower_count: 0,
          dead_zero_one_strikes: 1,
          metadata: { dead_zero_one_strikes: 1 }
        }];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 5, name: 'F5', workspace_id: 2, metadata: {} }];
      if (/INSERT INTO competitor_profiles/i.test(q)) return [{ id: 88, username: 'dead_shared' }];
      return [];
    });

    const sweepLog = [];
    const sweepRes = await auditSweepCompetitor(makeDeadSharedSql(sweepLog), 88, {
      cookie: '',
      disableGlobalCookieFallback: true,
      workspaceId: 2
    });
    assert.equal(sweepRes.ok, true);
    assert.equal(sweepRes.pruned, true);
    assert.equal(sweepRes.deleted, true);
    assert.equal(sweepLog.some((e) => /FROM competitor_boards|FROM competitor_board_pins/i.test(e.q)), false, 'auditSweepCompetitor must short-circuit before syncing boards or auditing pins when pruned');
    assert.equal(sweepLog.some((e) => /DELETE FROM competitor_profiles/i.test(e.q)), false, 'Shared creator pruned in WS2 must unlink from WS2 only, NEVER globally DELETE competitor_profiles');

    const qpLog = [];
    const qpRes = await quickPulseCreator(makeDeadSharedSql(qpLog), 88, '', {
      disableGlobalCookieFallback: true,
      workspaceId: 2
    });
    assert.equal(qpRes.ok, true);
    assert.equal(qpRes.pruned, true);
    assert.equal(qpRes.deleted, true);
    assert.equal(qpLog.some((e) => /DELETE FROM competitor_profiles/i.test(e.q)), false, 'quickPulseCreator must thread workspaceId to protect shared creators from global deletion');

    const dhLog = [];
    const dhRes = await deepHarvestCreator(makeDeadSharedSql(dhLog), 88, {
      cookie: '',
      disableGlobalCookieFallback: true,
      workspaceId: 2
    });
    assert.equal(dhRes.ok, true);
    assert.equal(dhRes.pruned, true);
    assert.equal(dhRes.deleted, true);
    assert.equal(dhLog.some((e) => /FROM universal_master_pins/i.test(e.q)), false, 'deepHarvestCreator must short-circuit before pin catalog harvest when pruned');

    const bulkLog = [];
    const bulkRes = await bulkPulseTrackFolderCreators(makeDeadSharedSql(bulkLog), 5, {
      usernames: ['dead_shared'],
      sync_now: true
    }, { workspaceId: 2 });
    assert.equal(bulkRes.pruned_dead_count, 1);
    assert.equal(bulkLog.some((e) => /DELETE FROM competitor_profiles/i.test(e.q)), false, 'bulkPulseTrackFolderCreators must pass workspaceId: effectiveWid to avoid global delete on shared dead creators');
  } finally {
    globalThis.fetch = origFetch;
  }

  // Finding #4: POST /api/folders/:id/prune-pins surfaces 409 SERP_TOMBSTONE_SHARED cleanly
  const sharedPruneSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) return [{ id: 7, name: 'Shared Folder', workspace_id: 2, metadata: {} }];
    if (/FROM keyword_folder_items i/i.test(q)) return [{ keyword_id: 10, pin_id: '900100200300' }];
    if (/BOOL_OR\(kf\.workspace_id/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
    return [];
  });
  const folderPruneConflict = await handleFoldersRoutes({
    pathname: '/api/folders/7/prune-pins',
    method: 'POST',
    request: { json: async () => ({ dry_run: false, max_saves: 0 }) },
    searchParams: new URLSearchParams(),
    env: {},
    ctx: null,
    sql: sharedPruneSql,
    workspaceId: 2,
    jsonResponse: (payload, status = 200) => ({ status, payload }),
    methodNotAllowedResponse: () => ({ status: 405 }),
    invalidateEdgeCache: async () => {}
  });
  assert.equal(folderPruneConflict.status, 409);
  assert.equal(folderPruneConflict.payload.error, 'SERP_TOMBSTONE_SHARED');

  // Finding #5: Domain enrichment batches do NOT prematurely set is_complete: true when a full SQL batch had 1 malformed row dropped
  const makeFullBatchWithMalformedSql = (mode) => createMockSql((q) => {
    if (/SELECT agg\.domain/i.test(q)) {
      return [{ domain: 'validblog.com' }, { domain: 'not a valid domain' }];
    }
    if (/FROM domain_intelligence_rollup/i.test(q) && /WHERE domain =/i.test(q)) {
      if (mode === 'whois') {
        return [{
          domain: 'validblog.com',
          age_days: 365,
          age_years: 1.0,
          lookup_status: 'resolved',
          age_status: 'resolved',
          whois_checked_at: new Date().toISOString()
        }];
      }
      return [{
        domain: 'validblog.com',
        ad_network: 'mediavine',
        ads_txt_status: 'found',
        ads_checked_at: new Date().toISOString()
      }];
    }
    if (/AS unchecked_domains|AS total_domains/i.test(q)) {
      return [{
        total_domains: 10,
        resolved_domains: 5,
        failed_domains: 0,
        unchecked_domains: 5,
        checked_domains: 5
      }];
    }
    return [];
  });
  const whoisBatchRes = await enrichNextUncheckedBatch(makeFullBatchWithMalformedSql('whois'), { batchSize: 2, concurrency: 1 });
  assert.equal(whoisBatchRes.batch_size, 1);
  assert.equal(whoisBatchRes.is_complete, false, 'WHOIS batch must stay is_complete=false when SQL returned full batch (2/2) and unchecked_domains > 0');

  const adsBatchRes = await enrichNextUncheckedAdsBatch(makeFullBatchWithMalformedSql('ads'), { batchSize: 2, concurrency: 1 });
  assert.equal(adsBatchRes.batch_size, 1);
  assert.equal(adsBatchRes.is_complete, false, 'Ad-network batch must stay is_complete=false when SQL returned full batch (2/2) and unchecked_domains > 0');

  // Finding #6: Cluster seed Snowflake validation (400) & ascending-sorted UNNEST lock ordering
  const clusterNoopSql = createMockSql((q) => {
    if (/FROM keyword_folders/i.test(q)) return [{ id: 7, workspace_id: 1 }];
    return [];
  });
  const baseClusterCtx = {
    method: 'POST',
    searchParams: new URLSearchParams(),
    env: {},
    ctx: {},
    sql: clusterNoopSql,
    workspaceId: 1,
    jsonResponse: (payload, status = 200) => ({ status, payload }),
    methodNotAllowedResponse: () => ({ status: 405 }),
    invalidateEdgeCache: async () => {},
    buildCanonicalCacheKey: () => 'k',
    getCachedOrFetch: async (_k, fn) => fn(),
    safeWaitUntil: () => {}
  };
  const badSingleSeed = await handleClusterRoutes({
    ...baseClusterCtx,
    pathname: '/api/seeds',
    request: { json: async () => ({ pin_id: '123', folder_id: 7 }) }
  });
  assert.equal(badSingleSeed.status, 400, 'POST /api/seeds must reject short non-Snowflake pin_id with 400');

  const badBulkSeed = await handleClusterRoutes({
    ...baseClusterCtx,
    pathname: '/api/seeds/bulk',
    request: { json: async () => ({ pin_ids: ['123', 'abc'], folder_id: 7 }) }
  });
  assert.equal(badBulkSeed.status, 400, 'POST /api/seeds/bulk must reject non-Snowflake pin_ids with 400');

  const unnestBoundArrays = [];
  await bulkCreateClusterSeedsService(
    createMockSql((q, vals) => {
      if (/INSERT INTO universal_master_pins/i.test(q) || /INSERT INTO campaign_pin_graph_seeds/i.test(q)) {
        unnestBoundArrays.push({ q, vals });
      }
      return [];
    }),
    [
      { pin_id: '999999999999', label: 'Z', is_competitor: false },
      { pin_id: '111111111111', label: 'A', is_competitor: false },
      { pin_id: '555555555555', label: 'M', is_competitor: false },
      { pin_id: '111111111111', label: 'A-dup', is_competitor: false }
    ],
    { workspaceId: 1, folderId: 7 }
  );
  assert.equal(unnestBoundArrays.length, 2);
  assert.deepEqual(unnestBoundArrays[0].vals[0], ['111111111111', '555555555555', '999999999999'], 'UMP stub UNNEST pin_ids must be deduplicated and sorted ascending');
  assert.deepEqual(unnestBoundArrays[1].vals[2], ['111111111111', '555555555555', '999999999999'], 'campaign_pin_graph_seeds UNNEST pin_ids must be deduplicated and sorted ascending');

  // Finding #7: Niche-agnostic detectMarketingAngle & Pinterest-internal exclusion on sister domains
  const wellnessAngle = detectMarketingAngle({ title: 'Minimalist morning wellness routine' });
  assert.equal(wellnessAngle.angle.includes('Keto'), false);
  const aestheticAngle = detectMarketingAngle({ title: 'Cozy minimalist home decor inspiration' });
  assert.equal(aestheticAngle.angle.includes('Skillet'), false);

  const dossierSqlQueries = [];
  const dossierRes = await getDomainDeepDossier(createMockSql((q) => {
    dossierSqlQueries.push(q);
    if (/AS cross_domain/i.test(q)) {
      return [
        { username: 'brand_acc', cross_domain: 'pinterest.com', pins_count: 10 },
        { username: 'brand_acc', cross_domain: 'pin.it', pins_count: 5 },
        { username: 'brand_acc', cross_domain: 'youtube.com', pins_count: 8 }
      ];
    }
    if (/FROM keyword_serp_positions ksp/i.test(q) && /JOIN universal_master_pins ump/i.test(q)) {
      return [{
        pin_id: '100000000001',
        title: 'Test Pin',
        domain: 'example.com',
        clean_domain: 'example.com',
        destination_url: 'https://example.com/guide',
        creator_username: 'brand_acc',
        save_count: 200,
        repin_count: 50,
        daily_save_velocity: 10,
        rank_position: 1,
        keyword_id: 1,
        keyword_text: 'test'
      }];
    }
    return [];
  }), 'example.com', { workspaceId: 1 });
  const crossSql = dossierSqlQueries.find((q) => /AS cross_domain/i.test(q)) || '';
  assert.match(crossSql, /REGEXP_REPLACE\(LOWER\(ump\.clean_domain\)/i, 'crossFootprintRows SQL must apply Pinterest-internal exclusion regex');
  const brandAcc = (dossierRes.accounts || []).find((a) => a.username === 'brand_acc');
  assert.deepEqual((brandAcc?.sister_domains || []).map((s) => s.domain), ['youtube.com'], 'Sister domains must exclude Pinterest internal domains and keep external domains like youtube.com');

  // Finding #8: GET /api/creators?folder_id=42 scopes strictly to folder 42 in the active workspace
  const folderScopedQueries = [];
  const folderCreatorsRes = await handleCreatorsRoutes({
    pathname: '/api/creators',
    method: 'GET',
    request: { headers: {} },
    searchParams: new URLSearchParams('limit=60&workspace_scope=1&folder_id=42'),
    env: {},
    ctx: {},
    sql: createMockSql((q, vals) => {
      folderScopedQueries.push({ q, vals });
      if (/FROM folder_competitor_items fci/i.test(q)) {
        return [{ competitor_id: 31, handle: 'folder42_creator' }];
      }
      if (/WITH ws_profiles AS/i.test(q)) {
        return [{ total_scoped_creators: 1, active_count: 1, paused_count: 0, competitor_count: 1, own_count: 0, total_audience: 5000, total_impressions: 9000, pins_tracked: 40 }];
      }
      if (/FROM competitor_profiles/i.test(q) && /ORDER BY monthly_reach DESC/i.test(q)) {
        return [{ id: 31, username: 'folder42_creator', monthly_reach: 5000, profile_views: 9000, total_pins: 40 }];
      }
      return [];
    }),
    workspaceId: 1,
    jsonResponse: (payload, status = 200) => ({ status, payload }),
    clampLimit: (v, d) => Number(v) || d,
    buildCanonicalCacheKey: (_n, p) => JSON.stringify(p),
    getCachedOrFetch: async (_k, fn) => fn(),
    invalidateEdgeCache: async () => {},
    safeWaitUntil: () => {},
    tripPinterestCircuitBreaker: () => {}
  });
  assert.equal(folderCreatorsRes.status, 200);
  assert.equal(folderCreatorsRes.payload.competitors.length, 1);
  assert.equal(folderCreatorsRes.payload.competitors[0].username, 'folder42_creator');
  assert.ok(
    folderScopedQueries.some((e) => /WHERE fci\.folder_id = \?/i.test(e.q) && e.vals.includes(42)),
    'GET /api/creators?folder_id=42 must filter via folder_competitor_items.folder_id = 42'
  );

  // Finding #9: queryActiveSerp selects ump.is_hydrated and mergePinIntoMap preserves db_is_hydrated
  const serpQueries = [];
  await queryActiveSerp(createMockSql((q) => {
    serpQueries.push(q);
    return [];
  }), null, 1);
  assert.ok(serpQueries.some((q) => /ump\.is_hydrated/i.test(q)), 'queryActiveSerp must select ump.is_hydrated');

  const pinMap = new Map();
  mergePinIntoMap(pinMap, { pin_id: '100000000002', save_count: 0, is_hydrated: true }, 'active_serp');
  mergePinIntoMap(pinMap, { pin_id: '100000000003', save_count: 0, db_is_hydrated: false }, 'active_serp');
  assert.equal(pinMap.get('100000000002').db_is_hydrated, true);
  assert.equal(pinMap.get('100000000003').db_is_hydrated, false);
});
