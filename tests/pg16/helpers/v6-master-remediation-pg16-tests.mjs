/**
 * tests/pg16/helpers/v6-master-remediation-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Behavioral Integration Suite (`<= 450 NL`, 0 node:fs):
 * 1. `chk_nr_status` accepts `newborn_runs.status = 'partial'` with shard `partial_timeout`
 *    & `stop_reason = 'worker_wall_clock_budget'` (and rejects `'partial_timeout'` on `newborn_runs.status` via 23514).
 * 2. `pg_advisory_xact_lock` race-safe `409 FOLDER_NAME_EXISTS` preserving `existing_folder: { id, name }`
 *    across `POST /api/keywords/intake`, `POST /api/folders`, `PATCH /api/folders/:id`, `POST /api/newborn/promote`,
 *    plus symmetric `WS1 === WSN` cross-workspace duplicate-name isolation.
 * 3. `GET /api/newborn/clusters/:id/keywords` real SQL `source_counts`, escaped `include_terms`/`exclude_terms`,
 *    `fields=keywords_only&limit=500`, non-US `'US'` `pit` fallback, negative-cache sentinel stripping & `nck.sort_score` recompute.
 * 4. Workspace-scoped `newborn_cluster_keywords` `P1-6` mixed-basket check & `KW-7` true server `total_monitored_pins` across pages.
 */

import assert from 'node:assert/strict';

import { jsonbParam, runInTx, runInSavepoint } from '../../../src/db/client.mjs';
import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import { setInterestTaxonomyCacheEntry } from '../../../src/modules/keywords/trends-cache.mjs';
import { persistTermKnowledgeWriteThrough } from '../../../src/modules/keywords/taxonomy-knowledge-ssot.mjs';
import { prepareModularKeywordIntake } from '../../../src/modules/keywords/intake-prepare.mjs';
import { upsertClusterKeywords } from '../../../src/modules/newborn/cluster-keywords-repo.mjs';
import { consolidateNewbornDbRun } from '../../../scripts/lib/newborn-fleet-consolidate-helpers.mjs';
import { TEST_API_KEY } from '../../helpers/mock-harness.mjs';
import { createPooledTestApp } from '../../helpers/test-app-lifecycle.mjs';

const wsHdr = (wid) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

