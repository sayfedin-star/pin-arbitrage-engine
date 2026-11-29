import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { getMigrationFiles, validateMigrationContent } from '../scripts/migrate.mjs';
import { promoteNewbornCandidates } from '../src/modules/newborn/promotions.mjs';
import {
  getNewbornOverview,
  getNewbornCandidateDossier,
  listNewbornDailyAnchors,
  updateNewbornCandidateStage
} from '../src/modules/newborn/queries.mjs';
import {
  buildFolderCrossoverMatrix,
  calculateFolderCrossover,
  invalidateFolderCache
} from '../src/modules/keywords/folders-crossover.mjs';
import {
  listFolders,
  getFolder,
  listFolderCreatorsWithDiscovery
} from '../src/modules/keywords/folders-crud.mjs';
import {
  getGlobal24hPulseService,
  invalidateGlobalPulseCache,
  pulseMemoryCache
} from '../src/modules/pulse/service.mjs';
import { handleDomainsRoutes, queryAllowedDomainSet } from '../src/routes/domains.mjs';
import { PINTEREST_INTERNAL_DOMAIN_REGEX, isPinterestInternalDomain } from '../src/modules/domains/rollup-leaderboard-service.mjs';
import { getDomainDeepDossier } from '../src/modules/domains/dossier-blueprint-service.mjs';
import { handleClusterRoutes } from '../src/routes/cluster.mjs';
import { bulkDeleteClusterSeedsService } from '../src/modules/cluster/service.mjs';
import { handlePinsRoutes } from '../src/routes/pins.mjs';
import { handleKeywordsRoutes } from '../src/routes/keywords.mjs';
import { handleCreatorsRoutes } from '../src/routes/creators.mjs';
import { syncCompetitorProfile } from '../src/modules/creators/competitors-crud.mjs';
import { deleteWorkspace } from '../src/modules/workspaces/service.mjs';
import {
  updateAppSettings,
  updateKeywordSettings,
  resolveKeywordBySlug
} from '../src/modules/keywords/settings.mjs';
import { ignoreAndRemoveSerpPin } from '../src/modules/keywords/displaced-and-tombstones.mjs';
import { buildCanonicalCacheKey, requestContextStorage } from '../src/http/security-and-response.mjs';
import { renderSharedDocumentHead } from '../src/ui/shared-head.mjs';
import { getAppSidebarClientScriptCode } from '../src/ui/command-palette-client-app.mjs';
import { getKeywordsClientAppScript } from '../src/ui/keywords/keywords-client-app.mjs';
import { getFoldersClientAppScript } from '../src/ui/folders/folders-client-app.mjs';

function makeSqlSpy(handler) {
  const calls = [];
  const fn = async (strings, ...values) => {
    const query = Array.isArray(strings) ? strings.join(' ? ') : String(strings);
    calls.push({ query, values });
    return handler ? handler(query, values) : [];
  };
  fn.calls = calls;
  fn.begin = async (cb) => cb(fn);
  fn.unsafe = async (query, values = []) => {
    calls.push({ query: String(query), values });
    return handler ? handler(String(query), values) : [];
  };
  return fn;
}

function makeJsonResponse(payload, status = 200) {
  return { status, payload };
}

function makeMethodNotAllowed(allowed = 'GET, OPTIONS') {
  return { status: 405, payload: { error: 'METHOD_NOT_ALLOWED', allowed } };
}

function stripScriptTags(raw) {
  const s = String(raw || '');
  const blocks = [];
  const re = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    blocks.push(m[1]);
  }
  return blocks.length > 0 ? blocks.join('\n') : s;
}

// ============================================================================
// 1. Migration 028 Validation (Ordering, Transactionality, LF-Only, M3 Run FKs, No 028b)
// ============================================================================
test('Wave 3.1: Migration 028 is ordered after 027b, transactional, LF-only (0 CR), realigns first_run_id/last_run_id composite FKs (M3), and 028b is not staged', () => {
  const migrationsDir = path.resolve('scripts/migrations');
  const files = getMigrationFiles(migrationsDir);
  const idx027b = files.findIndex((f) => f.filename.startsWith('027b_'));
  const idx028 = files.findIndex((f) => f.filename === '028_newborn_tenant_isolation.sql');

  assert.ok(idx027b >= 0, 'Migration 027b must exist');
  assert.ok(idx028 > idx027b, 'Migration 028 must sort strictly after 027b');
  assert.equal(
    files.some((f) => f.filename.startsWith('028b_')),
    false,
    'Deferred migration 028b must NOT be staged in scripts/migrations/ before 24h cron verification'
  );

  const mig028 = files[idx028];
  const rawBytes = fs.readFileSync(path.join(migrationsDir, mig028.filename));
  const crCount = rawBytes.filter((b) => b === 13).length;
  assert.equal(crCount, 0, 'Migration 028 must be strictly LF-only (0 CR bytes)');

  const content = rawBytes.toString('utf8');
  assert.doesNotThrow(() => validateMigrationContent(mig028, content));
  assert.ok(content.includes('fk_nc_first_run_workspace'), 'Migration 028 must create composite FK fk_nc_first_run_workspace');
  assert.ok(content.includes('fk_nc_last_run_workspace'), 'Migration 028 must create composite FK fk_nc_last_run_workspace');
  assert.ok(content.includes('ON DELETE SET NULL (first_run_id)'), 'Composite first_run_id FK must use PG16 column-list ON DELETE SET NULL');
  assert.ok(content.includes('ON DELETE SET NULL (last_run_id)'), 'Composite last_run_id FK must use PG16 column-list ON DELETE SET NULL');
});

