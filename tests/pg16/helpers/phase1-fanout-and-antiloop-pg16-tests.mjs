/**
 * tests/pg16/helpers/phase1-fanout-and-antiloop-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration & <10ms EXPLAIN SLA Suite for Phase 1 (1A-1E):
 *  1. Sacred Schema Lock (36 public base tables, 0 matviews, 4 functions, 3 triggers)
 *  2. Warmed <10ms EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) on all 3 fan-out due-probes
 *  3. Prong 1 Anti-Loop & Reaper 1-to-1 Parity + trends_cache creator_profile_neg TTL
 *  4. Prong 2 60-Minute Cooldown Parity (probeDomainsDue vs domain-enrich scope SQL)
 *  5. Prong 3 Fan-Out triggerSource='fanout' Parity (60d/30d, [0.90,1.10] jitter, 0=manual, 30d vs 7d)
 */

import assert from 'node:assert/strict';

import { jsonbParam, runInSavepoint } from '../../../src/db/client.mjs';
import { probeCreatorsDue, probeDomainsDue, probeTaxonomyDue } from '../../../src/modules/fanout/fanout-due-probes.mjs';
import {
  CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS,
  CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS,
  upsertCreatorProfileNegCacheBatch
} from '../../../src/modules/fanout/creator-metrics-due-sql.mjs';
import { isTaxonomyCandidateDue } from '../../../src/modules/fanout/taxonomy-due-policy.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../../../src/modules/workspaces/entity-lifecycle.mjs';
import { sqlFrag, execComposedSql } from '../../../src/modules/domains/rollup-workspace-scope.mjs';
import {
  buildWorkspaceExternalDomainsCteSql,
  buildWhoisDueWhereFrag,
  buildAdsDueWhereFrag
} from '../../../src/modules/domains/enrichment-scope-sql.mjs';
import { countDueCreatorMetricsTargets, loadDueCreatorMetricsTargets } from '../../../scripts/lib/creator-profile-metrics-queries.mjs';
import { collectShardedGlobalDueTerms } from '../../../scripts/lib/taxonomy-harvester-queries.mjs';
import { runWave4CleanupsTx } from '../../../scripts/lib/reconcile-v6-wave4-dml.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_phase1_fanout_rollback__');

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

function createExplainRecorder(tx, captured) {
  return new Proxy(tx, {
    apply(target, thisArg, args) {
      const pending = Reflect.apply(target, thisArg, args);
      const isTpl = Array.isArray(args[0]) && Object.hasOwn(args[0], 'raw');
      if (!isTpl || !pending || typeof pending.then !== 'function') return pending;
      const origThen = pending.then.bind(pending);
      let recorded = false;
      Object.defineProperty(pending, 'then', {
        value(onFulfilled, onRejected) {
          if (!recorded) {
            recorded = true;
            captured.push({ strings: args[0], values: args.slice(1) });
          }
          return origThen(onFulfilled, onRejected);
        },
        configurable: true,
        enumerable: false,
        writable: true
      });
      return pending;
    }
  });
}

async function assertCapturedPlansUnderMs(tx, captured, label, maxMs = 10.0) {
  assert.ok(captured.length >= 1, `${label} must execute at least 1 PG16 query`);
  for (let i = 0; i < captured.length; i += 1) {
    const { strings, values } = captured[i];
    const head = `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)\n${strings[0]}`;
    const expTpl = Object.assign([head, ...strings.slice(1)], { raw: [head, ...strings.raw.slice(1)] });
    const rows = await tx(expTpl, ...values);
    const planRoot = Array.isArray(rows?.[0]?.['QUERY PLAN']) ? rows[0]['QUERY PLAN'][0] : null;
    assert.ok(planRoot, `${label}[${i}] must return EXPLAIN JSON plan`);
    const execMs = Number(planRoot['Execution Time'] ?? 999);
    assert.ok(execMs < maxMs, `Expected < ${maxMs} ms for ${label}[${i}], got ${execMs.toFixed(3)} ms`);
  }
}