export async function runV6MasterRemediationPg16Tests(sql) {
  await sql`DELETE FROM public.workspaces WHERE slug IN ('pg16-rem-wsa', 'pg16-rem-wsb');`;
  const [wsA] = await sql`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES ('PG16 Rem WSA', 'pg16-rem-wsa', 'layers', FALSE)
    RETURNING id;
  `;
  const [wsB] = await sql`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES ('PG16 Rem WSB', 'pg16-rem-wsb', 'layers', FALSE)
    RETURNING id;
  `;
  const widA = Number(wsA.id);
  const widB = Number(wsB.id);
  await sql`
    INSERT INTO public.workspace_settings (workspace_id)
    VALUES (${widA}), (${widB})
    ON CONFLICT (workspace_id) DO NOTHING;
  `;

  const pinSeed = '979000000000000101';
  const kpiPins = Array.from({ length: 12 }, (_, i) => `9790000000000002${String(i + 1).padStart(2, '0')}`);
  const kpiKwIds = [];
  const app = await createPooledTestApp({ sql, env: { GITHUB_TOKEN: 'ghp_pg16_rem', GITHUB_REPOSITORY: 'owner/repo' } });

  try {
    // 1. chk_nr_status: partial_timeout shard rolls to newborn_runs.status='partial', while direct 'partial_timeout' is rejected (23514)
    const [nbRun] = await sql`
      INSERT INTO public.newborn_runs (workspace_id, run_type, status, execution_mode, shards_total, shards_completed, telemetry)
      VALUES (
        ${widA}, 'discovery', 'running', 'fleet', 2, 2,
        ${jsonbParam(sql, {
          shards: {
            '0': { status: 'completed', scrolled_pins: 25, keywords_completed: 4, keywords_remaining: 0 },
            '1': { status: 'partial_timeout', stop_reason: 'worker_wall_clock_budget', scrolled_pins: 12, keywords_completed: 2, keywords_remaining: 2 }
          }
        })}
      )
      RETURNING id;
    `;
    const cons = await consolidateNewbornDbRun(sql, { runId: nbRun.id, requestedWid: widA, nowMs: Date.now() });
    assert.deepEqual([cons.consolidatedRun.status, cons.consolidatedRun.stop_reason], ['partial', 'worker_wall_clock_budget']);
    const [runAfter] = await sql`SELECT status, telemetry->>'stop_reason' AS stop_reason FROM public.newborn_runs WHERE id = ${nbRun.id};`;
    assert.deepEqual([runAfter.status, runAfter.stop_reason], ['partial', 'worker_wall_clock_budget']);

    await runInTx(sql, async (tx) => {
      await assert.rejects(
        () => runInSavepoint(tx, 'chk_nr_status_reject', (sp) => sp`
          UPDATE public.newborn_runs SET status = 'partial_timeout' WHERE id = ${nbRun.id};
        `),
        (err) => err?.code === '23514',
        'chk_nr_status must reject partial_timeout directly on newborn_runs.status'
      );
    });

    // 2. pg_advisory_xact_lock concurrent race + 409 FOLDER_NAME_EXISTS across all 4 write endpoints + WS1 === WSN isolation
    const [race1, race2] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/folders', headers: wsHdr(widA), payload: JSON.stringify({ name: 'PG16 Race Campaign' }) }),
      app.inject({ method: 'POST', url: '/api/folders', headers: wsHdr(widA), payload: JSON.stringify({ name: '  pg16 race campaign  ' }) })
    ]);
    const raceStatuses = [race1.statusCode, race2.statusCode].sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [200, 409], `Concurrent duplicate create must yield strictly [200, 409], got [${race1.statusCode}, ${race2.statusCode}]`);
    const winnerRes = race1.statusCode === 200 ? race1 : race2;
    const loserRes = race1.statusCode === 409 ? race1 : race2;
    const raceFolderId = Number(winnerRes.json().folder?.id);
    const raceFolderName = winnerRes.json().folder?.name;
    assert.ok(raceFolderId > 0);
    assert.ok(raceFolderName === 'PG16 Race Campaign' || raceFolderName === 'pg16 race campaign');
    assert.deepEqual(
      [loserRes.json().code, loserRes.json().existing_folder?.id, loserRes.json().existing_folder?.name],
      ['FOLDER_NAME_EXISTS', raceFolderId, raceFolderName]
    );

    const otherCreate = await app.inject({
      method: 'POST', url: '/api/folders', headers: wsHdr(widA),
      payload: JSON.stringify({ name: 'PG16 Rename Source' })
    });
    assert.equal(otherCreate.statusCode, 200);
    const otherFolderId = Number(otherCreate.json().folder?.id);

    const rename409 = await app.inject({
      method: 'PATCH', url: `/api/folders/${otherFolderId}`, headers: wsHdr(widA),
      payload: JSON.stringify({ name: 'PG16 RACE CAMPAIGN' })
    });
    assert.equal(rename409.statusCode, 409);
    assert.deepEqual(
      [rename409.json().code, rename409.json().existing_folder?.id, rename409.json().existing_folder?.name],
      ['FOLDER_NAME_EXISTS', raceFolderId, raceFolderName]
    );

    const intake409 = await app.inject({
      method: 'POST', url: '/api/keywords/intake', headers: wsHdr(widA),
      payload: JSON.stringify({
        keywords: ['pg16 race kw'],
        create_folder: { name: 'pg16 race campaign' },
        strict_create: true,
        run_serp: false,
        run_newborn: false,
        run_expansion: false
      })
    });
    assert.equal(intake409.statusCode, 409);
    assert.deepEqual(
      [intake409.json().code, intake409.json().existing_folder?.id, intake409.json().existing_folder?.name],
      ['FOLDER_NAME_EXISTS', raceFolderId, raceFolderName]
    );

    await ingestPinsBatch(sql, [{
      pin_id: pinSeed, title: 'PG16 Rem Pin', clean_domain: 'remtest.example', domain: 'remtest.example',
      save_count: 500, repin_count: 100, is_hydrated: true
    }], { pillar: 'newborn' });
    await sql`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, stage, seed_query)
      VALUES (${widA}, ${pinSeed}, 'discovered', 'pg16 race kw')
      ON CONFLICT (workspace_id, pin_id) DO NOTHING;
    `;
    const promote409 = await app.inject({
      method: 'POST', url: '/api/newborn/promote', headers: wsHdr(widA),
      payload: JSON.stringify({ pin_ids: [pinSeed], new_folder_name: 'pg16 race campaign', strict_create: true })
    });
    assert.equal(promote409.statusCode, 409);
    assert.deepEqual(
      [promote409.json().code, promote409.json().existing_folder?.id, promote409.json().existing_folder?.name],
      ['FOLDER_NAME_EXISTS', raceFolderId, raceFolderName]
    );

    // Symmetric WS1 === WSN: identical campaign name MUST succeed inside sibling workspace wsB
    const wsBSameName = await app.inject({
      method: 'POST', url: '/api/folders', headers: wsHdr(widB),
      payload: JSON.stringify({ name: 'PG16 Race Campaign' })
    });
    assert.equal(wsBSameName.statusCode, 200);
    assert.notEqual(Number(wsBSameName.json().folder?.id), raceFolderId);

    // 3. Real PG16 GET /api/newborn/clusters/:id/keywords (source_counts, escaped LIKE, fields=keywords_only, US pit fallback, negative sentinel strip & sort_score recompute)
    const [cRow] = await sql`
      INSERT INTO public.newborn_keyword_clusters (workspace_id, seed_keyword, country, keyword_count, enriched_count, idea_page, metadata)
      VALUES (${widA}, 'pg16 rem linen', 'GB', 4, 2, ${jsonbParam(sql, { found: true })}, ${jsonbParam(sql, {})})
      RETURNING id;
    `;
    const cid = Number(cRow.id);
    await setInterestTaxonomyCacheEntry(sql, 'pg16-rem-us-fallback', {
      mapped: true, interest_id: '997701', name: 'PG16 Rem US Fallback', search_volume: 120000, seo_breadcrumbs: ['Home', 'Linen']
    }, { country: 'US' });
    await upsertClusterKeywords(sql, {
      clusterId: cid, workspaceId: widA,
      keywords: [
        { keyword: 'pg16 rem us fallback', sources: ['trends', 'typeahead'], interest_id: '997701', has_taxonomy: true, volume: 120000, volume_enriched: true, predicted_90d_growth: 85, predicted_peak_date: '2027-02-15', has_prediction: true, cluster_score: 95 },
        { keyword: 'pg16 100% linen', sources: ['related_interest'], interest_id: '997702', has_taxonomy: true, volume: 45000, volume_enriched: true, cluster_score: 70 },
        { keyword: 'pg16 100% linen_wire', sources: ['search_bubble'], volume_enriched: false, cluster_score: 60 },
        { keyword: 'pg16 ghost zero', sources: ['typeahead'], interest_id: '0', volume_enriched: false, cluster_score: 40 }
      ]
    });

    await persistTermKnowledgeWriteThrough(sql, [{
      keyword: 'pg16 rem us fallback',
      predicted_90d_growth: 85,
      predicted_peak_date: '2027-02-15',
      has_prediction: true,
      metrics_checked: true
    }], { country: 'GB', workspaceId: widA, clusterId: cid });

    const rKws = await app.inject({
      method: 'GET',
      url: `/api/newborn/clusters/${cid}/keywords?page=1&limit=10&sort=predicted_90d&sort_dir=desc`,
      headers: wsHdr(widA)
    });
    assert.equal(rKws.statusCode, 200, rKws.body);
    const bKws = rKws.json();
    assert.deepEqual(bKws.source_counts, { trends: 1, typeahead: 2, idea_page: 1, search_bubbles: 1, verified_taxonomy: 2 });
    const fbRow = bKws.keywords.find((k) => k.keyword === 'pg16 rem us fallback');
    assert.deepEqual([fbRow?.volume, fbRow?.interest_id, fbRow?.predicted_90d_growth], [120000, '997701', 85]);

    const rEsc = await app.inject({
      method: 'GET',
      url: `/api/newborn/clusters/${cid}/keywords?include_terms=100%25&exclude_terms=linen_wire&fields=keywords_only&limit=500`,
      headers: wsHdr(widA)
    });
    assert.equal(rEsc.statusCode, 200, rEsc.body);
    assert.deepEqual([rEsc.json().fields, rEsc.json().keywords], ['keywords_only', ['pg16 100% linen']]);

    const [scoreBefore] = await sql`
      SELECT sort_score, predicted_90d_growth FROM public.newborn_cluster_keywords
      WHERE cluster_id = ${cid} AND normalized_keyword = 'pg16 rem us fallback';
    `;
    await persistTermKnowledgeWriteThrough(sql, [{
      keyword: 'pg16 rem us fallback',
      metrics_checked: true,
      has_prediction: false
    }], { country: 'GB', workspaceId: widA, clusterId: cid });
    const [tcNeg] = await sql`
      SELECT payload FROM public.trends_cache
      WHERE cache_kind = 'predicted_peaks_90d' AND country = 'GB' AND filter_key = 'pg16 rem us fallback';
    `;
    assert.deepEqual(
      [tcNeg?.payload?.metrics_checked, tcNeg?.payload?.has_prediction, 'predicted_90d_growth' in (tcNeg?.payload || {}), 'predicted_peak_date' in (tcNeg?.payload || {})],
      [true, false, false, false],
      'Negative sentinel write-through must strip stale peak keys from trends_cache.payload'
    );
    const [scoreAfter] = await sql`
      SELECT sort_score, predicted_90d_growth, predicted_peak_date FROM public.newborn_cluster_keywords
      WHERE cluster_id = ${cid} AND normalized_keyword = 'pg16 rem us fallback';
    `;
    assert.equal(scoreAfter.predicted_90d_growth, null);
    assert.equal(scoreAfter.predicted_peak_date, null);
    assert.ok(Number(scoreAfter.sort_score) < Number(scoreBefore.sort_score), 'Clearing peak must recompute nck.sort_score lower');

    // 4. P1-6 Workspace-scoped newborn_cluster_keywords mixed-basket check + KW-7 true server total_monitored_pins across pages
    const prepMixed = await prepareModularKeywordIntake(sql, {
      workspaceId: widA,
      folder_id: raceFolderId,
      source_cluster_id: cid,
      keywords: ['pg16 rem us fallback', 'brand new external pivot'],
      run_expansion: true,
      run_serp: false,
      run_newborn: false,
      env: { GITHUB_TOKEN: 'ghp_pg16_rem', GITHUB_REPOSITORY: 'owner/repo' }
    });
    assert.deepEqual(prepMixed.skipExpansionKeywords, ['pg16 rem us fallback']);
    assert.deepEqual(prepMixed.expandKeywords, ['brand new external pivot']);

    await ingestPinsBatch(sql, kpiPins.map((pid, idx) => ({
      pin_id: pid, title: `KPI Pin ${idx}`, clean_domain: 'kpitest.example', domain: 'kpitest.example',
      save_count: 100 + idx, repin_count: 20, is_hydrated: true
    })), { pillar: 'keyword' });
    for (let i = 0; i < 12; i++) {
      const [tk] = await sql`
        INSERT INTO public.tracked_keywords (keyword, canonical_keyword, category)
        VALUES (${`pg16 kpi kw ${String(i + 1).padStart(2, '0')}`}, ${`pg16-kpi-kw-${String(i + 1).padStart(2, '0')}`}, 'General')
        ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW()
        RETURNING id;
      `;
      kpiKwIds.push(Number(tk.id));
      await sql`
        INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active)
        VALUES (${widA}, ${tk.id}, TRUE)
        ON CONFLICT (workspace_id, keyword_id) DO NOTHING;
      `;
      await sql`
        INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active)
        VALUES (${raceFolderId}, ${widA}, ${tk.id}, TRUE)
        ON CONFLICT (folder_id, keyword_id) DO NOTHING;
      `;
      const isDisp = i >= 9; // 9 active + 3 displaced = 12 total monitored pins across 12 keywords
      await sql`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced)
        VALUES (${widA}, ${tk.id}, ${kpiPins[i]}, ${isDisp ? null : 1}, 1, ${isDisp})
        ON CONFLICT (workspace_id, keyword_id, pin_id) DO NOTHING;
      `;
    }

    const rKpiP1 = await app.inject({ method: 'GET', url: '/api/keywords?limit=5&offset=0&fields=slim', headers: wsHdr(widA) });
    const rKpiP2 = await app.inject({ method: 'GET', url: '/api/keywords?limit=5&offset=5&fields=slim', headers: wsHdr(widA) });
    assert.equal(rKpiP1.statusCode, 200);
    assert.equal(rKpiP2.statusCode, 200);
    for (const body of [rKpiP1.json(), rKpiP2.json()]) {
      assert.deepEqual(
        [body.keywords.length, body.total, body.total_monitored_pins, body.total_active_pins, body.total_displaced_pins],
        [5, 12, 12, 9, 3],
        'KW-7: paginated GET /api/keywords must emit true workspace KPI totals across all pages'
      );
    }
  } finally {
    await app.close();
    await sql`DELETE FROM public.trends_cache WHERE cache_kind = 'predicted_peaks_90d' AND country = 'GB' AND filter_key = 'pg16 rem us fallback';`;
    await sql`DELETE FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug = 'pg16-rem-us-fallback';`;
    await sql`DELETE FROM public.workspaces WHERE id IN (${widA}, ${widB});`;
    if (kpiKwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${kpiKwIds}::int[]);`;
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${[pinSeed, ...kpiPins]}::text[]);`;
  }
}