// ============================================================================
// 2. Newborn Composite PK Isolation & Zero newborn_daily_anchors (Tightened .every() per M8)
// ============================================================================
test('Wave 3.2: Every newborn_candidates query binds workspace_id and executes 0 newborn_daily_anchors queries across promotions, queries, folders, and pin delete', async () => {
  const sql = makeSqlSpy((q) => {
    if (q.includes('AS owned') || q.includes('other_workspace_count')) {
      return [{ owned: true, other_workspace_count: 0 }];
    }
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 13, workspace_id: 2, name: 'WS2 Cranberry', metadata: {} }];
    }
    if (q.includes('FROM newborn_candidates') && q.includes('pin_id = ANY')) {
      return [{
        pin_id: '91000000000001',
        workspace_id: 2,
        title: 'WS2 Breakout Pin',
        save_count: 180,
        repin_count: 95,
        is_hydrated: true,
        seed_query: 'cranberry sauce',
        visual_annotations: [{ name: 'Cranberry Sauce' }]
      }];
    }
    if (q.includes('FROM newborn_candidates') && q.includes('pin_id =')) {
      return [{
        pin_id: '91000000000001',
        workspace_id: 2,
        title: 'WS2 Breakout Pin',
        stage: 'promoted',
        visual_annotations: []
      }];
    }
    if (q.includes('AS total_candidates')) {
      return [{ total_candidates: 4, golden_pins_count: 2, active_daily_anchors_count: 1 }];
    }
    if (q.includes('FROM campaign_tracked_pins ctp')) {
      return [{ pin_id: '91000000000001', folder_id: 13, is_active: true }];
    }
    if (q.includes('UPDATE newborn_candidates')) {
      return [{ pin_id: '91000000000001', stage: 'discarded' }];
    }
    if (q.includes('FROM keyword_folders f')) {
      return [{ id: 13, workspace_id: 2, name: 'WS2 Cranberry', metadata: {} }];
    }
    return [];
  });

  // Folder-scoped promotion -> campaign_tracked_pins (source_type = 'newborn')
  const folderPromo = await promoteNewbornCandidates(sql, {
    pinIds: ['91000000000001'],
    workspaceId: 2,
    destinations: { promote_to_daily_ssot: true, folder_id: 13 }
  });
  assert.equal(folderPromo.ok, true);
  assert.ok(sql.calls.some((c) => c.query.includes('INSERT INTO campaign_tracked_pins') && c.query.includes('workspace_id') && c.values.includes(2)));

  // Folder-less promotion -> workspace_watchlist (entity_type = 'pin')
  const standalonePromo = await promoteNewbornCandidates(sql, {
    pinIds: ['91000000000001'],
    workspaceId: 2,
    destinations: { promote_to_daily_ssot: true }
  });
  assert.equal(standalonePromo.ok, true);
  assert.ok(sql.calls.some((c) => c.query.includes('INSERT INTO workspace_watchlist') && c.query.includes('workspace_id') && c.values.includes(2)));

  // Overview, Dossier, Daily Anchors, Stage transition
  await getNewbornOverview(sql, {}, { workspaceId: 2, folderId: 13 });
  const dossier = await getNewbornCandidateDossier(sql, '91000000000001', { workspaceId: 2 });
  assert.equal(dossier.candidate.pin_id, '91000000000001');
  const anchors = await listNewbornDailyAnchors(sql, { workspaceId: 2, folderId: 13, activeOnly: true });
  assert.equal(anchors.length, 1);
  await updateNewbornCandidateStage(sql, ['91000000000001'], 'discarded', { workspaceId: 2 });

  // B7: folders-crud newborn_candidates reads (listFolders, getFolder, listFolderCreatorsWithDiscovery)
  await listFolders(sql, { workspaceId: 2 });
  await getFolder(sql, 13, { workspaceId: 2 });
  await listFolderCreatorsWithDiscovery(sql, 13, { workspaceId: 2 });

  // DELETE /api/pins/:id
  const delRes = await handlePinsRoutes({
    pathname: '/api/pins/91000000000001',
    method: 'DELETE',
    request: {},
    searchParams: new URLSearchParams(),
    env: {},
    ctx: null,
    sql,
    workspaceId: 2,
    isValidPinId: (id) => /^\d{6,30}$/.test(String(id || '')),
    jsonResponse: makeJsonResponse,
    methodNotAllowedResponse: makeMethodNotAllowed,
    invalidateEdgeCache: async () => {},
    buildCanonicalCacheKey,
    redactSecrets: (s) => s
  });
  assert.equal(delRes.status, 200);

  // Zero runtime queries may reference retired newborn_daily_anchors
  const anchorHits = sql.calls.filter((c) => c.query.toLowerCase().includes('newborn_daily_anchors'));
  assert.equal(anchorHits.length, 0, `Expected 0 newborn_daily_anchors queries, got ${anchorHits.length}`);

  // M8: EVERY single query touching newborn_candidates (except cross-workspace ownership CTE in assertPinInWorkspace which binds wid = 2)
  // MUST filter by workspace_id = $param and bind workspaceId=2
  const ncCalls = sql.calls.filter((c) => /\bnewborn_candidates\b/i.test(c.query));
  assert.ok(ncCalls.length >= 8, `Expected >= 8 newborn_candidates queries, got ${ncCalls.length}`);
  assert.equal(
    ncCalls.every((c) => (
      c.query.includes('WITH pin_workspaces AS')
        ? (c.query.includes('BOOL_OR(wid =') && c.values.includes(2))
        : (/workspace_id\s*=/i.test(c.query) && c.values.includes(2))
    )),
    true,
    'Every newborn_candidates query must filter by workspace_id = $param (or ownership CTE BOOL_OR(wid =)) and bind workspaceId=2'
  );
});

// ============================================================================
// 3. Folder 13 Accounting Parity & Workspace-Scoped Folder Cache Isolation
// ============================================================================
test('Wave 3.3: Folder 13 accounting parity (active + vault + tracked_only === unique), null workspaceId rejected (400), and workspace-scoped cache invalidation', async () => {
  const emptySql = makeSqlSpy(() => []);
  const pinRows = [];
  for (let i = 1; i <= 20; i++) {
    pinRows.push({
      pin_id: String(700000000000 + i),
      title: `Active Pin ${i}`,
      domain: 'blog-a.com',
      save_count: 100 + i,
      repin_count: 40 + i,
      delta_saves_24h: 5,
      daily_save_velocity: 5,
      is_tracked_pin: false,
      rankings: [{ keyword_id: 1, keyword: 'cranberry sauce', rank_position: i, is_displaced: false }]
    });
  }
  for (let i = 1; i <= 23; i++) {
    pinRows.push({
      pin_id: String(710000000000 + i),
      title: `Tracked Newborn Pin ${i}`,
      domain: 'uploaded by user',
      save_count: 500 + i,
      repin_count: 250 + i,
      delta_saves_24h: 45,
      daily_save_velocity: 45,
      is_tracked_pin: true,
      is_newborn_tracked: true,
      rankings: []
    });
  }

  const matrix = await buildFolderCrossoverMatrix({
    sql: emptySql,
    folder: { id: 13, workspace_id: 1, name: 'cranberry sauce', created_at: '2026-11-26T00:00:00Z' },
    folderKeywords: [{ keyword_id: 1, keyword: 'cranberry sauce' }],
    totalKeywords: 1,
    pinRows,
    displacedRows: [],
    capsuleRows: [],
    repinWindowRows: [],
    workspaceId: 1,
    pulseAnalyticsPromise: Promise.resolve({ trendsLoaded: 0, trendsResults: [] })
  });

  assert.equal(matrix.summary.active_pins_count, 20);
  assert.equal(matrix.summary.vault_pins_count, 0);
  assert.equal(matrix.summary.tracked_only_pins_count, 23);
  assert.equal(
    matrix.summary.active_pins_count + matrix.summary.vault_pins_count + matrix.summary.tracked_only_pins_count,
    matrix.summary.total_unique_pins
  );
  assert.equal(matrix.domain_monopoly, undefined, 'Dead domain_monopoly array must remain deleted');

  await assert.rejects(
    () => calculateFolderCrossover(emptySql, 13, {}),
    (err) => err?.status === 400
  );

  let ws1Fetches = 0;
  let ws2Fetches = 0;
  const cacheSql = makeSqlSpy((q, vals) => {
    if (q.includes('FROM keyword_folders')) {
      const wid = Number(vals[1]);
      if (wid === 1) ws1Fetches += 1;
      if (wid === 2) ws2Fetches += 1;
      return [{ id: 8813, workspace_id: wid, name: `WS${wid} Folder`, created_at: '2026-11-26T00:00:00Z' }];
    }
    return [];
  });

  invalidateFolderCache(8813, 1);
  invalidateFolderCache(8813, 2);
  await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 1 });
  await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 2 });
  assert.equal(ws1Fetches, 1);
  assert.equal(ws2Fetches, 1);

  invalidateFolderCache(null, 2);
  await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 1 });
  await calculateFolderCrossover(cacheSql, 8813, { workspaceId: 2 });
  assert.equal(ws1Fetches, 1, 'Workspace 1 folder cache entry must remain warm when invalidating Workspace 2');
  assert.equal(ws2Fetches, 2, 'Workspace 2 folder cache entry must be evicted');
  invalidateFolderCache(8813, 1);
  invalidateFolderCache(8813, 2);
});

