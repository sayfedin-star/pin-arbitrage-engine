/**
 * tests/pg16/helpers/wave1-hardening-pg16-tests.mjs
 *
 * Wave 1 Clean-Slate Overhaul PG16 Proof Suite (< 490 LOC):
 *  1. DEFERRABLE Dual-SERP rank uniqueness (uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank):
 *     immediate 23505, DEFERRED mid-tx swaps (including real batch writers) & unresolved COMMIT 23505
 *  2. SQLSTATE 23514 CHECK constraints: pure RFC external hostnames across 5 tables,
 *     pae_sync_clean_domain() non-crashing wild URL normalization, chk_tc_no_interest_taxonomy,
 *     chk_ump_no_mirror_meta ('has_explicit_repin_flag'), and chk_nr_completed_shards
 *  3. pinterest_interest_taxonomy: 45-day unmapped TTL + pruning, HOT-safe mapped expires_at,
 *     and lossless uncapped JSONB diet roundtrip (>10 related_interests & ideas_pivots)
 *  4. workspace_linkless_rollup & exact avg_velocity: AVG(GREATEST(vel, 0)), linkless_summary,
 *     is_linkless: true, zero inflation of total_domains/active_domains_24h, zero 'uploaded by user' in DB
 *  5. Bare-column B-tree index plans (S-04 clean_domain, S-06 entity_key, D-02 username)
 */

import assert from 'node:assert/strict';

