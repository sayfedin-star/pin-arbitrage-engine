/**
 * tests/203-pr44-ghost-metadata-mig009-and-campaign-settings.test.mjs
 *
 * PR #44 Pillar 3 Behavioral & SQL-Contract Suite (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. Migration `009_purge_ghost_metadata_and_dead_gains.sql` hygiene, 9-migration registry parity,
 *     13-key ghost scrub preserving live Taxonomy Studio metadata, dead gains drop preserving `gains_7d`.
 *  2. Pure typed-column `sql-guards.mjs` (0 `kf.metadata` JSONB checks, dead helpers deleted).
 *  3. Zero ghost metadata reads/writes across Folders CRUD, Autolink, Discovery, Intake, Sync & Fleets,
 *     plus W3<->W4 `default_capsule_mode` removal & Taxonomy Studio `PATCH /api/folders/:id` preservation.
 *  4. Pure 3-Switch Campaign Settings UI (SSR + Alpine VM + AST hygiene), W3<->W4 bootstrap contract,
 *     and Taxonomy Studio inline SSOT continuity.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  getMigrationFiles,
  splitSqlStatements,
  validateMigrationContent,
  applyMigration
} from '../scripts/migrate.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../scripts/lib/migrate-cleanup.mjs';
import { verifyMigrationsDirectoryParity } from '../scripts/check-module-dag.mjs';
import * as sqlGuards from '../src/lib/sql-guards.mjs';
import {
  sanitizeFolderMetadataPatch,
  stripGhostFolderMetadataKeys
} from '../src/modules/keywords/folders-crud-helpers.mjs';
import { createFolder, updateFolder } from '../src/modules/keywords/folders-crud.mjs';
import { formatFolderRow } from '../src/modules/keywords/folders-read-format.mjs';
import { linkEligibleCampaignCreatorsToFoldersSql } from '../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import {
  listFolderCreatorsWithDiscovery,
  autoDiscoverFolderCreatorsForKeyword
} from '../src/modules/keywords/folders-creators-discovery.mjs';
import { prepareModularKeywordIntake } from '../src/modules/keywords/intake-prepare.mjs';
import { isFolderPausedForCreators } from '../src/routes/creators-route-helpers.mjs';
import { verifyKeywordWorkflowDispatchOwnership } from '../src/routes/keywords-dispatch-helpers.mjs';
import { folderPauseErrorRes } from '../src/routes/keywords-sync-helpers.mjs';
import { runCreatorFleetDispatch } from '../scripts/creator-fleet.mjs';
import { resolveOrRegisterTargetCreator } from '../scripts/lib/creator-fleet-helpers.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { getCampaignFoldersPageHtml, getCampaignSettingsPageHtml } from '../src/ui/folders/index.mjs';
import { inspectBundleAstHygiene } from './helpers/phase4c-bundle-hygiene-audit.mjs';
import {
  assertAlpineTemplateBindings,
  instantiateStudioWithShell
} from './helpers/ui-shell-alpine-audit.mjs';
import {
  createMockSql,
  loadMigrationBytes,
  makeTestApp,
  makeWsHeaders,
  okJson,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const GHOST_KEYS = Object.freeze([
  'status', 'auto_discover_creators', 'pause_competitors', 'pause_crawlers',
  'is_crawler_paused', 'crawler_paused', 'block_fleet', 'block_gha_fleet',
  'pause_newborn', 'serp_top_n_inherited', 'enable_serp_harvest',
  'max_serp_pins', 'max_catalog_inspect'
]);

const LIVE_TAXONOMY_META = Object.freeze({
  taxonomy_refresh_days: 14,
  taxonomy_scope_include_related: false,
  taxonomy_last_synced_at: '2026-12-20T05:00:00.000Z',
  taxonomy_sync_summary: { total: 42 },
  dismissed_creators: ['spam_account']
});

const GH_ENV = Object.freeze({ GITHUB_TOKEN: 'ghp_pr44_test', GITHUB_REPOSITORY: 'owner/repo' });

describe('203.1 Migration 009_purge_ghost_metadata_and_dead_gains.sql Hygiene & Replay', () => {
  it('enforces LF-only, 0 BOM, 9 contiguous migrations, 13-key scrub, dead gains drop & idempotent tx replay', async () => {
    const raw = await loadMigrationBytes('009_purge_ghost_metadata_and_dead_gains.sql');
    assert.equal(raw.filter((b) => b === 13).length, 0, '009 must be strictly LF-only (0 CR)');
    assert.equal(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, false, '009 must have 0 UTF-8 BOM');

    const text = raw.toString('utf8');
    const files = getMigrationFiles();
    assert.equal(files.length, 10);
    assert.equal(CANONICAL_V6_MIGRATIONS.length, 10);
    assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '009'), { version: '009', name: 'purge_ghost_metadata_and_dead_gains' });

    const mig009 = files.find((f) => f.version === '009');
    assert.ok(mig009 && mig009.filename === '009_purge_ghost_metadata_and_dead_gains.sql');
    const val = validateMigrationContent(mig009, text);
    assert.deepEqual([val.valid, val.hasConcurrently], [true, false]);

    const stmts = splitSqlStatements(text.replace(/^\s*--.*$/gm, ''));
    assert.equal(stmts.length, 4, '009 must execute strictly 4 idempotent statements');
    assert.match(stmts[0], /UPDATE public\.keyword_folders/i);
    assert.match(stmts[0], /SET metadata = metadata - ARRAY\[/i);
    assert.match(stmts[0], /WHERE jsonb_typeof\(metadata\) = 'object'[\s\S]*metadata \?\| ARRAY\[/i);
    for (const key of GHOST_KEYS) {
      assert.equal(stmts[0].includes(`'${key}'`), true, `009 scrub must include ghost key '${key}'`);
    }
    for (const liveKey of Object.keys(LIVE_TAXONOMY_META)) {
      assert.equal(stmts[0].includes(`'${liveKey}'`), false, `009 must preserve live metadata key '${liveKey}'`);
    }

    assert.match(stmts[1], /ALTER TABLE public\.universal_master_pins/i);
    for (const col of ['gains_5d', 'gains_10d', 'gains_15d']) {
      assert.match(stmts[1], new RegExp(`DROP COLUMN IF EXISTS ${col}`, 'i'));
    }
    assert.match(stmts[2], /ALTER TABLE public\.competitor_profiles[\s\S]*ALTER COLUMN delta_reach_3d DROP DEFAULT[\s\S]*ALTER COLUMN delta_views_3d DROP DEFAULT/i);
    assert.match(stmts[3], /UPDATE public\.competitor_profiles[\s\S]*delta_reach_3d[\s\S]*NOT EXISTS[\s\S]*competitor_history_snapshots/i);
    const sqlBody = stmts.join('\n');
    assert.equal(/DROP COLUMN IF EXISTS gains_7d/i.test(stmts[1]), false, '009 must strictly preserve gains_7d');
    assert.equal(/universal_master_pins[\s\S]*metadata/i.test(sqlBody), false, '009 must never touch universal_master_pins.metadata');
    assert.equal(/\b(?:BEGIN|COMMIT|CONCURRENTLY)\b/i.test(sqlBody), false);

    const parity = verifyMigrationsDirectoryParity();
    assert.equal(parity.ok, true, `Migration parity failed: ${parity.violations.join('; ')}`);
    assert.equal(parity.migrations.length, 10);
    assert.equal(parity.migrations.includes('009_purge_ghost_metadata_and_dead_gains.sql'), true);

    const txStmts = [];
    const mockTxSql = Object.assign(async () => [], {
      unsafe: async () => { throw new Error('009 must run inside tx'); },
      begin: async (cb) => cb(Object.assign(async () => [], { unsafe: async (s) => { txStmts.push(s); return []; } }))
    });
    assert.equal((await applyMigration(mockTxSql, mig009)).success, true);
    assert.equal((await applyMigration(mockTxSql, mig009)).success, true);
    assert.equal(txStmts.length, 8, '--force replay executes all 4 idempotent statements twice');
  });
});

describe('203.2 Pure Typed-Column sql-guards.mjs & Deleted Legacy Helpers', () => {
  it('deletes isCampaignFolderMetadataPaused/isCreatorFolderMetadataPaused and keeps all 6 typed-column exports pure', () => {
    assert.equal('isCampaignFolderMetadataPaused' in sqlGuards, false);
    assert.equal('isCreatorFolderMetadataPaused' in sqlGuards, false);

    const campSql = sqlGuards.ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL('kf');
    assert.match(campSql, /COALESCE\(kf\.serp_crawl_enabled, TRUE\) = TRUE/);
    assert.match(campSql, /COALESCE\(kf\.newborn_crawl_enabled, TRUE\) = TRUE/);
    assert.match(campSql, /COALESCE\(kf\.velocity_tracking_enabled, TRUE\) = TRUE/);
    assert.equal(/metadata/i.test(campSql), false);

    for (const [fn, expectedCol] of [
      [sqlGuards.activeCampaignFolderFilterSql, 'serp_crawl_enabled'],
      [sqlGuards.activeCreatorFolderFilterSql, 'velocity_tracking_enabled'],
      [sqlGuards.activeSerpCampaignFilterSql, 'serp_crawl_enabled'],
      [sqlGuards.activeNewbornCampaignFilterSql, 'newborn_crawl_enabled'],
      [sqlGuards.activeVelocityCampaignFilterSql, 'velocity_tracking_enabled']
    ]) {
      const frag = String(fn(null, 'f'));
      assert.match(frag, new RegExp(`COALESCE\\(f\\.${expectedCol}, TRUE\\) = TRUE`));
      assert.equal(/metadata/i.test(frag), false, `${fn.name} must emit 0 metadata JSONB checks`);
      assert.throws(() => fn(null, 'f; DROP TABLE x'), TypeError);
    }

    assert.equal(sqlGuards.isNewbornFolderPaused({ newborn_crawl_enabled: false }), true);
    assert.equal(sqlGuards.isNewbornFolderPaused({
      newborn_crawl_enabled: true,
      metadata: { pause_newborn: true, pause_crawlers: true, status: 'paused', block_fleet: true }
    }), false);
  });
});

describe('203.3 Zero Ghost Metadata Across CRUD, Discovery, Autolink, Intake, Routes & Fleets', () => {
  it('strips all 13 ghost keys on write/format while preserving live Taxonomy Studio metadata via PATCH /api/folders/:id', async () => {
    const dirtyMeta = {
      ...LIVE_TAXONOMY_META,
      status: 'paused', auto_discover_creators: false, pause_competitors: true, pause_crawlers: true,
      is_crawler_paused: true, crawler_paused: true, block_fleet: true, block_gha_fleet: true,
      pause_newborn: true, serp_top_n_inherited: true, enable_serp_harvest: false, max_serp_pins: 10, max_catalog_inspect: 99
    };
    const stripped = stripGhostFolderMetadataKeys(dirtyMeta);
    const patched = sanitizeFolderMetadataPatch(dirtyMeta);
    const formatted = formatFolderRow({ id: 7, workspace_id: 2, name: 'Clean', metadata: dirtyMeta }, 2);
    for (const obj of [stripped, patched, formatted.metadata]) {
      for (const ghost of GHOST_KEYS) assert.equal(ghost in obj, false, `Must strip ghost key '${ghost}'`);
      assert.deepEqual(
        [obj.taxonomy_refresh_days, obj.taxonomy_scope_include_related, obj.taxonomy_last_synced_at, obj.taxonomy_sync_summary, obj.dismissed_creators],
        [14, false, LIVE_TAXONOMY_META.taxonomy_last_synced_at, LIVE_TAXONOMY_META.taxonomy_sync_summary, LIVE_TAXONOMY_META.dismissed_creators]
      );
    }

    // createFolder writes 0 status ghost key into metadata
    const createSql = createMockSql((q) => (/INSERT INTO keyword_folders/i.test(q) ? [{ id: 44, workspace_id: 2, name: 'Pure Camp', metadata: {} }] : []));
    await createFolder(createSql, { name: 'Pure Camp', workspaceId: 2, status: 'paused', metadata: dirtyMeta });
    const insCall = createSql.calls.find((c) => /INSERT INTO keyword_folders/i.test(c.sql));
    const insertedMeta = JSON.parse(insCall.values[insCall.values.length - 1]);
    assert.equal('status' in insertedMeta, false);
    assert.equal(insertedMeta.taxonomy_refresh_days, 14);

    // PATCH /api/folders/:id strips serp_top_n_inherited & status, while persisting Taxonomy Studio overrides cleanly
    const patchPayloads = [];
    const routeSql = createMockSql((q, vals) => {
      if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q) && !/UPDATE/i.test(q)) {
        return [{ id: 12, workspace_id: 2, name: 'Camp 12', serp_top_n: 20, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, metadata: { taxonomy_refresh_days: 7 } }];
      }
      if (/UPDATE keyword_folders/i.test(q)) {
        patchPayloads.push(vals);
        return [{ id: 12, workspace_id: 2, name: 'Camp 12', serp_top_n: null, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, metadata: { taxonomy_refresh_days: 30, taxonomy_scope_include_related: false } }];
      }
      return [];
    });
    const app = makeTestApp({ sql: routeSql, env: GH_ENV });
    try {
      const patchRes = await app.inject({
        method: 'PATCH',
        url: '/api/folders/12',
        headers: makeWsHeaders(2),
        payload: JSON.stringify({
          serp_top_n: null,
          reset_serp_top_n: true,
          taxonomy_refresh_days: 30,
          taxonomy_scope_include_related: false,
          metadata: { pause_crawlers: true, status: 'paused' }
        })
      });
      assert.equal(patchRes.statusCode, 200);
      const rawBoundStrings = patchPayloads.flat().map((v) => String(v ?? '')).join('\n');
      assert.equal(rawBoundStrings.includes('serp_top_n_inherited'), false, 'PATCH must never write serp_top_n_inherited');
      assert.equal(rawBoundStrings.includes('pause_crawlers'), false, 'PATCH must strip ghost pause_crawlers');
      assert.equal(rawBoundStrings.includes('"status"'), false, 'PATCH must never write ghost status');
      assert.equal(rawBoundStrings.includes('"taxonomy_refresh_days":30'), true, 'PATCH must keep persisting taxonomy_refresh_days for Taxonomy Studio');
      assert.equal(rawBoundStrings.includes('"taxonomy_scope_include_related":false'), true, 'PATCH must keep persisting taxonomy_scope_include_related for Taxonomy Studio');

      // POST /api/folders/:id/dispatch-audit ignores ghost folder metadata & honors body inputs + typed switches
      const auditSql = createMockSql((q) => {
        if (/FROM keyword_folders/i.test(q)) {
          return [{
            id: 12, workspace_id: 2, name: 'Camp 12', serp_top_n: 30,
            serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true,
            metadata: { status: 'paused', pause_crawlers: true, block_fleet: true, enable_serp_harvest: false, max_serp_pins: 10, max_catalog_inspect: 99 }
          }];
        }
        if (/FROM keyword_folder_items/i.test(q)) return [{ total_cnt: 3, active_cnt: 3 }];
        return [];
      });
      const auditApp = makeTestApp({ sql: auditSql, env: GH_ENV });
      try {
        let dispatchedBody = null;
        await withMockedGlobalFetch(async (_u, init) => {
          dispatchedBody = JSON.parse(String(init?.body || '{}'));
          return new Response(null, { status: 204 });
        }, async () => {
          const dispRes = await auditApp.inject({
            method: 'POST', url: '/api/folders/12/dispatch-audit',
            headers: makeWsHeaders(2), payload: JSON.stringify({})
          });
          assert.equal(dispRes.statusCode, 200, 'Ghost metadata pause keys must not block dispatch-audit');
          assert.deepEqual(
            [dispatchedBody.inputs.max_serp_pins, dispatchedBody.inputs.max_catalog_inspect, dispatchedBody.inputs.enable_serp_harvest],
            ['30', '0', 'true']
          );
        });
      } finally {
        await auditApp.close();
      }
    } finally {
      await app.close();
    }

    // updateFolder directly with reset_taxonomy_refresh_days strips key cleanly
    const resetSql = createMockSql((q) => (/UPDATE keyword_folders/i.test(q) ? [{ id: 12, workspace_id: 2, name: 'Camp 12', metadata: {} }] : []));
    await updateFolder(resetSql, 12, { workspaceId: 2, reset_taxonomy_refresh_days: true, reset_taxonomy_scope_include_related: true });
    const updQ = resetSql.calls.find((c) => /UPDATE keyword_folders/i.test(c.sql))?.sql || '';
    assert.match(updQ, /taxonomy_refresh_days/);
    assert.match(updQ, /taxonomy_scope_include_related/);
  });

  it('purges auto_discover_creators, default_capsule_mode, and ghost metadata checks from autolink, discovery, intake & fleets', async () => {
    // 1. Autolink SQL uses typed auto_track_serp_creators + activeCreatorFolderFilterSql (0 ghost metadata predicates)
    const autoSql = createMockSql(() => []);
    await linkEligibleCampaignCreatorsToFoldersSql(autoSql, { workspaceId: 2, folderId: 12, dryRun: true });
    const autoQ = autoSql.calls[0].sql;
    assert.match(autoQ, /COALESCE\(kf\.auto_track_serp_creators, ws\.auto_track_serp_creators, TRUE\) = TRUE/i);
    assert.match(autoQ, /COALESCE\(kf\.serp_crawl_enabled, TRUE\) = TRUE/i);
    for (const ghost of ['auto_discover_creators', 'pause_competitors', 'block_fleet', 'block_gha_fleet', "metadata->>'status'"]) {
      assert.equal(autoQ.includes(ghost), false, `Autolink SQL must not reference '${ghost}'`);
    }

    // 2. listFolderCreatorsWithDiscovery & autoDiscoverFolderCreatorsForKeyword emit auto_track_serp_creators (0 auto_discover_creators)
    const discSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q) && /WHERE id =/i.test(q)) {
        return [{ id: 12, workspace_id: 2, name: 'Camp 12', auto_track_serp_creators: false, metadata: { auto_discover_creators: true } }];
      }
      if (/FROM keyword_folder_items kfi[\s\S]*JOIN keyword_folders f/i.test(q)) {
        return [{
          id: 12, workspace_id: 2, name: 'Camp 12', auto_track_serp_creators: true,
          serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true,
          metadata: { auto_discover_creators: false, pause_competitors: true, status: 'paused' }
        }];
      }
      if (/INSERT INTO folder_competitor_items/i.test(q)) return [{ id: 501 }];
      return [];
    });
    const discOut = await listFolderCreatorsWithDiscovery(discSql, 12, { workspaceId: 2 });
    assert.equal('auto_discover_creators' in discOut, false);
    assert.equal(discOut.auto_track_serp_creators, false);
    const autoDiscOut = await autoDiscoverFolderCreatorsForKeyword(discSql, 77, { workspaceId: 2, probeNewCreators: false });
    assert.equal(autoDiscOut.discovered, 1, 'autoDiscoverFolderCreatorsForKeyword must ignore ghost metadata flags when typed switches are enabled');

    // 3. W3<->W4 Contract: intake-prepare defaults capsuleMode='smart_compound' ignoring ws.default_capsule_mode='raw_capsule'
    const intakeSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{
          id: 12, workspace_id: 2, name: 'Camp 12', serp_top_n: 20,
          serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true,
          pin_graph_rules: {}, metadata: { pause_crawlers: true, status: 'paused' }
        }];
      }
      if (/FROM workspace_settings/i.test(q)) {
        return [{ workspace_id: 2, default_serp_top_n: 20, default_capsule_mode: 'raw_capsule', pin_graph_rules: {} }];
      }
      return [];
    });
    const prepDefault = await prepareModularKeywordIntake(intakeSql, {
      workspaceId: 2, folderId: 12, keywords: ['linen curtain'], run_newborn: false, env: GH_ENV
    });
    assert.equal(prepDefault.capsuleMode, 'smart_compound', 'intake-prepare must default to smart_compound (never reading ws.default_capsule_mode)');
    assert.deepEqual([prepDefault.serpBlockedByFolder, prepDefault.expansionBlockedByFolder], [false, false]);
    const prepExplicit = await prepareModularKeywordIntake(intakeSql, {
      workspaceId: 2, folderId: 12, keywords: ['linen curtain'], capsule_mode: 'raw_capsule', run_newborn: false, env: GH_ENV
    });
    assert.equal(prepExplicit.capsuleMode, 'raw_capsule');

    // 4. Route helpers & fleet scripts evaluate strictly typed switches
    assert.equal(isFolderPausedForCreators({ pause_competitors: true, status: 'paused' }), false);
    assert.equal(isFolderPausedForCreators({ serp_crawl_enabled: false, newborn_crawl_enabled: false, velocity_tracking_enabled: false }), true);
    assert.equal(folderPauseErrorRes({ serp_crawl_enabled: true, metadata: { pause_crawlers: true } }, false), null);
    const syncDisabledSql = createMockSql((q) => (/FROM keyword_folders/i.test(q) ? [{ id: 12, workspace_id: 2, serp_crawl_enabled: false, metadata: {} }] : []));
    const syncApp = makeTestApp({ sql: syncDisabledSql, env: GH_ENV });
    try {
      const sync409 = await syncApp.inject({ method: 'POST', url: '/api/keywords/sync', headers: makeWsHeaders(2), payload: JSON.stringify({ keyword_id: 1, folder_id: 12, execution_mode: 'fleet' }) });
      assert.deepEqual([sync409.statusCode, sync409.json().error], [409, 'CAMPAIGN_SERP_CRAWL_DISABLED']);
    } finally { await syncApp.close(); }

    const dispOwnSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 12, workspace_id: 2, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: { pause_crawlers: true, enable_serp_harvest: false } }];
      }
      if (/COUNT\(\*\)/i.test(q)) return [{ total_cnt: 1, active_cnt: 1 }];
      return [];
    });
    const ownRes = await verifyKeywordWorkflowDispatchOwnership(dispOwnSql, {
      folderIdInput: 12, targetKw: '', batchId: '', explicitSerpHarvest: null, numericWid: 2, env: GH_ENV, reply: null
    });
    assert.deepEqual(ownRes, { ok: true, resolvedSerpEnabled: true });

    // Creator fleet & keyword fleet folder dispatch pause strictly when all 3 switches are false
    const creatorPausedSql = createMockSql((q) => {
      if (/FROM keyword_folders/i.test(q)) {
        return [{ id: 12, name: 'All Off', serp_crawl_enabled: false, newborn_crawl_enabled: false, velocity_tracking_enabled: false }];
      }
      if (/FROM competitor_profiles/i.test(q)) return [{ id: 9, username: 'chef_a', profile_status: 'active' }];
      if (/FROM folder_competitor_items/i.test(q)) return [{ serp_crawl_enabled: false, newborn_crawl_enabled: false, velocity_tracking_enabled: false }];
      return [];
    });
    const cfPaused = await runCreatorFleetDispatch({
      sql: creatorPausedSql, env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '2', FOLDER_ID: '12' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.deepEqual([cfPaused.paused, cfPaused.taskCount], [true, 0]);
    const regPaused = await resolveOrRegisterTargetCreator(creatorPausedSql, 'chef_a', { workspaceId: 2 });
    assert.equal(regPaused.paused, true);

    const kwPausedSql = createMockSql((q) => {
      if (/FROM keyword_folders kf/i.test(q)) {
        return [{ id: 12, name: 'All Off', workspace_id: 2, serp_top_n: 20, serp_crawl_enabled: false, newborn_crawl_enabled: false, velocity_tracking_enabled: false, workspace_default_serp_top_n: 20 }];
      }
      return [];
    });
    const kwPaused = await runKeywordFleetDispatch({ sql: kwPausedSql, env: { FOLDER_ID: '12', WORKSPACE_ID: '2', RUN_KEYWORD_EXPANSION: 'false' } });
    assert.deepEqual([kwPaused.paused, kwPaused.taskCount], [true, 0]);
  });
});

describe('203.4 Pure 3-Switch Campaign Settings UI & Taxonomy Studio Inline SSOT Continuity', () => {
  it('renders pure 3-switch Room 5, skips extraction_targets bootstrap refetch, omits stripped PATCH fields & preserves Taxonomy Studio inline SSOT', async () => {
    const settingsHtml = getCampaignSettingsPageHtml('7');
    const taxHtml = getCampaignFoldersPageHtml('7', 'taxonomy');
    const foldersCode = getClientJsAsset('folders').code;
    const astCheck = inspectBundleAstHygiene(foldersCode, 'folders-pr44');
    assert.deepEqual([astCheck.duplicateKeys, astCheck.eatenRegexes], [[], []]);

    // Pure 3-switch + identity + 4-control pruning preserved
    for (const keptId of [
      'room5-folder-name', 'room5-folder-desc', 'room5-switch-serp', 'room5-serp-top-n',
      'room5-switch-newborn', 'room5-newborn-cadence', 'room5-switch-velocity',
      'room5-prune-scope', 'room5-prune-min-days-tracked', 'room5-prune-max-daily-velocity', 'room5-prune-min-age'
    ]) {
      assert.equal(settingsHtml.includes(`id="${keptId}"`), true, `Room 5 must keep #${keptId}`);
    }
    // Stripped duplicate Taxonomy, Pin Graph & Auto-Track controls absent from Room 5
    for (const removedId of ['room5-auto-track-label', 'room5-pg-engine-mode', 'room5-taxonomy-cadence', 'room5-scope-related-label']) {
      assert.equal(settingsHtml.includes(`id="${removedId}"`), false, `Room 5 must strip #${removedId}`);
    }
    // Taxonomy Studio inline controls remain intact
    assert.equal(taxHtml.includes('id="camp-tax-cadence"'), true, 'Taxonomy Studio must keep inline #camp-tax-cadence');
    assert.equal(taxHtml.includes('taxStudioToggleIncludeRelated()'), true, 'Taxonomy Studio must keep inline Include Related toggle');

    const requests = [];
    const rig = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: foldersCode,
      factoryExpr: "foldersApp('7', 'settings')",
      pathname: '/campaigns/7/settings',
      fetchImpl: async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const body = opts.body ? JSON.parse(opts.body) : null;
        requests.push({ url: u, method, body });
        if (u === '/api/folders/7' && method === 'PATCH') {
          return okJson({
            success: true,
            folder: {
              id: 7, name: body.name || 'Camp 7', description: body.description || '', color: body.color || '#475569',
              serp_crawl_enabled: body.serp_crawl_enabled ?? true,
              newborn_crawl_enabled: body.newborn_crawl_enabled ?? true,
              velocity_tracking_enabled: body.velocity_tracking_enabled ?? true,
              serp_top_n: body.serp_top_n ?? null,
              newborn_cadence_days: body.newborn_cadence_days ?? null,
              taxonomy_refresh_days: body.taxonomy_refresh_days !== undefined ? body.taxonomy_refresh_days : 14,
              taxonomy_scope_include_related: body.taxonomy_scope_include_related !== undefined ? body.taxonomy_scope_include_related : false
            }
          });
        }
        return okJson({ success: true, folders: [], settings: { default_serp_top_n: 30, default_newborn_cadence_days: 14, taxonomy_refresh_days: 14 } });
      }
    });
    const app = rig.appInstance;

    // Alpine template bindings pass cleanly on BOTH Settings & Taxonomy Studio pages
    assertAlpineTemplateBindings({ html: settingsHtml, appInstance: app, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'folders-settings-pr44' });
    assertAlpineTemplateBindings({ html: taxHtml, appInstance: app, win: rig.win, doc: rig.doc, storage: rig.storage, extraScopes: [rig.wsSwitcherApp, rig.cmdPaletteApp], label: 'folders-taxonomy-pr44' });

    // W3<->W4 Bootstrap Contract: slice without extraction_targets or pin_graph_rules triggers 0 /api/workspaces/settings fetches
    rig.win.PAE.getBootstrapSlice = (slice) => (slice === 'workspace_settings'
      ? { success: true, settings: { default_serp_top_n: 30, default_newborn_cadence_days: 14, taxonomy_refresh_days: 30 } }
      : null);
    requests.length = 0;
    await app.fetchWorkspaceSettingsDefaults(false);
    assert.equal(requests.some((r) => r.url.includes('/api/workspaces/settings')), false, 'Bootstrap without extraction_targets must not refetch /api/workspaces/settings');
    assert.deepEqual({ ...app.workspaceSettingsDefaults }, { default_serp_top_n: 30, default_newborn_cadence_days: 14, taxonomy_refresh_days: 30 });
    assert.equal(app.formatTaxonomyRefreshLabel(app.workspaceSettingsDefaults.taxonomy_refresh_days), 'Every 30d');

    // Pure 3-switch saveFolderSettings sends 0 taxonomy / pin_graph_rules / auto_track fields
    app.activeFolderId = '7';
    app.activeFolder = {
      id: 7, name: 'Camp 7', description: 'Focus', color: '#475569',
      serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: false,
      serp_top_n: 35, newborn_cadence_days: 7, taxonomy_refresh_days: 14, taxonomy_scope_include_related: false
    };
    app.syncFolderSettingsFromActive();
    assert.equal(app.campTaxCadenceMode, '14', 'syncFolderSettingsFromActive must keep syncing campTaxCadenceMode for Taxonomy Studio');
    await app.saveFolderSettings(false);
    const saveReq = requests.find((r) => r.url === '/api/folders/7' && r.method === 'PATCH');
    assert.ok(saveReq);
    assert.deepEqual(Object.keys(saveReq.body).sort(), [
      'color', 'description', 'name', 'newborn_cadence_days', 'newborn_crawl_enabled',
      'reset_newborn_cadence_days', 'reset_serp_top_n', 'serp_crawl_enabled', 'serp_top_n', 'velocity_tracking_enabled'
    ]);

    // Taxonomy Studio inline cadence & include_related still PATCH /api/folders/7 cleanly
    requests.length = 0;
    await app.campTaxSaveCadence('30');
    const taxCadReq = requests.find((r) => r.url === '/api/folders/7' && r.method === 'PATCH');
    assert.deepEqual(taxCadReq.body, { taxonomy_refresh_days: 30, reset_taxonomy_refresh_days: false });
    assert.equal(app.campTaxCadenceMode, '30');

    requests.length = 0;
    app.taxStudioIncludeRelated = false;
    await app.taxStudioToggleIncludeRelated();
    const taxRelReq = requests.find((r) => r.url === '/api/folders/7' && r.method === 'PATCH');
    assert.equal(taxRelReq.body.taxonomy_scope_include_related, true);
  });
});