// ============================================================================
// 4. 24h Pulse 25-Pin Surging Parity, Degraded Flag on Error (M2), & 400 Guard
// ============================================================================
test('Wave 3.4: 24h Pulse surfaces all 25 surging campaign_tracked_pins, marks degraded on tracked query failure (M2), scopes cache eviction, and rejects non-numeric folder_id', async () => {
  const surgingTracked = Array.from({ length: 25 }, (_, i) => ({
    pin_id: String(820000000000 + i),
    title: `Surging Tracked Pin #${i + 1}`,
    image_url: `https://i.pinimg.com/236x/pin-${i}.jpg`,
    destination_url: 'https://cranberryblog.com/recipe',
    domain: 'cranberryblog.com',
    creator_username: 'cranberry_chef',
    save_count: 1500 + i * 20,
    repin_count: 900 + i * 10,
    delta_saves_24h: 120 + i,
    delta_repins_24h: 80 + i,
    daily_save_velocity: 120 + i,
    daily_repin_velocity: 80 + i,
    age_days: 6,
    is_displaced: false,
    folder_id: 13,
    folder_name: 'cranberry sauce',
    source_type: 'newborn',
    seed_query: 'cranberry sauce',
    recorded_date: '2026-11-28',
    metric_updated_at: '2026-11-28T12:00:00Z'
  }));

  const pulseSql = makeSqlSpy((q) => {
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 13, workspace_id: 1, name: 'cranberry sauce' }];
    }
    if (q.includes('FROM campaign_tracked_pins ctp') && q.includes('JOIN universal_master_pins')) {
      return surgingTracked;
    }
    return [];
  });

  await invalidateGlobalPulseCache(1, 13);
  const pulse = await getGlobal24hPulseService(pulseSql, {}, {
    workspaceId: 1,
    folderId: 13,
    timeframe: '24h',
    refresh: true
  });

  assert.equal(pulse.breakout_pins.length, 25);
  assert.equal(pulse.kpis.total_active_serp_pins, 25);
  assert.equal(pulse.kpis.pins_gaining_24h_count, 25);
  assert.equal(pulse.degraded, undefined);
  assert.equal(pulseSql.calls.some((c) => c.query.includes('mv_pulse_24h_summary')), false);

  // M2: queryCampaignTrackedPins failure MUST mark payload degraded (never silently swallow)
  const failingTrackedSql = makeSqlSpy((q) => {
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      return [{ id: 13, workspace_id: 1, name: 'cranberry sauce' }];
    }
    if (q.includes('FROM campaign_tracked_pins ctp') && q.includes('ctp.seed_query')) {
      throw new Error('SIMULATED_TRACKED_QUERY_FAILURE');
    }
    return [];
  });
  await invalidateGlobalPulseCache(1, 13);
  const degradedPulse = await getGlobal24hPulseService(failingTrackedSql, {}, {
    workspaceId: 1,
    folderId: 13,
    timeframe: '24h',
    refresh: true
  });
  assert.equal(degradedPulse.degraded, true, 'queryCampaignTrackedPins failure must mark Pulse payload degraded=true');

  // Scoped cache eviction
  pulseMemoryCache.set('ws:1:pulse:13:24h:0', { ok: true });
  pulseMemoryCache.set('ws:2:pulse:13:24h:0', { ok: true });
  pulseMemoryCache.set('ws:2:pulse:all:24h:0', { ok: true });
  pulseMemoryCache.set('ws:2:pulse:99:24h:0', { ok: true });
  await invalidateGlobalPulseCache(2, 13);
  assert.ok(pulseMemoryCache.get('ws:1:pulse:13:24h:0'));
  assert.equal(pulseMemoryCache.get('ws:2:pulse:13:24h:0'), undefined);
  assert.equal(pulseMemoryCache.get('ws:2:pulse:all:24h:0'), undefined);
  assert.ok(pulseMemoryCache.get('ws:2:pulse:99:24h:0'));
  await invalidateGlobalPulseCache(1, 13);
  await invalidateGlobalPulseCache(2);

  // Non-numeric folder_id rejected with 400
  const badPulseRes = await handleClusterRoutes({
    pathname: '/api/pulse/24h',
    method: 'GET',
    request: { headers: new Headers() },
    searchParams: new URLSearchParams('folder_id=abc'),
    env: {},
    ctx: null,
    sql: pulseSql,
    workspaceId: 1,
    jsonResponse: makeJsonResponse,
    methodNotAllowedResponse: makeMethodNotAllowed,
    clampLimit: (v, d) => Number(v) || d,
    buildCanonicalCacheKey,
    getCachedOrFetch: async (_k, fn) => fn(),
    invalidateEdgeCache: async () => {},
    safeWaitUntil: () => {},
    isValidPinId: () => true
  });
  assert.equal(badPulseRes.status, 400);
});

