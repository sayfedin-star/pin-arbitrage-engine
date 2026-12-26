/**
 * tests/pg16/helpers/phase4-fresh-workspace-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration & Sub-5ms EXPLAIN SLA Suite for PAE V6 Phase 4:
 *  - Pillar 4-1.4: Zero-Cookie SERP Creator Gate-Before-Insert on live PG16
 *    (Personal, 0/0, 1/1, 404 rejected & stamped 30d in trends_cache GL; 503 transient NOT cached 30d
 *     and NOT inserted; Business admitted; 0 workspace_watchlist rows).
 *  - Pillar 4-4.1: Clean-Room Fresh-Workspace Cold-Start Readiness (Workspace 4 5-keyword acceptance)
 *    in BOTH Zero-Cookie Guest-Only mode AND Authenticated Dual-SERP mode (enc:v1: cookie vault, 0 secret leak),
 *    transactional canonical workspace_settings defaults, cold-cache self-warming for ws_domain_owners & taxonomy,
 *    0% cross-workspace bleed vs WS1, and sub-5ms CPU-scaled PG16 EXPLAIN plans (TIMING OFF, BUFFERS, jit=off).
 */

import assert from 'node:assert/strict';

import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import {
  createWorkspace,
  getWorkspaceSettings,
  getWorkspaceSettingsBundle,
  saveWorkspaceCookie
} from '../../../src/modules/workspaces/context.mjs';
import { buildDefaultExtractionTargetsForDb } from '../../../src/modules/workspaces/settings-helpers.mjs';
import { runModularKeywordIntake } from '../../../src/modules/keywords/intake-orchestrator.mjs';
import { crawlKeywordSERP } from '../../../src/modules/keywords/serp-crawler.mjs';
import {
  listDomainsIntelligenceFast,
  refreshDomainIntelligenceRollup
} from '../../../src/modules/domains/rollup-leaderboard-service.mjs';
import { getScopedTaxonomyIntelligence } from '../../../src/modules/keywords/scoped-taxonomy-engine.mjs';
import {
  probeCreatorsDue,
  probeDomainsDue,
  probeTaxonomyDue
} from '../../../src/modules/fanout/fanout-due-probes.mjs';
import {
  CREATOR_NON_BUSINESS_CACHE_KIND,
  lookupCreatorNonBusinessCacheBatch
} from '../../../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { resetPinterestCircuitBreakerForTest } from '../../../src/http/circuit-breaker-guard.mjs';
import { withMockedGlobalFetch } from '../../helpers/mock-harness.mjs';
import {
  measurePg16CpuScale,
  runWarmedExplain,
  createExplainRecorder,
  runWarmedCapturedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_phase4_fresh_ws_rollback__');
const PG16_ENC_KEY = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK_SENTINEL;
    });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

function makeSerpPin(pinId, creator, domain, title, saves = 750) {
  const sig = String(pinId).slice(-12).padStart(32, 'b');
  return {
    type: 'pin',
    id: String(pinId),
    title,
    grid_title: title,
    domain,
    link: `https://${domain}/articles/${pinId}`,
    repin_count: 95,
    aggregated_pin_data: { aggregated_stats: { saves, done: 0 } },
    pinner: { username: creator, full_name: `${creator} Brand` },
    images: { orig: { url: `https://i.pinimg.com/originals/12/34/56/${sig}.jpg` } }
  };
}

