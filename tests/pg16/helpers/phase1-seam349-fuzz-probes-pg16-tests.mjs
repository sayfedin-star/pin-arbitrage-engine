/**
 * tests/pg16/helpers/phase1-seam349-fuzz-probes-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Deep-Seam Integration & Adversarial Regression Suite (`< 415 LOC`):
 *  1. 1,650-vector 3-way PG16 / Node / Browser (`node:vm`) differential slug fuzzer + Prong-3 convergence (S3-1..S3-4)
 *  2. Skewed 300 fresh + 2,500 due <10ms EXPLAIN (ANALYZE, BUFFERS) SLA + 200 jitter shadowing + (fid, kid) parity (S4-1..S4-6)
 *  3. 2,500 due domains across 4 shards + all 12 tricky domain vectors -> postProbeDue === 0 in 1 pass (S4-3/4, S9-1..4)
 *  4. Live-pin quarantine (S2-3/4), S8-2 taxonomy velocity/metrics_only isolation, S8-5/S8-14 domain velocity & dismissal
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';

import { jsonbParam, runInSavepoint } from '../../../src/db/client.mjs';
import { slugifyInterestTerm, interestSlugPgExprSql } from '../../../src/domain/interest-slug.mjs';
import { PAE_SHELL_TEXT } from '../../../src/ui/shell-asset.mjs';
import { probeCreatorsDue, probeDomainsDue, probeTaxonomyDue } from '../../../src/modules/fanout/fanout-due-probes.mjs';
import { isTaxonomyCandidateDue } from '../../../src/modules/fanout/taxonomy-due-policy.mjs';
import { collectDueCreatorMetricsUsernames } from '../../../scripts/lib/creator-profile-metrics-queries.mjs';
import { collectShardedGlobalDueTerms } from '../../../src/modules/keywords/taxonomy-harvester-queries.mjs';
import { queryScopedTaxonomyUniverse } from '../../../src/modules/keywords/scoped-taxonomy-sql.mjs';
import { indexAndMineScopedPins } from '../../../src/modules/keywords/scoped-taxonomy-apriori.mjs';
import { getScopedTaxonomyIntelligence, getScopedTaxonomyPins } from '../../../src/modules/keywords/scoped-taxonomy-engine.mjs';
import { domainFactsEligibleCteSql } from '../../../src/modules/domains/enrichment-scope-sql.mjs';
import { runWhoisEnrichBatchLoop } from '../../../src/modules/domains/whois-age-service.mjs';
import { listDomainsIntelligenceFast, refreshDomainIntelligenceRollup } from '../../../src/modules/domains/rollup-leaderboard-service.mjs';
import { queryDomainSerpPins, queryDomainMasterPins } from '../../../src/modules/domains/dossier-blueprint-queries.mjs';
import { checkPinBackedRollupDue, runDomainAdsEnrich } from '../../../scripts/lib/domain-enrich-runners.mjs';
import {
  measurePg16CpuScale,
  createExplainRecorder,
  runWarmedCapturedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_seam349_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createWs(tx, slug, taxOpts = {}) {
  const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PG16 ${slug}`}, ${slug}, 'zap', FALSE) RETURNING id;`;
  const refreshDays = Number.isInteger(taxOpts?.taxonomy_refresh_days) ? taxOpts.taxonomy_refresh_days : 7;
  await tx`INSERT INTO public.workspace_settings (workspace_id, taxonomy_refresh_days) VALUES (${ws.id}, ${refreshDays});`;
  return ws;
}

function loadBrowserSlugify() {
  const sb = {
    URL, URLSearchParams, console, Date, Number, String, Object, Array, RegExp, Math,
    document: { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], documentElement: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } },
    location: { pathname: '/keywords', search: '', href: 'http://localhost/keywords' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {}, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}
  };
  sb.window = sb;
  sb.globalThis = sb;
  vm.runInNewContext(PAE_SHELL_TEXT, sb);
  return sb.PAE.slugifyInterestTerm;
}

function buildFuzzCorpus() {
  const curated = [
    '', ' ', 'Thermomix&trade; recipes', 'ACME&TRADE; Home', 'Brand&#8482; &amp; Co&#x2122;',
    'caf&amp;#233;', 'men&amp;#39;s fashion', 'caf&#38;#233;', 'caf&#x26;#233;', '&&&#97;mp;test',
    '&amp&#59;test', '&#38&#59;test', '&amp;trade; widget', '&&amp;test', 'A&lt;B&gt;C&quot;D&apos;E&nbsp;F',
    'Women&rsquo;s &lsquo;Cozy&rsquo; &ldquo;Fall&rdquo; &ndash; 2026 &mdash; Look&hellip;',
    'Studio &copy; 2026 &reg; Edition', 'Caf&#00000233; D&#x000E9;cor', 'Men&#180;s &#x00B4;Style',
    'Null &#0; and &#x0;', 'Surr &#55296; &#57343; &#xD800; &#xDFFF;', 'Over &#1114112; &#999999999; &#x110000;',
    'Max &#1114111; &#x10FFFF;', 'Unknown &eacute; &foo;', 'Trailing &', 'Crème Brûlée ½ ² ﬁ ™ naïve über'
  ];
  const atoms = [
    'Thermomix', 'café', 'dÉcor', 'men', 'women', '2026', 'recipe', 'outfit', 'design', 'ideas',
    '&trade;', '&TRADE;', '&amp;', '&AMP;', '&lt;', '&gt;', '&quot;', '&apos;', '&nbsp;', '&rsquo;',
    '&lsquo;', '&ldquo;', '&rdquo;', '&ndash;', '&mdash;', '&hellip;', '&copy;', '&reg;', '&amp;#233;',
    '&amp;#39;', '&#38;#233;', '&#x26;#39;', '&#233;', '&#xE9;', '&#39;', '&#8217;', '&#180;', '&#xB4;',
    '&#8482;', '&#x2122;', '&#0;', '&#55296;', '&#1114112;', '&&', '&amp', '&foo;', "'s", '’s', '`', '´', '-', '/', '™', 'ﬁ', 'é'
  ];
  let seed = 0x517cc1b7;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const set = new Set(curated);
  while (set.size < 1650) {
    const parts = 2 + Math.floor(rnd() * 4);
    let s = '';
    for (let i = 0; i < parts; i += 1) {
      if (i > 0) s += rnd() < 0.55 ? ' ' : (rnd() < 0.5 ? '' : '-');
      s += atoms[Math.floor(rnd() * atoms.length)];
    }
    set.add(s);
  }
  return Array.from(set);
}

async function assertPlansUnderMs(tx, captured, label, { cpuScale, maxBaseMs = 15.0, maxSharedBlocks = 1200, forbidSeqScanTables = null } = {}) {
  assert.ok(captured.length >= 1, `${label} must record >= 1 query`);
  for (let i = 0; i < captured.length; i += 1) {
    const res = await runWarmedCapturedExplain(tx, captured[i], { warmup: 1, samples: 5 });
    assertExplainPerfLock(res, {
      label: `${label}[${i}]`,
      cpuScale,
      maxBaseMs,
      maxSharedBlocks,
      maxTempWrittenBlocks: 0,
      forbidSeqScanTables
    });
  }
}

export async function runPhase1Seam349FuzzAndProbesPg16Tests(sql) {
  // 1. 1,650-vector 3-way PG16 / Node / Browser differential fuzzer + Prong-3 end-to-end convergence
  await withRolledBackTx(sql, async (tx) => {
    const browserSlugify = loadBrowserSlugify();
    const corpus = buildFuzzCorpus();
    assert.ok(corpus.length >= 1600, `Expected >= 1600 fuzz vectors, got ${corpus.length}`);
    const slugExpr = interestSlugPgExprSql(tx, 'v.raw_term');
    const pgRows = await tx`SELECT v.idx, v.raw_term, ${slugExpr} AS pg_slug FROM UNNEST(${corpus}::text[]) WITH ORDINALITY AS v(raw_term, idx) ORDER BY v.idx;`;
    assert.equal(pgRows.length, corpus.length);
    for (const r of pgRows) {
      const nodeSlug = slugifyInterestTerm(r.raw_term);
      assert.equal(r.pg_slug, nodeSlug, `PG16 vs Node mismatch on ${JSON.stringify(r.raw_term)}`);
      assert.equal(browserSlugify(r.raw_term), nodeSlug, `Browser vs Node mismatch on ${JSON.stringify(r.raw_term)}`);
    }

    const ws = await createWs(tx, 'pg16-s3-conv-ws', { taxonomy_refresh_days: 7, taxonomy_annotation_cooldown_days: 60, taxonomy_min_annotation_pins: 1 });
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('S3 Conv Folder', ${ws.id}, 'default') RETURNING id;`;
    const [kw1] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('Thermomix&trade; recipes', 'thermomix-trade-recipes') RETURNING id;`;
    const [kw2] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('caf&amp;#233;', 'caf-amp-233') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw1.id}, TRUE), (${ws.id}, ${kw2.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw1.id}, TRUE), (${folder.id}, ${ws.id}, ${kw2.id}, TRUE);`;
    const pinObj = '996100000000000001';
    const pinPrim = '996100000000000002';
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, is_repin, save_count, is_hydrated, visual_annotations) VALUES (${pinObj}, 'S3 Pin', FALSE, 400, TRUE, ${jsonbParam(tx, [{ name: 'men&amp;#39;s fashion' }, 12345])}), (${pinPrim}, 'S3 Prim Pin', FALSE, 200, TRUE, ${jsonbParam(tx, [12345, null, true])});`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws.id}, ${kw1.id}, ${pinObj}, 1, FALSE), (${ws.id}, ${kw1.id}, ${pinPrim}, 2, FALSE);`;
    assert.equal((await probeTaxonomyDue(tx, { workspaceId: ws.id })).has_due, true);
    const harvestedSlugs = (await collectShardedGlobalDueTerms(tx, { mode: 'workspace_sync', workspaceId: ws.id, triggerSource: 'fanout' })).shardDue.map((x) => x.slug).sort();
    assert.deepEqual(harvestedSlugs, ['caf-233', 'men-39-s-fashion', 'thermomixtm-recipes']);

    for (const slug of harvestedSlugs) {
      await tx`INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, expires_at, updated_at) VALUES ('US', ${slug}, TRUE, '501', NOW() + INTERVAL '100 years', NOW());`;
    }
    assert.deepEqual(await probeTaxonomyDue(tx, { workspaceId: ws.id }), { due: 0, has_due: false, reason: 'fresh' });
    assert.equal((await collectShardedGlobalDueTerms(tx, { mode: 'workspace_sync', workspaceId: ws.id, triggerSource: 'fanout' })).globalDueCount, 0);
    const campUni = await queryScopedTaxonomyUniverse(tx, { scope: 'campaign', fid: folder.id, wid: ws.id, surface: 'all' });
    const kwUni = await queryScopedTaxonomyUniverse(tx, { scope: 'keyword', kid: kw1.id, wid: ws.id, surface: 'all' });
    assert.equal(campUni.surfaceCounts.zero_annotation_pins_count, 1);
    assert.deepEqual(indexAndMineScopedPins(campUni.pinRows, { totalScopedPins: campUni.surfaceCounts.all, includeKwCount: true }).singleTags.map((r) => r.slug), ['men-39-s-fashion']);
    assert.deepEqual(indexAndMineScopedPins(kwUni.pinRows, { totalScopedPins: kwUni.surfaceCounts.all, includeKwCount: false }).singleTags.map((r) => r.slug), ['men-39-s-fashion']);

    // Defect #1 lock (S3-3 + S2-4 Rule C): Campaign Taxonomy pins click-through & zero_annotations tombstone exclusion
    const pinDead = '996100000000000003';
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, is_repin, save_count, is_hydrated, visual_annotations, pin_status, deleted_at, metadata) VALUES (${pinDead}, 'Dead 404 Pin', FALSE, 500, TRUE, '[]'::jsonb, 'archived_404', NOW(), ${jsonbParam(tx, { is_deleted: true, deleted_status: 'archived_404' })});`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws.id}, ${kw1.id}, ${pinDead}, 3, FALSE);`;
    const intel = await getScopedTaxonomyIntelligence(tx, { scope: 'campaign', folderId: folder.id, workspaceId: ws.id, refresh: true });
    assert.ok(intel.tabs.top_interests.some((r) => r.slug === 'men-39-s-fashion'));
    assert.equal('explorer' in intel || 'category_trees' in intel, false);
    assert.equal(intel.telemetry.zero_annotation_pins_count, 1);
    const hitPins = await getScopedTaxonomyPins(tx, { scope: 'campaign', folderId: folder.id, workspaceId: ws.id, tags: ['men-39-s-fashion'], refresh: true });
    assert.deepEqual(hitPins.pins.map((p) => p.pin_id), [pinObj]);
    assert.deepEqual(hitPins.pins[0].matching_tags, ["Men&#39;s Fashion"]);
    assert.equal((await getScopedTaxonomyPins(tx, { scope: 'campaign', folderId: folder.id, workspaceId: ws.id, tags: ['mens-fashion'], refresh: true })).pins.length, 0);
    assert.equal((await getScopedTaxonomyPins(tx, { scope: 'campaign', folderId: folder.id, workspaceId: ws.id, tags: ['12345'], refresh: true })).pins.length, 0);
    const zeroPins = await getScopedTaxonomyPins(tx, { scope: 'campaign', folderId: folder.id, workspaceId: ws.id, mode: 'zero_annotations', refresh: true });
    assert.deepEqual(zeroPins.pins.map((p) => p.pin_id), [pinPrim], 'S2-4 Rule C: zero_annotations must exclude 404 tombstone and include only live non-string-primitive pin');
    const allModePins = await getScopedTaxonomyPins(tx, { scope: 'campaign', folderId: folder.id, workspaceId: ws.id, mode: 'all', refresh: true });
    assert.equal(allModePins.pins.some((p) => p.pin_id === pinDead), false, 'S2-4 Rule C: mode=all must exclude 404 tombstone');
  });

  // 2. Skewed 300 fresh + 2,500 due <10ms SLA + 200 jitter shadowing + (fid, kid) precedence & active/paused parity
  await withRolledBackTx(sql, async (tx) => {
    const nowMs = Date.now();
    const age65dIso = new Date(nowMs - (6.5 * 86_400_000)).toISOString();
    const freshJitterSlugs = [];
    for (let i = 0; i < 1200 && freshJitterSlugs.length < 200; i += 1) {
      const slug = `skew-jit-${i}`;
      if (!isTaxonomyCandidateDue({ updatedAt: age65dIso, mapped: true, slug, refreshDays: 7, unmappedRetryDays: 30, applyJitter: true, nowMs })) freshJitterSlugs.push(slug);
    }
    assert.equal(freshJitterSlugs.length, 200);

    const ws = await createWs(tx, 'pg16-s4-skew-ws', { taxonomy_refresh_days: 7, taxonomy_annotation_cooldown_days: 60, taxonomy_min_annotation_pins: 1 });
    const [fMain] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Skew Folder', ${ws.id}, 'default') RETURNING id;`;
    const [fEmpty] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Precedence Folder', ${ws.id}, 'default') RETURNING id;`;
    const [kwMain] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('skew main kw', 'skew-main-kw') RETURNING id;`;
    const [kwOther] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('skew other uncached kw', 'skew-other-uncached-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kwMain.id}, TRUE), (${ws.id}, ${kwOther.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fMain.id}, ${ws.id}, ${kwMain.id}, TRUE);`;

    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, clean_domain, is_repin, save_count, is_hydrated, visual_annotations)
      SELECT ('99620000000' || LPAD(g::text, 7, '0')), 'Skew Pin ' || g,
             CASE WHEN g <= 300 THEN 'skew_fresh_cr_' || g ELSE 'skew_due_cr_' || g END,
             CASE WHEN g <= 300 THEN 'skew-fresh-' || g || '.com' ELSE 'skew-due-' || g || '.com' END, FALSE, 300, TRUE,
             CASE WHEN g = 2800 THEN ${jsonbParam(tx, ['Skew Uncached Tail Ann'])} ELSE ${jsonbParam(tx, ['Skew Fresh Common Ann'])} END
      FROM generate_series(1, 2800) AS g;
    `;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) SELECT ${ws.id}, ${kwMain.id}, ('99620000000' || LPAD(g::text, 7, '0')), g, FALSE FROM generate_series(1, 2800) AS g;`;
    await tx`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) SELECT 'skew_fresh_cr_' || g, 10000, 20000, NOW() FROM generate_series(1, 300) AS g;`;
    await tx`INSERT INTO public.domain_facts (domain, ad_network, ads_txt_status, lookup_status, age_days, domain_created_at, whois_checked_at, ads_checked_at) SELECT 'skew-fresh-' || g || '.com', 'mediavine', 'verified', 'resolved', 800, NOW() - INTERVAL '800 days', NOW(), NOW() FROM generate_series(1, 300) AS g;`;
    await tx`INSERT INTO public.domain_intelligence_rollup (workspace_id, domain, refreshed_at) SELECT ${ws.id}, 'skew-fresh-' || g || '.com', NOW() FROM generate_series(1, 300) AS g;`;
    await tx`INSERT INTO public.keyword_expansions (workspace_id, folder_id, seed_keyword_id, seed_term, expanded_term, interest_slug, source_type) SELECT ${ws.id}, ${fMain.id}, ${kwMain.id}, 'skew main kw', REPLACE(s, '-', ' '), s, 'seo_related_interest' FROM UNNEST(${freshJitterSlugs}::text[]) AS s;`;
    await tx`INSERT INTO public.keyword_expansions (workspace_id, folder_id, seed_keyword_id, seed_term, expanded_term, interest_slug, source_type) VALUES (${ws.id}, ${fMain.id}, ${kwMain.id}, 'skew main kw', 'skew uncached tail kw', 'skew-uncached-tail-kw', 'seo_related_interest');`;
    await tx`INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, expires_at, updated_at) SELECT 'US', s, TRUE, '601', NOW() + INTERVAL '100 years', ${age65dIso}::timestamptz FROM UNNEST(${freshJitterSlugs}::text[]) AS s;`;
    await tx`INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, expires_at, updated_at) VALUES ('US', 'skew-main-kw', TRUE, '602', NOW() + INTERVAL '100 years', NOW()), ('US', 'skew-fresh-common-ann', TRUE, '603', NOW() + INTERVAL '100 years', NOW());`;
    await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.competitor_profiles, public.domain_facts, public.domain_intelligence_rollup, public.keyword_expansions, public.pinterest_interest_taxonomy;`;

    await probeCreatorsDue(tx, { workspaceId: ws.id, folderId: fMain.id });
    await probeDomainsDue(tx, { workspaceId: ws.id, folderId: fMain.id });
    await probeTaxonomyDue(tx, { workspaceId: ws.id, folderId: fMain.id });

    const { cpuScale } = await measurePg16CpuScale(tx);

    const capC = [];
    assert.deepEqual([(await probeCreatorsDue(createExplainRecorder(tx, capC), { workspaceId: ws.id, folderId: fMain.id })).due], [1]);
    // D-02 bare cp.username = vh.username uses Index Scan (competitor_profiles_username_key) across 301 loops (~1861 bufs), matching probeDomainsDue's 2500 cap
    await assertPlansUnderMs(tx, capC, 'skew.probeCreatorsDue', { cpuScale, maxBaseMs: 15.0, maxSharedBlocks: 2500, forbidSeqScanTables: ['universal_master_pins'] });

    const capD = [];
    assert.deepEqual([(await probeDomainsDue(createExplainRecorder(tx, capD), { workspaceId: ws.id, folderId: fMain.id })).due], [1]);
    await assertPlansUnderMs(tx, capD, 'skew.probeDomainsDue', { cpuScale, maxBaseMs: 15.0, maxSharedBlocks: 2500, forbidSeqScanTables: ['universal_master_pins'] });

    const capT1 = [];
    const t1Res = await probeTaxonomyDue(createExplainRecorder(tx, capT1), { workspaceId: ws.id, folderId: fMain.id });
    assert.deepEqual([t1Res.has_due, t1Res.reason], [true, 'tracked_keywords_due']);
    await assertPlansUnderMs(tx, capT1, 'skew.probeTaxonomyDue.kw', { cpuScale, maxBaseMs: 15.0, maxSharedBlocks: 300 });

    await tx`INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, expires_at, updated_at) VALUES ('US', 'skew-uncached-tail-kw', TRUE, '604', NOW() + INTERVAL '100 years', NOW());`;
    await probeTaxonomyDue(tx, { workspaceId: ws.id, folderId: fMain.id });
    const capT2 = [];
    const t2Res = await probeTaxonomyDue(createExplainRecorder(tx, capT2), { workspaceId: ws.id, folderId: fMain.id });
    assert.deepEqual([t2Res.has_due, t2Res.reason], [true, 'annotations_due']);
    await assertPlansUnderMs(tx, capT2, 'skew.probeTaxonomyDue.ann', { cpuScale, maxBaseMs: 15.0, maxSharedBlocks: 600 });

    // S4-6: (fid, kid) precedence & inactive/paused creator guards
    assert.equal((await probeTaxonomyDue(tx, { workspaceId: ws.id, folderId: fEmpty.id, keywordId: kwOther.id })).has_due, false);
    const wsG = await createWs(tx, 'pg16-s46-guard-ws');
    const [fG] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Guard F', ${wsG.id}, 'default') RETURNING id;`;
    const [cpIn] = await tx`INSERT INTO public.competitor_profiles (username) VALUES ('inactive_fci_creator') RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) VALUES (${fG.id}, ${wsG.id}, ${cpIn.id}, FALSE);`;
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, is_hydrated) VALUES ('996299900000000001', 'Paused Watch Pin', 'paused_watch_pin_cr', TRUE);`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, is_paused) VALUES (${wsG.id}, 'pin', '996299900000000001', TRUE);`;
    assert.deepEqual([(await probeCreatorsDue(tx, { workspaceId: wsG.id })).has_due, (await collectDueCreatorMetricsUsernames(tx, { workspaceId: wsG.id })).length], [false, 0]);
  });

  // 3. 2,500 due domains across 4 shards + all 12 tricky domain vectors -> postProbeDue === 0 in 1 pass
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'pg16-s49-shard-ws');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Shard Drain F', ${ws.id}, 'default') RETURNING id;`;
    const kwRows = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      SELECT 'shard drain kw ' || g, 'shard-drain-kw-' || g FROM generate_series(0, 29) AS g
      RETURNING id;
    `;
    const kwIds = kwRows.map((r) => Number(r.id));
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) SELECT ${ws.id}, k, TRUE FROM UNNEST(${kwIds}::int[]) AS k;`;

    await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_repin, save_count, is_hydrated) SELECT ('99630000000' || LPAD(g::text, 7, '0')), 'Shard Pin ' || g, 'shard-dom-' || LPAD(g::text, 4, '0') || '.com', FALSE, 200, TRUE FROM generate_series(1, 2500) AS g;`;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced)
      SELECT ${ws.id}, (${kwIds}::int[])[((g - 1) % 30) + 1], ('99630000000' || LPAD(g::text, 7, '0')), ((g - 1) / 30) + 1, FALSE
      FROM generate_series(1, 2500) AS g;
    `;
    const trickyPins = [
      ['996390000000000001', 'my_blog.com', false], ['996390000000000002', 'example.xn--p1ai', false],
      ['996390000000000003', '1.2.3.4', false], ['996390000000000004', 'foo.local', false],
      ['996390000000000005', 'foo.test', false], ['996390000000000006', 'WWW.Example.COM.', false],
      ['996390000000000007', 'example.com:8080', false], ['996390000000000008', 'pin.it.', false],
      ['996390000000000009', 'pinterest.com:443', false], ['996390000000000010', 'youtube.com', false],
      ['996390000000000011', 'uploaded by user', false], ['996390000000000012', 'repin-only-site.com', true]
    ];
    for (let i = 0; i < trickyPins.length; i += 1) {
      const [pid, dom, isRepin] = trickyPins[i];
      await tx`INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_repin, save_count, is_hydrated) VALUES (${pid}, 'Tricky ' || ${i}, ${dom}, ${isRepin}, 300, TRUE);`;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws.id}, ${kwIds[i % 30]}, ${pid}, ${85 + i}, FALSE);`;
    }
    await tx`INSERT INTO public.folder_pinned_domains (folder_id, workspace_id, domain) VALUES (${folder.id}, ${ws.id}, 'WWW.Example.COM.');`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws.id}, 'domain', 'example.com');`;
    for (const [sp, fn] of [
      ['sp_fpd_pinit', (spTx) => spTx`INSERT INTO public.folder_pinned_domains (folder_id, workspace_id, domain) VALUES (${folder.id}, ${ws.id}, 'pin.it.');`],
      ['sp_ww_port', (spTx) => spTx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws.id}, 'domain', 'example.com:8080');`],
      ['sp_ww_under', (spTx) => spTx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws.id}, 'domain', 'my_blog.com');`],
      ['sp_df_under', (spTx) => spTx`INSERT INTO public.domain_facts (domain) VALUES ('my_blog.com');`],
      ['sp_dir_local', (spTx) => spTx`INSERT INTO public.domain_intelligence_rollup (workspace_id, domain) VALUES (${ws.id}, 'foo.local');`]
    ]) {
      await assert.rejects(() => runInSavepoint(tx, sp, fn), (err) => String(err?.code || '') === '23514', `${sp} must fail with 23514`);
    }
    await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.domain_facts, public.folder_pinned_domains, public.workspace_watchlist;`;
    assert.equal((await probeDomainsDue(tx, { workspaceId: ws.id })).has_due, true);

    const mockWhoisUpsert = async (db, dom) => {
      const elig = domainFactsEligibleCteSql(db, dom, { workspaceId: ws.id });
      const [row] = await db`${elig} INSERT INTO public.domain_facts (domain, lookup_status, age_days, domain_created_at, whois_checked_at, updated_at) SELECT ${dom}, 'resolved', 900, NOW() - INTERVAL '900 days', NOW(), NOW() FROM eligible ON CONFLICT (domain) DO UPDATE SET lookup_status = 'resolved', age_days = 900, whois_checked_at = NOW(), updated_at = NOW() RETURNING domain;`;
      assert.equal(row?.domain, dom, `domainFactsEligibleCteSql must accept canonicalized ${dom}`);
      return { domain: dom, lookup_status: 'resolved', cached: true };
    };
    const mockAdsUpsert = async (db, dom) => {
      const elig = domainFactsEligibleCteSql(db, dom, { workspaceId: ws.id });
      const [row] = await db`${elig} INSERT INTO public.domain_facts (domain, ad_network, ads_txt_status, ads_checked_at, updated_at) SELECT ${dom}, 'mediavine', 'verified', NOW(), NOW() FROM eligible ON CONFLICT (domain) DO UPDATE SET ad_network = 'mediavine', ads_txt_status = 'verified', ads_checked_at = NOW(), updated_at = NOW() RETURNING domain;`;
      assert.equal(row?.domain, dom, `domainFactsEligibleCteSql must accept ads upsert for ${dom}`);
      return { domain: dom, current_ad_network: 'mediavine', cached: true };
    };

    let whoisTotal = 0;
    let adsTotal = 0;
    for (let s = 0; s < 4; s += 1) {
      const wRes = await runWhoisEnrichBatchLoop(tx, {
        workspaceId: ws.id, workerIndex: s, workerTotal: 4, batchSize: 50, concurrency: 5, sleepFn: null,
        fetchAgeFn: mockWhoisUpsert
      });
      whoisTotal += wRes.processed;
      const aRes = await runDomainAdsEnrich(tx, {
        workspaceId: ws.id, workerIndex: s, workerTotal: 4, batchSize: 200, concurrency: 10,
        fetchAdNetworkFn: mockAdsUpsert, sleepFn: null
      });
      adsTotal += aRes.processed;
    }
    await refreshDomainIntelligenceRollup(tx, { workspaceId: ws.id });
    assert.deepEqual([whoisTotal, adsTotal], [2504, 2504], 'All 4 shards must drain 2,500 + 4 valid tricky domains');
    const [invalidFacts] = await tx`SELECT COUNT(*)::int AS cnt FROM public.domain_facts WHERE domain = ANY(${['my_blog.com', '1.2.3.4', 'foo.local', 'foo.test', 'pin.it', 'pinterest.com', 'uploaded by user']}::text[]);`;
    assert.equal(Number(invalidFacts.cnt), 0);
    assert.deepEqual(await probeDomainsDue(tx, { workspaceId: ws.id }), { due: 0, has_due: false, reason: 'fresh' });
    assert.equal(await checkPinBackedRollupDue(tx, { workspaceId: ws.id }), false);
  });

  // 4. Live-pin quarantine (S2-3/S2-4), S8-2 (taxonomy velocity & metrics_only), S8-5 & S8-14 (domain velocity & dismissal)
  await withRolledBackTx(sql, async (tx) => {
    const ws1 = await createWs(tx, 'pg16-s28-ws1', { taxonomy_refresh_days: 7, taxonomy_min_annotation_pins: 1 });
    const ws2 = await createWs(tx, 'pg16-s28-ws2', { taxonomy_refresh_days: 7, taxonomy_min_annotation_pins: 1 });
    const [f1] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('S28 F1', ${ws1.id}, 'default') RETURNING id;`;
    const [f2] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('S28 F2', ${ws2.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('s28 shared kw', 's28-shared-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1.id}, ${kw.id}, TRUE), (${ws2.id}, ${kw.id}, FALSE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f1.id}, ${ws1.id}, ${kw.id}, TRUE), (${f2.id}, ${ws2.id}, ${kw.id}, FALSE);`;

    const pTombEmpty = '996400000000000000';
    const pTomb = '996400000000000001';
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, clean_domain, is_repin, save_count, is_hydrated, visual_annotations, pin_status, deleted_at, metadata) VALUES (${pTombEmpty}, 'Dead Empty Pin', 'tomb_creator_404', 'tomb-domain-404.com', FALSE, 900, TRUE, '[]'::jsonb, 'archived_404', NOW(), ${jsonbParam(tx, { is_deleted: true, deleted_status: 'archived_404' })});`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws1.id}, ${kw.id}, ${pTombEmpty}, 1, FALSE);`;
    await tx`INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, expires_at, updated_at) VALUES ('US', 's28-shared-kw', TRUE, '801', NOW() + INTERVAL '100 years', NOW());`;
    const emptyCounts = (await queryScopedTaxonomyUniverse(tx, { scope: 'campaign', fid: f1.id, wid: ws1.id, surface: 'all' })).surfaceCounts;
    assert.deepEqual([
      (await probeCreatorsDue(tx, { workspaceId: ws1.id })).has_due,
      (await probeDomainsDue(tx, { workspaceId: ws1.id })).has_due,
      (await probeTaxonomyDue(tx, { workspaceId: ws1.id })).has_due,
      emptyCounts.all,
      emptyCounts.zero_annotation_pins_count
    ], [false, false, false, 0, 0], 'Unannotated 404 tombstoned pin must be 100% quarantined across creators, domains, taxonomy & 0-ann queues');

    // Pillar 2A annotated 404 tombstone: strictly quarantined from creators/domains/active_serp/0-ann scrape, preserved in displaced_vault & converges cleanly once tag cached
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, clean_domain, is_repin, save_count, is_hydrated, visual_annotations, pin_status, deleted_at, metadata) VALUES (${pTomb}, 'Dead Annotated Pin', 'tomb_ann_creator_404', 'tomb-ann-domain-404.com', FALSE, 900, TRUE, ${jsonbParam(tx, ['Tombstone Ann Tag'])}, 'archived_404', NOW(), ${jsonbParam(tx, { is_deleted: true, deleted_status: 'archived_404' })});`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws1.id}, ${kw.id}, ${pTomb}, 2, FALSE);`;
    const tombCounts = (await queryScopedTaxonomyUniverse(tx, { scope: 'campaign', fid: f1.id, wid: ws1.id, surface: 'all' })).surfaceCounts;
    assert.deepEqual([
      (await probeCreatorsDue(tx, { workspaceId: ws1.id })).has_due,
      (await probeDomainsDue(tx, { workspaceId: ws1.id })).has_due,
      (await probeTaxonomyDue(tx, { workspaceId: ws1.id, surface: 'active_serp' })).has_due,
      tombCounts.active_serp, tombCounts.displaced_vault, tombCounts.all, tombCounts.zero_annotation_pins_count
    ], [false, false, false, 0, 1, 1, 0], 'Annotated 404 tombstone quarantined from creators/domains/active_serp/0-ann while preserved in displaced_vault');
    assert.equal((await probeTaxonomyDue(tx, { workspaceId: ws1.id })).has_due, true, 'Uncached tag on annotated displaced_vault tombstone is eligible once for trends_cache');
    await tx`INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, expires_at, updated_at) VALUES ('US', 'tombstone-ann-tag', FALSE, NULL, NOW() + INTERVAL '45 days', NOW());`;
    assert.deepEqual([
      (await probeTaxonomyDue(tx, { workspaceId: ws1.id })).has_due,
      (await collectShardedGlobalDueTerms(tx, { mode: 'workspace_sync', workspaceId: ws1.id, triggerSource: 'fanout' })).globalDueCount
    ], [false, 0], 'Cached/unmapped cooldown tag on annotated tombstone must converge to 0 due (anti-loop)');

    // S8-2: cgn_fb.daily_velocity=999 -> NULL & metrics_only board pins isolated
    const [pSeed, pCgn, pBoard] = ['996400000000000002', '996400000000000003', '996400000000000004'];
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, is_repin, save_count, is_hydrated) VALUES (${pSeed}, 'Seed', FALSE, 400, TRUE), (${pBoard}, 'Board Pin', FALSE, 500, TRUE);`;
    await tx`INSERT INTO public.cluster_seeds (pin_id, label, last_crawled_at) VALUES (${pSeed}, 'S82 Seed', NOW());`;
    await tx`INSERT INTO public.campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, status, last_crawled_at) VALUES (${f1.id}, ${ws1.id}, ${pSeed}, 'crawled', NOW());`;
    await tx`INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, repins, daily_velocity) VALUES (${pSeed}, ${pCgn}, 'Uncat CGN', 500, 50, 999);`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${ws1.id}, ${kw.id}, ${pSeed}, 3, FALSE);`;
    const [cpMet] = await tx`INSERT INTO public.competitor_profiles (username) VALUES ('metrics_only_creator') RETURNING id;`;
    await tx`INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id, discovered_at) VALUES (${cpMet.id}, 'b1', ${pBoard}, NOW());`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, tracking_mode) VALUES (${f1.id}, ${ws1.id}, ${cpMet.id}, TRUE, 'metrics_only');`;

    const s82CampUni = await queryScopedTaxonomyUniverse(tx, { scope: 'campaign', fid: f1.id, wid: ws1.id, surface: 'all' });
    const s82Counts = s82CampUni.surfaceCounts;
    assert.equal('creators' in s82Counts, false, 'Phase 2 purges retired creators surface from taxonomy counts');
    assert.deepEqual([s82Counts.active_serp, s82Counts.displaced_vault, s82Counts.related, s82Counts.all], [1, 1, 1, 3], 'Only topic-pure SERP seed + annotated 404 vault + Related candidate must count (0 competitor_board_pins or unannotated 404 bleed)');
    const cgnRow = s82CampUni.pinRows.find((r) => r.pin_id === pCgn);
    assert.ok(cgnRow && (cgnRow.ws_vel ?? null) === null, 'S8-2: cgn_fb.daily_velocity must stay null');
    const s82KwUni = await queryScopedTaxonomyUniverse(tx, { scope: 'keyword', kid: kw.id, wid: ws1.id, surface: 'all' });
    assert.equal(s82KwUni.pinRows.find((r) => r.pin_id === pCgn)?.ws_vel ?? null, null);

    // S8-5 & S8-14: paused keyword retains +40/d, Day-1 NULL, 10M+ ceiling=0, campaign_dismissed_pins excluded
    const [pShared, pDay1, pCeil, pDism] = ['996400000000000005', '996400000000000006', '996400000000000007', '996400000000000008'];
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_repin, save_count, is_hydrated, daily_save_velocity, gains_7d, first_discovered_at, last_scraped_at)
      VALUES (${pShared}, 'Shared Pin', 'paused-vel-site.com', FALSE, 1500, TRUE, 100, 1000, NOW() - INTERVAL '15 days', NOW()),
             (${pDay1}, 'Day1 Pin', 'day1-null-site.com', FALSE, 800, TRUE, 500, 500, NOW() - INTERVAL '15 days', NOW()),
             (${pCeil}, 'Ceil Pin', 'ceil-10m-site.com', FALSE, 10000001, TRUE, 900, 900, NOW() - INTERVAL '15 days', NOW()),
             (${pDism}, 'Dismissed NB', 'dismissed-nb-site.com', FALSE, 400, TRUE, 20, 40, NOW() - INTERVAL '5 days', NOW());
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated)
      VALUES (${pShared}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '15 days')::date, 500, 10, TRUE),
             (${pShared}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '6 days')::date, 1300, 18, TRUE),
             (${pShared}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '5 days')::date, 1340, 20, TRUE),
             (${pShared}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '1 day')::date, 1460, 25, TRUE),
             (${pShared}, (NOW() AT TIME ZONE 'UTC')::date, 1500, 30, TRUE),
             (${pDay1}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '2 days')::date, 300, 5, TRUE),
             (${pDay1}, (NOW() AT TIME ZONE 'UTC')::date, 800, 10, TRUE),
             (${pCeil}, ((NOW() AT TIME ZONE 'UTC')::date - INTERVAL '6 days')::date, 9999001, 10, TRUE),
             (${pCeil}, (NOW() AT TIME ZONE 'UTC')::date, 10000001, 20, TRUE);
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
      VALUES (${ws1.id}, ${kw.id}, ${pShared}, 4, FALSE, NOW() - INTERVAL '15 days'),
             (${ws2.id}, ${kw.id}, ${pShared}, 1, FALSE, NOW() - INTERVAL '6 days'),
             (${ws2.id}, ${kw.id}, ${pDay1}, 2, FALSE, NOW()),
             (${ws2.id}, ${kw.id}, ${pCeil}, 3, FALSE, NOW() - INTERVAL '6 days');
    `;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, folder_id, stage, metadata) VALUES (${ws2.id}, ${pDism}, ${f2.id}, 'discovered', '{}'::jsonb);`;
    await tx`INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id) VALUES (${ws2.id}, ${f2.id}, ${pDism});`;

    const domList = await listDomainsIntelligenceFast(tx, { workspaceId: ws2.id, folderId: f2.id, limit: 20 });
    const byDom = Object.fromEntries((domList.domains || []).map((d) => [d.domain, d]));
    assert.equal(byDom['dismissed-nb-site.com'], undefined);
    assert.equal(Number(byDom['paused-vel-site.com']?.avg_velocity), 40);
    assert.equal(Number(byDom['day1-null-site.com']?.avg_velocity || 0), 0);

    const passThru = async (_t, fn) => fn(tx);
    const sharedDos = await queryDomainSerpPins(tx, { cleanDomain: 'paused-vel-site.com', isOrganicVault: false, fId: f2.id, kId: null, wid: ws2.id, guardQueryTimeout: passThru });
    assert.equal(Number(sharedDos?.[0]?.velocity), 40);
    const sharedMaster = await queryDomainMasterPins(tx, { cleanDomain: 'paused-vel-site.com', isOrganicVault: false, fId: null, kId: null, wid: ws2.id, guardQueryTimeout: passThru });
    assert.equal(Number(sharedMaster?.[0]?.velocity), 40);
    const day1Dos = await queryDomainSerpPins(tx, { cleanDomain: 'day1-null-site.com', isOrganicVault: false, fId: f2.id, kId: null, wid: ws2.id, guardQueryTimeout: passThru });
    assert.equal(day1Dos?.[0]?.velocity ?? null, null);
    const ceilDos = await queryDomainSerpPins(tx, { cleanDomain: 'ceil-10m-site.com', isOrganicVault: false, fId: f2.id, kId: null, wid: ws2.id, guardQueryTimeout: passThru });
    assert.equal(Number(ceilDos?.[0]?.velocity), 0);
    const dismDos = await queryDomainMasterPins(tx, { cleanDomain: 'dismissed-nb-site.com', isOrganicVault: false, fId: f2.id, kId: null, wid: ws2.id, guardQueryTimeout: passThru });
    assert.equal(dismDos.length, 0);
  });
}