import { jsonbParam, runInSavepoint } from '../../../src/db/client.mjs';
import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import { upsertSerpPositionsBatch } from '../../../src/modules/pins/batch-writer-joins.mjs';
import { persistGuestSerpAndUnresolvedTx } from '../../../src/modules/keywords/serp-guest-store.mjs';
import {
  getInterestTaxonomyCacheEntry,
  setInterestTaxonomyCacheEntry,
  setInterestTaxonomyCacheBatch
} from '../../../src/modules/keywords/trends-cache.mjs';
import {
  refreshDomainIntelligenceRollup,
  listDomainsIntelligenceFast
} from '../../../src/modules/domains/rollup-leaderboard-service.mjs';
import { querySinglePassBreakoutRadar } from '../../../src/modules/pulse/pulse-single-pass-sql.mjs';
import { runTelemetryRetentionPruner } from '../../../src/modules/system/retention-pruner.mjs';
import { analyzeExplainPlan } from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_wave1_hardening_rollback__');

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
    VALUES (${`PG16 W1 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await sqlOrTx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return ws;
}

async function assertSqlState(fn, code, label, constraint = null) {
  await assert.rejects(
    fn,
    (err) => {
      if (String(err?.code || '') !== code) return false;
      if (!constraint) return true;
      const seen = String(err?.constraint_name || err?.constraint || '');
      return !seen || seen === constraint;
    },
    `${label}: expected SQLSTATE ${code}${constraint ? ` (${constraint})` : ''}`
  );
}

async function proveDeferrableRankUniqueness(sql) {
  const conRows = await sql`
    SELECT conname, contype, condeferrable, condeferred
    FROM pg_constraint
    WHERE connamespace = 'public'::regnamespace
      AND conname IN ('uq_ksp_auth_rank', 'uq_ksp_guest_rank', 'uq_ksgu_guest_rank')
    ORDER BY conname ASC;
  `;
  assert.deepEqual(
    conRows.map((r) => [r.conname, r.contype, r.condeferrable, r.condeferred]),
    [
      ['uq_ksgu_guest_rank', 'u', true, false],
      ['uq_ksp_auth_rank', 'u', true, false],
      ['uq_ksp_guest_rank', 'u', true, false]
    ],
    'All 3 Dual-SERP rank uniqueness constraints must be DEFERRABLE INITIALLY IMMEDIATE'
  );

  // A. Default INITIALLY IMMEDIATE rejects immediate duplicates with 23505
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'w1-imm-23505');
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w1 imm rank kw', 'w1-imm-rank-kw') RETURNING id;`;
    const [p1, p2] = ['999100000000000001', '999100000000000002'];
    await tx`INSERT INTO public.universal_master_pins (pin_id, title) VALUES (${p1}, 'P1'), (${p2}, 'P2');`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position) VALUES (${ws.id}, ${kw.id}, ${p1}, 1, 1);`;
    await tx`INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position) VALUES (${ws.id}, ${kw.id}, 'aaaa1111bbbb2222cccc3333dddd4444', 5);`;

    await assertSqlState(
      () => runInSavepoint(tx, 'sp_imm_auth', (sp) => sp`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position) VALUES (${ws.id}, ${kw.id}, ${p2}, 1);
      `),
      '23505', 'INITIALLY IMMEDIATE auth rank', 'uq_ksp_auth_rank'
    );
    await assertSqlState(
      () => runInSavepoint(tx, 'sp_imm_guest', (sp) => sp`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, guest_rank_position) VALUES (${ws.id}, ${kw.id}, ${p2}, 1);
      `),
      '23505', 'INITIALLY IMMEDIATE guest rank', 'uq_ksp_guest_rank'
    );
    await assertSqlState(
      () => runInSavepoint(tx, 'sp_imm_ksgu', (sp) => sp`
        INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position) VALUES (${ws.id}, ${kw.id}, 'eeee5555ffff6666aaaa7777bbbb8888', 5);
      `),
      '23505', 'INITIALLY IMMEDIATE unresolved guest rank', 'uq_ksgu_guest_rank'
    );
  });

  // B. Real COMMIT tests: DEFERRED mid-tx rank swap succeeds; unresolved duplicate fails at COMMIT (23505)
  const wsSwap = await createWs(sql, 'w1-def-swap');
  const [kwSwap] = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w1 def swap kw', 'w1-def-swap-kw') RETURNING id;`;
  const [pA, pB] = ['999100000000000011', '999100000000000012'];
  const [sigA, sigB] = ['11112222333344445555666677778888', '88887777666655554444333322221111'];
  try {
    await sql`INSERT INTO public.universal_master_pins (pin_id, title) VALUES (${pA}, 'Swap A'), (${pB}, 'Swap B');`;
    await sql`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position)
      VALUES (${wsSwap.id}, ${kwSwap.id}, ${pA}, 1, 1), (${wsSwap.id}, ${kwSwap.id}, ${pB}, 2, 2);
    `;
    await sql`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position)
      VALUES (${wsSwap.id}, ${kwSwap.id}, ${sigA}, 3), (${wsSwap.id}, ${kwSwap.id}, ${sigB}, 4);
    `;

    await sql.begin(async (tx) => {
      await tx`SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank DEFERRED;`;
      await tx`UPDATE public.keyword_serp_positions SET rank_position = 2, guest_rank_position = 2 WHERE workspace_id = ${wsSwap.id} AND keyword_id = ${kwSwap.id} AND pin_id = ${pA};`;
      await tx`UPDATE public.keyword_serp_positions SET rank_position = 1, guest_rank_position = 1 WHERE workspace_id = ${wsSwap.id} AND keyword_id = ${kwSwap.id} AND pin_id = ${pB};`;
      await tx`UPDATE public.keyword_serp_guest_unresolved SET guest_rank_position = 4 WHERE workspace_id = ${wsSwap.id} AND keyword_id = ${kwSwap.id} AND image_signature = ${sigA};`;
      await tx`UPDATE public.keyword_serp_guest_unresolved SET guest_rank_position = 3 WHERE workspace_id = ${wsSwap.id} AND keyword_id = ${kwSwap.id} AND image_signature = ${sigB};`;
    });

    const swappedKsp = await sql`SELECT pin_id, rank_position, guest_rank_position FROM public.keyword_serp_positions WHERE workspace_id = ${wsSwap.id} AND keyword_id = ${kwSwap.id} ORDER BY rank_position ASC;`;
    assert.deepEqual(swappedKsp.map((r) => [r.pin_id, r.rank_position, r.guest_rank_position]), [[pB, 1, 1], [pA, 2, 2]]);

    // Exercise production batch writers performing 1<->2 & 3<->4 swap inside committed transactions
    await sql.begin(async (tx) => {
      await upsertSerpPositionsBatch(tx, [
        { workspace_id: wsSwap.id, keyword_id: kwSwap.id, pin_id: pA, rank_position: 1, guest_rank_position: 1, was_live_scraped: true },
        { workspace_id: wsSwap.id, keyword_id: kwSwap.id, pin_id: pB, rank_position: 2, guest_rank_position: 2, was_live_scraped: true }
      ]);
      await persistGuestSerpAndUnresolvedTx(tx, {
        workspaceId: wsSwap.id, keywordId: kwSwap.id,
        resolvedGuestPins: [{ pin_id: pA, guest_rank_position: 2 }, { pin_id: pB, guest_rank_position: 1 }],
        unresolvedGuestPins: [{ image_signature: sigA, guest_rank_position: 3 }, { image_signature: sigB, guest_rank_position: 4 }]
      });
    });

    // Unresolved duplicate under DEFERRED must fail closed with 23505 at COMMIT
    for (const [label, constraint, mutFn] of [
      ['COMMIT auth dup', 'uq_ksp_auth_rank', (tx) => tx`UPDATE public.keyword_serp_positions SET rank_position = 1 WHERE workspace_id = ${wsSwap.id} AND keyword_id = ${kwSwap.id} AND pin_id = ${pB};`],
      ['COMMIT guest dup', 'uq_ksp_guest_rank', (tx) => tx`UPDATE public.keyword_serp_positions SET guest_rank_position = 1 WHERE workspace_id = ${wsSwap.id} AND keyword_id = ${kwSwap.id} AND pin_id = ${pA};`],
      ['COMMIT ksgu dup', 'uq_ksgu_guest_rank', (tx) => tx`UPDATE public.keyword_serp_guest_unresolved SET guest_rank_position = 3 WHERE workspace_id = ${wsSwap.id} AND keyword_id = ${kwSwap.id} AND image_signature = ${sigB};`]
    ]) {
      await assertSqlState(
        () => sql.begin(async (tx) => {
          await tx`SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank DEFERRED;`;
          await mutFn(tx);
        }),
        '23505', label, constraint
      );
    }
  } finally {
    await sql`DELETE FROM public.workspaces WHERE id = ${wsSwap.id};`;
    await sql`DELETE FROM public.tracked_keywords WHERE id = ${kwSwap.id};`;
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id IN (${pA}, ${pB});`;
  }
}

async function proveCheck23514AndDomainCoherence(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'w1-23514');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W1 Check Folder', ${ws.id}, 'default') RETURNING id;`;

    // Pure external RFC hostname CHECKs across domain_facts, domain_intelligence_rollup, folder_pinned_domains, workspace_watchlist
    const badDomains = ['www.example.com', '192.168.1.1', 'internal.local', 'my_blog.com', 'pinterest.com', 'pin.it', 'uploaded by user', 'BadHost.COM'];
    for (let i = 0; i < badDomains.length; i += 1) {
      const bad = badDomains[i];
      await assertSqlState(() => runInSavepoint(tx, `sp_df_${i}`, (sp) => sp`INSERT INTO public.domain_facts (domain) VALUES (${bad});`), '23514', `domain_facts rejects ${bad}`, 'chk_df_domain_rfc_ext');
      await assertSqlState(() => runInSavepoint(tx, `sp_dir_${i}`, (sp) => sp`INSERT INTO public.domain_intelligence_rollup (workspace_id, domain) VALUES (${ws.id}, ${bad});`), '23514', `rollup rejects ${bad}`, 'chk_dir_domain_rfc_ext');
      await assertSqlState(() => runInSavepoint(tx, `sp_ww_${i}`, (sp) => sp`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws.id}, 'domain', ${bad});`), '23514', `watchlist rejects ${bad}`, 'chk_ww_domain_rfc_ext');
    }
    for (const badFpd of ['1.2.3.4', 'foo.local', 'my_blog.com', 'pinterest.com', 'pin.it.', 'uploaded by user']) {
      await assertSqlState(() => runInSavepoint(tx, 'sp_fpd_bad', (sp) => sp`INSERT INTO public.folder_pinned_domains (folder_id, workspace_id, domain) VALUES (${folder.id}, ${ws.id}, ${badFpd});`), '23514', `fpd rejects ${badFpd}`, 'chk_fpd_domain_rfc_ext');
    }
    const [fpdOk] = await tx`INSERT INTO public.folder_pinned_domains (folder_id, workspace_id, domain) VALUES (${folder.id}, ${ws.id}, 'HTTPS://WWW.Craft-Blog.COM./post?x=1#y') RETURNING domain;`;
    assert.equal(fpdOk?.domain, 'craft-blog.com', 'trg_normalize_pinned_domain must strip scheme/www/path/trailing dot');

    // universal_master_pins: constraints present + pae_sync_clean_domain / ingestPinsBatch never crash on wild URLs
    const umpCon = await tx`
      SELECT conname FROM pg_constraint
      WHERE conrelid = 'public.universal_master_pins'::regclass
        AND conname IN ('chk_ump_clean_domain_rfc_ext', 'chk_ump_linkless_domain_coherence')
      ORDER BY conname ASC;
    `;
    assert.deepEqual(umpCon.map((r) => r.conname), ['chk_ump_clean_domain_rfc_ext', 'chk_ump_linkless_domain_coherence']);

    await ingestPinsBatch(tx, [
      { pin_id: '999200000000000001', title: 'Valid Wild URL', domain: 'WWW.Clean-Host.COM.', destination_url: 'https://www.clean-host.com./a?b=1#c', save_count: 100, is_hydrated: true },
      { pin_id: '999200000000000002', title: 'IP URL', domain: '127.0.0.1', destination_url: 'http://127.0.0.1:8080/x', save_count: 100, is_hydrated: true },
      { pin_id: '999200000000000003', title: 'Local TLD', domain: 'dev.local', destination_url: 'https://dev.local/test', save_count: 100, is_hydrated: true },
      { pin_id: '999200000000000004', title: 'Underscore Host', domain: 'my_bad_host.com', destination_url: 'https://my_bad_host.com/x', save_count: 100, is_hydrated: true },
      { pin_id: '999200000000000005', title: 'Pinterest Host', domain: 'www.pinterest.co.uk', destination_url: 'https://www.pinterest.co.uk/pin/1/', save_count: 100, is_hydrated: true },
      { pin_id: '999200000000000006', title: 'Placeholder', domain: 'uploaded by user', destination_url: '', save_count: 100, is_hydrated: true }
    ], { pillar: 'keyword', inTransaction: true });
    const umpRows = await tx`
      SELECT pin_id, clean_domain, is_linkless FROM public.universal_master_pins
      WHERE pin_id BETWEEN '999200000000000001' AND '999200000000000006' ORDER BY pin_id ASC;
    `;
    assert.deepEqual(
      umpRows.map((r) => [r.pin_id, r.clean_domain, r.is_linkless]),
      [
        ['999200000000000001', 'clean-host.com', false],
        ['999200000000000002', null, true],
        ['999200000000000003', null, true],
        ['999200000000000004', null, true],
        ['999200000000000005', null, true],
        ['999200000000000006', null, true]
      ]
    );

    // trends_cache chk_tc_no_interest_taxonomy, UMP chk_ump_no_mirror_meta ('has_explicit_repin_flag'), newborn_runs chk_nr_completed_shards
    await assertSqlState(
      () => runInSavepoint(tx, 'sp_tc_pit', (sp) => sp`
        INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at)
        VALUES ('interest_taxonomy', 'US', 'bad-cache-row', '{}'::jsonb, NOW() + INTERVAL '1 day');
      `),
      '23514', 'trends_cache rejects interest_taxonomy', 'chk_tc_no_interest_taxonomy'
    );
    await assertSqlState(
      () => runInSavepoint(tx, 'sp_ump_repin_flag', (sp) => sp`
        INSERT INTO public.universal_master_pins (pin_id, metadata)
        VALUES ('999200000000000009', ${jsonbParam(sp, { has_explicit_repin_flag: true })});
      `),
      '23514', 'UMP rejects has_explicit_repin_flag in metadata', 'chk_ump_no_mirror_meta'
    );
    await assertSqlState(
      () => runInSavepoint(tx, 'sp_nr_shards0', (sp) => sp`
        INSERT INTO public.newborn_runs (workspace_id, status, shards_total, shards_completed)
        VALUES (${ws.id}, 'completed', 1, 0);
      `),
      '23514', 'newborn_runs rejects completed with 0 shards_completed', 'chk_nr_completed_shards'
    );
    await assertSqlState(
      () => runInSavepoint(tx, 'sp_nr_shards_part', (sp) => sp`
        INSERT INTO public.newborn_runs (workspace_id, status, shards_total, shards_completed)
        VALUES (${ws.id}, 'completed', 3, 2);
      `),
      '23514', 'newborn_runs rejects completed with shards_completed < shards_total', 'chk_nr_completed_shards'
    );
    const [nrOk] = await tx`
      INSERT INTO public.newborn_runs (workspace_id, status, shards_total, shards_completed)
      VALUES (${ws.id}, 'completed', 2, 2) RETURNING id, status, shards_completed;
    `;
    assert.deepEqual([nrOk.status, Number(nrOk.shards_completed)], ['completed', 2]);
  });
}

