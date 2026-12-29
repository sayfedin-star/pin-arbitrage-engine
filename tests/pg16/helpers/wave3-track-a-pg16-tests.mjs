/**
 * tests/pg16/helpers/wave3-track-a-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration & Live EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) Suite
 * for Wave 3 Track A (`<= 490 NL`, 100% transactional rollback isolation):
 *  - Part 1: Pulse Breakout Radar `24h` & `3d` (`R2-6` + `V7_LATERAL`): 0 kB external disk sort
 *            spill, 0 repeated `live_universe` CTE loops (`Actual Loops <= 1`), 0 `pa_recent_pdm_3d` /
 *            `pa_3d_map`, PK `(pin_id, recorded_date)` LATERAL, and exact 3d hydration/ceiling/cap parity
 *  - Part 2: `domainFactsEligibleCteSql` (`GT-SP-01`) + batched `UNNEST` (`S-05`) +
 *            `queryDomainMasterPins` (`NEW-SPEED-01` `idx_ump_clean_domain`-driven)
 *  - Part 3: K1 `membership_union AS MATERIALIZED` (`R2-S3-P1-06`) & single-pass
 *            `listFolderCreatorsWithDiscovery` (`S-01`)
 *  - Part 4: Fleet accelerations (`S2-SP-1..8` & `S4 Speedup-2/3/4`): pushed `hasTargets`,
 *            single-scan history baselines, sorted batched `UNNEST` `cluster_seeds`, and
 *            single-lateral `fetchIntakeBatchKeywordsForDispatch`.
 */

import assert from 'node:assert/strict';

import {
  querySinglePassBreakoutRadar,
  buildSinglePassBreakoutRadarSqlForTest
} from '../../../src/modules/pulse/pulse-single-pass-sql.mjs';
import { execComposedSql } from '../../../src/lib/sql-fragments.mjs';
import {
  domainFactsEligibleCteSql,
  runDomainCandidateBatch
} from '../../../src/modules/domains/enrichment-scope-sql.mjs';
import {
  domainFactsEligibleBatchCteSql,
  queryEligibleDomainFactsBatch
} from '../../../src/modules/domains/enrichment-due-sql.mjs';
import { fetchAndCacheDomainAdNetwork } from '../../../src/modules/domains/ad-network-fetcher.mjs';
import { queryDomainMasterPins } from '../../../src/modules/domains/dossier-blueprint-queries.mjs';
import { buildFolderPinVelocityAndAggCtesSql } from '../../../src/modules/keywords/folders-creators-sql.mjs';
import { listFolderCreatorsWithDiscovery } from '../../../src/modules/keywords/folders-creators-discovery.mjs';
import { buildTaxonomyProbePinsSql } from '../../../src/modules/fanout/taxonomy-due-scope-sql.mjs';
import { queryFolderTaxonomyTotals } from '../../../src/modules/keywords/taxonomy-harvester-queries.mjs';
import { queryConsolidateCreatorMatrix } from '../../../scripts/lib/creator-fleet-consolidate-queries.mjs';
import { loadCreatorHistoryBaselinesBatch } from '../../../scripts/lib/creator-profile-metrics-queries.mjs';
import { resolveSeedsQueue } from '../../../scripts/lib/cluster-intel-seeds-queue.mjs';
import { fetchIntakeBatchKeywordsForDispatch } from '../../../scripts/lib/keyword-fleet-dispatch-queries.mjs';

async function withRolledBackTx(sql, fn) {
  const ROLLBACK = new Error('__PG16_WAVE3_TRACK_A_ROLLBACK__');
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}

function collectPlanNodes(root) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    out.push(node);
    if (Array.isArray(node.Plans)) {
      for (const child of node.Plans) visit(child);
    }
  };
  visit(root);
  return out;
}

function assertZeroDiskSpill(nodes, label) {
  for (const n of nodes) {
    assert.notEqual(n['Sort Space Type'], 'Disk', `${label}: node ${n['Node Type']} must not spill sort to Disk`);
    assert.equal(Number(n['Temp Written Blocks'] || 0), 0, `${label}: node ${n['Node Type']} must write 0 temp blocks`);
  }
}