// ============================================================================
// 5. Domains SERP Coverage, 12 Social Filter, WS1-vs-WS2 IDOR (M8) & Cross-Footprint (M6)
// ============================================================================
test('Wave 3.5: Domains SERP coverage, 12 social exclusions, WS1=200 vs WS2=404 IDOR checks (M8), and scoped cross-footprint (M6)', async () => {
  // Entities exist strictly in Workspace 1
  const ws1OnlyDomainSql = makeSqlSpy((q, vals) => {
    if (q.includes('JOIN keyword_serp_positions') && q.includes('kf.workspace_id =')) {
      return vals.includes(1) ? [{ dom: 'ws1-serp-blog.com' }] : [];
    }
    if (q.includes('FROM keyword_folder_items kfi') && q.includes('WHERE kfi.keyword_id =')) {
      const wid = Number(vals[0]);
      const kid = Number(vals[vals.length - 1]);
      if (kid === 55 && wid === 1) {
        return [{ owned: true, other_workspace_count: 0 }];
      }
      return [{ owned: false, other_workspace_count: 1 }];
    }
    return [];
  });

  const ws1Allowed = await queryAllowedDomainSet(ws1OnlyDomainSql, 1);
  const ws2Allowed = await queryAllowedDomainSet(ws1OnlyDomainSql, 2);
  assert.equal(ws1Allowed.has('ws1-serp-blog.com'), true, 'WS1 must discover SERP domain');
  assert.equal(ws2Allowed.has('ws1-serp-blog.com'), false, 'WS2 must NOT see WS1 SERP domain');

  // Wave 5 Product Override: keep 100% of external websites visible; exclude ONLY Pinterest internal domains
  assert.ok(PINTEREST_INTERNAL_DOMAIN_REGEX.includes('pinterest'), 'SQL regex must exclude pinterest.*');
  for (const internalDom of ['pinterest.com', 'www.pinterest.com', 'pinterest.co.uk', 'i.pinimg.com', 'pinimg.com', 'pin.it']) {
    assert.equal(isPinterestInternalDomain(internalDom), true, `Expected Pinterest internal domain to be excluded: ${internalDom}`);
  }
  for (const externalDom of ['youtube.com', 'facebook.com', 'instagram.com', 'tiktok.com', 'amazon.com', 'etsy.com', 'amzn.to', 'bit.ly', 'uploaded by user']) {
    assert.equal(isPinterestInternalDomain(externalDom), false, `Expected external domain to remain visible: ${externalDom}`);
  }

  const makeDomCtx = (pathname, qs, workspaceId) => ({
    pathname,
    method: 'GET',
    request: { headers: new Headers() },
    searchParams: new URLSearchParams(qs),
    env: {},
    ctx: null,
    sql: ws1OnlyDomainSql,
    workspaceId,
    jsonResponse: makeJsonResponse,
    methodNotAllowedResponse: makeMethodNotAllowed,
    clampLimit: (v, d) => Number(v) || d,
    buildCanonicalCacheKey,
    getCachedOrFetch: async (_k, fn) => fn(),
    invalidateEdgeCache: async () => {},
    redactSecrets: (s) => s
  });

  // WS1 gets 200 for ws1-serp-blog.com dossier; WS2 gets 404
  const ws1DossierRes = await handleDomainsRoutes(makeDomCtx('/api/domains/dossier', 'domain=ws1-serp-blog.com', 1));
  const ws2DossierRes = await handleDomainsRoutes(makeDomCtx('/api/domains/dossier', 'domain=ws1-serp-blog.com', 2));
  assert.equal(ws1DossierRes.status, 200, 'WS1 must access its own domain dossier (200)');
  assert.equal(ws2DossierRes.status, 404, 'WS2 must be blocked from WS1 domain dossier (404)');

  // WS1 gets 200 for keyword_id=55; WS2 gets 404
  const ws1KwRes = await handleDomainsRoutes(makeDomCtx('/api/domains', 'keyword_id=55', 1));
  const ws2KwRes = await handleDomainsRoutes(makeDomCtx('/api/domains', 'keyword_id=55', 2));
  assert.equal(ws1KwRes.status, 200, 'WS1 must access its own keyword_id=55 (200)');
  assert.equal(ws2KwRes.status, 404, 'WS2 must be blocked from WS1 keyword_id=55 (404)');

  // M6: getDomainDeepDossier crossFootprintRows scopes by workspaceId & keywordId & excludes keyword_ignored_pins
  const footprintSql = makeSqlSpy((q) => {
    if (q.includes('FROM keyword_serp_positions ksp') && q.includes('ump.clean_domain AS cross_domain')) {
      return [];
    }
    if (q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')) {
      return [{
        pin_id: '77700000000001',
        title: 'Test Pin',
        clean_domain: 'ws1-serp-blog.com',
        destination_url: 'https://ws1-serp-blog.com/post',
        creator_username: 'chef_ws1',
        save_count: 200,
        repin_count: 50,
        rank_position: 3,
        is_displaced: false,
        keyword_id: 55,
        keyword: 'soup'
      }];
    }
    return [];
  });
  await getDomainDeepDossier(footprintSql, 'ws1-serp-blog.com', { workspaceId: 2, keywordId: 55, fastPath: true });
  const crossCall = footprintSql.calls.find((c) => c.query.includes('ump.clean_domain AS cross_domain'));
  assert.ok(crossCall, 'Must run cross-footprint query when topAccounts is non-empty');
  assert.ok(crossCall.query.includes('kf_ws.workspace_id =') && crossCall.values.includes(2), 'Cross-footprint query must scope by workspaceId');
  assert.ok(crossCall.query.includes('ksp.keyword_id =') && crossCall.values.includes(55), 'Cross-footprint query must scope by keywordId');
  assert.ok(crossCall.query.includes('keyword_ignored_pins'), 'Cross-footprint query must exclude keyword_ignored_pins');
});

