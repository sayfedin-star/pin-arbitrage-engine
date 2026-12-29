/**
 * tests/pr29-taxonomy-parity-and-wnp-meta-hygiene.test.mjs
 *
 * Regression unit tests for PR #29 (`<= 490 NL`, `0 node:fs`):
 *  1. Campaign Header vs Room Taxonomy Count Parity SQL (`folders-read-counters-sql.mjs`):
 *     - Excludes `tracked`-only pins via `has_taxonomy_base_surface`,
 *     - Unions annotations (`ord <= 9`, `name`/`label`/`term`, `CHAR_LENGTH >= 2`),
 *       tracked keywords (`keyword_folder_items JOIN tracked_keywords`), and 2-branch SARGable
 *       non-dismissed `keyword_expansions` (`folder_id` + `seed_keyword_id`).
 *  2. Expansion dismissal/routing invalidation (`routeKeywordExpansions` -> `folders` + `taxonomy`).
 *  3. Newborn metadata key hygiene (`harvester-db.mjs`, `harvester-db-upsert-sql.mjs`,
 *     `surface-normalizers-helpers.mjs`, `queries-candidates-helpers.mjs`, `provenance-sql-helpers.mjs`):
 *     - Never writes `root_pin_id` or any of the 25 `FORBIDDEN_UMP_METADATA_KEYS` to `workspace_newborn_pins`,
 *     - Preserves canonical `root_pin_id` on UMP `masterBatch`,
 *     - Strips all 25 forbidden keys on pin wire serialization without stripping Launchpad trend fields.
 *  4. Idempotent post-migration data hygiene (`scripts/lib/migrate-data-hygiene.mjs` & `scripts/migrate.mjs`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { FORBIDDEN_UMP_METADATA_KEYS } from '../src/domain/pin-intelligence-meta.mjs';
import { setFolderSummaryDirtyHook } from '../src/lib/cache-invalidation.mjs';
import { buildFolderPinsAndEntityCtesSql } from '../src/modules/keywords/folders-read-counters-sql.mjs';
import { routeKeywordExpansions } from '../src/modules/keywords/expansion-engine.mjs';
import { upsertStagedCandidatesBatch } from '../src/modules/newborn/harvester-db.mjs';
import { sanitizeNewbornWireMetadata } from '../src/modules/newborn/surface-normalizers-helpers.mjs';
import { enrichCandidateRow } from '../src/modules/newborn/queries-candidates-helpers.mjs';
import { formatNewbornWireItem } from '../src/modules/newborn/provenance-sql-helpers.mjs';
import { runPostMigrationDataHygiene } from '../scripts/lib/migrate-data-hygiene.mjs';
import { evaluateZeroSelfRefPins } from '../scripts/lib/verify-live-v6-parity.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

function renderSqlFragment(frag) {
  if (!frag) return '';
  if (typeof frag === 'string') return frag;
  if (typeof frag.raw === 'string') return frag.raw;
  if (Array.isArray(frag.strings)) {
    let out = '';
    for (let i = 0; i < frag.strings.length; i++) {
      out += frag.strings[i];
      if (i < (frag.values || []).length) {
        const val = frag.values[i];
        out += (val && typeof val === 'object' && (Array.isArray(val.strings) || typeof val.raw === 'string'))
          ? renderSqlFragment(val)
          : `$${i + 1}`;
      }
    }
    return out;
  }
  return String(frag);
}

function createFragmentCaptureSql() {
  const tag = (strings, ...values) => ({ strings: Array.from(strings), values });
  tag.unsafe = (raw) => ({ raw: String(raw) });
  return tag;
}

describe('PR #29 — Campaign Taxonomy Parity, Newborn Metadata Hygiene & Post-Migration Cleanup', () => {
  it('builds 3-source union taxonomy_term_counts SQL matching campaign taxonomy room parity (annotations len>=2 + keywords + 2-branch expansions, excluding tracked-only)', () => {
    const sqlTag = createFragmentCaptureSql();
    const frag = buildFolderPinsAndEntityCtesSql(sqlTag, { wid: 7, isSingle: true, fid: 42 });
    const rendered = renderSqlFragment(frag);

    assert.match(
      rendered,
      /BOOL_OR\(fps\.surface_name IN \('active_serp', 'displaced_vault', 'newborn'\)\) AS has_taxonomy_base_surface/i,
      'Must isolate pure taxonomy base surfaces (excluding tracked-only manual search pins)'
    );
    assert.match(
      rendered,
      /\(dfp\.has_taxonomy_base_surface OR \(dfp\.has_related AND sf\.include_related\)\) AS in_taxonomy_scope/i,
      'in_taxonomy_scope must honor pure taxonomy surfaces + include_related without tracked-only pins'
    );
    assert.match(rendered, /va\.elem->'name'/i, 'Annotations must extract object.name');
    assert.match(rendered, /va\.elem->'label'/i, 'Annotations must extract object.label');
    assert.match(rendered, /va\.elem->'term'/i, 'Annotations must extract object.term');
    assert.match(rendered, /CHAR_LENGTH\(ann_slugs\.slug\) >= 2/i, 'Annotations branch must enforce >= 2 char slug parity');
    assert.match(rendered, /FROM keyword_folder_items kfi[\s\S]*JOIN tracked_keywords tk ON tk\.id = kfi\.keyword_id/i, 'Must include campaign tracked_keywords');
    assert.match(rendered, /FROM keyword_expansions ke[\s\S]*JOIN scoped_folders sf ON sf\.id = ke\.folder_id[\s\S]*ke\.routing_status <> 'dismissed'/i, 'Must include SARGable direct folder_id expansions branch');
    assert.match(rendered, /JOIN keyword_expansions ke[\s\S]*ke\.seed_keyword_id = kfi\.keyword_id[\s\S]*ke\.routing_status <> 'dismissed'/i, 'Must include SARGable seed_keyword_id expansions branch');
    assert.doesNotMatch(rendered, /OR\s+ke\.seed_keyword_id\s+IN\s*\(/i, 'Must NOT use non-SARGable OR ... IN subquery for keyword_expansions');
  });

  it('invalidates folders & taxonomy caches (marking folder_summary_stats dirty) when routeKeywordExpansions dismisses or routes expansions', async () => {
    const dirtyCalls = [];
    setFolderSummaryDirtyHook((evt) => {
      dirtyCalls.push(evt);
    });
    try {
      const expSql = createMockSql((q) => {
        if (/SELECT id, expanded_term, folder_id, country\s+FROM keyword_expansions/i.test(q)) {
          return [{ id: 101, expanded_term: 'high protein bowl', folder_id: 19, country: 'US' }];
        }
        if (/UPDATE keyword_expansions/i.test(q)) {
          return [{ id: 101 }];
        }
        return [];
      });

      const res = await routeKeywordExpansions(expSql, {
        workspaceId: 3,
        expansionIds: [101],
        routingStatus: 'dismissed'
      });
      assert.equal(res.updated_count, 1);
      assert.ok(dirtyCalls.length >= 1, 'Dismissing an expansion must fire folderSummaryDirtyHook');
      assert.equal(dirtyCalls[0].workspaceId, 3);
      assert.deepEqual(dirtyCalls[0].folderIds, [19]);
    } finally {
      setFolderSummaryDirtyHook(null);
    }
  });

  it('never writes root_pin_id or any of the 25 FORBIDDEN_UMP_METADATA_KEYS into workspace_newborn_pins.metadata while preserving canonical UMP root_pin_id and SQL-stripping on INSERT & ON CONFLICT', async () => {
    let capturedWnpJson = null;
    let capturedUmpJson = null;
    let capturedWnpSql = '';

    const extractJsonBatch = (vals) => {
      for (const v of (Array.isArray(vals) ? vals : [])) {
        if (Array.isArray(v) && v[0]?.pin_id) return v;
        if (typeof v === 'string' && v.startsWith('[')) {
          try {
            const parsed = JSON.parse(v);
            if (Array.isArray(parsed) && parsed[0]?.pin_id) return parsed;
          } catch (_) {}
        }
      }
      return null;
    };

    const sql = createMockSql((q, values) => {
      if (/INSERT INTO universal_master_pins/i.test(q)) {
        const parsed = extractJsonBatch(values);
        if (parsed) capturedUmpJson = parsed;
        return [{ pin_id: '88800000000001', is_insert: true }];
      }
      if (/INSERT INTO workspace_newborn_pins/i.test(q)) {
        capturedWnpSql = q;
        const parsed = extractJsonBatch(values);
        if (parsed) capturedWnpJson = parsed;
        return [];
      }
      return [];
    });

    const out = await upsertStagedCandidatesBatch(sql, [{
      pin_id: '88800000000001',
      title: 'Protein Prep Bowl',
      save_count: 140,
      repin_count: 42,
      root_pin_id: '77700000000009',
      canonical_pin_id: '77700000000009',
      is_repin: true,
      is_hydrated: true,
      root_age_verified: true,
      seed_query: 'protein bowl',
      golden_score: 88.5,
      is_golden_pin: true,
      metadata: {
        root_pin_id: '77700000000009',
        board_url: 'https://www.pinterest.com/u/b/',
        save_count: 140,
        has_explicit_repin_flag: true
      }
    }], { workspaceId: 1, folderId: 5 });

    assert.equal(out.upserted, 1);
    assert.ok(Array.isArray(capturedWnpJson) && capturedWnpJson.length === 1);
    const wnpMeta = capturedWnpJson[0].metadata;
    assert.ok(wnpMeta && typeof wnpMeta === 'object');
    for (const forbidden of FORBIDDEN_UMP_METADATA_KEYS) {
      assert.equal(Object.prototype.hasOwnProperty.call(wnpMeta, forbidden), false, `wnp.metadata must never contain forbidden key '${forbidden}'`);
    }
    assert.equal(wnpMeta.root_age_verified, true);
    assert.equal(wnpMeta.qualified, true);

    assert.ok(Array.isArray(capturedUmpJson) && capturedUmpJson.length === 1);
    assert.equal(capturedUmpJson[0].root_pin_id, '77700000000009', 'Canonical UMP root_pin_id column must remain preserved');

    // SQL-level defense in depth: both INSERT projection and ON CONFLICT merge must subtract forbidden metadata keys
    const stripMatches = capturedWnpSql.match(/ARRAY\[[^\]]*'root_pin_id'[^\]]*\]::text\[\]/g) || [];
    assert.ok(stripMatches.length >= 3, `Expected forbidden-key SQL strip on INSERT + existing + EXCLUDED ON CONFLICT (found ${stripMatches.length})`);
    assert.match(capturedWnpSql, /last_run_id = COALESCE\(EXCLUDED\.last_run_id, workspace_newborn_pins\.last_run_id\)/i, 'ON CONFLICT must preserve existing last_run_id when EXCLUDED.last_run_id is null');
  });

  it('strips all 25 FORBIDDEN_UMP_METADATA_KEYS on newborn pin wire helpers without stripping Launchpad trend items', () => {
    const poisonedMeta = {};
    for (const key of FORBIDDEN_UMP_METADATA_KEYS) {
      poisonedMeta[key] = key === 'root_pin_id' ? '77700000000009' : 123;
    }
    poisonedMeta.root_age_verified = true;
    poisonedMeta.pivot_query = 'high protein meals';

    // Default sanitizeNewbornWireMetadata (used by Launchpad trend items) preserves top-level trend fields
    const launchpadTrend = sanitizeNewbornWireMetadata({
      term: 'high protein',
      is_new: true,
      save_count: 500,
      idea_url: '//www.pinterest.com/ideas/high-protein/12345/'
    });
    assert.equal(launchpadTrend.is_new, true);
    assert.equal(launchpadTrend.save_count, 500);
    assert.equal(launchpadTrend.idea_url, 'https://www.pinterest.com/ideas/high-protein/12345/');

    // Pin wire formatters strip all 25 forbidden keys from row.metadata so live verifier passes 100%
    const enriched = enrichCandidateRow({
      pin_id: '99900000000001',
      workspace_id: 1,
      root_pin_id: '77700000000009',
      title: 'Clean Pin',
      metadata: poisonedMeta
    });
    const formatted = formatNewbornWireItem({
      pin_id: '99900000000002',
      workspace_id: 1,
      root_pin_id: '77700000000009',
      title: 'Inbox Pin',
      metadata: poisonedMeta
    });

    for (const row of [enriched, formatted]) {
      for (const forbidden of FORBIDDEN_UMP_METADATA_KEYS) {
        assert.equal(Object.prototype.hasOwnProperty.call(row.metadata, forbidden), false, `Wire pin metadata must strip '${forbidden}'`);
      }
      assert.equal(row.metadata.root_age_verified, true);
      assert.equal(row.metadata.pivot_query, 'high protein meals');
      assert.equal(row.root_pin_id, '77700000000009', 'Top-level canonical root_pin_id must remain intact');
    }

    const parityEval = evaluateZeroSelfRefPins({ candidates: [enriched, formatted] });
    assert.equal(parityEval.pass, true, `Expected zero self-ref & zero forbidden meta keys, got: ${parityEval.detail}`);
  });

  it('runs idempotent post-migration data hygiene cleanly on live V6 tables, drops only the 7 dead/obsolete mod20 indexes when present & no-ops on repeat/empty probes', async () => {
    // 1. Mock/empty probe returning [] -> 0 UPDATE/DDL queries
    const emptySql = createMockSql(() => []);
    const emptyOut = await runPostMigrationDataHygiene(emptySql);
    assert.deepEqual(emptyOut, { strippedWnpRows: 0, dirtiedFolders: 0, droppedDeadIndexes: [], createdIndexes: [] });
    assert.equal(emptySql.calls.length, 1, 'Should issue only the single to_regclass probe on missing tables');

    // 2. Live V6 tables + 7 dead/obsolete mod20 indexes present -> strips wnp keys, bumps synced folder_summary_stats & drops only dead/obsolete mod20 indexes
    const liveSql = createMockSql((q) => {
      if (/to_regclass/i.test(q)) {
        return [{
          has_wnp: true,
          has_fss: true,
          has_idx_cgn_seed_mod20: true,
          has_idx_cgn_candidate_mod20: true,
          has_idx_cpgs_queued_mod20: true,
          has_idx_ksp_hashtext_mod20: true,
          has_idx_ctp_active_mod20: true,
          has_idx_wnp_active_mod20: true,
          has_idx_ww_pin_active_mod20: true
        }];
      }
      if (/UPDATE public\.workspace_newborn_pins/i.test(q)) return [{ pin_id: '111' }, { pin_id: '222' }];
      if (/UPDATE public\.folder_summary_stats/i.test(q)) return [{ folder_id: 1 }];
      return [];
    });
    const liveOut = await runPostMigrationDataHygiene(liveSql);
    assert.deepEqual(liveOut, {
      strippedWnpRows: 2,
      dirtiedFolders: 1,
      droppedDeadIndexes: [
        'public.idx_cgn_seed_mod20',
        'public.idx_cgn_candidate_mod20',
        'public.idx_cpgs_queued_mod20',
        'public.idx_ksp_hashtext_mod20',
        'public.idx_ctp_active_mod20',
        'public.idx_wnp_active_mod20',
        'public.idx_ww_pin_active_mod20'
      ],
      createdIndexes: []
    });
    const wnpUpdate = liveSql.calls.find((c) => /UPDATE public\.workspace_newborn_pins/i.test(c.sql));
    const fssUpdate = liveSql.calls.find((c) => /UPDATE public\.folder_summary_stats/i.test(c.sql));
    const dropCalls = liveSql.calls.filter((c) => /DROP INDEX CONCURRENTLY IF EXISTS/i.test(c.sql));
    assert.ok(wnpUpdate && wnpUpdate.values.some((p) => Array.isArray(p) && p.includes('root_pin_id') && p.length === FORBIDDEN_UMP_METADATA_KEYS.length));
    assert.match(fssUpdate.sql, /WHERE\s+synced_version\s*>=\s*dirty_version/i, 'Must only bump currently synced rows so repeat runs are 0-row no-ops');
    assert.equal(dropCalls.length, 7);
    assert.ok(dropCalls.every((c) => c.inTx === false), 'Top-level dead mod20 index drops must run non-blockingly via CONCURRENTLY outside any transaction');
    assert.equal(liveSql.calls.some((c) => /idx_cbp_hashtext_mod20|idx_wctp_active_mod20/i.test(c.sql)), false, 'Live idx_cbp_hashtext_mod20 & idx_wctp_active_mod20 must NEVER be probed or dropped');

    // 3. Repeat run with dead indexes absent -> 0 DROP INDEX statements
    const repeatSql = createMockSql((q) => {
      if (/to_regclass/i.test(q)) {
        return [{
          has_wnp: true,
          has_fss: true,
          has_idx_cgn_seed_mod20: false,
          has_idx_cgn_candidate_mod20: false,
          has_idx_cpgs_queued_mod20: false,
          has_idx_ksp_hashtext_mod20: false,
          has_idx_ctp_active_mod20: false,
          has_idx_wnp_active_mod20: false,
          has_idx_ww_pin_active_mod20: false
        }];
      }
      return [];
    });
    const repeatOut = await runPostMigrationDataHygiene(repeatSql);
    assert.deepEqual(repeatOut, { strippedWnpRows: 0, dirtiedFolders: 0, droppedDeadIndexes: [], createdIndexes: [] });
    assert.equal(repeatSql.calls.some((c) => /DROP INDEX/i.test(c.sql)), false);
  });
});
