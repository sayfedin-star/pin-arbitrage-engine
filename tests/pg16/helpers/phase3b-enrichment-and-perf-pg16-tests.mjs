/**
 * tests/pg16/helpers/phase3b-enrichment-and-perf-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration & Jitter-Proof EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) SLA Suite
 * for Phase 3B Pillars 3B-4 & 3B-5:
 *  - Pillar 3B-4: WHOIS null-wipe immunity & crt_sh non-degradation; ads.txt Sacred Non-Overwrite Law,
 *    200-HTML interstitial immunity & authentic 2-network Ex-<Network>; unified 24h cooldown across
 *    due-eligibility SQL, post-crawl probeDomainsDue, and workspace-scoped CLI planner/runner.
 *  - Pillar 3B-5: Warmed best-of-5 EXPLAIN SLAs (0 JIT, unclamped CPU scaling, deterministic buffers):
 *    1. Workspace external-domain distinct Index-Only Scan on domain_intelligence_rollup_pkey (0 heap fetches, <3ms)
 *    2. Batched workspace domain-dossier check (queryDomainsWithDossierSet, Index-Only Scan, <=25 bufs, <4ms)
 *    3. Cold full-sweep creator verified-domain SQL (resolveCreatorVerifiedDomainsFromDb, 0 JIT, <=25 bufs, <4ms)
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import {
  listDomainsIntelligenceFast,
  refreshDomainIntelligenceRollup
} from '../../../src/modules/domains/rollup-leaderboard-service.mjs';
import { fetchAndCacheDomainAge, getDatabaseEnrichmentStats } from '../../../src/modules/domains/whois-age-service.mjs';
import { fetchAndCacheDomainAdNetwork } from '../../../src/modules/domains/ad-network-fetcher.mjs';
import { fetchAdsTxt } from '../../../src/modules/domains/ad-network-http.mjs';
import {
  buildWorkspaceExternalDomainsCteSql,
  buildWhoisDueWhereFrag,
  buildAdsDueWhereFrag,
  queryDomainsWithDossierSet,
  queryAllowedDomainsInWorkspace
} from '../../../src/modules/domains/enrichment-scope-sql.mjs';
import { sqlFrag, execComposedSql } from '../../../src/lib/sql-fragments.mjs';
import { probeDomainsDue } from '../../../src/modules/fanout/fanout-due-probes.mjs';
import { parseDomainEnrichArgs, runDomainEnrichPlan } from '../../../scripts/domain-enrich.mjs';
import { runDomainAdsEnrich } from '../../../scripts/lib/domain-enrich-runners.mjs';
import { resolveCreatorVerifiedDomainsFromDb } from '../../../src/modules/creators/creator-verified-domains-sql.mjs';
import {
  measurePg16CpuScale,
  createExplainRecorder,
  runWarmedCapturedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_phase3b_enrich_rollback__');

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

async function createWs(sqlOrTx, slug) {
  const [ws] = await sqlOrTx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 P3B45 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await sqlOrTx`INSERT INTO public.workspace_settings (workspace_id, extraction_targets) VALUES (${ws.id}, '{}'::jsonb);`;
  return ws;
}

function findIndexOnlyScanNodes(planRoot, indexName) {
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node['Node Type'] === 'Index Only Scan' && (!indexName || node['Index Name'] === indexName)) {
      found.push(node);
    }
    if (Array.isArray(node.Plans)) {
      for (const child of node.Plans) visit(child);
    }
  };
  visit(planRoot?.Plan || planRoot);
  return found;
}

async function countDueByScopeSql(tx, wid) {
  const scopeCte = buildWorkspaceExternalDomainsCteSql(wid);
  const wWhere = buildWhoisDueWhereFrag({ forceRefresh: false });
  const aWhere = buildAdsDueWhereFrag({ forceRefresh: false });
  const [wRow] = await execComposedSql(tx, ['', ' ', ''], scopeCte, sqlFrag`SELECT COUNT(*)::int AS cnt FROM scoped_external_domains sed LEFT JOIN domain_facts df ON df.domain = sed.domain WHERE ${wWhere};`);
  const [aRow] = await execComposedSql(tx, ['', ' ', ''], scopeCte, sqlFrag`SELECT COUNT(*)::int AS cnt FROM scoped_external_domains sed LEFT JOIN domain_facts df ON df.domain = sed.domain WHERE ${aWhere};`);
  return { whoisDue: Number(wRow?.cnt || 0), adsDue: Number(aRow?.cnt || 0) };
}

export async function runPhase3bEnrichmentAndPerfPg16Tests(sql) {
  const slaMetrics = {};

  // Pillar 3B-4: WHOIS null-wipe + crt_sh non-degradation, ads.txt Sacred Non-Overwrite + 200-HTML + authentic switch, unified 24h cooldown + workspace CLI
  await withRolledBackTx(sql, async (tx) => {
    const ws1 = await createWs(tx, 'p3b4-ws1');
    const ws2 = await createWs(tx, 'p3b4-ws2');
    invalidateWorkspaceCaches(ws1.id);
    invalidateWorkspaceCaches(ws2.id);

    const [kw1] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('p3b4 enrich ws1', 'p3b4-enrich-ws1') RETURNING id;`;
    const [kw2] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('p3b4 enrich ws2', 'p3b4-enrich-ws2') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1.id}, ${kw1.id}, TRUE), (${ws2.id}, ${kw2.id}, TRUE);`;

    const ws1Pins = [
      ['997400000000000001', 'p3b4-whois-lock.com'],
      ['997400000000000002', 'p3b4-ads-lock.com'],
      ['997400000000000003', 'p3b4-html-shield.com'],
      ['997400000000000004', 'p3b4-cooldown-w.com'],
      ['997400000000000005', 'p3b4-cooldown-a.com']
    ];
    for (let i = 0; i < ws1Pins.length; i += 1) {
      const [pid, dom] = ws1Pins[i];
      await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, save_count, is_hydrated, is_linkless) VALUES (${pid}, 'Enrich Pin', ${dom}, ${dom}, ${`https://${dom}/p`}, 400, TRUE, FALSE);`;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES (${ws1.id}, ${kw1.id}, ${pid}, ${i + 1}, FALSE, NOW() - INTERVAL '2 days');`;
    }
    const pWs2 = '997400000000000099';
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, domain, destination_url, save_count, is_hydrated, is_linkless) VALUES (${pWs2}, 'WS2 Only Pin', 'p3b4-ws2-only.com', 'p3b4-ws2-only.com', 'https://p3b4-ws2-only.com/p', 400, TRUE, FALSE);`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES (${ws2.id}, ${kw2.id}, ${pWs2}, 1, FALSE, NOW() - INTERVAL '2 days');`;

    // 4A. WHOIS null-wipe immunity & crt_sh non-degradation on real PG16
    const wResolved = await fetchAndCacheDomainAge(tx, 'p3b4-whois-lock.com', {
      workspaceId: ws1.id,
      throwOnDbError: true,
      resolveDatesFn: async () => ({ created: '2017-03-15T00:00:00.000Z', expires: '2029-03-15T00:00:00.000Z', source: 'verisign' })
    });
    assert.equal(wResolved.lookup_status, 'resolved');
    assert.equal(wResolved.lookup_source, 'verisign');

    // Force-refresh failure must NOT wipe domain_created_at, age_days, or resolved status
    await fetchAndCacheDomainAge(tx, 'p3b4-whois-lock.com', {
      workspaceId: ws1.id,
      forceRefresh: true,
      throwOnDbError: true,
      resolveDatesFn: async () => ({ created: null, updated: null, expires: null, source: null })
    });
    const [afterNullFail] = await tx`SELECT domain_created_at, age_days, lookup_source, lookup_status, age_status FROM public.domain_facts WHERE domain = 'p3b4-whois-lock.com';`;
    assert.equal(new Date(afterNullFail.domain_created_at).toISOString(), '2017-03-15T00:00:00.000Z', 'WHOIS failure must never NULL-wipe domain_created_at');
    assert.ok(Number(afterNullFail.age_days) > 1000, 'WHOIS failure must never NULL-wipe age_days');
    assert.deepEqual([afterNullFail.lookup_source, afterNullFail.lookup_status, afterNullFail.age_status], ['verisign', 'resolved', 'resolved']);

    // Force-refresh Tier-4 crt_sh must NOT degrade authoritative verisign date/source
    await fetchAndCacheDomainAge(tx, 'p3b4-whois-lock.com', {
      workspaceId: ws1.id,
      forceRefresh: true,
      throwOnDbError: true,
      resolveDatesFn: async () => ({ created: '2023-06-01T00:00:00.000Z', source: 'crt_sh' })
    });
    const [afterCrt] = await tx`SELECT domain_created_at, lookup_source, lookup_status FROM public.domain_facts WHERE domain = 'p3b4-whois-lock.com';`;
    assert.equal(new Date(afterCrt.domain_created_at).toISOString(), '2017-03-15T00:00:00.000Z', 'crt_sh must never degrade authoritative registrar creation date');
    assert.equal(afterCrt.lookup_source, 'verisign', 'crt_sh must never overwrite authoritative lookup_source');

    // 4B. ads.txt 200-HTML interstitial immunity, Sacred Non-Overwrite Law & authentic 2-network Ex-<Network>
    const htmlInterstitialRes = await fetchAdsTxt('p3b4-html-shield.com', {
      fetchImpl: async () => new Response('<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' }
      })
    });
    assert.equal(htmlInterstitialRes.status, 'protected', '200-HTML interstitial must classify as protected (never affiliate_only)');

    const htmlSaved = await fetchAndCacheDomainAdNetwork(tx, 'p3b4-html-shield.com', {
      workspaceId: ws1.id,
      throwOnDbError: true,
      fetchAdsTxtFn: async () => htmlInterstitialRes
    });
    assert.deepEqual([htmlSaved.current_ad_network, htmlSaved.ads_txt_status], ['protected', 'protected']);

    // Resolve ads-lock.com -> mediavine
    const mvRes = await fetchAndCacheDomainAdNetwork(tx, 'p3b4-ads-lock.com', {
      workspaceId: ws1.id,
      throwOnDbError: true,
      fetchAdsTxtFn: async () => ({
        ok: true,
        status: 'resolved',
        content: '# Mediavine managed\nmanagerdomain=mediavine.com\ngoogle.com, pub-1111111111111111, RESELLER, f08c47fec0942fa0\n'
      })
    });
    assert.equal(mvRes.current_ad_network, 'mediavine');

    // Sacred Non-Overwrite Law: 200-HTML protected, network failure, and HTTP 404 must ALL preserve mediavine with 0 fake switch
    for (const degradedRes of [
      { ok: false, status: 'protected', content: '' },
      { ok: false, status: 'failed', content: '' },
      { ok: false, status: 'not_found', httpStatus: 404, content: '' }
    ]) {
      await fetchAndCacheDomainAdNetwork(tx, 'p3b4-ads-lock.com', {
        workspaceId: ws1.id,
        forceRefresh: true,
        throwOnDbError: true,
        fetchAdsTxtFn: async () => degradedRes
      });
      const [row] = await tx`SELECT ad_network, previous_ad_network, ad_switched_at FROM public.domain_facts WHERE domain = 'p3b4-ads-lock.com';`;
      assert.deepEqual([row.ad_network, row.previous_ad_network, row.ad_switched_at], ['mediavine', null, null], `Sacred Non-Overwrite Law must hold on ${degradedRes.status}`);
    }

    // Authentic 2nd resolved display network switch: mediavine -> raptive records Ex-Mediavine
    const rapRes = await fetchAndCacheDomainAdNetwork(tx, 'p3b4-ads-lock.com', {
      workspaceId: ws1.id,
      forceRefresh: true,
      throwOnDbError: true,
      fetchAdsTxtFn: async () => ({
        ok: true,
        status: 'resolved',
        content: 'managerdomain=adthrive.com\ngoogle.com, pub-2222222222222222, DIRECT, f08c47fec0942fa0\n'
      })
    });
    assert.deepEqual([rapRes.current_ad_network, rapRes.previous_ad_network], ['raptive', 'mediavine']);
    assert.ok(rapRes.switched_at && Array.isArray(rapRes.network_history) && rapRes.network_history.length === 1);

    await refreshDomainIntelligenceRollup(tx, { workspaceId: ws1.id, throwOnError: true });
    const switchedLb = await listDomainsIntelligenceFast(tx, { workspaceId: ws1.id, adNetwork: 'switched', allowBackgroundRefresh: false });
    assert.deepEqual(switchedLb.domains.map((d) => d.domain), ['p3b4-ads-lock.com'], 'adNetwork=switched must return only authentic 2-network Ex-<Network> domains');

    // 4C. Unified 24h cooldown across due-eligibility SQL, probeDomainsDue, and workspace-scoped CLI planner/runner
    await tx`
      UPDATE public.domain_facts SET
        domain_created_at = COALESCE(domain_created_at, NOW() - INTERVAL '500 days'),
        age_days = COALESCE(age_days, 500),
        age_years = COALESCE(age_years, 1.37),
        lookup_status = 'resolved',
        age_status = 'resolved',
        ad_network = CASE WHEN domain = 'p3b4-html-shield.com' THEN 'protected' ELSE COALESCE(NULLIF(ad_network, 'unchecked'), 'mediavine') END,
        ads_txt_status = CASE WHEN domain = 'p3b4-html-shield.com' THEN 'protected' ELSE 'resolved' END,
        whois_checked_at = NOW() - INTERVAL '1 hour',
        ads_checked_at = NOW() - INTERVAL '1 hour',
        updated_at = NOW() - INTERVAL '1 hour'
      WHERE domain IN ('p3b4-whois-lock.com', 'p3b4-ads-lock.com', 'p3b4-html-shield.com');
    `;
    await tx`
      INSERT INTO public.domain_facts (domain, lookup_status, age_status, ad_network, ads_txt_status, whois_checked_at, ads_checked_at, updated_at)
      VALUES
        ('p3b4-cooldown-w.com', 'failed', 'failed', 'mediavine', 'resolved', NOW() - INTERVAL '23 hours', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '23 hours'),
        ('p3b4-cooldown-a.com', 'resolved', 'resolved', 'protected', 'protected', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '23 hours', NOW() - INTERVAL '23 hours')
      ON CONFLICT (domain) DO UPDATE SET
        lookup_status = EXCLUDED.lookup_status, age_status = EXCLUDED.age_status,
        ad_network = EXCLUDED.ad_network, ads_txt_status = EXCLUDED.ads_txt_status,
        whois_checked_at = EXCLUDED.whois_checked_at, ads_checked_at = EXCLUDED.ads_checked_at, updated_at = EXCLUDED.updated_at;
    `;
    await tx`UPDATE public.domain_facts SET domain_created_at = NOW() - INTERVAL '400 days', age_days = 400 WHERE domain = 'p3b4-cooldown-a.com';`;

    // At 23h: WS1 has 0 due across due-SQL, probeDomainsDue, and workspace-scoped CLI --plan (strictly isolated from WS2 unchecked domain!)
    assert.deepEqual(await countDueByScopeSql(tx, ws1.id), { whoisDue: 0, adsDue: 0 }, '23h failed/protected domains must remain inside 24h cooldown');
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws1.id })).has_due, false, 'probeDomainsDue(ws1) must be fresh at 23h');
    const plan23h = await runDomainEnrichPlan(tx, parseDomainEnrichArgs(['--plan', '--mode=all', `--workspace-id=${ws1.id}`], {}));
    assert.deepEqual([plan23h.whoisDue, plan23h.adsDue, plan23h.hasWork, plan23h.shardCount], [0, 0, false, 0], 'CLI --plan scoped to ws1 must see 0 due at 23h and never bleed ws2');

    // At 25h: BOTH WHOIS failed & ads protected flip due simultaneously across due-SQL, probeDomainsDue & CLI --plan
    await tx`UPDATE public.domain_facts SET whois_checked_at = NOW() - INTERVAL '25 hours', updated_at = NOW() - INTERVAL '25 hours' WHERE domain = 'p3b4-cooldown-w.com';`;
    await tx`UPDATE public.domain_facts SET ads_checked_at = NOW() - INTERVAL '25 hours', updated_at = NOW() - INTERVAL '25 hours' WHERE domain = 'p3b4-cooldown-a.com';`;
    assert.deepEqual(await countDueByScopeSql(tx, ws1.id), { whoisDue: 1, adsDue: 1 }, '25h failed WHOIS & protected ads must both flip due');
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws1.id })).has_due, true, 'probeDomainsDue(ws1) must flip due at 25h');
    const plan25h = await runDomainEnrichPlan(tx, parseDomainEnrichArgs(['--plan', '--mode=all', `--workspace-id=${ws1.id}`], {}));
    assert.deepEqual([plan25h.whoisDue, plan25h.adsDue, plan25h.hasWork, plan25h.shardCount], [1, 1, true, 1], 'CLI --plan scoped to ws1 must report 1 whoisDue & 1 adsDue at 25h');

    // Workspace-scoped CLI runner on ws2 processes ONLY p3b4-ws2-only.com and never touches ws1
    const ranWs2Domains = [];
    const adsRunWs2 = await runDomainAdsEnrich(tx, {
      workspaceId: ws2.id,
      batchSize: 10,
      sleepFn: null,
      fetchAdNetworkFn: async (db, dom, opts) => {
        ranWs2Domains.push({ dom, wid: opts.workspaceId });
        return fetchAndCacheDomainAdNetwork(db, dom, {
          ...opts,
          fetchAdsTxtFn: async () => ({ ok: true, status: 'resolved', content: 'managerdomain=mediavine.com\n' })
        });
      }
    });
    assert.equal(adsRunWs2.processed, 1);
    assert.deepEqual(ranWs2Domains, [{ dom: 'p3b4-ws2-only.com', wid: ws2.id }], 'Workspace-scoped CLI runner must process strictly ws2 domains');
    invalidateWorkspaceCaches(ws1.id);
    invalidateWorkspaceCaches(ws2.id);
  });

  // Pillar 3B-5: Jitter-proof PG16 EXPLAIN SLA benchmarks (committed + VACUUM ANALYZE for true Index-Only Scan Heap Fetches = 0)
  const wsPerf1 = await createWs(sql, 'p3b5-perf-ws1');
  const wsPerf2 = await createWs(sql, 'p3b5-perf-ws2');
  let perfCompId = null;
  const perfDomains = Array.from({ length: 30 }, (_, i) => `p3b5-perf-${String(i + 1).padStart(3, '0')}.com`);
  const ws2PerfDomains = Array.from({ length: 1200 }, (_, i) => `p3b5-ws2-${String(i + 1).padStart(4, '0')}.com`);
  const perfPinPrefix = 997500000000000000n;
  try {
    await sql`
      INSERT INTO public.domain_intelligence_rollup (workspace_id, domain, total_pins, active_serp_pins, total_saves, visibility_score, daily_saves_velocity, avg_velocity, refreshed_at)
      SELECT ${wsPerf1.id}::int, d, 5, 3, 1200, 120, 15, 15, NOW() FROM UNNEST(${perfDomains}::text[]) AS t(d)
      UNION ALL
      SELECT ${wsPerf2.id}::int, d, 5, 3, 1200, 120, 15, 15, NOW() FROM UNNEST(${ws2PerfDomains}::text[]) AS t(d);
    `;
    await sql`
      INSERT INTO public.domain_facts (domain, lookup_status, age_status, age_days, domain_created_at, ad_network, ads_txt_status, whois_checked_at, ads_checked_at)
      SELECT d, 'resolved', 'resolved', 900, NOW() - INTERVAL '900 days', 'mediavine', 'resolved', NOW(), NOW()
      FROM UNNEST(${perfDomains}::text[]) AS t(d)
      ON CONFLICT (domain) DO NOTHING;
    `;

    // Full-sweep creator + 250 background noise pins + 12 creator board pins (1 carrying domain_official_user) for cold verified-domain SQL SLA
    const [comp] = await sql`
      INSERT INTO public.competitor_profiles (username, display_name, website_url, monthly_reach, profile_views, last_synced_at, metadata)
      VALUES ('p3b5_perf_creator', 'Perf Creator', 'https://p3b5-primary.com', 250000, 500000, NOW(), ${jsonbParam(sql, { domain_verified: true })})
      RETURNING id;
    `;
    perfCompId = comp.id;
    await sql`INSERT INTO public.competitor_boards (competitor_id, board_id, name, pin_count) VALUES (${comp.id}, 'b_p3b5_1', 'Perf Board', 12);`;

    const bgPinIds = Array.from({ length: 2500 }, (_, i) => String(perfPinPrefix + BigInt(i + 1)));
    const bgCreators = Array.from({ length: 2500 }, (_, i) => `p3b5_bg_user_${i % 250}`);
    const bgDomains = Array.from({ length: 2500 }, (_, i) => perfDomains[i % perfDomains.length]);
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, clean_domain, domain, save_count, is_hydrated, metadata)
      SELECT u.pid, 'BG Perf Pin', u.u, u.d, u.d, 100, TRUE, '{}'::jsonb
      FROM UNNEST(${bgPinIds}::text[], ${bgCreators}::text[], ${bgDomains}::text[]) AS u(pid, u, d);
    `;

    const ownPinIds = Array.from({ length: 12 }, (_, i) => String(perfPinPrefix + BigInt(3000 + i)));
    const claimedMeta = jsonbParam(sql, { domain_official_user: { username: 'p3b5_perf_creator', full_name: 'Perf Creator', follower_count: 80000 } });
    for (let i = 0; i < ownPinIds.length; i += 1) {
      const dom = i === 0 ? 'p3b5-secondary-claimed.com' : 'p3b5-primary.com';
      const meta = i === 0 ? claimedMeta : jsonbParam(sql, {});
      await sql`
        INSERT INTO public.universal_master_pins (pin_id, title, creator_username, clean_domain, domain, save_count, is_hydrated, metadata)
        VALUES (${ownPinIds[i]}, 'Creator Board Pin', 'p3b5_perf_creator', ${dom}, ${dom}, 500, TRUE, ${meta});
      `;
    }
    await sql`
      INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id, discovered_at)
      SELECT ${comp.id}, 'b_p3b5_1', pid, NOW() - INTERVAL '3 days'
      FROM UNNEST(${ownPinIds}::text[]) AS t(pid);
    `;

    // VACUUM ANALYZE sets visibility map all-visible bits so PG16 executes pure Index-Only Scans with 0 Heap Fetches
    await sql`VACUUM ANALYZE public.domain_intelligence_rollup, public.domain_facts, public.universal_master_pins, public.competitor_board_pins, public.folder_pinned_domains, public.workspace_watchlist, public.trends_cache;`;

    const { cpuScale, baselineMs } = await measurePg16CpuScale(sql);
    const sample8 = perfDomains.slice(0, 8);

    // 5.1 Workspace external-domain distinct Index-Only Scan on (workspace_id, domain) (domain_intelligence_rollup_pkey, 0 heap fetches, <3ms)
    const capAllowed = [];
    const allowedSet = await queryAllowedDomainsInWorkspace(createExplainRecorder(sql, capAllowed), sample8, wsPerf1.id);
    assert.equal(allowedSet.size, 8);
    const allowedStmt = capAllowed.find((c) => /SELECT domain FROM eligible_domains|domain_intelligence_rollup/i.test(c.strings.join(' ')));
    const allowedExp = await runWarmedCapturedExplain(sql, allowedStmt, { warmup: 1, samples: 5 });
    assertExplainPerfLock(allowedExp, {
      label: 'Phase3B.allowedDomainsIndexOnly',
      cpuScale,
      maxBaseMs: 3.0,
      maxSharedBlocks: 25,
      requiredIndex: 'domain_intelligence_rollup_pkey',
      requiredNodeTypes: ['Index Only Scan'],
      forbidSeqScanTables: ['domain_intelligence_rollup', 'universal_master_pins']
    });
    const allowedIosNodes = findIndexOnlyScanNodes(allowedExp.bestPlan, 'domain_intelligence_rollup_pkey');
    assert.ok(allowedIosNodes.length >= 1 && allowedIosNodes.every((n) => Number(n['Heap Fetches'] ?? -1) === 0), 'domain_intelligence_rollup_pkey Index-Only Scan must have 0 Heap Fetches');

    // Also verify getDatabaseEnrichmentStats Index-Only Scan (0 heap fetches, <3ms) and probeDomainsDue (<3ms)
    const capStats = [];
    const statsRes = await getDatabaseEnrichmentStats(createExplainRecorder(sql, capStats), { workspaceId: wsPerf1.id, throwOnError: true });
    assert.equal(statsRes.total_domains, 30);
    const statsExp = await runWarmedCapturedExplain(sql, capStats[0], { warmup: 1, samples: 5 });
    assertExplainPerfLock(statsExp, {
      label: 'Phase3B.enrichmentStatsIndexOnly',
      cpuScale,
      maxBaseMs: 3.0,
      requiredIndex: 'domain_intelligence_rollup_pkey',
      requiredNodeTypes: ['Index Only Scan'],
      forbidSeqScanTables: ['domain_intelligence_rollup']
    });
    const statsIosNodes = findIndexOnlyScanNodes(statsExp.bestPlan, 'domain_intelligence_rollup_pkey');
    assert.ok(statsIosNodes.length >= 1 && statsIosNodes.every((n) => Number(n['Heap Fetches'] ?? -1) === 0), 'enrichmentStats Index-Only Scan must have 0 Heap Fetches');

    const capProbe = [];
    assert.equal((await probeDomainsDue(createExplainRecorder(sql, capProbe), { workspaceId: wsPerf1.id })).has_due, false);
    const probeExp = await runWarmedCapturedExplain(sql, capProbe[0], { warmup: 1, samples: 5 });
    assertExplainPerfLock(probeExp, { label: 'Phase3B.probeDomainsDue', cpuScale, maxBaseMs: 3.0, maxSharedBlocks: 25 });

    // 5.2 Batched workspace domain-dossier existence check (queryDomainsWithDossierSet, Index-Only Scan, <=25 bufs, <4ms)
    const capDossier = [];
    const dossierSet = await queryDomainsWithDossierSet(createExplainRecorder(sql, capDossier), wsPerf1.id, sample8);
    assert.equal(dossierSet.size, 8);
    const dossierStmt = capDossier.find((c) => /SELECT domain FROM eligible_domains|rollup_and_direct/i.test(c.strings.join(' ')));
    const dossierExp = await runWarmedCapturedExplain(sql, dossierStmt, { warmup: 1, samples: 5 });
    assertExplainPerfLock(dossierExp, {
      label: 'Phase3B.queryDomainsWithDossierSet',
      cpuScale,
      maxBaseMs: 4.0,
      maxSharedBlocks: 25,
      requiredIndex: 'domain_intelligence_rollup_pkey',
      requiredNodeTypes: ['Index Only Scan'],
      forbidSeqScanTables: ['domain_intelligence_rollup', 'universal_master_pins']
    });
    const dossierIosNodes = findIndexOnlyScanNodes(dossierExp.bestPlan, 'domain_intelligence_rollup_pkey');
    assert.ok(dossierIosNodes.length >= 1 && dossierIosNodes.every((n) => Number(n['Heap Fetches'] ?? -1) === 0), 'queryDomainsWithDossierSet Index-Only Scan must have 0 Heap Fetches');

    // 5.3 Cold full-sweep creator verified-domain SQL (resolveCreatorVerifiedDomainsFromDb, 0 JIT, <=25 bufs, <4ms)
    const capVerified = [];
    const verRes = await resolveCreatorVerifiedDomainsFromDb(createExplainRecorder(sql, capVerified), {
      compId: comp.id,
      username: 'p3b5_perf_creator',
      websiteUrl: 'https://p3b5-primary.com',
      metadata: { domain_verified: true },
      wid: wsPerf1.id,
      effectiveFullSweep: true
    });
    assert.deepEqual(verRes.verifiedDomains, ['p3b5-primary.com', 'p3b5-secondary-claimed.com']);
    const verifiedStmt = capVerified.find((c) => /WITH board_pin_ids AS MATERIALIZED/i.test(c.strings.join(' ')));
    assert.ok(verifiedStmt, 'Must capture cold full-sweep creator verified-domain SQL');
    const verifiedExp = await runWarmedCapturedExplain(sql, verifiedStmt, { warmup: 1, samples: 5 });
    assertExplainPerfLock(verifiedExp, {
      label: 'Phase3B.resolveCreatorVerifiedDomainsFromDb',
      cpuScale,
      maxBaseMs: 4.0,
      maxSharedBlocks: 25,
      requiredIndex: 'idx_ump_creator_clean',
      forbidSeqScanTables: ['universal_master_pins']
    });

    slaMetrics.phase3bPerf = {
      baselineMs,
      cpuScale,
      allowedIosMs: allowedExp.minMs,
      allowedIosBufs: allowedExp.analysis.totalSharedBlocks,
      statsIosMs: statsExp.minMs,
      probeMs: probeExp.minMs,
      probeBufs: probeExp.analysis.totalSharedBlocks,
      dossierSetMs: dossierExp.minMs,
      dossierSetBufs: dossierExp.analysis.totalSharedBlocks,
      verifiedDomainsMs: verifiedExp.minMs,
      verifiedDomainsBufs: verifiedExp.analysis.totalSharedBlocks
    };
  } finally {
    if (perfCompId) await sql`DELETE FROM public.competitor_board_pins WHERE competitor_id = ${perfCompId};`;
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id >= '997500000000000001' AND pin_id <= '997500000000005000';`;
    await sql`DELETE FROM public.domain_facts WHERE domain = ANY(${perfDomains}::text[]);`;
    await sql`DELETE FROM public.workspaces WHERE id IN (${wsPerf1.id}, ${wsPerf2.id});`;
    if (perfCompId) await sql`DELETE FROM public.competitor_profiles WHERE id = ${perfCompId};`;
    await sql`VACUUM ANALYZE public.domain_intelligence_rollup, public.domain_facts, public.universal_master_pins, public.competitor_board_pins;`;
  }

  return slaMetrics;
}