// ============================================================================
// 6. B1, B2, B3, B4, B5, B6, M1, M7 Behavioral Security & Shared-Entity 409 Guards
// ============================================================================
test('Wave 3.6: B1-B6, M1 & M7 enforce WS1=200 vs WS2=404 IDOR isolation, 409 *_SHARED guards, FOR UPDATE tx delete, and exact M1 settings key cleanup', async () => {
  // --- B1: resolveKeywordBySlug(autoCreate=true) scopes SELECT by workspace & links folder atomically ---
  const b1Sql = makeSqlSpy((q, vals) => {
    // Keyword "ws1 soup" exists ONLY in WS 1 (id=101); WS 2 has folder 202
    if (q.includes('FROM tracked_keywords tk') && q.includes('kf.workspace_id =')) {
      const wid = vals[vals.length - 1];
      return Number(wid) === 1 ? [{ id: 101, keyword: 'ws1 soup' }] : [];
    }
    if (q.includes('SELECT id') && q.includes('FROM keyword_folders') && q.includes('WHERE workspace_id =')) {
      return Number(vals[0]) === 2 ? [{ id: 202 }] : [];
    }
    if (q.includes('INSERT INTO tracked_keywords')) {
      return [{ id: 101, keyword: 'ws1 soup' }];
    }
    return [];
  });
  const ws2Resolved = await resolveKeywordBySlug(b1Sql, 'ws1-soup', true, { workspaceId: 2 });
  assert.equal(ws2Resolved.id, 101);
  assert.ok(
    b1Sql.calls.some((c) => c.query.includes('FROM tracked_keywords tk') && c.query.includes('kf.workspace_id =') && c.values.includes(2)),
    'B1: resolveKeywordBySlug(autoCreate=true) must still run workspace-scoped SELECT first'
  );
  assert.ok(
    b1Sql.calls.some((c) => c.query.includes('INSERT INTO keyword_folder_items') && c.values.includes(202) && c.values.includes(101)),
    'B1: autoCreate miss must link keyword into caller-owned folder inside same transaction'
  );

  // POST /api/keywords/sync with WS 2 when WS 2 has no folder -> fails closed (400), NEVER crawls WS 1 keyword
  const noFolderSql = makeSqlSpy((q, vals) => {
    if (q.includes('FROM tracked_keywords tk') && q.includes('kf.workspace_id =')) {
      return Number(vals[vals.length - 1]) === 1 ? [{ id: 101, keyword: 'ws1 soup' }] : [];
    }
    return [];
  });
  const syncWs2Res = await handleKeywordsRoutes({
    pathname: '/api/keywords/sync',
    method: 'POST',
    request: { headers: new Headers(), json: async () => ({ slug: 'ws1-soup' }) },
    searchParams: new URLSearchParams(),
    env: {},
    ctx: null,
    sql: noFolderSql,
    workspaceId: 2,
    jsonResponse: makeJsonResponse,
    methodNotAllowedResponse: makeMethodNotAllowed,
    clampLimit: (v, d) => Number(v) || d,
    buildCanonicalCacheKey,
    getCachedOrFetch: async (_k, fn) => fn(),
    invalidateEdgeCache: async () => {},
    safeWaitUntil: () => {},
    isValidPinId: () => true,
    tripPinterestCircuitBreaker: () => {},
    redactSecrets: (s) => s
  });
  assert.equal(syncWs2Res.status, 400, 'B1: POST /api/keywords/sync must not hijack WS1 keyword when WS2 lacks a folder');

  // --- B2: apply_to_all, updateKeywordSettings & toggle protect shared keywords ---
  const b2Sql = makeSqlSpy((q) => {
    if (q.includes('FROM app_settings') || q.includes('FROM workspace_settings')) return [];
    if (q.includes('other_workspace_count')) return [{ owned: true, other_workspace_count: 1 }];
    return [];
  });
  await updateAppSettings(b2Sql, { max_serp_pins: 100, apply_to_all: true }, { workspaceId: 1 });
  const updateKw = b2Sql.calls.find((c) => c.query.includes('UPDATE tracked_keywords'));
  const updateKsp = b2Sql.calls.find((c) => c.query.includes('UPDATE keyword_serp_positions'));
  assert.ok(updateKw.query.includes('kf.workspace_id =') && updateKw.query.includes('kf2.workspace_id <>'), 'B2: apply_to_all tracked_keywords must exclude shared keywords');
  assert.ok(updateKsp.query.includes('kf.workspace_id =') && updateKsp.query.includes('kf2.workspace_id <>'), 'B2: apply_to_all keyword_serp_positions must exclude shared keywords');

  await assert.rejects(
    () => updateKeywordSettings(b2Sql, 101, { target_pin_count: 50 }, { workspaceId: 1 }),
    (err) => err?.status === 409 && err?.code === 'KEYWORD_SHARED'
  );

  const toggleSharedRes = await handleKeywordsRoutes({
    pathname: '/api/keywords/toggle',
    method: 'POST',
    request: { headers: new Headers(), json: async () => ({ id: 101, is_active: false }) },
    searchParams: new URLSearchParams(),
    env: {},
    ctx: null,
    sql: b2Sql,
    workspaceId: 1,
    jsonResponse: makeJsonResponse,
    methodNotAllowedResponse: makeMethodNotAllowed,
    clampLimit: (v, d) => Number(v) || d,
    buildCanonicalCacheKey,
    getCachedOrFetch: async (_k, fn) => fn(),
    invalidateEdgeCache: async () => {},
    safeWaitUntil: () => {},
    isValidPinId: () => true,
    tripPinterestCircuitBreaker: () => {},
    redactSecrets: (s) => s
  });
  assert.equal(toggleSharedRes.status, 409);
  assert.equal(toggleSharedRes.payload.error, 'KEYWORD_SHARED');

  // --- B3: POST /api/creators/sync WS1 vs WS2 IDOR + workspace-scoped dead-creator prune ---
  const b3Sql = makeSqlSpy((q, vals) => {
    if (q.includes('SELECT id, username, source_folder_id FROM competitor_profiles')) {
      return [{ id: 77, username: 'ws1_chef', source_folder_id: 13 }];
    }
    if (q.includes('WITH creator_workspaces AS')) {
      const wid = vals[vals.length - 1];
      return Number(wid) === 1
        ? [{ owned: true, other_workspace_count: 1 }]
        : [{ owned: false, other_workspace_count: 1 }];
    }
    return [];
  });
  const creatorSyncWs2 = await handleCreatorsRoutes({
    pathname: '/api/creators/sync',
    method: 'POST',
    request: { headers: new Headers(), json: async () => ({ username: 'ws1_chef' }) },
    searchParams: new URLSearchParams(),
    env: {},
    ctx: null,
    sql: b3Sql,
    workspaceId: 2,
    jsonResponse: makeJsonResponse,
    methodNotAllowedResponse: makeMethodNotAllowed,
    clampLimit: (v, d) => Number(v) || d,
    buildCanonicalCacheKey,
    getCachedOrFetch: async (_k, fn) => fn(),
    invalidateEdgeCache: async () => {},
    safeWaitUntil: () => {},
    tripPinterestCircuitBreaker: () => {}
  });
  assert.equal(creatorSyncWs2.status, 404, 'B3: POST /api/creators/sync must return 404 for foreign creator');

  // Dead (0,0) shared creator in syncCompetitorProfile must unlink WS1 ONLY (never global DELETE competitor_profiles)
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    resource_response: {
      status: 'success',
      data: { username: 'ws1_chef', full_name: 'WS1 Chef', profile_reach: 0, profile_views: 0, follower_count: 0, pin_count: 0, board_count: 0 }
    }
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    const deadSql = makeSqlSpy((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('WHERE LOWER(username)')) {
        return [{ id: 77, username: 'ws1_chef', account_type: 'competitor', monthly_reach: 0, profile_views: 0, dead_zero_one_strikes: 1 }];
      }
      if (q.includes('SELECT id, username, source_folder_id FROM competitor_profiles')) {
        return [{ id: 77, username: 'ws1_chef', source_folder_id: 13 }];
      }
      if (q.includes('WITH creator_workspaces AS')) {
        return [{ owned: true, other_workspace_count: 1 }];
      }
      return [];
    });
    const pruned = await syncCompetitorProfile(deadSql, 'ws1_chef', '', { workspaceId: 1, disableGlobalCookieFallback: true });
    assert.equal(pruned.pruned, true);
    assert.equal(
      deadSql.calls.some((c) => c.query.includes('DELETE FROM competitor_profiles')),
      false,
      'B3: Dead (0,0) creator shared across workspaces must unlink caller workspace only, never global-delete'
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  // --- B4 & B5: Cluster seeds ownership, folder_id requirement, safe conflict guard & fail-closed B5 ---
  // Seed 555000000001 owned strictly by WS 1; Folder 13 owned strictly by WS 1
  const b4Sql = makeSqlSpy((q, vals) => {
    if (q.includes('FROM campaign_pin_graph_seeds') && q.includes('BOOL_OR(workspace_id =')) {
      const wid = Number(vals[0]);
      return wid === 1
        ? [{ owned: true, other_workspace_count: 0 }]
        : [{ owned: false, other_workspace_count: 1 }];
    }
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      const [fid, wid] = vals;
      return Number(fid) === 13 && Number(wid) === 1 ? [{ id: 13, workspace_id: 1, name: 'WS1 Folder' }] : [];
    }
    if (q.includes('INSERT INTO cluster_seeds')) {
      return [{ pin_id: '555000000001', label: 'WS1 Seed', is_competitor: true, last_crawled_at: null }];
    }
    return [];
  });
  const makeClusterCtx = (pathname, body, workspaceId) => ({
    pathname,
    method: 'POST',
    request: { headers: new Headers(), json: async () => body },
    searchParams: new URLSearchParams(),
    env: {},
    ctx: null,
    sql: b4Sql,
    workspaceId,
    jsonResponse: makeJsonResponse,
    methodNotAllowedResponse: makeMethodNotAllowed,
    clampLimit: (v, d) => Number(v) || d,
    buildCanonicalCacheKey,
    getCachedOrFetch: async (_k, fn) => fn(),
    invalidateEdgeCache: async () => {},
    safeWaitUntil: () => {},
    isValidPinId: () => true
  });

  // POST /api/candidates/delete: missing seed_pin_id -> 400; WS2 foreign seed -> 404; WS1 owned seed -> 200
  assert.equal((await handleClusterRoutes(makeClusterCtx('/api/candidates/delete', { candidate_pin_ids: ['1234567890'] }, 2))).status, 400);
  assert.equal((await handleClusterRoutes(makeClusterCtx('/api/candidates/delete', { seed_pin_id: '555000000001', candidate_pin_ids: ['1234567890'] }, 2))).status, 404);
  assert.equal((await handleClusterRoutes(makeClusterCtx('/api/candidates/delete', { seed_pin_id: '555000000001', candidate_pin_ids: ['1234567890'] }, 1))).status, 200);

  // POST /api/seeds/import-raw-json: WS2 foreign seed -> 404
  assert.equal((await handleClusterRoutes(makeClusterCtx('/api/seeds/import-raw-json', { seed_pin_id: '555000000001', raw_json: {} }, 2))).status, 404);

  // POST /api/workflow/trigger: empty target -> 400; WS2 foreign seed -> 404
  assert.equal((await handleClusterRoutes(makeClusterCtx('/api/workflow/trigger', {}, 1))).status, 400);
  assert.equal((await handleClusterRoutes(makeClusterCtx('/api/workflow/trigger', { seed_pin_id: '555000000001' }, 2))).status, 404);

  // POST /api/seeds & /api/seeds/bulk: missing folder_id -> 400; foreign folder_id -> 404; WS1 owned folder -> 201 + cpgs insert + conflict guard
  assert.equal((await handleClusterRoutes(makeClusterCtx('/api/seeds', { pin_id: '555000000001', label: 'A' }, 1))).status, 400);
  assert.equal((await handleClusterRoutes(makeClusterCtx('/api/seeds', { pin_id: '555000000001', label: 'A', folder_id: 13 }, 2))).status, 404);
  const createdSeedRes = await handleClusterRoutes(makeClusterCtx('/api/seeds', { pin_id: '555000000001', label: 'WS1 Seed', folder_id: 13 }, 1));
  assert.equal(createdSeedRes.status, 201);
  assert.ok(b4Sql.calls.some((c) => c.query.includes('INSERT INTO cluster_seeds') && c.query.includes('WHERE NOT EXISTS') && c.query.includes('cpgs.workspace_id <>')));
  assert.ok(b4Sql.calls.some((c) => c.query.includes('INSERT INTO campaign_pin_graph_seeds') && c.values.includes(13) && c.values.includes(1)));
  assert.equal((await handleClusterRoutes(makeClusterCtx('/api/seeds/bulk', { pin_ids: ['555000000001'] }, 1))).status, 400);

  // B5: bulkDeleteClusterSeedsService MUST NOT swallow DB errors on stillSharedRows
  const b5ErrSql = makeSqlSpy((q) => {
    if (q.includes('SELECT DISTINCT seed_pin_id') && q.includes('WHERE workspace_id =')) {
      return [{ seed_pin_id: '555000000001' }];
    }
    if (q.includes('SELECT DISTINCT seed_pin_id') && !q.includes('WHERE workspace_id =')) {
      throw new Error('SIMULATED_PG_CONNECTION_DROP');
    }
    return [];
  });
  await assert.rejects(
    () => bulkDeleteClusterSeedsService(b5ErrSql, { pinIds: ['555000000001'], purgeDatabase: true, workspaceId: 1 }),
    /SIMULATED_PG_CONNECTION_DROP/
  );
  assert.equal(b5ErrSql.calls.some((c) => c.query.includes('DELETE FROM cluster_seeds')), false, 'B5: DB error on stillSharedRows must abort before DELETE FROM cluster_seeds');

  // --- B6 & M7: Pin ownership CTE (candidate_graph_nodes + competitor_seed_pins), FOR UPDATE inside tx, scoped kip delete, 409 *_SHARED ---
  const b6Sql = makeSqlSpy((q, vals) => {
    if (q.includes('WITH pin_workspaces AS')) {
      const wid = Number(vals[vals.length - 1]);
      return wid === 1
        ? [{ owned: true, other_workspace_count: 1 }]
        : [{ owned: false, other_workspace_count: 1 }];
    }
    return [];
  });
  const makePinCtx = (pathname, workspaceId) => ({
    pathname,
    method: 'DELETE',
    request: { headers: new Headers() },
    searchParams: new URLSearchParams(),
    env: {},
    ctx: null,
    sql: b6Sql,
    workspaceId,
    isValidPinId: (id) => /^\d{6,30}$/.test(String(id || '')),
    jsonResponse: makeJsonResponse,
    methodNotAllowedResponse: makeMethodNotAllowed,
    invalidateEdgeCache: async () => {},
    buildCanonicalCacheKey,
    redactSecrets: (s) => s
  });

  // WS2 foreign pin -> 404; WS1 shared pin -> 200 unlinked_only (no UMP delete, FOR UPDATE ran inside tx, kip scoped)
  assert.equal((await handlePinsRoutes(makePinCtx('/api/pins/1098245059167667976', 2))).status, 404);
  const sharedPinDel = await handlePinsRoutes(makePinCtx('/api/pins/1098245059167667976', 1));
  assert.equal(sharedPinDel.status, 200);
  assert.equal(sharedPinDel.payload.purged, false);
  assert.equal(sharedPinDel.payload.unlinked_only, true);
  assert.equal(b6Sql.calls.some((c) => c.query.includes('DELETE FROM universal_master_pins')), false);
  const cteCall = b6Sql.calls.find((c) => c.query.includes('WITH pin_workspaces AS'));
  assert.ok(cteCall.query.includes('FROM candidate_graph_nodes cgn') && cteCall.query.includes('FROM competitor_seed_pins csp'), 'B6: pin_workspaces CTE must cover candidate_graph_nodes & competitor_seed_pins');
  assert.ok(b6Sql.calls.some((c) => c.query.includes('SELECT pin_id FROM universal_master_pins WHERE pin_id =') && c.query.includes('FOR UPDATE')), 'B6: DELETE /api/pins/:id must acquire FOR UPDATE lock inside tx');
  const kipDel = b6Sql.calls.find((c) => c.query.includes('DELETE FROM keyword_ignored_pins kip'));
  assert.ok(kipDel && kipDel.query.includes('kf.workspace_id =') && kipDel.query.includes('kf2.workspace_id <>'), 'B6: keyword_ignored_pins delete must be scoped to caller non-shared keywords');

  // M7: Shared pin snapshot / daily-metrics / creator pin-snapshot / SERP tombstone return 409 *_SHARED
  assert.equal((await handlePinsRoutes(makePinCtx('/api/pins/1098245059167667976/snapshots/2026-11-10', 1))).status, 409);
  assert.equal((await handlePinsRoutes(makePinCtx('/api/pins/1098245059167667976/daily-metrics/2026-11-10', 1))).status, 409);
  const creatorPinSnap409 = await handleCreatorsRoutes({
    pathname: '/api/creators/pin-snapshot',
    method: 'DELETE',
    request: { headers: new Headers(), json: async () => ({}) },
    searchParams: new URLSearchParams('id=2026-11-10&pin_id=1098245059167667976'),
    env: {},
    ctx: null,
    sql: b6Sql,
    workspaceId: 1,
    jsonResponse: makeJsonResponse,
    methodNotAllowedResponse: makeMethodNotAllowed,
    clampLimit: (v, d) => Number(v) || d,
    buildCanonicalCacheKey,
    getCachedOrFetch: async (_k, fn) => fn(),
    invalidateEdgeCache: async () => {},
    safeWaitUntil: () => {},
    tripPinterestCircuitBreaker: () => {}
  });
  assert.equal(creatorPinSnap409.status, 409);
  assert.equal(creatorPinSnap409.payload.error, 'PIN_SNAPSHOT_SHARED');

  await assert.rejects(
    () => ignoreAndRemoveSerpPin(b2Sql, { keywordId: 101, pinId: '1098245059167667976', workspaceId: 1 }),
    (err) => err?.status === 409 && err?.code === 'SERP_TOMBSTONE_SHARED'
  );

  // --- M1: deleteWorkspace cleans canonical newborn_engine_settings_ws_N and omits dead keys ---
  const m1Sql = makeSqlSpy((q) => {
    if (q.includes('FROM workspaces') && q.includes('WHERE id =')) {
      return [{ id: 3, name: 'WS3', slug: 'ws3', is_default: false }];
    }
    if (q.includes('FROM workspaces')) {
      return [
        { id: 1, name: 'Default', slug: 'default', is_default: true },
        { id: 3, name: 'WS3', slug: 'ws3', is_default: false }
      ];
    }
    if (q.includes('DELETE FROM workspaces')) return [{ id: 3, name: 'WS3', slug: 'ws3' }];
    return [];
  });
  const deletedWs = await deleteWorkspace(m1Sql, 3);
  assert.equal(deletedWs.id, 3);
  const appSettingsDel = m1Sql.calls.find((c) => c.query.includes('DELETE FROM app_settings'));
  assert.ok(appSettingsDel, 'deleteWorkspace must delete workspace-scoped app_settings rows');
  const deletedKeys = appSettingsDel.values.find((v) => Array.isArray(v)) || [];
  assert.ok(deletedKeys.includes('newborn_engine_settings_ws_3'), 'M1: must delete canonical newborn_engine_settings_ws_3');
  assert.equal(deletedKeys.includes('newborn_settings_ws_3'), false, 'M1: stale newborn_settings_ws_3 key must be removed');
  assert.equal(deletedKeys.includes('pin_qualification_rules_ws_3'), false, 'M1: dead pin_qualification_rules_ws_3 key must be removed');

  // Canonical cache keys isolate WS1 vs WS2
  for (const ns of ['keywords:pins', 'creators:boards', 'api:overview', 'search:autocomplete']) {
    const k1 = buildCanonicalCacheKey(ns, { workspace_id: 1, q: 'soup' });
    const k2 = buildCanonicalCacheKey(ns, { workspace_id: 2, q: 'soup' });
    assert.ok(k1.startsWith(`ws:1:${ns}`));
    assert.ok(k2.startsWith(`ws:2:${ns}`));
    assert.notEqual(k1, k2);
  }
});