async function provePinterestInterestTaxonomy(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const related30 = Array.from({ length: 30 }, (_, i) => ({
      name: `Craft &amp; Idea ${i + 1}`,
      id: String(700001 + i),
      url: i === 29 ? '/custom/non-standard-rel/' : `/ideas/craft-idea-${i + 1}/${700001 + i}/`
    }));
    const pivots30 = Array.from({ length: 30 }, (_, i) => ({
      label: `Pivot ${i + 1}`,
      full_name: i % 2 === 0 ? `Pivot ${i + 1}` : `Full Pivot &amp; More ${i + 1}`,
      id: String(800001 + i),
      url: i === 29 ? '/custom/non-standard-pivot/' : `/ideas/${i % 2 === 0 ? `pivot-${i + 1}` : `full-pivot-more-${i + 1}`}/${800001 + i}/`
    }));
    const bcLinks = [
      { name: 'Home &amp; Garden', id: '9001', url: 'https://www.pinterest.com/ideas/home-garden/9001/' },
      { name: 'Chef&#39;s Kitchen', id: '9002', url: 'https://www.pinterest.com/ideas/chefs-kitchen/9002/' },
      { name: 'Custom Branch', id: '9003', url: 'https://www.pinterest.com/ideas/special-path-override/9003/' }
    ];

    assert.equal(await setInterestTaxonomyCacheEntry(tx, 'w1-diet-mapped', {
      mapped: true, interest_id: '555001', name: 'Chef&#39;s Kitchen', search_volume: 120000,
      seo_breadcrumb_links: bcLinks, related_interests: related30, ideas_pivots: pivots30
    }), true);

    const [rawMapped] = await tx`
      SELECT breadcrumbs, related_interests, ideas_pivots, expires_at
      FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug = 'w1-diet-mapped';
    `;
    assert.equal(rawMapped.related_interests.length, 30, 'related_interests must be 100% uncapped');
    assert.equal(rawMapped.ideas_pivots.length, 30, 'ideas_pivots must be 100% uncapped');
    assert.equal(rawMapped.breadcrumbs[0].url, undefined, 'Standard breadcrumb URL must be stripped in DB');
    assert.equal(rawMapped.breadcrumbs[2].url, 'https://www.pinterest.com/ideas/special-path-override/9003/');
    assert.deepEqual(rawMapped.related_interests[0], ['Craft &amp; Idea 1', '700001'], 'Standard related_interests must pack as positional [name, id] tuple');
    assert.deepEqual(rawMapped.related_interests[29], ['Craft &amp; Idea 30', '700030', '/custom/non-standard-rel/']);
    assert.deepEqual(rawMapped.ideas_pivots[0], ['Pivot 1', '800001'], 'Equal full_name & standard URL must pack as positional [label, id] tuple');
    assert.deepEqual(rawMapped.ideas_pivots[1], ['Pivot 2', '800002', 'Full Pivot &amp; More 2']);
    assert.deepEqual(rawMapped.ideas_pivots[29], ['Pivot 30', '800030', 'Full Pivot &amp; More 30', '/custom/non-standard-pivot/']);

    const hydrated = await getInterestTaxonomyCacheEntry(tx, 'w1-diet-mapped');
    assert.equal(hydrated.hit, true);
    assert.deepEqual(hydrated.payload.seo_breadcrumbs, ['Home &amp; Garden', 'Chef&#39;s Kitchen', 'Custom Branch']);
    assert.equal(hydrated.payload.seo_breadcrumb_links[1].url, 'https://www.pinterest.com/ideas/chefs-kitchen/9002/');
    assert.equal(hydrated.payload.related_interests.length, 30);
    assert.equal(hydrated.payload.related_interests[0].key, 'Craft &amp; Idea 1');
    assert.equal(hydrated.payload.related_interests[0].url, '/ideas/craft-idea-1/700001/');
    assert.equal(hydrated.payload.ideas_pivots.length, 30);
    assert.equal(hydrated.payload.ideas_pivots[0].full_name, 'Pivot 1');
    assert.equal(hydrated.payload.ideas_pivots[1].url, '/ideas/full-pivot-more-2/800002/');

    // HOT-safe expires_at preservation on mapped update
    await tx`UPDATE public.pinterest_interest_taxonomy SET updated_at = NOW() - INTERVAL '2 days' WHERE country = 'US' AND slug = 'w1-diet-mapped';`;
    await setInterestTaxonomyCacheBatch(tx, [{
      slug: 'w1-diet-mapped',
      payload: { mapped: true, interest_id: '555001', name: 'Chef&#39;s Kitchen', search_volume: 145000, seo_breadcrumb_links: bcLinks, related_interests: related30, ideas_pivots: pivots30 }
    }]);
    const [afterHot] = await tx`SELECT search_volume, expires_at FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug = 'w1-diet-mapped';`;
    assert.equal(Number(afterHot.search_volume), 145000);
    assert.equal(new Date(afterHot.expires_at).getTime(), new Date(rawMapped.expires_at).getTime(), 'HOT-safe mapped update must preserve expires_at');

    // 45-day unmapped TTL + pruning (expired unmapped pruned; fresh unmapped & mapped preserved)
    await setInterestTaxonomyCacheEntry(tx, 'w1-unmapped-fresh', { mapped: false });
    await setInterestTaxonomyCacheEntry(tx, 'w1-unmapped-expired', { mapped: false });
    const [unmFresh] = await tx`SELECT (expires_at > NOW() + INTERVAL '44 days' AND expires_at < NOW() + INTERVAL '46 days') AS is_45d FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug = 'w1-unmapped-fresh';`;
    assert.equal(unmFresh?.is_45d, true, 'Unmapped taxonomy row must receive 45-day TTL');
    await tx`UPDATE public.pinterest_interest_taxonomy SET expires_at = NOW() - INTERVAL '1 hour' WHERE country = 'US' AND slug = 'w1-unmapped-expired';`;
    const prune = await runTelemetryRetentionPruner(tx, { batchSize: 100 });
    assert.ok(prune.pinterest_interest_taxonomy >= 1, 'Retention pruner must delete expired unmapped taxonomy rows');
    const remSlugs = await tx`SELECT slug FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug IN ('w1-diet-mapped', 'w1-unmapped-fresh', 'w1-unmapped-expired') ORDER BY slug ASC;`;
    assert.deepEqual(remSlugs.map((r) => r.slug), ['w1-diet-mapped', 'w1-unmapped-fresh']);
  });
}