function findJitterSlugPair(refreshDays, lowAgeDays, highAgeDays, nowMs) {
  const lowTs = new Date(nowMs - (lowAgeDays * 86_400_000)).toISOString();
  const highTs = new Date(nowMs - (highAgeDays * 86_400_000)).toISOString();
  let lowSlug = '';
  let highSlug = '';
  for (let i = 0; i < 400 && (!lowSlug || !highSlug); i += 1) {
    const cand = `p3-jitter-bound-${i}`;
    if (!lowSlug && isTaxonomyCandidateDue({ updatedAt: lowTs, mapped: true, slug: cand, refreshDays, applyJitter: true, nowMs })) lowSlug = cand;
    if (!highSlug && !isTaxonomyCandidateDue({ updatedAt: highTs, mapped: true, slug: cand, refreshDays, applyJitter: true, nowMs })) highSlug = cand;
  }
  assert.ok(lowSlug && highSlug, 'Must find deterministic low-jitter and high-jitter slugs in [0.90, 1.10]');
  return { lowSlug, highSlug, lowTs, highTs };
}

async function createTestWorkspace(tx, slug, extractionTargets = {}) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 ${slug}`}, ${slug}, 'layers', FALSE) RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id, extraction_targets) VALUES (${ws.id}, ${jsonbParam(tx, extractionTargets)});`;
  return ws;
}

async function countDomainEnrichDue(tx, wid, { folderId = null, forceRefresh = false } = {}) {
  const scopeCte = buildWorkspaceExternalDomainsCteSql(wid, { folderId });
  const wWhere = buildWhoisDueWhereFrag({ forceRefresh });
  const aWhere = buildAdsDueWhereFrag({ forceRefresh, retryFailedDays: 14 });
  const [wRow] = await execComposedSql(tx, ['', ' ', ''], scopeCte, sqlFrag`SELECT COUNT(*)::int AS cnt FROM scoped_external_domains sed LEFT JOIN domain_facts df ON df.domain = sed.domain WHERE ${wWhere};`);
  const [aRow] = await execComposedSql(tx, ['', ' ', ''], scopeCte, sqlFrag`SELECT COUNT(*)::int AS cnt FROM scoped_external_domains sed LEFT JOIN domain_facts df ON df.domain = sed.domain WHERE ${aWhere};`);
  return { whoisDue: Number(wRow?.cnt || 0), adsDue: Number(aRow?.cnt || 0) };
}

async function assertTaxFanoutModesParity(tx, wid, fid, kid, { expectedDue, expectedSlugs = null, expectedReason = null }) {
  const pairs = [
    [{ workspaceId: wid }, { mode: 'workspace_sync', workspaceId: wid, triggerSource: 'fanout' }],
    [{ workspaceId: wid, folderId: fid }, { mode: 'campaign_sync', workspaceId: wid, folderId: fid, triggerSource: 'fanout' }],
    [{ workspaceId: wid, keywordId: kid }, { mode: 'keyword_sync', workspaceId: wid, keywordId: kid, triggerSource: 'fanout' }]
  ];
  for (const [probeOpts, collOpts] of pairs) {
    const pRes = await probeTaxonomyDue(tx, probeOpts);
    assert.equal(pRes.has_due, expectedDue, `probeTaxonomyDue mismatch in ${collOpts.mode}`);
    if (expectedReason !== null) assert.equal(pRes.reason, expectedReason, `probeTaxonomyDue reason mismatch in ${collOpts.mode}`);
    const cRes = await collectShardedGlobalDueTerms(tx, collOpts);
    if (expectedSlugs !== null) assert.deepEqual(cRes.shardDue.map((x) => x.slug), expectedSlugs, `shardDue mismatch in ${collOpts.mode}`);
    else assert.equal(cRes.globalDueCount > 0, expectedDue, `globalDueCount mismatch in ${collOpts.mode}`);
  }
}