function flattenSqlText(strings, values) {
  let out = '';
  for (let i = 0; i < strings.length; i += 1) {
    out += strings[i];
    if (i < values.length) {
      const v = values[i];
      if (v && Array.isArray(v.strings)) out += flattenSqlText(v.strings, v.args || v.values || []);
      else if (Array.isArray(v) && v[0] && Array.isArray(v[0].strings)) {
        out += v.map((x) => flattenSqlText(x.strings, x.args || x.values || [])).join(' ');
      } else out += ' ? ';
    }
  }
  return out;
}

async function explainCaptured(tx, fn) {
  const captured = [];
  const recorder = Object.assign(
    (strings, ...values) => {
      if (!Array.isArray(strings)) return tx(strings, ...values);
      const entry = { strings, values, executed: false };
      const q = tx(strings, ...values);
      if (q && typeof q.then === 'function') {
        const origThen = q.then.bind(q);
        q.then = (...args) => {
          entry.executed = true;
          return origThen(...args);
        };
      }
      captured.push(entry);
      return q;
    },
    {
      unsafe: (...args) => tx.unsafe(...args),
      json: (...args) => tx.json(...args),
      begin: async (cb) => cb(recorder),
      savepoint: async (cb) => cb(recorder)
    }
  );
  const result = await fn(recorder);
  const plans = [];
  for (const call of captured) {
    if (!call.executed) continue;
    const first = String(call.strings?.[0] || '');
    const sqlText = flattenSqlText(call.strings, call.values);
    if (/^\s*SET\s+LOCAL\b/i.test(sqlText)) continue;
    const expStrings = [`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${first}`, ...call.strings.slice(1)];
    const rows = await tx(Object.assign(expStrings, { raw: [...expStrings] }), ...call.values);
    const root = rows?.[0]?.['QUERY PLAN']?.[0]?.Plan;
    plans.push({ sqlText, root, nodes: collectPlanNodes(root) });
  }
  return { result, plans };
}

