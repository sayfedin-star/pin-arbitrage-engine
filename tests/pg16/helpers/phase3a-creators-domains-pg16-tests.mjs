/**
 * tests/pg16/helpers/phase3a-creators-domains-pg16-tests.mjs
 *
 * Real PostgreSQL 16.16 Integration & EXPLAIN (ANALYZE, BUFFERS) SLA Suite for Phase 3A (Pillar 3A-6.2):
 *  0. Sacred Schema Lock (36 tables, 0 matviews, 4 non-ext functions, 3 triggers, 5 migrations, jit=off)
 *  A. Bidirectional Verified Domain Ownership (1->N) & @amazon Second-Order Guard on PG16
 *  B. <1ms Day-0 Context & <3ms Indexed Quick Peek 50 Admission (0 UMP Seq Scans, 0 JIT)
 *  C. Role-Safe Atomic +Track (chk_wctp_enrollment_source), Tracked Daily 7D Gains & <5ms Creator Pin Queries
 *  D. <20ms Scalable 11,000-Pin / 105-Board Boards Intelligence Dynamic Saves Rollup (<2,500 buffers, 0 JIT)
 *  E. Creator Lifecycle Hygiene (30d GL non-business gate, 404/410 preservation & self-heal, multi-WS soft-unlink)
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import { normalizePinResourceDetails, upsertMasterCatalogNonDestructiveTx } from '../../../src/modules/pins/catalog-hydration.mjs';
import { refreshDomainIntelligenceRollup } from '../../../src/modules/domains/rollup-leaderboard-service.mjs';
import { admitQuickPeekCreator } from '../../../src/modules/creators/quick-peek-admission.mjs';
import { listCompetitors, getCompetitorsOverview, markCompetitorRemoved404, syncCompetitorProfile, trackCompetitor } from '../../../src/modules/creators/competitors-crud.mjs';
import { getCompetitorDetail } from '../../../src/modules/creators/creator-detail-service.mjs';
import { listCompetitorAccountPins } from '../../../src/modules/creators/creator-pins-list.mjs';
import { queryCreatorPinsListRows } from '../../../src/modules/creators/creator-pins-list-sql.mjs';
import { getTopDestinationUrls } from '../../../src/modules/creators/creator-top-urls.mjs';
import { bulkEnrollTrackedPins } from '../../../src/modules/creators/tracked-pins-service.mjs';
import { listCreatorTrackedPins } from '../../../src/modules/creators/tracked-pins-repo-sql.mjs';
import { getCompetitorBoards } from '../../../src/modules/creators/boards-read-and-detail.mjs';
import { linkCreatorToFolder, unlinkCreatorFromFolder } from '../../../src/modules/keywords/folders-creators.mjs';
import { probeCreatorsDue } from '../../../src/modules/fanout/fanout-due-probes.mjs';
import { upsertWatchlistItem } from '../../../src/modules/workspaces/watchlist-service.mjs';
import { getWorkspaceSettings, updateWorkspaceSettings } from '../../../src/modules/workspaces/settings-store.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_phase3a_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createWs(sqlOrTx, slug, targets = {}) {
  const [ws] = await sqlOrTx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PG16 P3A ${slug}`}, ${slug}, 'zap', FALSE) RETURNING id;`;
  await sqlOrTx`INSERT INTO public.workspace_settings (workspace_id, extraction_targets) VALUES (${ws.id}, ${jsonbParam(sqlOrTx, targets)});`;
  return ws;
}

function createExplainRecorder(sqlOrTx, captured) {
  return new Proxy(sqlOrTx, {
    apply(target, thisArg, args) {
      const pending = Reflect.apply(target, thisArg, args);
      if (!Array.isArray(args[0]) || !Object.hasOwn(args[0], 'raw') || !pending || typeof pending.then !== 'function') return pending;
      const origThen = pending.then.bind(pending);
      let recorded = false;
      Object.defineProperty(pending, 'then', {
        value(onFulfilled, onRejected) {
          if (!recorded) { recorded = true; captured.push({ strings: args[0], values: args.slice(1) }); }
          return origThen(onFulfilled, onRejected);
        },
        configurable: true, enumerable: false, writable: true
      });
      return pending;
    }
  });
}

function hasPlanNode(node, predicate) {
  if (!node || typeof node !== 'object') return false;
  if (predicate(node)) return true;
  return Array.isArray(node.Plans) && node.Plans.some((c) => hasPlanNode(c, predicate));
}

function hasUmpSeqScan(node) {
  return hasPlanNode(node, (n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'universal_master_pins');
}

async function explainBestOf3(runExplainFn, label) {
  await runExplainFn();
  let best = null;
  for (let i = 0; i < 3; i += 1) {
    const root = (await runExplainFn())?.[0]?.['QUERY PLAN']?.[0] || {};
    assert.equal(root.JIT, undefined, `${label}: EXPLAIN must contain 0 JIT blocks`);
    const ms = Number(root['Execution Time'] ?? 999);
    const bufs = Number(root.Plan?.['Shared Hit Blocks'] ?? 0) + Number(root.Plan?.['Shared Read Blocks'] ?? 0);
    const tempWritten = Number(root.Plan?.['Temp Written Blocks'] ?? 0);
    if (!best || ms < best.ms) best = { ms, bufs, tempWritten, umpSeq: hasUmpSeqScan(root.Plan), plan: root.Plan };
  }
  return best;
}

async function explainCapturedBestOf3(sqlOrTx, entry, label, { timingOff = false } = {}) {
  const opts = timingOff ? 'ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON' : 'ANALYZE, BUFFERS, FORMAT JSON';
  const head = `EXPLAIN (${opts})\n${entry.strings[0]}`;
  const expTpl = Object.assign([head, ...entry.strings.slice(1)], { raw: [head, ...entry.strings.raw.slice(1)] });
  return explainBestOf3(() => sqlOrTx(expTpl, ...entry.values), label);
}

async function measureBaseline11kMs(sqlOrTx) {
  const b = await explainBestOf3(
    () => sqlOrTx`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) SELECT COUNT(*), SUM(g::bigint) FROM generate_series(1, 11000) g;`,
    'Baseline11k'
  );
  return b.ms;
}

export async function runPhase3aCreatorsDomainsPg16Tests(sql) {
  const slaMetrics = {};

  // 0. Sacred Schema Lock & JIT Off
  const [jitRow] = await sql`SHOW jit;`;
  assert.equal(String(jitRow?.jit || '').toLowerCase(), 'off', 'PG16 session must default jit=off');
  const [counts] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE') AS tables,
      (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matviews,
      (SELECT COUNT(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       LEFT JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e' WHERE n.nspname = 'public' AND d.objid IS NULL) AS funcs,
      (SELECT COUNT(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND NOT t.tgisinternal) AS triggers,
      (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations;
  `;
  assert.deepEqual([counts.tables, counts.matviews, counts.funcs, counts.triggers, counts.migrations], [36, 0, 4, 3, 5], 'Sacred schema lock: 36/0/4/3/5');

  // A. Bidirectional Verified Domain Ownership (1->N) & @amazon Second-Order Guard on PG16
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'p3a-sec-a');
    invalidateWorkspaceCaches(ws.id);
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P3A Dom Camp', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('p3a cookie baking', 'p3a-cookie-baking') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const [sallyComp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, website_url, monthly_reach, profile_views, last_synced_at, metadata) VALUES ('sallys_bakery', 'Sallys Bakery', 'https://sallysbaking.com', 450000, 900000, NOW(), ${jsonbParam(tx, { domain_verified: true, is_verified_merchant: true })}) RETURNING id;`;
    const [amzComp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, website_url, monthly_reach, profile_views, last_synced_at, metadata) VALUES ('amazon', 'Amazon', 'https://www.amazon.com', 9000000, 9500000, NOW(), ${jsonbParam(tx, { domain_verified: true, is_verified_merchant: true })}) RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active) VALUES (${folder.id}, ${ws.id}, ${sallyComp.id}, 'metrics_only', TRUE), (${folder.id}, ${ws.id}, ${amzComp.id}, 'metrics_only', TRUE);`;

    const sallyOff = { username: 'sallys_bakery', full_name: 'Sallys Bakery', follower_count: 950000, is_verified_merchant: true };
    const amzOff = { username: 'amazon', full_name: 'Amazon', follower_count: 5000000, is_verified_merchant: true };
    const [pS1, pS2, pCur, pAmzOwn, pAmzAff, pAmzAnon] = ['996100000000000001', '996100000000000002', '996100000000000003', '996100000000000004', '996100000000000005', '996100000000000006'];

    await ingestPinsBatch(tx, [
      { pin_id: pS1, title: 'Sally Cookie', domain: 'sallysbaking.com', clean_domain: 'sallysbaking.com', destination_url: 'https://sallysbaking.com/cookies', creator_username: 'sallys_bakery', save_count: 900, repin_count: 110, is_hydrated: true, was_live_scraped: true, keyword_id: kw.id, workspace_id: ws.id, rank_position: 1, domain_official_user: sallyOff, metadata: { domain_official_user: sallyOff } },
      { pin_id: pCur, title: 'Curated Brownies', domain: 'sallysbaking.com', clean_domain: 'sallysbaking.com', destination_url: 'https://sallysbaking.com/brownies', creator_username: 'curator_fan', save_count: 650, repin_count: 70, is_hydrated: true, was_live_scraped: true, keyword_id: kw.id, workspace_id: ws.id, rank_position: 2 },
      { pin_id: pAmzOwn, title: 'Amazon Own Gadget', domain: 'amazon.com', clean_domain: 'amazon.com', destination_url: 'https://www.amazon.com/dp/OWN1', creator_username: 'amazon', save_count: 500, repin_count: 50, is_hydrated: true, was_live_scraped: true, keyword_id: kw.id, workspace_id: ws.id, rank_position: 3, domain_official_user: amzOff, metadata: { domain_official_user: amzOff } },
      { pin_id: pAmzAff, title: 'Affiliate Blender', domain: 'amazon.com', clean_domain: 'amazon.com', destination_url: 'https://www.amazon.com/dp/THIRD9', creator_username: 'affiliate_blogger', save_count: 800, repin_count: 90, is_hydrated: true, was_live_scraped: true, keyword_id: kw.id, workspace_id: ws.id, rank_position: 4, domain_official_user: amzOff, metadata: { domain_official_user: amzOff } },
      { pin_id: pAmzAnon, title: 'Anon Amazon Find', domain: 'amazon.com', clean_domain: 'amazon.com', destination_url: 'https://www.amazon.com/dp/ANON8', creator_username: '', save_count: 400, repin_count: 40, is_hydrated: true, was_live_scraped: true, keyword_id: kw.id, workspace_id: ws.id, rank_position: 5, domain_official_user: amzOff, metadata: { domain_official_user: amzOff } }
    ], { inTransaction: true });

    await upsertMasterCatalogNonDestructiveTx(tx, [normalizePinResourceDetails({
      pin_id: pS2, title: 'Sally Tart', destination_url: 'https://sallysrecipes.com/tart',
      domain: 'sallysrecipes.com', creator_username: 'sallys_bakery', save_count: 720, repin_count: 80, domain_official_user: sallyOff
    })]);
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES (${ws.id}, ${kw.id}, ${pS2}, 6, FALSE, NOW() - INTERVAL '5 days');`;
    await upsertMasterCatalogNonDestructiveTx(tx, [normalizePinResourceDetails({
      pin_id: pS2, title: 'Sally Tart', description: 'Non-destructive tart refresh', destination_url: 'https://sallysrecipes.com/tart',
      domain: 'sallysrecipes.com', creator_username: 'sallys_bakery', save_count: 720, repin_count: 80, domain_official_user: null
    })]);
    await ingestPinsBatch(tx, [{
      pin_id: pS1, title: 'Sally Cookie', description: 'Non-destructive cookie refresh', domain: 'sallysbaking.com', clean_domain: 'sallysbaking.com',
      destination_url: 'https://sallysbaking.com/cookies', creator_username: 'sallys_bakery', save_count: 900, repin_count: 110,
      is_hydrated: true, was_live_scraped: true, domain_official_user: null, metadata: { domain_official_user: null }
    }], { inTransaction: true });
    const hydRows = await tx`SELECT pin_id, description, metadata->'domain_official_user'->>'username' AS u FROM public.universal_master_pins WHERE pin_id = ANY(${[pS1, pS2]}::text[]) ORDER BY pin_id;`;
    assert.deepEqual(
      hydRows.map((r) => [r.pin_id, r.description, r.u]),
      [[pS1, 'Non-destructive cookie refresh', 'sallys_bakery'], [pS2, 'Non-destructive tart refresh', 'sallys_bakery']],
      '2nd ingestPinsBatch/hydration pass with domain_official_user: null must preserve ownership non-destructively'
    );

    await refreshDomainIntelligenceRollup(tx, { workspaceId: ws.id, throwOnError: true });
    const [tcRow] = await tx`SELECT country, jsonb_typeof(payload) AS ptype, payload FROM public.trends_cache WHERE cache_kind = 'ws_domain_owners' AND country = 'GL' AND filter_key = ${String(ws.id)} AND expires_at > NOW();`;
    assert.ok(tcRow && tcRow.country === 'GL' && tcRow.ptype === 'object');
    assert.deepEqual(tcRow.payload.by_creator?.sallys_bakery, ['sallysbaking.com', 'sallysrecipes.com']);
    assert.equal(tcRow.payload.by_domain?.['amazon.com'], undefined);
    assert.equal(tcRow.payload.by_creator?.amazon, undefined);

    const compRows = await listCompetitors(tx, { workspaceId: ws.id });
    const amzRow = compRows.find((c) => c.username === 'amazon');
    const sallyRow = compRows.find((c) => c.username === 'sallys_bakery');
    assert.deepEqual([amzRow?.verified_domain, amzRow?.verified_domains, amzRow?.is_verified_merchant], [false, [], true]);
    assert.deepEqual([sallyRow?.verified_domain, sallyRow?.verified_domains], [true, ['sallysbaking.com', 'sallysrecipes.com']]);

    const amzPins = await listCompetitorAccountPins(tx, amzComp.id, { workspaceId: ws.id, include_curators: true, limit: 25 });
    const amzDet = await getCompetitorDetail(tx, amzComp.id, { workspaceId: ws.id, includeCurators: true });
    const amzUrls = await getTopDestinationUrls(tx, amzComp.id, { workspaceId: ws.id, include_curators: true, limit: 25 });
    assert.deepEqual(amzPins.pins.map((p) => p.pin_id), [pAmzOwn]);
    assert.deepEqual([amzDet.verified_domain, amzDet.domains.find((d) => d.domain === 'amazon.com')?.pin_count], [false, 1]);
    assert.deepEqual(amzUrls.urls.map((u) => u.clean_slug), ['/dp/own1']);

    const sPinsDef = await listCompetitorAccountPins(tx, sallyComp.id, { workspaceId: ws.id, limit: 25 });
    const sDetDef = await getCompetitorDetail(tx, sallyComp.id, { workspaceId: ws.id, includeCurators: false });
    const sUrlsDef = await getTopDestinationUrls(tx, sallyComp.id, { workspaceId: ws.id, include_curators: false, limit: 25 });
    assert.deepEqual([sPinsDef.pins.map((p) => p.pin_id).sort(), sDetDef.domains.find((d) => d.domain === 'sallysbaking.com')?.pin_count, sUrlsDef.urls.map((u) => u.clean_slug).sort()], [[pS1, pS2], 1, ['/cookies', '/tart']]);

    const sPinsExp = await listCompetitorAccountPins(tx, sallyComp.id, { workspaceId: ws.id, include_curators: true, limit: 25 });
    const sDetExp = await getCompetitorDetail(tx, sallyComp.id, { workspaceId: ws.id, includeCurators: true });
    const sUrlsExp = await getTopDestinationUrls(tx, sallyComp.id, { workspaceId: ws.id, include_curators: true, limit: 25 });
    assert.deepEqual([sPinsExp.pins.map((p) => p.pin_id).sort(), sDetExp.domains.find((d) => d.domain === 'sallysbaking.com')?.pin_count, sUrlsExp.urls.map((u) => u.clean_slug).sort()], [[pS1, pS2, pCur], 2, ['/brownies', '/cookies', '/tart']]);
    invalidateWorkspaceCaches(ws.id);
  });

  // B. <1ms Day-0 Context & <3ms Indexed Quick Peek 50 Admission (0 UMP Seq Scans, 0 JIT)
  await withRolledBackTx(sql, async (tx) => {
    const ws1 = await createWs(tx, 'p3a-qp-ws1');
    const ws2 = await createWs(tx, 'p3a-qp-ws2');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P3A QP Camp', ${ws1.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('p3a qp crafts', 'p3a-qp-crafts') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws1.id}, ${kw.id}, TRUE);`;

    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, clean_domain, domain, save_count, is_hydrated)
      SELECT (996200000000000000::bigint + g)::text, 'BG ' || g, 'bg_user_' || (g % 250), 'bg-' || (g % 250) || '.com', 'bg-' || (g % 250) || '.com', 50, TRUE
      FROM generate_series(1, 2500) AS g;
    `;
    const [pCtx, pDirect, pOwn] = ['996299000000000001', '996299000000000002', '996299000000000003'];
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pinner_username, origin_creator_username, clean_domain, domain, destination_url, save_count, is_hydrated, metadata)
      VALUES
        (${pCtx}, 'Curated Craft', 'qp_direct_a', 'qp_personal_saver', 'qp_origin_maker', 'qpstudio.com', 'qpstudio.com', 'https://qpstudio.com/vase', 300, TRUE, '{}'::jsonb),
        (${pDirect}, 'Direct Craft', 'qp_indexed_chef', 'qp_indexed_chef', NULL, 'qpchef.com', 'qpchef.com', 'https://qpchef.com/bowl', 400, TRUE, '{}'::jsonb),
        (${pOwn}, 'Owner Craft', 'third_cur', 'third_cur', NULL, 'qpbrand.com', 'qpbrand.com', 'https://qpbrand.com/mug', 500, TRUE, ${jsonbParam(tx, { domain_official_user: { username: 'qp_dom_owner', full_name: 'QP Brand', follower_count: 40000 } })});
    `;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES (${ws1.id}, ${kw.id}, ${pCtx}, 1, FALSE, NOW()), (${ws1.id}, ${kw.id}, ${pDirect}, 2, FALSE, NOW()), (${ws1.id}, ${kw.id}, ${pOwn}, 3, FALSE, NOW());`;
    const [enrComp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at) VALUES ('qp_enrolled_biz', 'Enrolled Biz', 100000, 200000, NOW()) RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) VALUES (${folder.id}, ${ws1.id}, ${enrComp.id}, TRUE);`;
    await tx`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at) VALUES
        ('creator_non_business', 'GL', 'qp_personal_saver', ${jsonbParam(tx, { handle: 'qp_personal_saver', classification: 'personal', is_personal_account: true })}, NOW() + INTERVAL '30 days'),
        ('ws_domain_owners', 'GL', ${String(ws1.id)}, ${jsonbParam(tx, { by_domain: { 'qpbrand.com': { username: 'qp_dom_owner', verified: true } }, by_creator: { qp_dom_owner: ['qpbrand.com'] } })}, NOW() + INTERVAL '30 days');
    `;
    await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.competitor_profiles, public.folder_competitor_items, public.trends_cache;`;

    const rEnr = await admitQuickPeekCreator(tx, { workspaceId: ws1.id, username: 'qp_enrolled_biz' });
    const rOwnUnctx = await admitQuickPeekCreator(tx, { workspaceId: ws1.id, username: 'qp_dom_owner' });
    const rOwnDom = await admitQuickPeekCreator(tx, { workspaceId: ws1.id, username: 'qp_dom_owner', domain: 'qpbrand.com' });
    const rCross = await admitQuickPeekCreator(tx, { workspaceId: ws2.id, username: 'qp_indexed_chef' });
    const rCrossEnr = await admitQuickPeekCreator(tx, { workspaceId: ws2.id, username: 'qp_enrolled_biz' });
    const rUnknown = await admitQuickPeekCreator(tx, { workspaceId: ws1.id, username: 'ghost_unknown_handle' });
    assert.deepEqual([rEnr.admission_source, rOwnUnctx.admission_source, rOwnDom.admission_source], ['enrolled_workspace', 'ws_domain_owners', 'domain_owners_cache']);
    assert.deepEqual([rCross.status, rCrossEnr.status, rUnknown.status], [404, 404, 404]);

    const capPin = [];
    const rPin = await admitQuickPeekCreator(createExplainRecorder(tx, capPin), { workspaceId: ws1.id, username: 'qp_personal_saver', pinId: pCtx });
    assert.equal(rPin.admission_source, 'pin_context');
    const pinExp = await explainCapturedBestOf3(tx, capPin.find((c) => /WHERE\s+ump\.pin_id\s*=/i.test(c.strings.join(' '))), 'QuickPeek.pinIdPK');
    assert.equal(pinExp.umpSeq, false, 'Quick Peek pin_id must use 0 UMP Seq Scans');
    assert.ok(pinExp.ms < 1.0, `Quick Peek pin_id PK exceeded 1.0ms SLA: ${pinExp.ms.toFixed(3)}ms`);

    const capDom = [];
    const rDom = await admitQuickPeekCreator(createExplainRecorder(tx, capDom), { workspaceId: ws1.id, username: 'qp_origin_maker', domain: 'qpstudio.com' });
    assert.equal(rDom.admission_source, 'domain_context');
    const domExp = await explainCapturedBestOf3(tx, capDom.find((c) => /ump\.clean_domain\s*=/i.test(c.strings.join(' '))), 'QuickPeek.domainIdx');
    assert.equal(domExp.umpSeq, false, 'Quick Peek domain context must use 0 UMP Seq Scans');
    assert.ok(domExp.ms < 1.0, `Quick Peek domain context exceeded 1.0ms SLA: ${domExp.ms.toFixed(3)}ms`);

    const capUnctx = [];
    const rUnctx = await admitQuickPeekCreator(createExplainRecorder(tx, capUnctx), { workspaceId: ws1.id, username: 'qp_indexed_chef' });
    assert.equal(rUnctx.admission_source, 'workspace_indexed_creator');
    const unctxExp = await explainCapturedBestOf3(tx, capUnctx.find((c) => /keyword_serp_guest_unresolved/i.test(c.strings.join(' '))), 'QuickPeek.unctxIndexed');
    assert.equal(unctxExp.umpSeq, false, 'Quick Peek unctx must use 0 UMP Seq Scans');
    assert.ok(unctxExp.ms < 3.0, `Quick Peek unctx exceeded 3.0ms SLA: ${unctxExp.ms.toFixed(3)}ms`);
    slaMetrics.quickPeek = { pinPkMs: pinExp.ms, domainIdxMs: domExp.ms, unctxIdxMs: unctxExp.ms };
  });

  // C. Role-Safe Atomic +Track, Tracked Daily 7D Gains & <5ms Creator Pin Queries
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'p3a-sec-c');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P3A Track Camp', ${ws.id}, 'default') RETURNING id;`;
    const [bizComp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, website_url, monthly_reach, profile_views, last_synced_at, metadata) VALUES ('p3a_biz_track', 'Biz Track', 'https://biztrack.com', 300000, 500000, NOW(), ${jsonbParam(tx, { domain_verified: true })}) RETURNING id;`;
    const [persComp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at, metadata) VALUES ('p3a_pers_track', 'Pers Track', 0, 0, NOW(), ${jsonbParam(tx, { is_personal_account: true, account_classification: 'personal' })}) RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active, added_at) VALUES (${folder.id}, ${ws.id}, ${bizComp.id}, 'full_sweep', TRUE, NOW() - INTERVAL '12 days'), (${folder.id}, ${ws.id}, ${persComp.id}, 'metrics_only', TRUE, NOW() - INTERVAL '12 days');`;
    await tx`INSERT INTO public.competitor_boards (competitor_id, board_id, name, pin_count) VALUES (${bizComp.id}, 'b_p3a_c1', 'Track Board', 30);`;

    const pNewId = '996399000000000099';
    await assert.rejects(() => bulkEnrollTrackedPins(tx, { workspaceId: ws.id, competitorId: persComp.id, mode: 'quick_peek_pin', pinId: pNewId }), (e) => e?.status === 422 && e?.code === 'PERSONAL_ACCOUNT_NOT_ELIGIBLE');
    const qpRes = await bulkEnrollTrackedPins(tx, {
      workspaceId: ws.id, competitorId: bizComp.id, mode: 'quick_peek_pin', pinId: pNewId, sourceFolderId: folder.id,
      fetchPinsBatchFromPidgetsFn: async () => new Map([[pNewId, {
        pin_id: pNewId, title: 'Quick Peek New Pin', domain: 'biztrack.com', destination_url: 'https://biztrack.com/new',
        image_url: 'https://i.pinimg.com/736x/aa/bb/cc/new.jpg', save_count: 620, repin_count: 75, comment_count: 4,
        pinner: { username: 'p3a_biz_track' }, board: { id: 'b_p3a_c1', name: 'Track Board', url: '/p3a_biz_track/track-board/' }
      }]])
    });
    assert.deepEqual([qpRes.enrolled_count, qpRes.enrollment_source, qpRes.enrollment_badge], [1, 'manual_filter', 'Manual +Track']);
    const [ac] = await tx`
      SELECT
        (SELECT save_count FROM public.universal_master_pins WHERE pin_id = ${pNewId}) AS ump_s,
        (SELECT COUNT(*)::int FROM public.pins_daily_metrics WHERE pin_id = ${pNewId}) AS pdm_c,
        (SELECT enrollment_source FROM public.workspace_creator_tracked_pins WHERE workspace_id = ${ws.id} AND competitor_id = ${bizComp.id} AND pin_id = ${pNewId}) AS src,
        (SELECT COUNT(*)::int FROM public.workspace_watchlist WHERE workspace_id = ${ws.id}) AS wl_c;
    `;
    assert.deepEqual([Number(ac.ump_s), ac.pdm_c, ac.src, ac.wl_c], [620, 1, 'manual_filter', 0]);

    await tx`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, clean_domain, domain, save_count, is_hydrated) SELECT (996350000000000000::bigint + g)::text, 'BG ' || g, 'other_' || (g % 200), 'other.com', 'other.com', 50, TRUE FROM generate_series(1, 3000) AS g;`;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, clean_domain, domain, destination_url, board_id, board_name, save_count, repin_count, is_hydrated, daily_save_velocity, delta_saves_24h, first_discovered_at, last_scraped_at)
      SELECT (996300000000000000::bigint + g)::text, 'Tracked Pin #' || g, 'p3a_biz_track', 'biztrack.com', 'biztrack.com', 'https://biztrack.com/p/' || g, 'b_p3a_c1', 'Track Board', 480 + g, 50, TRUE, 20, 20, NOW() - INTERVAL '10 days', NOW()
      FROM generate_series(1, 24) AS g;
    `;
    await tx`INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id, discovered_at) SELECT ${bizComp.id}, 'b_p3a_c1', (996300000000000000::bigint + g)::text, NOW() - INTERVAL '10 days' FROM generate_series(1, 24) AS g;`;
    await tx`INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, enrollment_source, is_active, enrolled_at) SELECT ${ws.id}, ${bizComp.id}, (996300000000000000::bigint + g)::text, CASE WHEN g <= 12 THEN 'auto_serp' ELSE 'manual_filter' END, TRUE, NOW() - INTERVAL '10 days' FROM generate_series(1, 24) AS g;`;
    await tx`INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count) SELECT (996300000000000000::bigint + g)::text, (NOW() AT TIME ZONE 'UTC')::date - d.off, TRUE, d.base + g, 40 FROM generate_series(1, 24) AS g CROSS JOIN (VALUES (7, 300), (6, 340), (0, 480)) AS d(off, base);`;
    await tx`ANALYZE public.universal_master_pins, public.competitor_board_pins, public.workspace_creator_tracked_pins, public.pins_daily_metrics;`;

    const tdDef = await listCreatorTrackedPins(tx, { workspaceId: ws.id, competitorId: bizComp.id });
    const td25 = await listCreatorTrackedPins(tx, { workspaceId: ws.id, competitorId: bizComp.id, limit: 25 });
    const td50 = await listCreatorTrackedPins(tx, { workspaceId: ws.id, competitorId: bizComp.id, limit: 50 });
    const td100 = await listCreatorTrackedPins(tx, { workspaceId: ws.id, competitorId: bizComp.id, limit: 100 });
    const tdAuto = await listCreatorTrackedPins(tx, { workspaceId: ws.id, competitorId: bizComp.id, enrollmentFilter: 'auto', limit: 50 });
    const tdMan = await listCreatorTrackedPins(tx, { workspaceId: ws.id, competitorId: bizComp.id, enrollmentFilter: 'manual', limit: 50 });
    assert.deepEqual([tdDef.limit, tdDef.items.length, tdDef.total, tdDef.total_pages, td25.items.length, td50.limit, td100.limit], [10, 10, 25, 3, 25, 50, 100]);
    assert.equal(tdAuto.total, 12);
    assert.ok(tdAuto.items.every((it) => it.enrollment_badge === 'Auto Top-20'));
    assert.equal(tdMan.total, 13);
    assert.ok(tdMan.items.every((it) => it.enrollment_badge === 'Manual +Track'));
    assert.equal(tdAuto.items.find((it) => it.pin_id === '996300000000000001')?.gains_7d, 140);

    const apCtx = {
      wid: ws.id, numericId: bizComp.id, effectiveFullSweep: true, normCreatorUser: 'p3a_biz_track',
      primaryDomain: 'biztrack.com', verifiedDomains: ['biztrack.com'], brandPreviewAliases: ['preview_biztrack_com'],
      activeScope: 'official', cleanUsername: 'p3a_biz_track', safeFolderId: null, ranked_only: false,
      minSavesNum: null, maxSavesNum: null, minRepinsNum: null, maxRepinsNum: null, minAgeDaysNum: null, maxAgeDaysNum: null,
      activeLinkState: 'all', searchPattern: null, cleanBoardId: null, boardPattern: null, cleanBoardSlug: null,
      product_only: false, articles_only: false, sort: 'saves_desc', pLim: 10, offset: 0,
      minVelNum: null, qualified_only: false, isHighVelocity: false, isChangedOnly: false, stageFilter: null
    };
    await tx`SET LOCAL random_page_cost = 1.1;`;
    const cBase11kMs = await measureBaseline11kMs(tx);
    const cScale = (process.env.CI === 'true' || cBase11kMs <= 2.5) ? 1.0 : Math.max(1.0, cBase11kMs / 2.5);
    const apExp = await explainBestOf3(() => tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${queryCreatorPinsListRows(tx, apCtx)}`, 'AccountPins');
    assert.equal(apExp.umpSeq, false, 'Account Pins must execute 0 Seq Scans on universal_master_pins');
    assert.ok(apExp.ms < 5.0 * cScale, `Account Pins exceeded ${(5.0 * cScale).toFixed(2)}ms SLA (baseline11k=${cBase11kMs.toFixed(2)}ms): ${apExp.ms.toFixed(3)}ms`);

    const capTd = [];
    await listCreatorTrackedPins(createExplainRecorder(tx, capTd), { workspaceId: ws.id, competitorId: bizComp.id, limit: 10, offset: 0 });
    const tdExp = await explainCapturedBestOf3(tx, capTd.find((c) => /paged_tracked/i.test(c.strings.join(' '))), 'TrackedDaily');
    assert.equal(tdExp.umpSeq, false, 'Tracked Daily must execute 0 Seq Scans on universal_master_pins');
    assert.ok(tdExp.ms < 5.0 * cScale, `Tracked Daily exceeded ${(5.0 * cScale).toFixed(2)}ms SLA (baseline11k=${cBase11kMs.toFixed(2)}ms): ${tdExp.ms.toFixed(3)}ms`);

    const capStdBoards = [];
    const stdBoards = await getCompetitorBoards(createExplainRecorder(tx, capStdBoards), bizComp.id, { workspaceId: ws.id, sort: 'saves_desc' });
    assert.equal(stdBoards.length, 1);
    const stdDynStmt = capStdBoards.find((c) => /dynamic_total_saves/i.test(c.strings.join(' ')));
    assert.ok(stdDynStmt, 'Must capture standard creator Boards Intelligence dynamic rollup query');
    const stdBoardsExp = await explainCapturedBestOf3(tx, stdDynStmt, 'BoardsIntelligence.standard');
    assert.ok(stdBoardsExp.ms < 3.0 * cScale, `Standard creator Boards Intelligence exceeded ${(3.0 * cScale).toFixed(2)}ms SLA (baseline11k=${cBase11kMs.toFixed(2)}ms): ${stdBoardsExp.ms.toFixed(3)}ms`);
    slaMetrics.creatorPins = { accountPinsMs: apExp.ms, trackedDailyMs: tdExp.ms, stdBoardsMs: stdBoardsExp.ms, baseline11kMs: cBase11kMs };
  });

  // D. Scalable 11,000-Pin / 105-Board Boards Intelligence Dynamic Saves Rollup (VACUUM ANALYZE, 0 JIT)
  const stressWs = await createWs(sql, 'p3a-sec-d');
  let stressCompId = null;
  try {
    const [folder] = await sql`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P3A Boards Camp', ${stressWs.id}, 'default') RETURNING id;`;
    const [comp] = await sql`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, total_pins, total_boards, last_synced_at) VALUES ('p3a_mega_105b', 'Mega 105 Boards', 900000, 1500000, 11000, 105, NOW()) RETURNING id;`;
    stressCompId = comp.id;
    await sql`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active, added_at) VALUES (${folder.id}, ${stressWs.id}, ${comp.id}, 'full_sweep', TRUE, NOW() - INTERVAL '15 days');`;

    const boardCount = 105;
    const pinCount = 11000;
    const boardIds = Array.from({ length: boardCount }, (_, i) => `910000000000${String(i + 1).padStart(4, '0')}`);
    const boardNames = Array.from({ length: boardCount }, (_, i) => `Stress Board ${i + 1}`);
    const boardUrls = Array.from({ length: boardCount }, (_, i) => `/p3a_mega_105b/stress-board-${i + 1}/`);
    await sql`INSERT INTO public.competitor_boards (competitor_id, board_id, name, url, pin_count, total_saves, total_repins, last_swept_at) SELECT ${comp.id}, u.bid, u.bname, u.burl, 105, NULL, NULL, NOW() - INTERVAL '1 day' FROM UNNEST(${boardIds}::text[], ${boardNames}::text[], ${boardUrls}::text[]) AS u(bid, bname, burl);`;

    const pinIds = Array.from({ length: pinCount }, (_, i) => String(996400000000000001n + BigInt(i)));
    const pinBoardIds = Array.from({ length: pinCount }, (_, i) => boardIds[i % boardCount]);
    const pinSaves = Array.from({ length: pinCount }, (_, i) => (i % 500) + 10);
    const pinRepins = Array.from({ length: pinCount }, (_, i) => (i % 50) + 1);
    const expectedSaves = new Map();
    for (let i = 0; i < pinCount; i += 1) expectedSaves.set(pinBoardIds[i], (expectedSaves.get(pinBoardIds[i]) || 0) + pinSaves[i]);

    await sql`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, save_count, repin_count, is_hydrated, first_discovered_at, last_scraped_at) SELECT u.pid, 'Stress Pin', 'p3a_mega_105b', u.s, u.r, TRUE, NOW() - INTERVAL '10 days', NOW() FROM UNNEST(${pinIds}::text[], ${pinSaves}::bigint[], ${pinRepins}::bigint[]) AS u(pid, s, r);`;
    await sql`INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id, discovered_at) SELECT ${comp.id}, u.bid, u.pid, NOW() - INTERVAL '10 days' FROM UNNEST(${pinBoardIds}::text[], ${pinIds}::text[]) AS u(bid, pid);`;
    await sql`VACUUM ANALYZE public.universal_master_pins, public.competitor_board_pins, public.competitor_boards;`;

    const capBoards = [];
    const boards = await getCompetitorBoards(createExplainRecorder(sql, capBoards), comp.id, { workspaceId: stressWs.id, sort: 'saves_desc' });
    assert.equal(boards.length, boardCount);
    assert.equal(boards.reduce((acc, b) => acc + Number(b.indexed_pin_count || 0), 0), pinCount);
    for (const b of boards) assert.equal(b.total_saves, expectedSaves.get(b.board_id), `Board ${b.board_id} dynamic total_saves mismatch`);

    const rawStmt = capBoards.find((c) => /board_rollup/i.test(c.strings.join(' ')));
    const dynStmt = capBoards.find((c) => /dynamic_total_saves/i.test(c.strings.join(' ')));
    const velStmt = capBoards.find((c) => /board_24h_gains/i.test(c.strings.join(' ')));
    assert.ok(rawStmt && dynStmt && velStmt, 'Must capture rawBoards, boardDynamicRows, and board_24h_gains queries');

    const rawExp = await explainCapturedBestOf3(sql, rawStmt, 'BoardsIntelligence.rawBoardsShortCircuit', { timingOff: true });
    assert.ok(rawExp.bufs <= 10 && rawExp.ms < 10.0, `rawBoards short-circuit breached (ms=${rawExp.ms.toFixed(3)}, bufs=${rawExp.bufs})`);

    const velExp = await explainCapturedBestOf3(sql, velStmt, 'BoardsIntelligence.velPinScope24h', { timingOff: true });
    assert.ok(velExp.bufs < 1000 && velExp.ms < 20.0, `board_24h_gains (vel_pin_scope) breached (ms=${velExp.ms.toFixed(3)}, bufs=${velExp.bufs})`);

    const dynExp = await explainCapturedBestOf3(sql, dynStmt, 'BoardsIntelligence.11kDynamicRollup', { timingOff: true });
    assert.equal(hasPlanNode(dynExp.plan, (n) => Boolean(n['Subplan Name'])), false, 'boardDynamicRows must contain 0 correlated SubPlan nodes');
    assert.equal(hasPlanNode(dynExp.plan, (n) => n['Node Type'] === 'CTE Scan'), false, 'boardDynamicRows must contain 0 materialized CTE Scan tuplestores');
    assert.ok(dynExp.bufs <= 1500, `boardDynamicRows shared buffer budget breached: ${dynExp.bufs} > 1500`);
    assert.equal(dynExp.tempWritten, 0, `boardDynamicRows must write 0 temp blocks, got ${dynExp.tempWritten}`);
    const base11kMs = await measureBaseline11kMs(sql);
    const dynCeilingMs = (process.env.CI === 'true' || base11kMs <= 2.5) ? 20.0 : Math.max(20.0, base11kMs * 7.5);
    assert.ok(dynExp.ms < dynCeilingMs, `11k-pin / 105-board boardDynamicRows exceeded SLA ${dynCeilingMs.toFixed(2)}ms (baseline11k=${base11kMs.toFixed(2)}ms): ${dynExp.ms.toFixed(3)}ms (buffers=${dynExp.bufs})`);
    slaMetrics.boards11k = { rawMs: rawExp.ms, rawBufs: rawExp.bufs, velMs: velExp.ms, velBufs: velExp.bufs, dynMs: dynExp.ms, dynBufs: dynExp.bufs, baseline11kMs: base11kMs, dynCeilingMs };
  } finally {
    if (stressCompId) await sql`DELETE FROM public.competitor_board_pins WHERE competitor_id = ${stressCompId};`;
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id >= '996400000000000001' AND pin_id <= '996400000000011000';`;
    await sql`DELETE FROM public.workspaces WHERE id = ${stressWs.id};`;
    if (stressCompId) await sql`DELETE FROM public.competitor_profiles WHERE id = ${stressCompId};`;
    await sql`VACUUM ANALYZE public.universal_master_pins, public.competitor_board_pins, public.competitor_boards;`;
  }

  // E. Creator Lifecycle Hygiene on Real PG16
  await withRolledBackTx(sql, async (tx) => {
    const wsA = await createWs(tx, 'p3a-life-a');
    const wsB = await createWs(tx, 'p3a-life-b');
    const [fA] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P3A Life A', ${wsA.id}, 'default') RETURNING id;`;
    const [fB] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P3A Life B', ${wsB.id}, 'default') RETURNING id;`;

    // E1. 30d GL trends_cache ('creator_non_business') blocks Personal Accounts & (0,0) dead shells
    const persRes = await syncCompetitorProfile(tx, 'p3a_personal_user', '', { workspaceId: wsA.id, fetchUserResource: async () => ({ ok: true, httpStatus: 200, username: 'p3a_personal_user', account_type: 'personal', monthly_reach: 0, profile_views: 0, total_pins: 64, total_boards: 5, follower_count: 22 }) });
    const deadRes = await syncCompetitorProfile(tx, 'p3a_dead_shell', '', { workspaceId: wsA.id, fetchUserResource: async () => ({ ok: true, httpStatus: 200, username: 'p3a_dead_shell', monthly_reach: 0, profile_views: 0, total_pins: 0, total_boards: 0, follower_count: 0 }) });
    assert.deepEqual([persRes.is_personal_account, deadRes.pruned], [true, true]);
    const [nbChk] = await tx`
      SELECT
        (SELECT COUNT(*)::int FROM public.competitor_profiles WHERE username IN ('p3a_personal_user', 'p3a_dead_shell')) AS cp_c,
        (SELECT COUNT(*)::int FROM public.trends_cache WHERE cache_kind = 'creator_non_business' AND country = 'GL' AND filter_key IN ('p3a_personal_user', 'p3a_dead_shell') AND jsonb_typeof(payload) = 'object' AND expires_at > NOW() + INTERVAL '29 days') AS tc_c;
    `;
    assert.deepEqual([nbChk.cp_c, nbChk.tc_c], [0, 2]);
    await assert.rejects(() => trackCompetitor(tx, { username: 'p3a_personal_user', workspaceId: wsA.id, folderId: fA.id }), (e) => e?.status === 422 && e?.code === 'PERSONAL_ACCOUNT_NOT_ELIGIBLE');
    await assert.rejects(() => upsertWatchlistItem(tx, { workspaceId: wsA.id, entityType: 'creator', entityKey: 'p3a_personal_user' }), (e) => e?.status === 422 && e?.code === 'PERSONAL_ACCOUNT_NOT_ELIGIBLE');

    // E2. Confirmed 404/410 tombstone preservation, immutable removed_at, due-probe exclusion & 200 OK self-heal
    const [tombComp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, delta_reach_24h, last_synced_at) VALUES ('p3a_tomb_biz', 'Tomb Biz', 150000, 300000, 1200, NOW() - INTERVAL '25 hours') RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) VALUES (${fA.id}, ${wsA.id}, ${tombComp.id}, TRUE);`;
    await tx`INSERT INTO public.competitor_history_snapshots (competitor_id, monthly_reach, profile_views, recorded_date) VALUES (${tombComp.id}, 150000, 300000, (NOW() AT TIME ZONE 'UTC')::date - 1);`;
    assert.equal((await probeCreatorsDue(tx, { workspaceId: wsA.id, folderId: fA.id })).has_due, true);

    await syncCompetitorProfile(tx, 'p3a_tomb_biz', '', { workspaceId: wsA.id, fetchUserResource: async () => ({ ok: false, notFound: true, status: 404, httpStatus: 404 }) });
    const [t1] = await tx`SELECT cp.activity_status, cp.delta_reach_24h, cp.metadata->>'removed_at' AS rem_at, cp.metadata->>'http_status' AS http_st, (SELECT COUNT(*)::int FROM public.folder_competitor_items WHERE competitor_id = cp.id AND is_active = TRUE) AS fci_c, (SELECT COUNT(*)::int FROM public.competitor_history_snapshots WHERE competitor_id = cp.id) AS snap_c FROM public.competitor_profiles cp WHERE cp.id = ${tombComp.id};`;
    assert.deepEqual([t1.activity_status, Number(t1.delta_reach_24h), t1.http_st, t1.fci_c, t1.snap_c], ['removed_404', 0, '404', 1, 1]);
    assert.ok(t1.rem_at);

    await markCompetitorRemoved404(tx, { competitorIds: [tombComp.id], httpStatus: 410, nowIso: '2027-01-01T00:00:00.000Z' });
    const [t2] = await tx`SELECT metadata->>'removed_at' AS rem_at, metadata->>'http_status' AS http_st FROM public.competitor_profiles WHERE id = ${tombComp.id};`;
    assert.deepEqual([t2.rem_at, t2.http_st], [t1.rem_at, '410']);

    await tx`UPDATE public.competitor_profiles SET last_synced_at = NOW() - INTERVAL '48 hours' WHERE id = ${tombComp.id};`;
    assert.equal((await probeCreatorsDue(tx, { workspaceId: wsA.id, folderId: fA.id })).has_due, false);
    await syncCompetitorProfile(tx, 'p3a_tomb_biz', '', { workspaceId: wsA.id, skipBoardsMetadata: true, fetchUserResource: async () => ({ ok: true, httpStatus: 200, username: 'p3a_tomb_biz', display_name: 'Tomb Biz', monthly_reach: 185000, profile_views: 340000, follower_count: 4200, total_pins: 110, total_boards: 9 }) });
    const [healed] = await tx`SELECT activity_status, monthly_reach FROM public.competitor_profiles WHERE id = ${tombComp.id};`;
    assert.deepEqual([healed.activity_status, Number(healed.monthly_reach)], ['active', 185000]);

    // E3. Multi-Workspace Soft-Unlink, dismissed_creator_handles persistence across updateWorkspaceSettings & manual reactivation
    const [sharedComp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at) VALUES ('p3a_shared_multi', 'Shared Multi', 220000, 410000, NOW() - INTERVAL '25 hours') RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) VALUES (${fA.id}, ${wsA.id}, ${sharedComp.id}, TRUE), (${fB.id}, ${wsB.id}, ${sharedComp.id}, TRUE);`;
    await tx`UPDATE public.competitor_profiles SET last_synced_at = NOW() WHERE id = ${tombComp.id};`;

    await unlinkCreatorFromFolder(tx, fA.id, sharedComp.id, { workspaceId: wsA.id });
    const [fciA] = await tx`SELECT is_active FROM public.folder_competitor_items WHERE folder_id = ${fA.id} AND competitor_id = ${sharedComp.id};`;
    const [fciB] = await tx`SELECT is_active FROM public.folder_competitor_items WHERE folder_id = ${fB.id} AND competitor_id = ${sharedComp.id};`;
    assert.deepEqual([fciA?.is_active, fciB?.is_active], [false, true]);

    await updateWorkspaceSettings(tx, wsA.id, { min_save_count: 250 });
    const [rawWsA] = await tx`SELECT extraction_targets->'dismissed_creator_handles' AS d FROM public.workspace_settings WHERE workspace_id = ${wsA.id};`;
    assert.ok(Array.isArray(rawWsA?.d) && rawWsA.d.includes('p3a_shared_multi'));
    assert.equal((await getWorkspaceSettings(tx, wsA.id)).min_save_count, 250);
    assert.equal((await listCompetitors(tx, { workspaceId: wsA.id })).some((c) => c.username === 'p3a_shared_multi'), false);
    assert.equal((await getCompetitorsOverview(tx, { workspaceId: wsA.id })).tracked_profiles, 1);
    assert.equal((await probeCreatorsDue(tx, { workspaceId: wsA.id, folderId: fA.id })).has_due, false);
    assert.equal((await listCompetitors(tx, { workspaceId: wsB.id })).some((c) => c.username === 'p3a_shared_multi'), true);
    assert.equal((await probeCreatorsDue(tx, { workspaceId: wsB.id, folderId: fB.id })).has_due, true);

    await linkCreatorToFolder(tx, fA.id, sharedComp.id, { workspaceId: wsA.id });
    const [fciARe] = await tx`SELECT is_active FROM public.folder_competitor_items WHERE folder_id = ${fA.id} AND competitor_id = ${sharedComp.id};`;
    const [rawWsARe] = await tx`SELECT extraction_targets->'dismissed_creator_handles' AS d FROM public.workspace_settings WHERE workspace_id = ${wsA.id};`;
    assert.deepEqual([fciARe?.is_active, Array.isArray(rawWsARe?.d) && rawWsARe.d.includes('p3a_shared_multi'), (await listCompetitors(tx, { workspaceId: wsA.id })).some((c) => c.username === 'p3a_shared_multi')], [true, false, true]);
  });

  return slaMetrics;
}