export async function runPg16Phase1FanoutAndAntiloopTests(sql) {
  // 1. Sacred Schema Lock on information_schema + pg_catalog
  const [schemaLock] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE') AS info_tables,
      (SELECT COUNT(*)::int FROM pg_catalog.pg_tables WHERE schemaname = 'public') AS pg_tables_cnt,
      (SELECT COUNT(*)::int FROM pg_catalog.pg_matviews WHERE schemaname = 'public') AS matviews_cnt,
      (SELECT ARRAY_AGG(p.proname ORDER BY p.proname) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = p.oid AND d.classid = 'pg_catalog.pg_proc'::regclass AND d.deptype = 'e')) AS fn_names,
      (SELECT ARRAY_AGG(t.tgname ORDER BY t.tgname) FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal) AS trg_names;
  `;
  assert.deepEqual([schemaLock.info_tables, schemaLock.pg_tables_cnt, schemaLock.matviews_cnt], [36, 36, 0]);
  assert.deepEqual(schemaLock.fn_names || [], ['pae_extract_annotation_tags', 'pae_sync_canonical_keyword', 'pae_sync_clean_domain', 'trg_normalize_pinned_domain']);
  assert.deepEqual(schemaLock.trg_names || [], ['trg_fpd_normalize_domain', 'trg_tk_sync_canonical_keyword', 'trg_ump_sync_clean_domain']);

  // 2. Warmed <10ms EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) on all 3 due-probes
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createTestWorkspace(tx, 'pg16-p1-explain-ws', { taxonomy_refresh_days: 7, taxonomy_annotation_cooldown_days: 60, taxonomy_unmapped_retry_days: 30 });
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Explain SLA Folder', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('explain sla fresh query', 'explain-sla-fresh-query') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;
    const pinSla = '991100000000000001';
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, clean_domain, save_count, is_hydrated, visual_annotations) VALUES (${pinSla}, 'SLA Pin', 'sla_creator_fresh', 'sla-fresh-domain.com', 400, TRUE, ${jsonbParam(tx, ['SLA Fresh Tag'])});`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws.id}, ${kw.id}, ${pinSla}, 1, FALSE);`;
    await tx`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('sla_creator_fresh', 25000, 40000, NOW());`;
    await tx`INSERT INTO public.domain_facts (domain, ad_network, ads_txt_status, lookup_status, age_status, age_days, domain_created_at, whois_checked_at, ads_checked_at) VALUES ('sla-fresh-domain.com', 'mediavine', 'verified', 'resolved', 'resolved', 900, NOW() - INTERVAL '900 days', NOW(), NOW());`;
    await tx`INSERT INTO public.domain_intelligence_rollup (workspace_id, domain, refreshed_at) VALUES (${ws.id}, 'sla-fresh-domain.com', NOW());`;
    await tx`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES
        ('interest_taxonomy', 'US', 'explain-sla-fresh-query', ${jsonbParam(tx, { mapped: true, interest_id: '101' })}, NOW() + INTERVAL '100 years', NOW()),
        ('interest_taxonomy', 'US', 'sla-fresh-tag', ${jsonbParam(tx, { mapped: true, interest_id: '102' })}, NOW() + INTERVAL '100 years', NOW());
    `;

    await probeCreatorsDue(tx, { workspaceId: ws.id });
    await probeDomainsDue(tx, { workspaceId: ws.id });
    await probeTaxonomyDue(tx, { workspaceId: ws.id });

    const capCreators = [];
    assert.equal((await probeCreatorsDue(createExplainRecorder(tx, capCreators), { workspaceId: ws.id })).has_due, false);
    await assertCapturedPlansUnderMs(tx, capCreators, 'probeCreatorsDue', 10.0);

    const capDomains = [];
    assert.equal((await probeDomainsDue(createExplainRecorder(tx, capDomains), { workspaceId: ws.id })).has_due, false);
    await assertCapturedPlansUnderMs(tx, capDomains, 'probeDomainsDue', 10.0);

    const capTax = [];
    assert.equal((await probeTaxonomyDue(createExplainRecorder(tx, capTax), { workspaceId: ws.id })).has_due, false);
    assert.ok(capTax.length >= 3, 'probeTaxonomyDue fresh run must capture plan + combined keyword/annotation query');
    await assertCapturedPlansUnderMs(tx, capTax, 'probeTaxonomyDue', 10.0);
  });

  // 3. Prong 1 Anti-Loop, Reaper 1-to-1 Parity & creator_profile_neg Negative-Cache TTL
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createTestWorkspace(tx, 'pg16-p1-prong1-ws');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Prong1 Folder', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('prong1 antiloop kw', 'prong1-antiloop-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const pins = {
      seed: '991200000000000001', cgnRaw: '991200000000000002', nbDisc: '991200000000000003',
      serpAct: '991200000000000004', serpVault: '991200000000000005',
      ctpAct: '991200000000000006', nbAct: '991200000000000007', dead404: '991200000000000008'
    };
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, save_count, is_hydrated)
      VALUES
        (${pins.seed}, 'Seed', NULL, 500, TRUE), (${pins.cgnRaw}, 'Raw CGN', 'p1_cgn_raw_only', 300, TRUE),
        (${pins.nbDisc}, 'Disc NB', 'p1_nb_discarded', 200, TRUE), (${pins.serpAct}, 'Active SERP', 'p1_serp_active', 600, TRUE),
        (${pins.serpVault}, 'Vault SERP', 'p1_serp_vault', 600, TRUE), (${pins.ctpAct}, 'Active CTP', 'p1_ctp_active', 600, TRUE),
        (${pins.nbAct}, 'Active NB', 'p1_nb_active', 600, TRUE), (${pins.dead404}, 'Dead 404 Pin', 'p1_dead_404_user', 100, TRUE);
    `;
    await tx`INSERT INTO public.cluster_seeds (pin_id, label, last_crawled_at) VALUES (${pins.seed}, 'Seed', NOW());`;
    await tx`INSERT INTO public.campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, status, last_crawled_at) VALUES (${folder.id}, ${ws.id}, ${pins.seed}, 'crawled', NOW());`;
    await tx`INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, creator_username, saves, repins) VALUES (${pins.seed}, ${pins.cgnRaw}, 'Raw CGN', 'p1_cgn_raw_only', 300, 30);`;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, folder_id, stage) VALUES (${ws.id}, ${pins.nbDisc}, ${folder.id}, 'discarded');`;

    assert.deepEqual(await probeCreatorsDue(tx, { workspaceId: ws.id }), { due: 0, has_due: false, reason: 'fresh' });
    assert.equal(await countDueCreatorMetricsTargets(tx, { workspaceId: ws.id }), 0);

    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced) VALUES (${ws.id}, ${kw.id}, ${pins.serpAct}, 1, 1, FALSE), (${ws.id}, ${kw.id}, ${pins.serpVault}, NULL, 5, TRUE);`;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) VALUES (${folder.id}, ${ws.id}, ${pins.ctpAct}, 'newborn', TRUE);`;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, folder_id, stage) VALUES (${ws.id}, ${pins.nbAct}, ${folder.id}, 'discovered');`;

    const profRows = await tx`
      INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at)
      VALUES ('p1_cgn_raw_only', 40000, 80000, NOW()), ('p1_nb_discarded', 40000, 80000, NOW()), ('p1_serp_active', 40000, 80000, NOW()),
             ('p1_serp_vault', 40000, 80000, NOW()), ('p1_ctp_active', 40000, 80000, NOW()), ('p1_nb_active', 40000, 80000, NOW())
      RETURNING id, username;
    `;
    const allProfIds = profRows.map((r) => Number(r.id));
    const expectedRetained = ['p1_ctp_active', 'p1_nb_active', 'p1_serp_active', 'p1_serp_vault'];

    const spRollback = new Error('__sp_reap_check__');
    await assert.rejects(() => runInSavepoint(tx, 'sp_reap_parity', async (spTx) => {
      assert.equal((await reapOrphanedCreatorsAfterUnlink(spTx, allProfIds, ws.id)).length, 2);
      const surv = await spTx`SELECT username FROM public.competitor_profiles WHERE id = ANY(${allProfIds}::int[]) ORDER BY username;`;
      assert.deepEqual(surv.map((r) => r.username), expectedRetained);
      throw spRollback;
    }), (e) => e === spRollback);

    await runWave4CleanupsTx(tx, { dryRun: false });
    const survWave4 = await tx`SELECT username FROM public.competitor_profiles WHERE id = ANY(${allProfIds}::int[]) ORDER BY username;`;
    assert.deepEqual(survWave4.map((r) => r.username), expectedRetained, 'Wave 4 reaper must retain exact 4 active discovery surfaces');

    // trends_cache creator_profile_neg (GL) suppresses cp.id IS NULL dead/404 loop for 24h & 60m TTL
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws.id}, ${kw.id}, ${pins.dead404}, 3, FALSE);`;
    assert.equal((await probeCreatorsDue(tx, { workspaceId: ws.id })).has_due, true);
    assert.deepEqual((await loadDueCreatorMetricsTargets(tx, { workspaceId: ws.id })).map((r) => r.username), ['p1_dead_404_user']);

    await upsertCreatorProfileNegCacheBatch(tx, [{ username: 'p1_dead_404_user', status: 'not_found', ttlSeconds: CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS }]);
    assert.deepEqual([(await probeCreatorsDue(tx, { workspaceId: ws.id })).has_due, await countDueCreatorMetricsTargets(tx, { workspaceId: ws.id })], [false, 0]);

    await upsertCreatorProfileNegCacheBatch(tx, [{ username: 'p1_dead_404_user', status: 'transient_error', ttlSeconds: CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS }]);
    assert.deepEqual([(await probeCreatorsDue(tx, { workspaceId: ws.id })).has_due, await countDueCreatorMetricsTargets(tx, { workspaceId: ws.id })], [false, 0]);

    await tx`UPDATE public.trends_cache SET expires_at = NOW() - INTERVAL '1 minute' WHERE cache_kind = 'creator_profile_neg' AND country = 'GL' AND filter_key = 'p1_dead_404_user';`;
    assert.deepEqual([(await probeCreatorsDue(tx, { workspaceId: ws.id })).has_due, await countDueCreatorMetricsTargets(tx, { workspaceId: ws.id })], [true, 1]);
  });

  // 4. Prong 2 60-Minute Cooldown Parity (probeDomainsDue vs domain-enrich scope SQL)
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createTestWorkspace(tx, 'pg16-p1-prong2-ws');
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('prong2 cooldown kw', 'prong2-cooldown-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;

    const domPins = [['991300000000000001', 'p2-whois-failed.com'], ['991300000000000002', 'p2-whois-shielded.com'], ['991300000000000003', 'p2-ads-failed.com']];
    for (let i = 0; i < domPins.length; i += 1) {
      const [pid, dom] = domPins[i];
      await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_repin, save_count, is_hydrated) VALUES (${pid}, 'Dom Pin', ${dom}, FALSE, 300, TRUE);`;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws.id}, ${kw.id}, ${pid}, ${i + 1}, FALSE);`;
      await tx`INSERT INTO public.domain_intelligence_rollup (workspace_id, domain, refreshed_at) VALUES (${ws.id}, ${dom}, NOW());`;
    }
    await tx`
      INSERT INTO public.domain_facts (domain, ad_network, ads_txt_status, lookup_status, age_status, age_days, domain_created_at, whois_checked_at, ads_checked_at, updated_at)
      VALUES
        ('p2-whois-failed.com', 'mediavine', 'verified', 'failed', 'failed', NULL, NULL, NOW() - INTERVAL '15 minutes', NOW() - INTERVAL '15 minutes', NOW()),
        ('p2-whois-shielded.com', 'protected', 'protected', 'pending', 'unchecked', NULL, NULL, NOW() - INTERVAL '25 minutes', NOW() - INTERVAL '25 minutes', NOW()),
        ('p2-ads-failed.com', 'failed', 'failed', 'resolved', 'resolved', 800, NOW() - INTERVAL '800 days', NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '20 minutes', NOW());
    `;

    assert.deepEqual(await probeDomainsDue(tx, { workspaceId: ws.id }), { due: 0, has_due: false, reason: 'fresh' });
    assert.deepEqual(await countDomainEnrichDue(tx, ws.id), { whoisDue: 0, adsDue: 0 });

    await tx`UPDATE public.domain_facts SET whois_checked_at = NOW() - INTERVAL '65 minutes' WHERE domain = 'p2-whois-shielded.com';`;
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws.id })).has_due, true);
    assert.deepEqual(await countDomainEnrichDue(tx, ws.id), { whoisDue: 1, adsDue: 0 });

    await tx`UPDATE public.domain_facts SET whois_checked_at = NOW() WHERE domain = 'p2-whois-shielded.com';`;
    await tx`UPDATE public.domain_facts SET ads_checked_at = NOW() - INTERVAL '10 days', updated_at = NOW() - INTERVAL '10 days' WHERE domain = 'p2-ads-failed.com';`;
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws.id })).has_due, false);
    assert.deepEqual(await countDomainEnrichDue(tx, ws.id), { whoisDue: 0, adsDue: 0 });

    await tx`UPDATE public.domain_facts SET ads_checked_at = NOW() - INTERVAL '15 days', updated_at = NOW() - INTERVAL '15 days' WHERE domain = 'p2-ads-failed.com';`;
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws.id })).has_due, true);
    assert.deepEqual(await countDomainEnrichDue(tx, ws.id), { whoisDue: 0, adsDue: 1 });

    // P2-17: ad_network='protected' ads_checked_at cooldown parity (within 60m -> 0, 10d < 14d -> 0, 15d -> 1)
    await tx`UPDATE public.domain_facts SET ads_checked_at = NOW(), updated_at = NOW() WHERE domain = 'p2-ads-failed.com';`;
    await tx`UPDATE public.domain_facts SET ads_checked_at = NOW() - INTERVAL '25 minutes', updated_at = NOW() - INTERVAL '25 minutes' WHERE domain = 'p2-whois-shielded.com';`;
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws.id })).has_due, false);
    assert.deepEqual(await countDomainEnrichDue(tx, ws.id), { whoisDue: 0, adsDue: 0 });

    await tx`UPDATE public.domain_facts SET ads_checked_at = NOW() - INTERVAL '10 days', updated_at = NOW() - INTERVAL '10 days' WHERE domain = 'p2-whois-shielded.com';`;
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws.id })).has_due, false);
    assert.deepEqual(await countDomainEnrichDue(tx, ws.id), { whoisDue: 0, adsDue: 0 });

    await tx`UPDATE public.domain_facts SET ads_checked_at = NOW() - INTERVAL '15 days', updated_at = NOW() - INTERVAL '15 days' WHERE domain = 'p2-whois-shielded.com';`;
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws.id })).has_due, true);
    assert.deepEqual(await countDomainEnrichDue(tx, ws.id), { whoisDue: 0, adsDue: 1 });
  });

  // 5. Prong 3 Fan-Out triggerSource='fanout' Parity across workspace_sync, campaign_sync & keyword_sync
  await withRolledBackTx(sql, async (tx) => {
    const { lowSlug, highSlug, lowTs, highTs } = findJitterSlugPair(7, 6.7, 7.2, Date.now());
    const ws = await createTestWorkspace(tx, 'pg16-p1-prong3-ws', { taxonomy_refresh_days: 7, taxonomy_annotation_cooldown_days: 60, taxonomy_unmapped_retry_days: 30, taxonomy_min_annotation_pins: 1 });
    const [fMain] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id, metadata) VALUES ('Prong3 Main 7d', ${ws.id}, 'default', ${jsonbParam(tx, {})}) RETURNING id;`;
    const [kwLow] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${lowSlug.replace(/-/g, ' ')}, ${lowSlug}) RETURNING id;`;
    const [kwHigh] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${highSlug.replace(/-/g, ' ')}, ${highSlug}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kwLow.id}, TRUE), (${ws.id}, ${kwHigh.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fMain.id}, ${ws.id}, ${kwLow.id}, TRUE), (${fMain.id}, ${ws.id}, ${kwHigh.id}, TRUE);`;

    const pinAnn = '991400000000000001';
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, is_repin, save_count, is_hydrated, visual_annotations) VALUES (${pinAnn}, 'Ann Policy Pin', FALSE, 450, TRUE, ${jsonbParam(tx, ['P3 Mapped Ann', 'P3 Unmapped Ann'])});`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws.id}, ${kwHigh.id}, ${pinAnn}, 1, FALSE);`;
    await tx`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES
        ('interest_taxonomy', 'US', ${lowSlug}, ${jsonbParam(tx, { mapped: true, interest_id: '301' })}, NOW() + INTERVAL '100 years', NOW()),
        ('interest_taxonomy', 'US', ${highSlug}, ${jsonbParam(tx, { mapped: true, interest_id: '302' })}, NOW() + INTERVAL '100 years', ${highTs}::timestamptz),
        ('interest_taxonomy', 'US', 'p3-mapped-ann', ${jsonbParam(tx, { mapped: true, interest_id: '303' })}, NOW() + INTERVAL '100 years', NOW() - INTERVAL '45 days'),
        ('interest_taxonomy', 'US', 'p3-unmapped-ann', ${jsonbParam(tx, { mapped: false })}, NOW() + INTERVAL '100 years', NOW() - INTERVAL '45 days');
    `;

    // 5A. 60d mapped vs 30d unmapped annotation policy + high-jitter 7.2d boundary
    await assertTaxFanoutModesParity(tx, ws.id, fMain.id, kwHigh.id, { expectedDue: true, expectedSlugs: ['p3-unmapped-ann'] });
    await tx`UPDATE public.trends_cache SET updated_at = NOW() - INTERVAL '5 days' WHERE cache_kind = 'interest_taxonomy' AND country = 'US' AND filter_key = 'p3-unmapped-ann';`;
    await assertTaxFanoutModesParity(tx, ws.id, fMain.id, kwHigh.id, { expectedDue: false, expectedSlugs: [] });

    // 5B. Low-jitter 6.7d slug boundary flips due across all 3 modes
    await tx`UPDATE public.trends_cache SET updated_at = ${lowTs}::timestamptz WHERE cache_kind = 'interest_taxonomy' AND country = 'US' AND filter_key = ${lowSlug};`;
    await assertTaxFanoutModesParity(tx, ws.id, fMain.id, kwLow.id, { expectedDue: true, expectedSlugs: [lowSlug] });

    // 5C. taxonomy_refresh_days = 0 manual-only policy suppresses all 3 modes under triggerSource='fanout'
    await tx`UPDATE public.workspace_settings SET extraction_targets = ${jsonbParam(tx, { taxonomy_refresh_days: 0 })} WHERE workspace_id = ${ws.id};`;
    await assertTaxFanoutModesParity(tx, ws.id, fMain.id, kwLow.id, { expectedDue: false, expectedSlugs: [], expectedReason: 'manual_policy' });

    // 5D. Mixed-cadence 30d vs 7d folders: 12d-old keyword in 30d folder must NOT trigger due alongside 7d folder
    const wsMix = await createTestWorkspace(tx, 'pg16-p1-prong3-mix-ws', { taxonomy_refresh_days: 0 });
    const [f30] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id, metadata) VALUES ('Mix 30d', ${wsMix.id}, 'default', ${jsonbParam(tx, { taxonomy_refresh_days: 30 })}) RETURNING id;`;
    const [f7] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id, metadata) VALUES ('Mix 7d', ${wsMix.id}, 'default', ${jsonbParam(tx, { taxonomy_refresh_days: 7 })}) RETURNING id;`;
    const [kw30] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('mix thirty day term', 'mix-thirty-day-term') RETURNING id;`;
    const [kw7] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('mix seven day term', 'mix-seven-day-term') RETURNING id;`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f30.id}, ${wsMix.id}, ${kw30.id}, TRUE), (${f7.id}, ${wsMix.id}, ${kw7.id}, TRUE);`;
    await tx`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES
        ('interest_taxonomy', 'US', 'mix-thirty-day-term', ${jsonbParam(tx, { mapped: true, interest_id: '310' })}, NOW() + INTERVAL '100 years', NOW() - INTERVAL '12 days'),
        ('interest_taxonomy', 'US', 'mix-seven-day-term', ${jsonbParam(tx, { mapped: true, interest_id: '311' })}, NOW() + INTERVAL '100 years', NOW() - INTERVAL '1 day');
    `;
    assert.equal((await probeTaxonomyDue(tx, { workspaceId: wsMix.id })).has_due, false);
    assert.equal((await collectShardedGlobalDueTerms(tx, { mode: 'workspace_sync', workspaceId: wsMix.id, triggerSource: 'fanout' })).globalDueCount, 0);

    await tx`UPDATE public.trends_cache SET updated_at = NOW() - INTERVAL '12 days' WHERE cache_kind = 'interest_taxonomy' AND country = 'US' AND filter_key = 'mix-seven-day-term';`;
    assert.equal((await probeTaxonomyDue(tx, { workspaceId: wsMix.id })).has_due, true);
    assert.deepEqual((await collectShardedGlobalDueTerms(tx, { mode: 'workspace_sync', workspaceId: wsMix.id, triggerSource: 'fanout' })).shardDue.map((x) => x.slug), ['mix-seven-day-term']);
  });
}