export async function runWave3TrackAPg16Tests(sql) {
  // ---------------------------------------------------------------------------
  // PART 1: Pulse Breakout Radar 24h & 3d (`R2-6` + Single-Pass PK LATERAL `V7_LATERAL`)
  // ---------------------------------------------------------------------------
  await withRolledBackTx(sql, async (tx) => {
    const [ws] = await tx`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES ('PG16 Wave3A Pulse WS', 'pg16-w3a-pulse', 'zap', FALSE)
      RETURNING id;
    `;
    await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
    const [folder] = await tx`
      INSERT INTO public.keyword_folders (name, workspace_id, project_id)
      VALUES ('Wave3A Pulse Camp', ${ws.id}, 'default')
      RETURNING id;
    `;
    const [kw] = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      VALUES ('wave3a pulse kw', 'wave3a-pulse-kw')
      ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW()
      RETURNING id;
    `;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, creator_username, save_count, repin_count, is_hydrated,
        daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
        created_at_pinterest, first_discovered_at, last_scraped_at
      )
      SELECT
        '983100000000' || LPAD(g::text, 6, '0'), 'W3A Pin ' || g, 'w3a' || (g % 15) || '.com', 'w3a_cr_' || (g % 10),
        CASE WHEN g <= 40 THEN 600 + g * 15 ELSE 200 END, 30, TRUE,
        CASE WHEN g <= 40 THEN 20.0 + g ELSE 0.0 END, CASE WHEN g <= 40 THEN 3.0 ELSE 0.0 END,
        CASE WHEN g <= 40 THEN 20 + g ELSE 0 END, CASE WHEN g <= 40 THEN 3 ELSE 0 END,
        NOW() - ((g % 45 + 3) * INTERVAL '1 day'), NOW() - INTERVAL '10 days', NOW()
      FROM generate_series(1, 200) g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at)
      SELECT ${ws.id}, ${kw.id}, '983100000000' || LPAD(g::text, 6, '0'), CASE WHEN g <= 180 THEN g ELSE NULL END, g, (g > 180), NOW() - INTERVAL '9 days'
      FROM generate_series(1, 200) g;
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      SELECT
        '983100000000' || LPAD(g::text, 6, '0'), (NOW() AT TIME ZONE 'UTC')::date - d, TRUE,
        CASE WHEN g <= 40 THEN GREATEST(10, (600 + g * 15) - d * (20 + g)) ELSE 200 END, 30
      FROM generate_series(1, 200) g CROSS JOIN generate_series(0, 3) d;
    `;

    // Edge cases: 3d-only vault surge (+85), hydration jump (0 unhydrated -> 5000), 10M+1 ceiling, Day-1 block, +120k capped at 75k
    const [pVault3d, pHydJump, pCeil, pDay1, pCap75k] = [
      '983100000000900001', '983100000000900002', '983100000000900003', '983100000000900004', '983100000000900005'
    ];
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, creator_username, save_count, repin_count, is_hydrated,
        daily_save_velocity, delta_saves_24h, first_discovered_at, last_scraped_at
      ) VALUES
        (${pVault3d}, 'W3A Vault 3d', 'w3avault.com', 'w3a_vault_cr', 485, 20, TRUE, 0, 0, NOW() - INTERVAL '10 days', NOW()),
        (${pHydJump}, 'W3A Hyd Jump', 'w3ahyd.com', 'w3a_hyd_cr', 5000, 10, TRUE, 0, 0, NOW() - INTERVAL '10 days', NOW()),
        (${pCeil}, 'W3A Ceil 10M1', 'w3aceil.com', 'w3a_ceil_cr', 10000001, 50, TRUE, 0, 0, NOW() - INTERVAL '10 days', NOW()),
        (${pDay1}, 'W3A Day1', 'w3aday1.com', 'w3a_day1_cr', 900, 20, TRUE, 300, 300, NOW(), NOW()),
        (${pCap75k}, 'W3A Cap75k', 'w3acap.com', 'w3a_cap_cr', 250000, 500, TRUE, 25000, 25000, NOW() - INTERVAL '10 days', NOW());
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at) VALUES
        (${ws.id}, ${kw.id}, ${pVault3d}, NULL, 5, TRUE, NOW() - INTERVAL '8 days'),
        (${ws.id}, ${kw.id}, ${pHydJump}, 201, 201, FALSE, NOW() - INTERVAL '8 days'),
        (${ws.id}, ${kw.id}, ${pCeil}, 202, 202, FALSE, NOW() - INTERVAL '8 days'),
        (${ws.id}, ${kw.id}, ${pDay1}, 203, 203, FALSE, NOW()),
        (${ws.id}, ${kw.id}, ${pCap75k}, 204, 204, FALSE, NOW() - INTERVAL '8 days');
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count) VALUES
        (${pVault3d}, (NOW() AT TIME ZONE 'UTC')::date - 3, TRUE, 400, 15),
        (${pVault3d}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 485, 20),
        (${pVault3d}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 485, 20),
        (${pHydJump}, (NOW() AT TIME ZONE 'UTC')::date - 2, FALSE, 0, 0),
        (${pHydJump}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 5000, 10),
        (${pCeil}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 9999000, 40),
        (${pCeil}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 10000001, 50),
        (${pDay1}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 100, 5),
        (${pDay1}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 900, 20),
        (${pCap75k}, (NOW() AT TIME ZONE 'UTC')::date - 3, TRUE, 130000, 200),
        (${pCap75k}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 170000, 300),
        (${pCap75k}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 210000, 400),
        (${pCap75k}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 250000, 500);
    `;
    await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.pins_daily_metrics;`;
    await tx`SET LOCAL jit = off;`;

    for (const win of ['24h', '3d']) {
      const { query } = buildSinglePassBreakoutRadarSqlForTest({ wid: ws.id, folderIdNum: null, windowParam: win });
      const expStrings = [`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.strings[0]}`, ...query.strings.slice(1)];
      const expRows = await execComposedSql(tx, expStrings, ...query.values);
      const root = expRows?.[0]?.['QUERY PLAN']?.[0]?.Plan;
      const nodes = collectPlanNodes(root);
      assertZeroDiskSpill(nodes, `Pulse(${win})`);
      const cteNames = nodes.map((n) => n['CTE Name'] || n['Subplan Name'] || '');
      assert.equal(cteNames.some((c) => /pa_recent_pdm_3d|pa_3d_map/i.test(c)), false, `Pulse(${win}): zero pa_recent_pdm_3d/pa_3d_map`);
      const liveUniverseScans = nodes.filter((n) => n['Node Type'] === 'CTE Scan' && n['CTE Name'] === 'live_universe');
      assert.ok(liveUniverseScans.length <= 3, `Pulse(${win}): expected <=3 live_universe CTE scans, got ${liveUniverseScans.length}`);
      for (const luScan of liveUniverseScans) {
        assert.ok(Number(luScan['Actual Loops'] || 0) <= 1, `Pulse(${win}): live_universe CTE Scan Actual Loops must be <= 1`);
      }
      if (win === '3d') {
        assert.ok(
          nodes.some((n) => n['Index Name'] === 'idx_pdm_pin_date_desc_cov' || n['Index Name'] === 'pins_daily_metrics_pkey'),
          'Pulse(3d): must use idx_pdm_pin_date_desc_cov or pins_daily_metrics_pkey single-pass LATERAL index scan'
        );
      }
    }

    const r24 = await querySinglePassBreakoutRadar(tx, { wid: ws.id, folderIdNum: null, windowParam: '24h' });
    const r3d = await querySinglePassBreakoutRadar(tx, { wid: ws.id, folderIdNum: null, windowParam: '3d' });
    const map3d = new Map(r3d.winningPins.map((p) => [p.pin_id, p]));
    assert.equal(r24.winningPins.some((p) => p.pin_id === pVault3d), false, '3d-only vault surge must stay out of 24h');
    assert.equal(Number(map3d.get(pVault3d)?.gains_3d), 85, '3d vault surge must preserve exact +85 gain');
    assert.equal(map3d.has(pHydJump), false, '3d unhydrated-zero hydration jump must be suppressed');
    assert.equal(map3d.has(pCeil), false, '3d 10,000,001 ceiling pin must be suppressed');
    assert.equal(map3d.has(pDay1), false, '3d Day-1 pin must be suppressed');
    assert.equal(Number(map3d.get(pCap75k)?.gains_3d), 75000, '3d mega gain must cap via LEAST(75000, ...)');
    assert.ok(Array.isArray(map3d.get(pVault3d)?.serp_keywords) && map3d.get(pVault3d).serp_keywords.length === 1);
  });

  // ---------------------------------------------------------------------------
  // PART 2: `domainFactsEligibleCteSql` (`GT-SP-01` + `S-05`) & `queryDomainMasterPins` (`NEW-SPEED-01`)
  // ---------------------------------------------------------------------------
  await withRolledBackTx(sql, async (tx) => {
    const [ws1] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES ('PG16 W3A Dom1', 'pg16-w3a-dom1', 'globe', FALSE) RETURNING id;`;
    const [ws2] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES ('PG16 W3A Dom2', 'pg16-w3a-dom2', 'globe', FALSE) RETURNING id;`;
    await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws1.id}), (${ws2.id});`;
    const [f1] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('W3A Dom Camp', ${ws1.id}, 'default') RETURNING id;`;
    const [kwActive] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w3a dom active', 'w3a-dom-active') ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW() RETURNING id;`;
    const [kwPaused] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w3a dom paused', 'w3a-dom-paused') ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW() RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1.id}, ${kwActive.id}, TRUE), (${ws1.id}, ${kwPaused.id}, FALSE), (${ws2.id}, ${kwActive.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f1.id}, ${ws1.id}, ${kwActive.id}, TRUE);`;

    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_linkless, save_count, is_hydrated, first_discovered_at, last_scraped_at)
      SELECT '983200000000' || LPAD(g::text, 6, '0'), 'Noise ' || g, 'noise' || (g % 50) || '.com', FALSE, 100 + g, TRUE, NOW() - INTERVAL '10 days', NOW()
      FROM generate_series(1, 200) g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, first_seen_at)
      SELECT ${ws1.id}, ${kwActive.id}, '983200000000' || LPAD(g::text, 6, '0'), g, NOW() - INTERVAL '9 days'
      FROM generate_series(1, 200) g;
    `;

    const [pNeedleActive, pNeedlePaused, pNeedleForeign] = ['983200000000800001', '983200000000800002', '983200000000800003'];
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_linkless, save_count, is_hydrated, daily_save_velocity, delta_saves_24h, first_discovered_at, last_scraped_at) VALUES
        (${pNeedleActive}, 'Needle Active', 'needle-w3a.com', FALSE, 400, TRUE, 25, 25, NOW() - INTERVAL '10 days', NOW()),
        (${pNeedlePaused}, 'Needle Paused', 'needle-w3a.com', FALSE, 300, TRUE, 15, 15, NOW() - INTERVAL '10 days', NOW()),
        (${pNeedleForeign}, 'Needle WS2', 'needle-w3a.com', FALSE, 900, TRUE, 90, 90, NOW() - INTERVAL '10 days', NOW());
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count) VALUES
        (${pNeedlePaused}, (NOW() AT TIME ZONE 'UTC')::date - 5, TRUE, 225, 10),
        (${pNeedlePaused}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 285, 12),
        (${pNeedlePaused}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 300, 15);
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, first_seen_at) VALUES
        (${ws1.id}, ${kwActive.id}, ${pNeedleActive}, 201, NOW() - INTERVAL '8 days'),
        (${ws1.id}, ${kwPaused.id}, ${pNeedlePaused}, 1, NOW() - INTERVAL '5 days'),
        (${ws2.id}, ${kwActive.id}, ${pNeedleForeign}, 1, NOW() - INTERVAL '8 days');
    `;
    await tx`INSERT INTO public.domain_intelligence_rollup (workspace_id, domain) VALUES (${ws1.id}, 'rollup-w3a.com');`;
    await tx`INSERT INTO public.folder_pinned_domains (folder_id, workspace_id, domain) VALUES (${f1.id}, ${ws1.id}, 'pinned-w3a.com');`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws1.id}, 'domain', 'watch-w3a.com'), (${ws2.id}, 'domain', 'foreign-w3a.com');`;
    await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.domain_intelligence_rollup, public.folder_pinned_domains, public.workspace_watchlist;`;
    await tx`SET LOCAL jit = off;`;

    // GT-SP-01 & S-05: index-driven eligibility & batched UNNEST
    const eligibleSet = await queryEligibleDomainFactsBatch(
      tx,
      ['rollup-w3a.com', 'pinned-w3a.com', 'watch-w3a.com', 'needle-w3a.com', 'foreign-w3a.com', 'pinterest.com'],
      { workspaceId: ws1.id }
    );
    assert.deepEqual([...eligibleSet].sort(), ['needle-w3a.com', 'pinned-w3a.com', 'rollup-w3a.com', 'watch-w3a.com']);

    const eligExp = await tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${domainFactsEligibleCteSql(tx, 'needle-w3a.com', { workspaceId: ws1.id })} SELECT * FROM eligible;`;
    const eligNodes = collectPlanNodes(eligExp?.[0]?.['QUERY PLAN']?.[0]?.Plan);
    assertZeroDiskSpill(eligNodes, 'domainFactsEligibleCteSql');
    assert.equal(eligNodes.some((n) => n['CTE Name'] === 'ws_admitted_pins'), false, 'GT-SP-01 must not build ws_admitted_pins');

    const batchExp = await tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${domainFactsEligibleBatchCteSql(tx, ['rollup-w3a.com', 'needle-w3a.com'], { workspaceId: ws1.id })} SELECT domain FROM eligible_domains;`;
    assertZeroDiskSpill(collectPlanNodes(batchExp?.[0]?.['QUERY PLAN']?.[0]?.Plan), 'domainFactsEligibleBatchCteSql');

    // Batch runner writes owned domain & refuses foreign domain fail-closed
    await runDomainCandidateBatch(tx, ['rollup-w3a.com', 'foreign-w3a.com'], {
      workspaceId: ws1.id,
      delayFn: async () => {},
      enrichOne: (db, dom) => fetchAndCacheDomainAdNetwork(db, dom, {
        forceRefresh: true,
        workspaceId: ws1.id,
        fetchAdsTxtFn: async () => ({ ok: true, status: 'resolved', content: 'mediavine.com, 999, DIRECT' })
      })
    });
    const savedFacts = await tx`SELECT domain, ad_network FROM public.domain_facts WHERE domain = ANY(${['rollup-w3a.com', 'foreign-w3a.com']}::text[]);`;
    assert.deepEqual(savedFacts.map((r) => [r.domain, r.ad_network]), [['rollup-w3a.com', 'mediavine']]);

    // NEW-SPEED-01: queryDomainMasterPins drives from idx_ump_clean_domain FIRST + preserves paused-keyword velocity fallback
    const { result: masterPins, plans: masterPlans } = await explainCaptured(tx, (rec) =>
      queryDomainMasterPins(rec, { cleanDomain: 'needle-w3a.com', isOrganicVault: false, fId: null, kId: null, wid: ws1.id, guardQueryTimeout: (e) => { throw e; } })
    );
    assertZeroDiskSpill(masterPlans[0].nodes, 'queryDomainMasterPins(NEW-SPEED-01)');
    assert.ok(
      masterPlans[0].nodes.some((n) => n['Index Name'] === 'idx_ump_clean_domain'),
      'NEW-SPEED-01: queryDomainMasterPins must drive from idx_ump_clean_domain'
    );
    const byId = new Map(masterPins.map((p) => [p.pin_id, p]));
    assert.deepEqual([...byId.keys()].sort(), [pNeedleActive, pNeedlePaused], 'Must return strictly WS1 needle pins (0 WS2 bleed)');
    assert.equal(Number(byId.get(pNeedlePaused)?.velocity), 15, 'Paused keyword fallback must preserve velocity=15');
  });

  // ---------------------------------------------------------------------------
  // PART 3: K1 `membership_union AS MATERIALIZED` (`R2-S3-P1-06`) & Single-Pass Creators (`S-01`)
  // ---------------------------------------------------------------------------
  await withRolledBackTx(sql, async (tx) => {
    const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES ('PG16 W3A K1 WS', 'pg16-w3a-k1', 'layers', FALSE) RETURNING id;`;
    await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
    const [f] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id, metadata) VALUES ('W3A K1 Camp', ${ws.id}, 'default', '{}'::jsonb) RETURNING id;`;
    await tx`INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username) VALUES (${ws.id}, ${f.id}, 'dism_cr');`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w3a k1 kw', 'w3a-k1-kw') ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW() RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f.id}, ${ws.id}, ${kw.id}, TRUE);`;
    const [cpLinked] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach) VALUES ('w3a_linked_only', 'Linked Only', 12000) RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) VALUES (${f.id}, ${ws.id}, ${cpLinked.id}, TRUE);`;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, creator_username, pinner_username, save_count, is_hydrated, visual_annotations) VALUES
        ('983300000000000001', 'K1 Pin 1', 'k1.com', 'w3a_serp_cr', 'w3a_serp_cr', 300, TRUE, '["Cozy Living"]'::jsonb),
        ('983300000000000002', 'K1 Pin 2', 'k1.com', 'dism_cr', 'dism_cr', 300, TRUE, '["Cozy Living"]'::jsonb);
    `;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position) VALUES (${ws.id}, ${kw.id}, '983300000000000001', 1), (${ws.id}, ${kw.id}, '983300000000000002', 2);`;
    await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.folder_competitor_items;`;
    await tx`SET LOCAL jit = off;`;

    const { result: discRes, plans: discPlans } = await explainCaptured(tx, (rec) =>
      listFolderCreatorsWithDiscovery(rec, f.id, { workspaceId: ws.id, vaultScope: 'all', surface: 'all', role: 'all' })
    );
    const mainPlans = discPlans.filter((p) => /all_folder_pins/i.test(p.sqlText));
    assert.equal(mainPlans.length, 1, 'S-01: listFolderCreatorsWithDiscovery must execute strictly 1 main SQL pass');
    assertZeroDiskSpill(mainPlans[0].nodes, 'listFolderCreatorsWithDiscovery');
    assert.ok(mainPlans[0].nodes.some((n) => n['CTE Name'] === 'membership_union'), 'K1 membership_union must be materialized');
    assert.deepEqual(discRes.creators.map((c) => c.username), ['w3a_serp_cr', 'w3a_linked_only']);

    const taxPlan = { active: true, includeRelated: false, presence: { hasIgnoredPins: false, hasDismissedPins: false, hasCrawledSeeds: false, hasNewbornPins: true, hasTrackedPins: true } };
    const taxExp = await tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${buildTaxonomyProbePinsSql(tx, { wid: ws.id, fid: f.id, plan: taxPlan, surface: 'all' })};`;
    assert.ok(collectPlanNodes(taxExp?.[0]?.['QUERY PLAN']?.[0]?.Plan).some((n) => n['CTE Name'] === 'membership_union'));
    const harvTotals = await queryFolderTaxonomyTotals(tx, { workspaceId: ws.id, folderId: f.id, includeRelated: false, surface: 'all' });
    assert.ok(harvTotals.total >= 1);
    const fcExp = await tx`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) WITH ${buildFolderPinVelocityAndAggCtesSql(tx, f.id, ws.id)} SELECT * FROM aggregated_creators;`;
    assert.ok(collectPlanNodes(fcExp?.[0]?.['QUERY PLAN']?.[0]?.Plan).some((n) => n['CTE Name'] === 'membership_union'));
  });

  // ---------------------------------------------------------------------------
  // PART 4: Fleet Speedups (`S2-SP-1..8` & `S4 Speedup-2/3/4`)
  // ---------------------------------------------------------------------------
  await withRolledBackTx(sql, async (tx) => {
    const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES ('PG16 W3A Fleet WS', 'pg16-w3a-fleet', 'cpu', FALSE) RETURNING id;`;
    await tx`INSERT INTO public.workspace_settings (workspace_id, default_serp_top_n) VALUES (${ws.id}, 20);`;
    const [fAct] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id, serp_top_n, serp_crawl_enabled, velocity_tracking_enabled) VALUES ('F Act', ${ws.id}, 'default', 35, TRUE, FALSE) RETURNING id;`;
    const [fPau] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id, serp_top_n, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled) VALUES ('F Pau', ${ws.id}, 'default', 40, FALSE, FALSE, FALSE) RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('w3a intake kw', 'w3a-intake-kw') ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW() RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, metadata) VALUES (${ws.id}, ${kw.id}, TRUE, '{"intake_batch_id":"intake_w3a_01"}'::jsonb);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fAct.id}, ${ws.id}, ${kw.id}, TRUE), (${fPau.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const [cA, cB, cC] = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach) VALUES
        ('w3a_target_a', 'Target A', 50000), ('w3a_target_b', 'Target B', 40000), ('w3a_other_c', 'Other C', 30000)
      RETURNING id, username;
    `;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, save_count, is_hydrated) VALUES
        ('983400000000000001', 'Win A', 'w3a_target_a', 900, TRUE),
        ('983400000000000002', 'Win C', 'w3a_other_c', 900, TRUE);
    `;
    await tx`INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id) VALUES (${cA.id}, 'b1', '983400000000000001'), (${cC.id}, 'b2', '983400000000000002');`;
    await tx`
      INSERT INTO public.competitor_history_snapshots (competitor_id, recorded_date, monthly_reach, profile_views, total_pins, total_boards) VALUES
        (${cA.id}, (NOW() AT TIME ZONE 'UTC')::date - 10, 10000, 20000, 50, 5),
        (${cA.id}, (NOW() AT TIME ZONE 'UTC')::date - 7, 15000, 25000, 60, 6),
        (${cA.id}, (NOW() AT TIME ZONE 'UTC')::date - 1, 22000, 32000, 70, 7),
        (${cB.id}, (NOW() AT TIME ZONE 'UTC')::date - 3, 8000, 12000, 20, 2),
        (${cB.id}, (NOW() AT TIME ZONE 'UTC')::date - 1, 9500, 14000, 25, 3);
    `;
    await tx`ANALYZE public.universal_master_pins, public.competitor_profiles, public.competitor_board_pins, public.competitor_history_snapshots, public.keyword_folder_items, public.keyword_folders;`;
    await tx`SET LOCAL jit = off;`;

    // 1. Pushed targetAccounts in consolidate matrix
    const { result: matRows, plans: matPlans } = await explainCaptured(tx, (rec) => queryConsolidateCreatorMatrix(rec, 'w3a_target_a'));
    assertZeroDiskSpill(matPlans[0].nodes, 'queryConsolidateCreatorMatrix');
    assert.equal(matRows.length, 1);
    assert.deepEqual([matRows[0].username, Number(matRows[0].qualified_winners), Number(matRows[0].catalog_pins)], ['w3a_target_a', 1, 1]);

    // 2. Single-scan loadCreatorHistoryBaselinesBatch
    const { result: histMap, plans: histPlans } = await explainCaptured(tx, (rec) => loadCreatorHistoryBaselinesBatch(rec, [cA.id, cB.id, cC.id]));
    const chsScans = histPlans[0].nodes.filter((n) => n['Relation Name'] === 'competitor_history_snapshots');
    assert.equal(chsScans.length, 1, 'loadCreatorHistoryBaselinesBatch must scan competitor_history_snapshots strictly 1 time');
    assert.equal(Number(histMap.get(cA.id)?.prior24h?.monthly_reach), 22000);
    assert.equal(Number(histMap.get(cA.id)?.baseline7d?.monthly_reach), 15000);
    assert.equal(Number(histMap.get(cB.id)?.prior24h?.monthly_reach), 9500);
    assert.equal(Number(histMap.get(cB.id)?.baseline3d?.monthly_reach), 8000);
    assert.equal(Number(histMap.get(cB.id)?.baseline7d?.monthly_reach), 8000);
    assert.deepEqual(histMap.get(cC.id), { prior24h: null, baseline3d: null, baseline7d: null });

    // 3. Sorted batched UNNEST cluster_seeds inserts
    await resolveSeedsQueue({
      sql: tx, sqlWithRetry: (fn) => fn(), crawlMode: 'seed_deep', workspaceFilterId: ws.id, folderFilterId: null,
      rawIdsAll: ['983400000000000002', '983400000000000001'], shardIdx: null, shardTot: 1,
      buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id }))
    });
    const seedRows = await tx`SELECT pin_id FROM public.cluster_seeds WHERE pin_id = ANY(${['983400000000000001', '983400000000000002']}::text[]) ORDER BY pin_id ASC;`;
    assert.deepEqual(seedRows.map((r) => r.pin_id), ['983400000000000001', '983400000000000002']);

    // 4. Single-LATERAL fetchIntakeBatchKeywordsForDispatch
    const { result: intakeRes, plans: intakePlans } = await explainCaptured(tx, (rec) =>
      fetchIntakeBatchKeywordsForDispatch(rec, { workspaceId: ws.id, intakeBatchId: 'intake_w3a_01' })
    );
    const kfScans = intakePlans[0].nodes.filter((n) => n['Relation Name'] === 'keyword_folders');
    assert.equal(kfScans.length, 1, 'fetchIntakeBatchKeywordsForDispatch must scan keyword_folders strictly 1 time via LATERAL');
    assert.equal(intakeRes.batchRows.length, 1);
    assert.equal(intakeRes.batchRows[0].effective_serp_top_n, 35);
    assert.equal(Number(intakeRes.batchRows[0].linked_folder_count), 2);
    assert.equal(intakeRes.serpTargetRows.length, 1);
    assert.equal(intakeRes.velocityTargetRows.length, 0);
  });
}