export async function runPhase4FreshWorkspacePg16Tests(sql) {
  resetPinterestCircuitBreakerForTest();

  // 1. Fresh-Workspace Cold-Start (Zero-Cookie Guest-Only 5-Keyword Acceptance + SERP Gate + Self-Warm + 0% Bleed)
  await withRolledBackTx(sql, async (tx) => {
    const ws4 = await createWorkspace(tx, { name: 'PG16 Fresh WS4 Guest', icon: 'rocket' });
    assert.ok(ws4?.id > 1, 'createWorkspace must return fresh numeric workspace ID');
    invalidateWorkspaceCaches(ws4.id);

    // Verify transactional default workspace_settings row on real PG16
    const [rawSettings] = await tx`SELECT * FROM public.workspace_settings WHERE workspace_id = ${ws4.id} LIMIT 1;`;
    assert.ok(rawSettings, 'createWorkspace must transactionally insert workspace_settings row');
    assert.equal(Number(rawSettings.default_serp_top_n), 25);
    assert.equal(Number(rawSettings.min_repin_count), 1500);
    assert.equal(rawSettings.auto_track_serp_creators, true);
    assert.equal(Number(rawSettings.default_newborn_cadence_days), 10);
    assert.equal('execution_mode' in rawSettings, false, '004 drops workspace_settings.execution_mode');
    assert.equal(Number(rawSettings.newborn_max_daily_campaigns), 5);
    assert.equal(rawSettings.retention_enabled, false);
    assert.equal(Number(rawSettings.retention_days), 95);
    assert.equal(Number(rawSettings.auth_max_concurrent_shards_per_cookie), 4);
    assert.equal('cookie_health' in rawSettings || 'pinterest_cookie_enc' in rawSettings, false);
    assert.equal(rawSettings.pin_graph_rules?.engine_mode, 'seo_pure');
    assert.deepEqual(rawSettings.extraction_targets, buildDefaultExtractionTargetsForDb());

    const wsSettings = await getWorkspaceSettings(tx, ws4.id);
    assert.equal(wsSettings.workspace_id, ws4.id);
    assert.equal('has_cookie' in wsSettings, false, 'Lean wsSettings omits duplicated cookie pool counters');
    assert.equal(wsSettings.default_serp_top_n, 25);

    // Seed sibling WS1 baseline domain/pin so we prove 0% cross-workspace bleed
    const [ws1Folder] = await tx`
      INSERT INTO public.keyword_folders (name, workspace_id, project_id)
      VALUES ('PG16 P4 WS1 Private', 1, 'default')
      RETURNING id;
    `;
    const [ws1Kw] = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      VALUES ('p4 ws1 exclusive term', 'p4-ws1-exclusive-term')
      RETURNING id;
    `;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (1, ${ws1Kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${ws1Folder.id}, 1, ${ws1Kw.id}, TRUE);`;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, domain, clean_domain, destination_url, creator_username, save_count, repin_count, is_hydrated, is_linkless)
      VALUES ('998400000000000001', 'WS1 Exclusive Pin', 'ws1-private-only.com', 'ws1-private-only.com', 'https://ws1-private-only.com/a', 'ws1_private_owner', 4200, 300, TRUE, FALSE);
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
      VALUES (1, ${ws1Kw.id}, '998400000000000001', 1, FALSE, NOW());
    `;

    // Create WS4 campaign folder and execute 5-keyword cold-start intake in Zero-Cookie Guest-Only mode
    const [ws4Folder] = await tx`
      INSERT INTO public.keyword_folders (name, workspace_id, project_id, serp_crawl_enabled, newborn_crawl_enabled)
      VALUES ('PG16 WS4 5-KW Launch', ${ws4.id}, 'default', TRUE, FALSE)
      RETURNING id;
    `;
    const fiveKeywords = [
      'p4ws4 sourdough bread',
      'p4ws4 ceramic pitcher',
      'p4ws4 linen tablecloth',
      'p4ws4 matcha bowl',
      'p4ws4 cedar garden bed'
    ];
    const probeRecords = [];
    const seenAuthCookies = [];
    const pendingBg = [];
    const bgCtx = { waitUntil: (p) => { pendingBg.push(p); } };

    const intakeRes = await withMockedGlobalFetch(
      async (url, init) => {
        const u = String(url);
        const cookieHdr = init?.headers?.Cookie || init?.headers?.cookie || '';
        if (cookieHdr.includes('_pinterest_sess=')) seenAuthCookies.push(cookieHdr);
        if (u.includes('BaseSearchResource')) {
          const decoded = decodeURIComponent(u);
          const idx = Math.max(0, fiveKeywords.findIndex((k) => decoded.includes(k)));
          const base = 998410000000000000n + BigInt(idx * 100);
          const pins = [
            makeSerpPin(base + 1n, 'p4_biz_studio', 'p4bizstudio.com', `Studio Biz ${idx}`, 1200),
            makeSerpPin(base + 2n, 'p4_personal_mom', 'p4personal.com', `Personal Pin ${idx}`, 450),
            makeSerpPin(base + 3n, 'p4_dead_zero', 'p4deadzero.com', `Dead Zero ${idx}`, 120),
            makeSerpPin(base + 4n, 'p4_dead_one', 'p4deadone.com', `Dead One ${idx}`, 130),
            makeSerpPin(base + 5n, 'p4_gone_404', 'p4gone404.com', `Gone 404 ${idx}`, 140),
            makeSerpPin(base + 6n, 'p4_err_503', 'p4err503.com', `Err 503 ${idx}`, 150)
          ];
          return new Response(
            JSON.stringify({ resource_response: { data: { results: pins, guides: [{ term: 'artisan home', display: 'Artisan Home' }] } } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ data: { pins: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      async () => {
        const res = await runModularKeywordIntake(tx, {
          workspaceId: ws4.id,
          folderId: ws4Folder.id,
          keywords: fiveKeywords,
          execution_mode: 'direct',
          run_expansion: false,
          run_serp: true,
          run_newborn: false,
          skip_top_enrich: true,
          awaitCreatorDiscovery: true,
          ctx: bgCtx,
          fetchUserResourceFn: async (handle, cookieArg, opts) => {
            probeRecords.push({ handle, cookieArg, timeoutMs: opts?.timeoutMs });
            if (handle === 'p4_biz_studio') {
              return { ok: true, username: handle, display_name: 'P4 Biz Studio', website_url: 'https://p4bizstudio.com', domain_verified: true, monthly_reach: 185000, profile_views: 260000, total_pins: 140, total_boards: 9 };
            }
            if (handle === 'p4_personal_mom') {
              return { ok: true, username: handle, display_name: 'Personal Mom', monthly_reach: 0, profile_views: 0, total_pins: 65, total_boards: 6, follower_count: 35, is_partner: false };
            }
            if (handle === 'p4_dead_zero') {
              return { ok: true, username: handle, monthly_reach: 0, profile_views: 0, total_pins: 0, total_boards: 0, follower_count: 0 };
            }
            if (handle === 'p4_dead_one') {
              return { ok: true, username: handle, monthly_reach: 1, profile_views: 1, total_pins: 1, total_boards: 1, follower_count: 0 };
            }
            if (handle === 'p4_gone_404') return { ok: false, status: 404, notFound: true };
            return { ok: false, status: 503 };
          }
        });
        await Promise.allSettled(pendingBg);
        return res;
      }
    );

    assert.equal(intakeRes.success, true);
    assert.equal(intakeRes.keywords.length, 5);
    assert.equal(intakeRes.serp_results.length, 5);
    assert.equal(seenAuthCookies.length, 0, 'Zero-cookie Guest mode must emit 0 auth cookies');
    assert.ok(probeRecords.length >= 6 && probeRecords.every((p) => p.cookieArg === '' && p.timeoutMs === 4000));
    for (const sr of intakeRes.serp_results) {
      assert.equal(sr.success, true);
      assert.equal(sr.mode, 'guest_only');
      assert.equal(sr.guest_pins_count, 6);
    }

    // Verify PG16 tables: 5 keywords in WS4, 0 leaked to WS1, 30 active guest SERP positions, Day-1 NULL velocity
    const ws4KwIds = intakeRes.keywords.map((k) => k.id);
    const [ws4SerpAgg] = await tx`
      SELECT COUNT(*)::int AS cnt, COUNT(*) FILTER (WHERE guest_rank_position IS NOT NULL AND is_displaced = FALSE)::int AS active_guest
      FROM public.keyword_serp_positions
      WHERE workspace_id = ${ws4.id} AND keyword_id = ANY(${ws4KwIds}::int[]);
    `;
    assert.equal(ws4SerpAgg.cnt, 30);
    assert.equal(ws4SerpAgg.active_guest, 30);

    const [ws1Bleed] = await tx`
      SELECT COUNT(*)::int AS cnt
      FROM public.keyword_serp_positions
      WHERE workspace_id = 1 AND keyword_id = ANY(${ws4KwIds}::int[]);
    `;
    assert.equal(ws1Bleed.cnt, 0, '0% cross-workspace SERP bleed into WS1');

    const [day1Vel] = await tx`
      SELECT COUNT(*) FILTER (WHERE daily_save_velocity IS NOT NULL)::int AS non_null_vel
      FROM public.universal_master_pins
      WHERE pin_id LIKE '99841000000000%';
    `;
    assert.equal(day1Vel.non_null_vel, 0, 'Day-1 newly ingested pins must preserve NULL velocity');

    // Verify SERP Gate-Before-Insert on real PG16 competitor_profiles, folder_competitor_items, trends_cache & workspace_watchlist
    const testHandles = ['p4_biz_studio', 'p4_personal_mom', 'p4_dead_zero', 'p4_dead_one', 'p4_gone_404', 'p4_err_503'];
    const enrolledProfiles = await tx`
      SELECT LOWER(username) AS username
      FROM public.competitor_profiles
      WHERE LOWER(username) = ANY(${testHandles}::text[])
      ORDER BY username ASC;
    `;
    assert.deepEqual(enrolledProfiles.map((r) => r.username), ['p4_biz_studio'], 'ONLY Business account may be inserted into competitor_profiles');

    const linkedFolderCreators = await tx`
      SELECT LOWER(cp.username) AS username
      FROM public.folder_competitor_items fci
      JOIN public.competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.workspace_id = ${ws4.id} AND fci.folder_id = ${ws4Folder.id}
      ORDER BY username ASC;
    `;
    assert.deepEqual(linkedFolderCreators.map((r) => r.username), ['p4_biz_studio']);

    const cachedNonBiz = await lookupCreatorNonBusinessCacheBatch(tx, testHandles);
    assert.deepEqual(Array.from(cachedNonBiz.keys()).sort(), ['p4_dead_one', 'p4_dead_zero', 'p4_gone_404', 'p4_personal_mom'], '30-day GL cache must stamp personal/0-0/1-1/404 and NEVER 503 or business');
    assert.equal(cachedNonBiz.get('p4_personal_mom')?.classification, 'personal');
    assert.equal(cachedNonBiz.get('p4_dead_zero')?.classification, 'dead_shell');
    assert.equal(cachedNonBiz.get('p4_dead_one')?.classification, 'dead_shell');
    assert.equal(cachedNonBiz.get('p4_gone_404')?.classification, 'not_found');

    const [ws4Watchlist] = await tx`SELECT COUNT(*)::int AS cnt FROM public.workspace_watchlist WHERE workspace_id = ${ws4.id};`;
    assert.equal(ws4Watchlist.cnt, 0, '100% Personal Watchlist isolation: 0 automatic Watchlist writes during SERP crawl');

    // Verify cold-cache self-warming for verified domain owners + taxonomy + due-probes with 0% cross-workspace bleed
    await tx`
      UPDATE public.competitor_profiles
      SET website_url = 'https://p4bizstudio.com',
          metadata = jsonb_build_object('domain_verified', true)
      WHERE LOWER(username) = 'p4_biz_studio';
    `;
    await refreshDomainIntelligenceRollup(tx, { workspaceId: ws4.id, throwOnError: true });
    await tx`DELETE FROM public.trends_cache WHERE cache_kind = 'ws_domain_owners' AND country = 'GL' AND filter_key = ${String(ws4.id)};`;
    const ws4Domains = await listDomainsIntelligenceFast(tx, { workspaceId: ws4.id, limit: 25 });
    const ws4DomainNames = (ws4Domains?.domains || []).map((d) => d.domain);
    assert.ok(ws4DomainNames.includes('p4bizstudio.com'), 'WS4 domains list must include WS4 domain');
    assert.equal(ws4DomainNames.includes('ws1-private-only.com'), false, '0% WS1 domain bleed into WS4');

    const [warmedOwnerCache] = await tx`
      SELECT payload
      FROM public.trends_cache
      WHERE cache_kind = 'ws_domain_owners' AND country = 'GL' AND filter_key = ${String(ws4.id)} AND expires_at > NOW()
      LIMIT 1;
    `;
    assert.ok(warmedOwnerCache?.payload, 'Fresh WS4 must cold-cache self-warm ws_domain_owners in trends_cache');
    assert.equal(Boolean(warmedOwnerCache.payload?.by_domain?.['ws1-private-only.com']), false, '0% WS1 owner bleed in ws_domain_owners');

    const campTax = await getScopedTaxonomyIntelligence(tx, { workspaceId: ws4.id, scope: 'campaign', folderId: ws4Folder.id });
    const kwTax = await getScopedTaxonomyIntelligence(tx, { workspaceId: ws4.id, scope: 'keyword', keywordId: ws4KwIds[0], folderId: ws4Folder.id });
    assert.ok(campTax && typeof campTax === 'object', 'Campaign scoped taxonomy must render cleanly on cold fresh WS4');
    assert.ok(kwTax && typeof kwTax === 'object', 'Keyword scoped taxonomy must render cleanly on cold fresh WS4');
    const [pCreators, pDomains, pTax] = await Promise.all([
      probeCreatorsDue(tx, { workspaceId: ws4.id }),
      probeDomainsDue(tx, { workspaceId: ws4.id }),
      probeTaxonomyDue(tx, { workspaceId: ws4.id })
    ]);
    assert.equal(typeof pCreators?.has_due, 'boolean');
    assert.equal(typeof pDomains?.has_due, 'boolean');
    assert.equal(typeof pTax?.has_due, 'boolean');
  });

  // 2. Authenticated Dual-SERP Fresh-Workspace Mode (enc:v1: Vault + 0 Secret Leak + Zero-Cookie Gate)
  await withRolledBackTx(sql, async (tx) => {
    const wsAuth = await createWorkspace(tx, { name: 'PG16 Fresh WS Auth Dual', icon: 'lock' });
    invalidateWorkspaceCaches(wsAuth.id);
    const rawSecret = '_pinterest_sess=TWc9PSZwZzE2X2ZyZXNoX3dzX2R1YWxfc2VycF9zZWNyZXRfMTIzNDU=';
    await saveWorkspaceCookie(tx, wsAuth.id, rawSecret, { env: { COOKIE_ENCRYPTION_KEY: PG16_ENC_KEY } });

    const bundle = await getWorkspaceSettingsBundle(tx, wsAuth.id, { includeCookieEnc: true, env: { COOKIE_ENCRYPTION_KEY: PG16_ENC_KEY } });
    assert.equal(bundle.cookiePoolSummary.has_cookie, true);
    assert.equal(JSON.stringify(bundle.wsSettings).includes(rawSecret), false, 'Zero cookie secret leak in wsSettings');
    assert.equal(bundle.resolvedCookie.hasCookie, true);

    const [folder] = await tx`
      INSERT INTO public.keyword_folders (name, workspace_id, project_id, serp_crawl_enabled, newborn_crawl_enabled)
      VALUES ('PG16 Dual Camp', ${wsAuth.id}, 'default', TRUE, FALSE)
      RETURNING id;
    `;
    const [kw] = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      VALUES ('p4 dual serp mug', 'p4-dual-serp-mug')
      RETURNING id;
    `;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsAuth.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wsAuth.id}, ${kw.id}, TRUE);`;

    const dualProbeCookies = [];
    const dualBg = [];
    const dualBgCtx = { waitUntil: (p) => { dualBg.push(p); } };
    const crawlRes = await withMockedGlobalFetch(
      async (url) => {
        if (String(url).includes('BaseSearchResource')) {
          const pins = [
            makeSerpPin('998420000000000001', 'p4_dual_biz', 'p4dualbiz.com', 'Dual Biz Mug 1', 1800),
            makeSerpPin('998420000000000002', 'p4_dual_personal', 'p4dualpers.com', 'Dual Personal Mug', 250),
            makeSerpPin('998420000000000003', 'p4_dual_dead00', 'p4dualdead0.com', 'Dual Dead00 Mug', 120),
            makeSerpPin('998420000000000004', 'p4_dual_dead11', 'p4dualdead1.com', 'Dual Dead11 Mug', 130),
            makeSerpPin('998420000000000005', 'p4_dual_404', 'p4dual404.com', 'Dual 404 Mug', 140)
          ];
          return new Response(
            JSON.stringify({ resource_response: { data: { results: pins, guides: [] } } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ data: { pins: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
      async () => {
        const res = await crawlKeywordSERP(tx, kw.id, {
          workspaceId: wsAuth.id,
          folderId: folder.id,
          max_serp_pins: 5,
          skip_top_enrich: true,
          awaitCreatorDiscovery: true,
          ctx: dualBgCtx,
          env: { COOKIE_ENCRYPTION_KEY: PG16_ENC_KEY },
          fetchUserResourceFn: async (handle, cookieArg) => {
            dualProbeCookies.push({ handle, cookieArg });
            if (handle === 'p4_dual_biz') return { ok: true, username: handle, monthly_reach: 95000, profile_views: 130000, total_pins: 70, total_boards: 5 };
            if (handle === 'p4_dual_personal') return { ok: true, username: handle, monthly_reach: 0, profile_views: 0, total_pins: 50, total_boards: 4, follower_count: 19, is_partner: false };
            if (handle === 'p4_dual_dead00') return { ok: true, username: handle, monthly_reach: 0, profile_views: 0, total_pins: 0, total_boards: 0, follower_count: 0 };
            if (handle === 'p4_dual_dead11') return { ok: true, username: handle, monthly_reach: 1, profile_views: 1, total_pins: 1, total_boards: 1, follower_count: 0 };
            return { ok: false, status: 404, notFound: true };
          }
        });
        await Promise.allSettled(dualBg);
        return res;
      }
    );

    assert.equal(crawlRes.success, true);
    assert.equal(crawlRes.mode, 'dual');
    assert.equal(JSON.stringify(crawlRes).includes(rawSecret), false);
    assert.ok(dualProbeCookies.length === 5 && dualProbeCookies.every((p) => p.cookieArg === ''), 'Dual-SERP creator gate must still enforce strict empty zero-cookie');

    const [dualPos] = await tx`
      SELECT COUNT(*) FILTER (WHERE rank_position IS NOT NULL AND guest_rank_position IS NOT NULL)::int AS dual_rows
      FROM public.keyword_serp_positions
      WHERE workspace_id = ${wsAuth.id} AND keyword_id = ${kw.id};
    `;
    assert.equal(dualPos.dual_rows, 5);

    const dualProfiles = await tx`
      SELECT LOWER(username) AS username FROM public.competitor_profiles
      WHERE LOWER(username) IN ('p4_dual_biz', 'p4_dual_personal', 'p4_dual_dead00', 'p4_dual_dead11', 'p4_dual_404');
    `;
    assert.deepEqual(dualProfiles.map((r) => r.username), ['p4_dual_biz']);
  });

  // 3. Sub-5ms CPU-Scaled PG16 EXPLAIN Locks (TIMING OFF, BUFFERS, jit = off, warmed best-of-5)
  await withRolledBackTx(sql, async (tx) => {
    await tx`SET LOCAL jit = off;`;
    const wsBench = await createWorkspace(tx, { name: 'PG16 Fresh WS Bench', icon: 'gauge' });
    const [kwBench] = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      VALUES ('p4 bench keyword', 'p4-bench-keyword')
      RETURNING id;
    `;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsBench.id}, ${kwBench.id}, TRUE);`;

    // Seed background rows across sibling keywords/cache entries so planner exercises indexes cleanly
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, creator_username, save_count, is_hydrated)
      SELECT (998490000000000000 + g)::text, 'Bench Pin ' || g, 'bench' || (g % 25) || '.com', 'bench_user_' || (g % 40), g * 10, TRUE
      FROM generate_series(1, 800) g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced, first_seen_at)
      SELECT CASE WHEN g <= 25 THEN ${wsBench.id} ELSE 1 END, ${kwBench.id}, (998490000000000000 + g)::text, g, g, FALSE, NOW()
      FROM generate_series(1, 800) g;
    `;
    await tx`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      SELECT ${CREATOR_NON_BUSINESS_CACHE_KIND}, 'GL', 'bench_personal_' || g, jsonb_build_object('classification', 'personal', 'note', repeat('x', 120)), NOW() + INTERVAL '30 days', NOW()
      FROM generate_series(1, 1500) g
      ON CONFLICT (cache_kind, country, filter_key) DO NOTHING;
    `;
    await tx`ANALYZE public.workspace_settings, public.trends_cache, public.keyword_serp_positions;`;

    const { cpuScale } = await measurePg16CpuScale(tx);

    // 3A. workspace_settings PK lookup (< 2ms base, <= 10 shared blocks)
    const capSettings = [];
    await getWorkspaceSettings(createExplainRecorder(tx, capSettings), wsBench.id);
    const settingsExp = await runWarmedCapturedExplain(tx, capSettings[0], { warmup: 1, samples: 5 });
    assertExplainPerfLock(settingsExp, {
      label: 'Phase4.freshWsSettingsLookup',
      cpuScale,
      maxBaseMs: 2.0,
      maxSharedBlocks: 10
    });

    // 3B. creator_non_business 30-day trends_cache PK batch lookup (< 2ms base, <= 20 shared blocks)
    const capCache = [];
    const hitMap = await lookupCreatorNonBusinessCacheBatch(createExplainRecorder(tx, capCache), ['bench_personal_1', 'bench_personal_25', 'bench_personal_99']);
    assert.equal(hitMap.size, 3);
    const cacheExp = await runWarmedCapturedExplain(tx, capCache[0], { warmup: 1, samples: 5 });
    assertExplainPerfLock(cacheExp, {
      label: 'Phase4.creatorNonBusinessCacheLookup',
      cpuScale,
      maxBaseMs: 2.0,
      maxSharedBlocks: 20,
      requiredIndex: 'trends_cache_pkey',
      forbidSeqScanTables: ['trends_cache']
    });

    // 3C. Workspace-scoped active SERP lookup (< 5ms base, <= 30 shared blocks, indexed on keyword_serp_positions)
    const serpExp = await runWarmedExplain((explainOpts) => tx.unsafe(
      `EXPLAIN (${explainOpts})
       SELECT pin_id, rank_position, guest_rank_position
       FROM public.keyword_serp_positions
       WHERE workspace_id = $1 AND keyword_id = $2 AND is_displaced = FALSE
       ORDER BY COALESCE(rank_position, guest_rank_position) ASC
       LIMIT 25;`,
      [wsBench.id, kwBench.id]
    ), { warmup: 1, samples: 5 });
    assertExplainPerfLock(serpExp, {
      label: 'Phase4.freshWsActiveSerpRead',
      cpuScale,
      maxBaseMs: 5.0,
      maxSharedBlocks: 30,
      forbidSeqScanTables: ['keyword_serp_positions']
    });
  });
}