async function proveLinklessRollupAvgVelAndIndexPlans(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 'w1-linkless-idx');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W1 Linkless Camp', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w1 linkless bowl', 'w1-linkless-bowl') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const pins = [
      { id: '999300000000000001', dom: 'w1-ext-avg.com', s: 1000, vel: 10, rank: 1, bid: 'b_ext_1', bname: 'Ext Board' },
      { id: '999300000000000002', dom: 'w1-ext-avg.com', s: 1200, vel: 30, rank: 2, bid: 'b_ext_1', bname: 'Ext Board' },
      { id: '999300000000000003', dom: 'uploaded by user', s: 5000, vel: 40, rank: 3, bid: 'b_ll_1', bname: 'Upload Board 1' },
      { id: '999300000000000004', dom: 'pinterest.com', s: 3000, vel: 20, rank: 4, bid: 'b_ll_2', bname: 'Upload Board 2' }
    ];
    for (const p of pins) {
      await tx`
        INSERT INTO public.universal_master_pins (
          pin_id, title, domain, clean_domain, board_id, board_name, save_count, repin_count,
          is_hydrated, daily_save_velocity, delta_saves_24h, first_discovered_at, last_scraped_at
        ) VALUES (
          ${p.id}, ${`Pin ${p.id}`}, ${p.dom}, ${p.dom}, ${p.bid}, ${p.bname}, ${p.s}, 50,
          TRUE, ${p.vel}, ${p.vel}, NOW() - INTERVAL '5 days', NOW()
        );
      `;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES (${ws.id}, ${kw.id}, ${p.id}, ${p.rank}, FALSE, NOW() - INTERVAL '3 days');`;
      await tx`
        INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
        VALUES (${p.id}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, ${p.s - p.vel}, 40), (${p.id}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, ${p.s}, 50);
      `;
    }

    await refreshDomainIntelligenceRollup(tx, { workspaceId: ws.id, throwOnError: true });
    const [wlr] = await tx`SELECT * FROM public.workspace_linkless_rollup WHERE workspace_id = ${ws.id};`;
    assert.ok(wlr, 'workspace_linkless_rollup must materialize linkless summary');
    assert.deepEqual(
      [Number(wlr.total_pins), Number(wlr.active_serp_pins), Number(wlr.total_saves), Number(wlr.avg_velocity), Number(wlr.top10_slots), Number(wlr.unique_keywords), Number(wlr.unique_boards)],
      [2, 2, 8000, 30, 2, 1, 2]
    );
    const [dirExt] = await tx`SELECT avg_velocity::float8 AS av FROM public.domain_intelligence_rollup WHERE workspace_id = ${ws.id} AND domain = 'w1-ext-avg.com';`;
    assert.equal(dirExt?.av, 20, 'avg_velocity must compute AVG(10,30)=20 rather than SUM=40');

    const lb = await listDomainsIntelligenceFast(tx, { workspaceId: ws.id, allowBackgroundRefresh: false });
    assert.equal(lb.overview.total_domains, 1, 'total_domains must exclude linkless bucket');
    assert.deepEqual([lb.linkless_summary?.total_pins, lb.linkless_summary?.avg_velocity, lb.linkless_summary?.unique_boards], [2, 30, 2]);
    const llRow = lb.domains.find((d) => d.is_linkless === true);
    assert.deepEqual([llRow?.domain, llRow?.is_linkless, llRow?.avg_velocity], ['uploaded by user', true, 30]);

    const radar = await querySinglePassBreakoutRadar(tx, { wid: ws.id, folderIdNum: null, windowParam: '24h' });
    assert.equal(Number(radar.kpis.active_domains_24h), 1, 'Pulse active_domains_24h must exclude linkless pins');
    const [dbLeak] = await tx`
      SELECT
        (SELECT COUNT(*)::int FROM public.universal_master_pins WHERE LOWER(COALESCE(clean_domain, '')) = 'uploaded by user') AS ump_c,
        (SELECT COUNT(*)::int FROM public.domain_facts WHERE LOWER(domain) = 'uploaded by user') AS df_c,
        (SELECT COUNT(*)::int FROM public.domain_intelligence_rollup WHERE LOWER(domain) = 'uploaded by user') AS dir_c,
        (SELECT COUNT(*)::int FROM public.folder_pinned_domains WHERE LOWER(domain) = 'uploaded by user') AS fpd_c,
        (SELECT COUNT(*)::int FROM public.workspace_watchlist WHERE LOWER(entity_key) = 'uploaded by user') AS ww_c;
    `;
    assert.deepEqual([dbLeak.ump_c, dbLeak.df_c, dbLeak.dir_c, dbLeak.fpd_c, dbLeak.ww_c], [0, 0, 0, 0, 0], 'Zero uploaded by user rows may exist in DB');

    // Bare-column B-tree index plans (S-04 clean_domain, S-06 entity_key, D-02 username)
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws.id}, 'domain', 'w1-ext-avg.com');`;
    await tx`INSERT INTO public.competitor_profiles (username) VALUES ('w1_btree_creator');`;
    await tx`ANALYZE public.universal_master_pins, public.workspace_watchlist, public.competitor_profiles;`;
    await tx`SET LOCAL enable_seqscan = off;`;
    const umpPlan = analyzeExplainPlan(await tx`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) SELECT pin_id FROM public.universal_master_pins WHERE clean_domain = 'w1-ext-avg.com';`);
    const wwPlan = analyzeExplainPlan(await tx`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) SELECT id FROM public.workspace_watchlist WHERE entity_type = 'domain' AND entity_key = 'w1-ext-avg.com';`);
    const cpEqPlan = analyzeExplainPlan(await tx`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) SELECT id FROM public.competitor_profiles WHERE username = 'w1_btree_creator';`);
    const cpLikePlan = analyzeExplainPlan(await tx`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) SELECT id FROM public.competitor_profiles WHERE username LIKE '%w1_btree%';`);
    await tx`SET LOCAL enable_seqscan = on;`;

    assert.ok(umpPlan.indexNames.includes('idx_ump_clean_domain'), `S-04 must use idx_ump_clean_domain, got [${umpPlan.indexNames.join(', ')}]`);
    assert.ok(wwPlan.indexNames.some((n) => ['idx_ww_entity_type_key', 'workspace_watchlist_workspace_id_entity_type_entity_key_key'].includes(n)), `S-06 must use entity_key B-tree index, got [${wwPlan.indexNames.join(', ')}]`);
    assert.ok(cpEqPlan.indexNames.includes('competitor_profiles_username_key'), `D-02 must use competitor_profiles_username_key, got [${cpEqPlan.indexNames.join(', ')}]`);
    assert.ok(cpLikePlan.indexNames.includes('idx_cp_trgm_username'), `D-02 LIKE must use idx_cp_trgm_username, got [${cpLikePlan.indexNames.join(', ')}]`);
  });
}

export async function runWave1HardeningPg16Tests(sql) {
  await proveDeferrableRankUniqueness(sql);
  await proveCheck23514AndDomainCoherence(sql);
  await provePinterestInterestTaxonomy(sql);
  await proveLinklessRollupAvgVelAndIndexPlans(sql);
}