// ============================================================================
// 7. Frontend VM & SSR Head Behavioral Tests (M4 Allowlist, M5 SSR Head, Keywords, Folders)
// ============================================================================
test('Wave 3.7: M4 switchWorkspace allowlist, M5 server-side __PAE_ACTIVE_WORKSPACE_ID__ head render, workspace-keyed command palette cache, keywords & folders filters', async () => {
  // M5: Shared SSR <head> renders window.__PAE_ACTIVE_WORKSPACE_ID__=<wid> from requestContextStorage
  const headWs2 = await requestContextStorage.run({ workspaceId: 2 }, () => renderSharedDocumentHead({ title: 'Test' }));
  assert.ok(headWs2.includes('<script>window.__PAE_ACTIVE_WORKSPACE_ID__=2;</script>'), 'M5: SSR head must render active workspaceId from request context');
  const headDefault = renderSharedDocumentHead({ title: 'Test' });
  assert.ok(headDefault.includes('<script>window.__PAE_ACTIVE_WORKSPACE_ID__=1;</script>'), 'M5: SSR head must default to workspace 1 outside request context');

  // M4: switchWorkspace() strict allowlist behavior across bare pages vs entity URLs & query params
  const sidebarCode = stripScriptTags(getAppSidebarClientScriptCode());
  const runSwitchAt = async (pathname, search = '') => {
    const storageMap = new Map([
      ['pae_pin_breadcrumb_ctx', JSON.stringify({ workspaceId: 1, label: 'Folder 13' })],
      ['pae_ws_1_recent', 'abc'],
      ['unrelated_key', 'keep']
    ]);
    const makeStorage = () => ({
      get length() { return storageMap.size; },
      key: (i) => Array.from(storageMap.keys())[i] ?? null,
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k)
    });
    let assignedUrl = null;
    let reloaded = false;
    const mockFetch = async () => ({ ok: true, json: async () => ({ success: true }) });
    const ctx = vm.createContext({
      window: {
        __PAE_ACTIVE_WORKSPACE_ID__: 1,
        location: {
          pathname,
          search,
          href: `https://app.hymum.com${pathname}${search}`,
          assign: (u) => { assignedUrl = u; },
          reload: () => { reloaded = true; }
        },
        apiFetch: mockFetch,
        safeApiFetch: mockFetch,
        addEventListener: () => {}
      },
      fetch: mockFetch,
      AbortController,
      document: { addEventListener: () => {}, querySelector: () => null },
      sessionStorage: makeStorage(),
      localStorage: makeStorage(),
      URLSearchParams,
      setTimeout,
      clearTimeout,
      console
    });
    ctx.window.window = ctx.window;
    new vm.Script(sidebarCode).runInContext(ctx);
    const sw = ctx.window.paeWorkspaceSwitcher();
    sw.activeWorkspaceId = 1;
    await sw.switchWorkspace(2);
    return { assignedUrl, reloaded, storageMap };
  };

  // Bare allowlisted routes reload in place
  for (const barePath of ['/', '/radar', '/pulse', '/discover', '/discover/hunt', '/newborn', '/watchlist', '/settings', '/campaigns', '/folders', '/keywords', '/domains', '/accounts']) {
    const r = await runSwitchAt(barePath, '');
    assert.equal(r.reloaded, true, `Allowlisted bare path ${barePath} must reload in place`);
    assert.equal(r.assignedUrl, null);
    assert.equal(r.storageMap.has('pae_pin_breadcrumb_ctx'), false);
    assert.equal(r.storageMap.has('pae_ws_1_recent'), false);
    assert.equal(r.storageMap.get('unrelated_key'), 'keep');
  }

  // Entity paths & query params MUST redirect to /radar
  const redirectCases = [
    ['/folders/13', ''],
    ['/chef_amelia', ''],
    ['/chef_amelia/autumn-soups', ''],
    ['/pin/123456789012', ''],
    ['/keywords', '?q=soup'],
    ['/keywords', '?keyword=soup'],
    ['/keywords', '?slug=soup'],
    ['/domains', '?domain=example.com'],
    ['/accounts', '?creator=chef_amelia'],
    ['/accounts', '?competitor=chef_amelia'],
    ['/folders', '?folder=13'],
    ['/discover', '?folder_id=13'],
    ['/newborn', '?run_id=24']
  ];
  for (const [p, qs] of redirectCases) {
    const r = await runSwitchAt(p, qs);
    assert.equal(r.assignedUrl, '/radar', `Entity URL ${p}${qs} must redirect to /radar on workspace switch`);
    assert.equal(r.reloaded, false);
  }

  // Command palette _cmdCache isolation by workspaceId
  let autocompleteCalls = 0;
  const mockPaletteFetch = async () => {
    autocompleteCalls += 1;
    return { ok: true, json: async () => ({ entities: { keywords: [{ id: autocompleteCalls, label: `hit-${autocompleteCalls}` }], creators: [], folders: [], domains: [] } }) };
  };
  const paletteCtx = vm.createContext({
    window: {
      __PAE_ACTIVE_WORKSPACE_ID__: 1,
      location: { pathname: '/radar', search: '', reload: () => {} },
      apiFetch: mockPaletteFetch,
      safeApiFetch: mockPaletteFetch,
      addEventListener: () => {}
    },
    fetch: mockPaletteFetch,
    AbortController,
    document: { addEventListener: () => {}, querySelector: () => null },
    URLSearchParams,
    setTimeout,
    clearTimeout,
    console
  });
  paletteCtx.window.window = paletteCtx.window;
  new vm.Script(sidebarCode).runInContext(paletteCtx);
  const palette = paletteCtx.window.paeCommandPalette();
  palette.cmdQuery = 'cranberry';
  palette._cmdSeq = 1;
  await palette.fetchCmdSuggestions('cranberry', 1);
  assert.equal(autocompleteCalls, 1);
  assert.equal(palette._cmdCache.has('1:cranberry'), true);
  palette.onCmdInput();
  assert.equal(palette.cmdLoading, false);
  paletteCtx.window.__PAE_ACTIVE_WORKSPACE_ID__ = 2;
  palette.onCmdInput();
  assert.equal(palette.cmdLoading, true);
  assert.equal(palette._cmdCache.has('1:cranberry'), false);
  if (palette._cmdTimer) clearTimeout(palette._cmdTimer);
  await palette.fetchCmdSuggestions('cranberry', palette._cmdSeq);
  assert.equal(autocompleteCalls, 2);
  assert.equal(palette._cmdCache.has('2:cranberry'), true);

  // keywords-client-app: settingsApplyGlobal === false and fetchFolders() leaves activeFolder null on unmatched ID
  const kwJs = stripScriptTags(getKeywordsClientAppScript());
  const mockKwFetch = async (url) => {
    if (String(url).includes('/api/folders')) {
      return { ok: true, json: async () => ({ folders: [{ id: 13, name: 'Folder 13' }] }) };
    }
    return { ok: true, json: async () => ({ keywords: [], settings: { max_serp_pins: 50 } }) };
  };
  const kwCtx = vm.createContext({
    window: {
      location: { pathname: '/keywords', search: '?folder_id=999', href: 'https://app.hymum.com/keywords?folder_id=999' },
      history: { replaceState: () => {}, pushState: () => {} },
      apiFetch: mockKwFetch,
      safeApiFetch: mockKwFetch,
      addEventListener: () => {}
    },
    document: { addEventListener: () => {}, querySelector: () => null },
    URLSearchParams,
    setTimeout,
    clearTimeout,
    console
  });
  kwCtx.window.window = kwCtx.window;
  new vm.Script(kwJs).runInContext(kwCtx);
  const kwApp = kwCtx.keywordStudio();
  assert.equal(kwApp.settingsApplyGlobal, false);
  kwApp.activeFolderId = 999;
  await kwApp.fetchFolders();
  assert.equal(kwApp.activeFolder, null);

  // folders-client-app: scopeFilter = 'tracked_only'
  const fldJs = stripScriptTags(getFoldersClientAppScript());
  const fldCtx = vm.createContext({
    window: {
      location: { pathname: '/folders/13', search: '', href: 'https://app.hymum.com/folders/13' },
      history: { replaceState: () => {}, pushState: () => {} },
      addEventListener: () => {}
    },
    document: { addEventListener: () => {}, querySelector: () => null },
    URLSearchParams,
    setTimeout,
    clearTimeout,
    console
  });
  fldCtx.window.window = fldCtx.window;
  new vm.Script(fldJs).runInContext(fldCtx);
  const fldApp = fldCtx.foldersApp('13', 'overview');
  fldApp.crossoverData = {
    all_pins: [
      { pin_id: '1001', title: 'Active SERP Pin', has_active_rank: true, has_vault_rank: false, is_tracked_pin: true, save_count: 500, repin_count: 100 },
      { pin_id: '1002', title: 'Vault Pin', has_active_rank: false, has_vault_rank: true, is_tracked_pin: false, save_count: 300, repin_count: 50 },
      { pin_id: '1003', title: 'Tracked Only Newborn Pin', has_active_rank: false, has_vault_rank: false, is_tracked_pin: true, save_count: 800, repin_count: 240 }
    ]
  };
  fldApp.scopeFilter = 'tracked_only';
  assert.deepEqual(fldApp.filteredPinsList().map((p) => p.pin_id), ['1003']);
});
