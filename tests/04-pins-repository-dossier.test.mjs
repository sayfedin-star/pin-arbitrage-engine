/**
 * tests/04-pins-repository-dossier.test.mjs
 *
 * Pure behavioral suite for the unified pin repository (`ingestPinsBatch`),
 * Snowflake ID enforcement, symmetric positive `save_count`/`repin_count` +
 * monotonic `GREATEST` engagement counters, TOAST metadata pruning & reactions
 * preservation, `fetchUniversalPinDossier`, workspace pin ownership (`WS1` vs `WS2`),
 * `FOR UPDATE` transactional unlinking, `409 PIN_SNAPSHOT_SHARED` guards,
 * annotations intelligence, and `/api/pins/*` + `/api/internal/ingest` routes.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ingestPinsBatch,
  syncPinAcrossAllFourPillars
} from '../src/modules/pins/repository.mjs';
import {
  prepareBatchIngestionPayload
} from '../src/modules/pins/ingest-normalizer.mjs';
import {
  normalizeCandidateForMasterIngest
} from '../src/modules/keywords/campaign-enrollment.mjs';
import {
  formatPin,
  sanitizeDestinationUrl
} from '../src/core/pinterest/pins.mjs';
import {
  fetchUniversalPinDossier,
  synthesizeCanonicalMasterRecord,
  getPinDossier
} from '../src/modules/pins/dossier-reader.mjs';
import {
  decodeSafeOptionalUrl,
  sanitizeWireUrlOrRelativePath,
  sanitizeDossierSnapMeta
} from '../src/modules/pins/dossier-normalizers.mjs';
import {
  assertPinInWorkspace,
  recordDeletedSnapshotTombstone,
  reconcilePinMetricsAfterSnapshotDelete,
  deletePinSnapshotByTarget
} from '../src/modules/pins/snapshot-service.mjs';
import {
  extractIdeaIdFromUrl,
  extractSlugFromIdeaUrl,
  slugifyAnnotationTerm,
  extractStoredPinAnnotations,
  formatFeedUpdateTime,
  buildIdeasLink,
  resolveAnnotationsIntel,
  fetchPinAnnotationsIntel
} from '../src/modules/pins/annotations-intel.mjs';
import {
  globalPinterestCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController
} from '../src/core/pinterest/index.mjs';
import {
  globalPidgetsCircuitBreaker
} from '../src/core/pinterest/client.mjs';
import {
  TEST_API_KEY,
  loadFixtureText,
  createMockSql,
  createMockFetchRouter,
  withMockedGlobalFetch,
  makeTestApp
} from './helpers/mock-harness.mjs';

describe('04. Unified Pin Repository (ingestPinsBatch SSOT)', () => {
  it('filters obfuscated e1_* IDs, dedupes numeric Snowflake pins, enforces symmetric positive save_count/repin_count + GREATEST counters, strips 10 TOAST blob keys, and derives scalar reaction_count', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('INSERT INTO universal_master_pins')) {
        return [{ pin_id: '123456789012345678', is_inserted: true }];
      }
      if (q.includes('INSERT INTO keyword_serp_positions')) {
        return [{ pin_id: '123456789012345678' }];
      }
      if (q.includes('INSERT INTO competitor_board_pins')) {
        return [{ pin_id: '123456789012345678' }];
      }
      return [];
    });

    const result = await ingestPinsBatch(sql, [
      {
        pin_id: 'e1_obfuscated_bad_id',
        title: 'Must Be Rejected',
        save_count: 999
      },
      {
        pin_id: '123456789012345678',
        title: 'Cozy Boho Kitchen',
        domain: 'youtube.com',
        destination_url: 'https://www.youtube.com/watch?v=abc',
        save_count: 420,
        repin_count: 85,
        has_explicit_saves: true,
        has_explicit_repins: true,
        reactions: { '1': 11, '13': 4 },
        keyword_id: 10,
        rank_position: 2,
        competitor_id: 5,
        board_id: '998877665544'
      },
      {
        pin_id: '123456789012345678',
        save_count: 510,
        repin_count: 92,
        has_explicit_saves: true,
        has_explicit_repins: true,
        reactions: { '1': 11, '13': 4 },
        keyword_id: 10,
        rank_position: 1
      }
    ], { pillar: 'keyword', inTransaction: true });

    assert.equal(result.ok, true);
    assert.equal(result.ingested, 1);

    const umpQuery = sql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.ok(umpQuery, 'Must execute universal_master_pins batch upsert');
    assert.ok(!umpQuery.values.some((v) => String(v).includes('e1_obfuscated_bad_id')));

    // Symmetric positive update on save_count / repin_count (preserving existing >0 over NULL/0 stubs)
    assert.match(umpQuery.sql, /WHEN COALESCE\(EXCLUDED\.save_count,\s*0\)\s*>\s*0 THEN EXCLUDED\.save_count/i);
    assert.match(umpQuery.sql, /WHEN COALESCE\(EXCLUDED\.repin_count,\s*0\)\s*>\s*0 THEN EXCLUDED\.repin_count/i);
    // Monotonic GREATEST on comment_count, share_count, reaction_count
    assert.match(umpQuery.sql, /comment_count\s*=\s*GREATEST\(/i);
    assert.match(umpQuery.sql, /share_count\s*=\s*GREATEST\(/i);
    assert.match(umpQuery.sql, /reaction_count\s*=\s*GREATEST\(/i);
    // Dropped legacy columns first_saved_at / last_resaved_at must not appear in ingestPinsBatch SQL
    assert.equal(
      /\bfirst_saved_at\b|\blast_resaved_at\b/i.test(umpQuery.sql),
      false,
      'ingestPinsBatch must omit dropped first_saved_at and last_resaved_at columns'
    );
    // Removed legacy <100 & >=500 SQL divergence must stay absent
    assert.equal(
      /prev\.save_count\s*<\s*100\s+AND\s+rb\.save_count\s*>=\s*500/i.test(umpQuery.sql),
      false,
      'Removed legacy <100 & >=500 SQL divergence must stay absent'
    );
    // All 10 TOAST blob keys stripped & existing non-empty reactions preserved
    assert.ok(
      umpQuery.sql.includes("ARRAY['rich_metadata','story_pin_data','carousel_data','embed_data','native_pin_stats','pin_join_annotations','shopping_data','videos','images','raw_pin']::text[]"),
      'Upsert must strip all 10 TOAST blob keys from existing metadata'
    );
    assert.ok(
      umpQuery.sql.includes("universal_master_pins.metadata->'reactions' <> '{}'::jsonb"),
      'Upsert must preserve existing non-empty reactions object against empty EXCLUDED reactions'
    );

    const payloadArg = JSON.parse(String(umpQuery.values[0]));
    assert.equal(payloadArg.length, 1);
    assert.equal(payloadArg[0].pin_id, '123456789012345678');
    assert.equal(payloadArg[0].save_count, 510);
    assert.equal(payloadArg[0].clean_domain, 'youtube.com');
    assert.equal(
      payloadArg[0].reaction_count,
      15,
      'Scalar reaction_count must derive from reactions breakdown when top-level reaction_count is omitted'
    );
  });

  it('supports creator_hub pillar and filterQualified gating cleanly', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('INSERT INTO universal_master_pins')) {
        return [{ pin_id: '223456789012345678', is_inserted: true }];
      }
      return [];
    });
    const recentIso = new Date(Date.now() - 3 * 86400_000).toISOString();
    const res = await ingestPinsBatch(sql, [
      { pin_id: '223456789012345678', save_count: 300, repin_count: 40, created_at_pinterest: recentIso },
      { pin_id: '323456789012345678', save_count: 2, repin_count: 0, created_at_pinterest: recentIso }
    ], 'testcreator', {
      pillar: 'creator_hub',
      filterQualified: true,
      rules: { min_saves: 50, max_age_days: 60 }
    });
    assert.equal(res.ok, true);
    assert.equal(res.filtered, 1);
    assert.equal(res.ingested, 1);
  });

  it('wires all 13 canonical UMP columns + pins_daily_metrics.is_hydrated and enforces 3-state velocity SQL parity', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('INSERT INTO universal_master_pins')) {
        return [{ pin_id: '423456789012345678', is_inserted: true }];
      }
      return [];
    });

    const richPin = {
      pin_id: '423456789012345678',
      title: 'Organic Newborn Pasta',
      domain: 'myblog.com',
      destination_url: 'https://myblog.com/pasta',
      save_count: 12,
      repin_count: 4,
      has_explicit_saves: true,
      has_explicit_repins: true,
      is_hydrated: true,
      is_repin: true,
      seo_noindex_reason: 'user_opt_out',
      canonical_pin_id: '987654321098765',
      root_pin_id: '987654321098765',
      root_age_verified: true,
      upload_provenance: 'SHARE_EXTENSION_IOS',
      is_linkless: true,
      is_carousel: true,
      has_ai_disclosure: true,
      board_url: 'https://www.pinterest.com/repinchef/pasta-night/',
      board_order_modified_at: '2026-11-18T10:30:00.000Z',
      pinner_username: 'repinchef',
      origin_creator_username: 'originchef',
      created_at_pinterest: '2026-11-15T08:00:00.000Z'
    };

    const res = await ingestPinsBatch(sql, [richPin], { pillar: 'keyword', inTransaction: true });
    assert.equal(res.ok, true);
    assert.equal(res.ingested, 1);

    const umpQuery = sql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.ok(umpQuery, 'ingestPinsBatch must execute universal_master_pins CTE upsert');

    // 1. Serialized row payload carries all 13 canonical UMP columns + is_hydrated
    const rowsPayload = JSON.parse(String(umpQuery.values[0]));
    assert.equal(rowsPayload.length, 1);
    const row = rowsPayload[0];
    assert.equal(row.is_repin, true);
    assert.equal(row.seo_noindex_reason, 'user_opt_out');
    assert.equal(row.canonical_pin_id, '987654321098765');
    assert.equal(row.root_pin_id, '987654321098765');
    assert.equal(row.root_age_verified, true);
    assert.equal(row.upload_provenance, 'SHARE_EXTENSION_IOS');
    assert.equal(row.is_linkless, true);
    assert.equal(row.is_carousel, true);
    assert.equal(row.has_ai_disclosure, true);
    assert.equal(row.board_url, 'https://www.pinterest.com/repinchef/pasta-night/');
    assert.equal(row.board_order_modified_at, '2026-11-18T10:30:00.000Z');
    assert.equal(row.pinner_username, 'repinchef');
    assert.equal(row.origin_creator_username, 'originchef');
    assert.equal(row.is_hydrated, true);

    // 2. All 13 canonical columns wired into UMP upsert SQL
    const thirteenColumns = [
      'is_repin',
      'seo_noindex_reason',
      'canonical_pin_id',
      'root_pin_id',
      'root_age_verified',
      'upload_provenance',
      'is_linkless',
      'is_carousel',
      'has_ai_disclosure',
      'board_url',
      'board_order_modified_at',
      'pinner_username',
      'origin_creator_username'
    ];
    for (const col of thirteenColumns) {
      assert.match(umpQuery.sql, new RegExp(`\\b${col}\\b`, 'i'), `UMP batch SQL must wire column ${col}`);
    }

    // 3. pins_daily_metrics wires is_hydrated monotonically
    const pdmSqlMatch = umpQuery.sql.match(/INSERT INTO pins_daily_metrics[\s\S]*/i);
    assert.ok(pdmSqlMatch, 'Batch CTE must upsert pins_daily_metrics');
    assert.match(pdmSqlMatch[0], /\bis_hydrated\b/i, 'pins_daily_metrics insert must write is_hydrated');
    assert.match(
      pdmSqlMatch[0],
      /pins_daily_metrics\.is_hydrated\s+OR\s+EXCLUDED\.is_hydrated/i,
      'pins_daily_metrics ON CONFLICT must monotonically OR is_hydrated'
    );

    // 4. 3-State Velocity Math SQL Parity
    const lateralMatch = umpQuery.sql.match(/LEFT JOIN LATERAL\s*\(([\s\S]*?)\)\s*prev/i);
    assert.ok(lateralMatch, 'evaluated_batch must include LEFT JOIN LATERAL (...) prev');
    assert.match(lateralMatch[1], /pm\.is_hydrated/i, 'LATERAL prev join must select pm.is_hydrated');
    assert.equal(
      /AND\s+pm\.save_count\s+IS\s+NOT\s+NULL/i.test(lateralMatch[1]),
      false,
      'LATERAL prev join must NOT filter out unhydrated NULL save_count baselines'
    );
    assert.match(umpQuery.sql, /prev\.is_hydrated\s+AS\s+prev_is_hydrated/i, 'evaluated_batch must expose prev_is_hydrated');
    assert.match(umpQuery.sql, /is_unhydrated_baseline/i, 'evaluated_batch must flag State 1 is_unhydrated_baseline');
    // State 1: NULL / unhydrated -> 15 sets velocity 0 & delta NULL
    assert.match(umpQuery.sql, /WHEN\s+eb\.is_unhydrated_baseline[\s\S]*?0::double precision/i);
    assert.match(umpQuery.sql, /WHEN\s+eb\.is_unhydrated_baseline[\s\S]*?NULL::bigint/i);
    // State 2 vs State 3: hydrated 0 -> <25 (or newborn <=14d & <50) with repins <25 allowed; >=50 suppressed
    assert.match(umpQuery.sql, /prev\.save_count\s*=\s*0\s+AND\s+COALESCE\(prev\.is_hydrated,\s*FALSE\)\s*=\s*TRUE/i);
    assert.match(umpQuery.sql, /rb\.save_count\s*<\s*25/i);
    assert.match(umpQuery.sql, /rb\.save_count\s*<\s*50/i);
    assert.match(umpQuery.sql, /<=\s*14/i);
    assert.match(
      umpQuery.sql,
      /eb\.prev_save_count\s*>\s*0\s+OR\s*\(\s*eb\.prev_save_count\s*=\s*0\s+AND\s+COALESCE\(eb\.prev_is_hydrated,\s*FALSE\)\s*=\s*TRUE\s*\)/i,
      'computed_batch velocity/delta gate must allow prev_save_count = 0 when prev_is_hydrated = TRUE'
    );
  });

  it('persists canonical UMP fields & deep_dna_checked_at through normalizeCandidateForMasterIngest -> ingestPinsBatch and infers root_age_verified only on original non-repin pins', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('INSERT INTO universal_master_pins')) {
        return [{ pin_id: '523456789012345678', is_inserted: true }];
      }
      return [];
    });

    const deepCheckedIso = '2026-11-19T08:00:00.000Z';
    const candidate = {
      pin_id: '523456789012345678',
      title: 'Promoted Autumn Soup',
      clean_domain: null,
      destination_url: null,
      created_at_pinterest: '2026-11-16T12:00:00.000Z',
      save_count: 140,
      repin_count: 55,
      is_repin: false,
      root_pin_id: '523456789012345678',
      root_age_verified: true,
      seo_noindex_reason: 'user_opt_out',
      canonical_pin_id: '523456789012345678',
      upload_provenance: 'SHARE_EXTENSION_IOS',
      is_linkless: true,
      is_carousel: true,
      has_ai_disclosure: true,
      board_id: '776655443322',
      board_name: 'Fall Soups',
      board_url: 'https://www.pinterest.com/chef_origin/fall-soups/',
      board_order_modified_at: '2026-11-18T10:30:00.000Z',
      pinner_username: 'chef_origin',
      origin_creator_username: 'chef_origin',
      visual_annotations: [],
      metadata: {
        deep_dna_checked_at: deepCheckedIso
      }
    };

    const masterRecord = normalizeCandidateForMasterIngest(candidate);
    const ingestRes = await ingestPinsBatch(sql, [masterRecord], { pillar: 'newborn', inTransaction: true });
    assert.equal(ingestRes.ok, true);
    assert.equal(ingestRes.ingested, 1);

    const umpQuery = sql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.ok(umpQuery);
    const persistedRow = JSON.parse(String(umpQuery.values[0]))[0];
    assert.equal(persistedRow.pin_id, '523456789012345678');
    assert.equal(persistedRow.root_age_verified, true);
    assert.equal(persistedRow.root_pin_id, '523456789012345678');
    assert.equal(persistedRow.is_repin, false);
    assert.equal(persistedRow.upload_provenance, 'SHARE_EXTENSION_IOS');
    assert.equal(persistedRow.is_linkless, true);
    assert.equal(persistedRow.is_carousel, true);
    assert.equal(persistedRow.has_ai_disclosure, true);
    assert.equal(persistedRow.board_url, 'https://www.pinterest.com/chef_origin/fall-soups/');
    assert.equal(persistedRow.pinner_username, 'chef_origin');
    assert.equal(persistedRow.origin_creator_username, 'chef_origin');
    assert.equal(persistedRow.metadata?.deep_dna_checked_at, deepCheckedIso);

    // formatPin infers root_age_verified=true on original non-repin pins, false on unverified repins
    const originalFormatted = formatPin({
      id: '623456789012345678',
      title: 'Original Autumn Soup',
      created_at: 'Mon, 16 Nov 2026 12:00:00 +0000',
      is_repin: false,
      pinner: { username: 'origchef' },
      origin_pinner: { username: 'origchef' },
      repin_count: 20,
      aggregated_pin_data: { aggregated_stats: { saves: 80 } }
    });
    assert.equal(originalFormatted.root_age_verified, true);
    assert.equal(originalFormatted.root_pin_id, '623456789012345678');

    const repinFormatted = formatPin({
      id: '623456789012345679',
      title: 'Repinned Soup',
      created_at: 'Mon, 16 Nov 2026 12:00:00 +0000',
      is_repin: true,
      canonical_pin_id: '623456789012345678',
      pinner: { username: 'repinner1' },
      origin_pinner: { username: 'origchef' },
      repin_count: 20,
      aggregated_pin_data: { aggregated_stats: { saves: 80 } }
    });
    assert.equal(repinFormatted.root_age_verified, false);

    // prepareBatchIngestionPayload infers root_age_verified=true ONLY with explicit is_repin=false; shallow omitted is_repin stays false
    const prepared = prepareBatchIngestionPayload([
      {
        pin_id: '723456789012345678',
        title: 'Original Explicit Non-Repin Pin',
        created_at_pinterest: '2026-11-16T12:00:00.000Z',
        is_repin: false,
        pinner_username: 'origchef',
        origin_creator_username: 'origchef',
        save_count: 50,
        has_explicit_saves: true
      },
      {
        pin_id: '723456789012345679',
        title: 'Unverified Repin',
        created_at_pinterest: '2026-11-16T12:00:00.000Z',
        is_repin: true,
        pinner_username: 'repinner1',
        origin_creator_username: 'origchef',
        save_count: 50,
        has_explicit_saves: true
      },
      {
        pin_id: '723456789012345680',
        title: 'Explicitly Root-Verified Repin',
        created_at_pinterest: '2026-11-16T12:00:00.000Z',
        is_repin: true,
        root_pin_id: '723456789012345678',
        root_age_verified: true,
        pinner_username: 'repinner1',
        origin_creator_username: 'origchef',
        save_count: 50,
        has_explicit_saves: true
      },
      {
        pin_id: '723456789012345681',
        title: 'Shallow BaseSearchResource Grid Pin',
        created_at_pinterest: '2026-11-16T12:00:00.000Z',
        visual_annotations: ['Autumn Soup', 'Cozy Dinner'],
        pinner_username: 'gridchef',
        save_count: 50,
        has_explicit_saves: true
      }
    ], { pillar: 'keyword' });

    const byPinId = new Map(prepared.rows.map((r) => [r.pin_id, r]));
    assert.equal(byPinId.get('723456789012345678')?.root_age_verified, true);
    assert.equal(byPinId.get('723456789012345678')?.root_pin_id, '723456789012345678');
    assert.equal(byPinId.get('723456789012345679')?.root_age_verified, false);
    assert.equal(byPinId.get('723456789012345680')?.root_age_verified, true);
    assert.equal(
      byPinId.get('723456789012345681')?.root_age_verified,
      false,
      'Shallow grid pin with omitted is_repin must NOT infer root_age_verified=true'
    );
    assert.equal(
      byPinId.get('723456789012345681')?.root_pin_id,
      null,
      'Shallow grid pin with omitted is_repin must keep root_pin_id=null'
    );

    // syncPinAcrossAllFourPillars with omitted is_repin must NOT fabricate metaToStore.is_repin=false or root_age_verified=true
    const syncSql = createMockSql((q) => {
      if (q.includes('INSERT INTO universal_master_pins')) {
        return [{ pin_id: '723456789012345682', is_inserted: true }];
      }
      return [];
    });
    await syncPinAcrossAllFourPillars({
      sql: syncSql,
      pinId: '723456789012345682',
      workspaceId: 1,
      scrapedPin: {
        pin_id: '723456789012345682',
        title: 'Shallow Sync Without is_repin',
        created_at_pinterest: '2026-11-16T12:00:00.000Z',
        visual_annotations: ['Autumn Soup'],
        saves: 75,
        repins: 12,
        has_explicit_saves: true,
        has_explicit_repins: true
      },
      fetchUniversalPinDossier: async () => ({ pin_id: '723456789012345682' })
    });
    const syncUmpQuery = syncSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.ok(syncUmpQuery, 'syncPinAcrossAllFourPillars must delegate to ingestPinsBatch');
    const syncPersistedRow = JSON.parse(String(syncUmpQuery.values[0]))[0];
    assert.equal(
      syncPersistedRow.root_age_verified,
      false,
      'syncPinAcrossAllFourPillars with omitted is_repin must keep root_age_verified=false'
    );
    assert.equal(syncPersistedRow.root_pin_id, null);
    assert.equal(
      syncSql.calls.some((c) => /\bnewborn_candidates\b/i.test(c.sql)),
      false,
      'syncPinAcrossAllFourPillars must NEVER write to dropped newborn_candidates table'
    );
  });
});

describe('04. Universal Pin Dossier, Workspace Isolation, Shared-Snapshot 409 Guards & Annotations Intel', () => {
  it('synthesizes canonical master records with L0 HTML decoding + post-decode URL sanitization, enforces workspace ownership via workspace_newborn_pins + workspace_creator_tracked_pins, and deletes snapshots with tombstones', async () => {
    const record = synthesizeCanonicalMasterRecord({
      cleanPinId: '444555666777888',
      pin: {
        pin_id: '444555666777888',
        title: 'Pasta &amp; Garlic',
        description: 'Chef&#39;s &ldquo;Secret&rdquo; Sauce',
        alt_text: 'Quick &amp; Easy Dinner',
        board_name: 'Dinner &amp; Sides',
        destination_url: 'https://amazon.com/dp/B01?a=1&amp;b=2',
        visual_annotations: ['Mac &amp; Cheese', { name: 'Garlic &amp; Herb' }],
        save_count: 250,
        repin_count: 45,
        clean_domain: 'amazon.com'
      }
    });
    assert.equal(record.pin_id, '444555666777888');
    assert.equal(record.title, 'Pasta & Garlic');
    assert.equal(record.description, 'Chef\'s \u201CSecret\u201D Sauce');
    assert.equal(record.alt_text, 'Quick & Easy Dinner');
    assert.equal(record.board_name, 'Dinner & Sides');
    assert.equal(record.destination_url, 'https://amazon.com/dp/B01?a=1&b=2');
    assert.deepEqual(record.visual_annotations, ['Mac & Cheese', 'Garlic & Herb']);

    // Encoded javascript: URI must be rejected AFTER decodeHtmlEntities
    const unsafeRecord = synthesizeCanonicalMasterRecord({
      cleanPinId: '444555666777889',
      pin: {
        pin_id: '444555666777889',
        title: 'XSS Probe',
        destination_url: '&#106;avascript:alert(1)'
      }
    });
    assert.equal(unsafeRecord.destination_url, '');

    const sqlOwned = createMockSql((q) => {
      if (q.includes('WITH pin_workspaces')) return [{ owned: true, other_workspace_count: 0 }];
      if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
        return [{
          pin_id: '444555666777888',
          title: 'Pasta &amp; Garlic',
          description: 'Rich &amp; Creamy',
          alt_text: 'Fresh &amp; Hot',
          board_name: 'Recipes &amp; More',
          destination_url: 'https://amazon.com/dp/B01?tag=pae&amp;ref=1',
          creator_username: 'chef_demo',
          save_count: 250,
          repin_count: 45,
          clean_domain: 'amazon.com',
          domain: 'amazon.com',
          visual_annotations: ['Garlic &amp; Pasta'],
          metadata: { utm_link: '&#106;avascript:alert(1)' }
        }];
      }
      if (q.includes('FROM competitor_profiles cp')) {
        return [{
          id: 77,
          username: 'chef_demo',
          display_name: 'Chef &amp; Co.',
          is_active: true,
          monthly_reach: 120000
        }];
      }
      if (q.includes('FROM workspace_newborn_pins wnp') && q.includes('discovery_surface')) {
        return [{
          pin_id: '444555666777888',
          stage: 'watchlist',
          qualified: true,
          seed_query: 'garlic pasta',
          discovery_surface: 'pin_serp_capsules',
          discovered_surfaces: ['pin_serp_capsules'],
          golden_score: 84.5,
          is_golden_pin: true
        }];
      }
      if (q.includes('FROM workspace_creator_tracked_pins wctp')) {
        return [{
          workspace_id: 1,
          competitor_id: 77,
          pin_id: '444555666777888',
          enrollment_source: 'auto_serp',
          source_folder_id: 9,
          source_folder_name: 'Pasta &amp; Bowls',
          creator_username: 'chef_demo',
          creator_display_name: 'Chef &amp; Co.',
          is_active: true,
          enrolled_at: '2026-11-18T00:00:00.000Z',
          updated_at: '2026-11-18T00:00:00.000Z'
        }];
      }
      return [];
    });

    const ownership = await assertPinInWorkspace(sqlOwned, '444555666777888', 1);
    assert.equal(ownership.owned, true);
    assert.equal(ownership.otherWorkspaceCount, 0);
    const ownedCte = sqlOwned.calls.find((c) => c.sql.includes('WITH pin_workspaces'));
    assert.ok(ownedCte.sql.includes('FROM workspace_newborn_pins wnp'), 'assertPinInWorkspace must check workspace_newborn_pins');
    assert.ok(ownedCte.sql.includes('FROM workspace_creator_tracked_pins wctp'), 'assertPinInWorkspace must check workspace_creator_tracked_pins');
    assert.equal(/\bnewborn_candidates\b/i.test(ownedCte.sql), false, 'assertPinInWorkspace must NEVER reference dropped newborn_candidates');

    const dossier = await fetchUniversalPinDossier({ sql: sqlOwned, pinId: '444555666777888', workspaceId: 1 });
    assert.ok(dossier);
    assert.equal(dossier.pin_id, '444555666777888');
    assert.equal(dossier.creative.title, 'Pasta & Garlic');
    assert.equal(dossier.creative.description, 'Rich & Creamy');
    assert.equal(dossier.creative.alt_text, 'Fresh & Hot');
    assert.equal(dossier.creative.destination_url, 'https://amazon.com/dp/B01?tag=pae&ref=1');
    assert.equal(dossier.creative.utm_link, 'https://amazon.com/dp/B01?tag=pae&ref=1');
    assert.deepEqual(dossier.creative.visual_annotations, ['Garlic & Pasta']);
    assert.equal(dossier.pillar_1_creator_context.board_name, 'Recipes & More');
    assert.equal(dossier.pillar_1_creator_context.creator_display_name, 'Chef & Co.');
    assert.equal(dossier.pillar_1_creator_context.competitor_profile.display_name, 'Chef & Co.');
    assert.equal('account_type' in dossier.pillar_1_creator_context.competitor_profile, false, 'competitor_profile must omit dropped account_type');
    assert.equal(dossier.is_creator_tracked, true);
    assert.equal(dossier.pillar_1_creator_context.is_creator_tracked_pin, true);
    assert.equal(dossier.creator_tracked_pins.length, 1);
    assert.equal(dossier.creator_tracked_pins[0].source_folder_name, 'Pasta & Bowls');
    assert.equal(dossier.newborn_context.stage, 'watchlist');
    assert.equal(dossier.newborn_context.is_golden_pin, true);
    assert.equal(
      sqlOwned.calls.some((c) => /\bnewborn_candidates\b|\baccount_type\b/i.test(c.sql)),
      false,
      'dossier-reader SQL must NEVER reference newborn_candidates or account_type'
    );

    const aliasDossier = await getPinDossier(sqlOwned, '444555666777888', { workspaceId: 1 });
    assert.equal(aliasDossier.pin_id, '444555666777888');

    const sqlUnowned = createMockSql((q) => {
      if (q.includes('WITH pin_workspaces')) return [{ owned: false, other_workspace_count: 1 }];
      return [];
    });
    await assert.rejects(
      () => assertPinInWorkspace(sqlUnowned, '444555666777888', 2),
      (err) => err.status === 404
    );

    const tombSql = createMockSql(() => [{ recorded_date: '2026-01-01', save_count: 200, repin_count: 40 }]);
    await recordDeletedSnapshotTombstone(tombSql, '444555666777888', '2026-01-02');
    await reconcilePinMetricsAfterSnapshotDelete(tombSql, '444555666777888');
    const delOut = await deletePinSnapshotByTarget(tombSql, '444555666777888', '2026-01-02', { workspaceId: 1 });
    assert.ok(delOut);
  });

  it('enforces WS2=404 foreign pin delete, WS1 shared unlinked_only with FOR UPDATE tx + scoped keyword_ignored_pins delete, and 409 PIN_SNAPSHOT_SHARED across pin/creator snapshot deletes', async () => {
    const sharedSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Workspace 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (q.includes('WITH pin_workspaces AS')) {
        const wid = Number(vals[vals.length - 1]);
        return wid === 1
          ? [{ owned: true, other_workspace_count: 1 }]
          : [{ owned: false, other_workspace_count: 1 }];
      }
      return [];
    });

    const app = makeTestApp({ sql: sharedSql });
    try {
      // WS2 foreign pin -> 404
      const ws2Del = await app.inject({
        method: 'DELETE',
        url: '/api/pins/1098245059167667976',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(ws2Del.statusCode, 404);

      // WS1 shared pin -> 200 unlinked_only (no UMP delete, FOR UPDATE ran inside tx, kip scoped, CTE covers graph & competitor seeds)
      const ws1Del = await app.inject({
        method: 'DELETE',
        url: '/api/pins/1098245059167667976',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(ws1Del.statusCode, 200);
      const ws1Payload = ws1Del.json();
      assert.equal(ws1Payload.purged, false);
      assert.equal(ws1Payload.unlinked_only, true);
      assert.equal(
        sharedSql.calls.some((c) => c.sql.includes('DELETE FROM universal_master_pins')),
        false,
        'Shared pin delete must unlink caller workspace only, never purge universal_master_pins'
      );
      const cteCall = sharedSql.calls.find((c) => c.sql.includes('WITH pin_workspaces AS'));
      assert.ok(
        cteCall && cteCall.sql.includes('FROM candidate_graph_nodes cgn') && cteCall.sql.includes('FROM competitor_seed_pins csp'),
        'pin_workspaces CTE must cover candidate_graph_nodes and competitor_seed_pins'
      );
      assert.ok(
        sharedSql.calls.some((c) => c.sql.includes('SELECT pin_id FROM universal_master_pins WHERE pin_id =') && c.sql.includes('FOR UPDATE')),
        'DELETE /api/pins/:id must acquire FOR UPDATE row lock inside transaction'
      );
      const kipDel = sharedSql.calls.find((c) => c.sql.includes('DELETE FROM keyword_ignored_pins kip'));
      assert.ok(
        kipDel && kipDel.sql.includes('kip.workspace_id =') && kipDel.values.includes(1),
        'keyword_ignored_pins delete must be scoped by kip.workspace_id ='
      );
      const cspDel = sharedSql.calls.find((c) => c.sql.includes('DELETE FROM competitor_seed_pins'));
      assert.ok(
        cspDel && cspDel.sql.includes('workspace_id =') && cspDel.values.includes(1),
        'competitor_seed_pins delete must unlink caller workspace via workspace_id ='
      );
      const wnpDel = sharedSql.calls.find((c) => c.sql.includes('DELETE FROM workspace_newborn_pins'));
      assert.ok(
        wnpDel && wnpDel.sql.includes('workspace_id =') && wnpDel.values.includes(1),
        'DELETE /api/pins/:id must unlink workspace_newborn_pins scoped by workspace_id'
      );
      const wctpDel = sharedSql.calls.find((c) => c.sql.includes('DELETE FROM workspace_creator_tracked_pins'));
      assert.ok(
        wctpDel && wctpDel.sql.includes('workspace_id =') && wctpDel.values.includes(1),
        'DELETE /api/pins/:id must unlink workspace_creator_tracked_pins scoped by workspace_id'
      );
      assert.equal(
        sharedSql.calls.some((c) => /\bnewborn_candidates\b|\bnewborn_candidate_snapshots\b/i.test(c.sql)),
        false,
        'DELETE /api/pins/:id must NEVER query dropped newborn_candidates or newborn_candidate_snapshots'
      );

      // Shared pin snapshot / daily-metrics / creator pin-snapshot all fail closed with 409 PIN_SNAPSHOT_SHARED
      const snap409 = await app.inject({
        method: 'DELETE',
        url: '/api/pins/1098245059167667976/snapshots/2026-11-10',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(snap409.statusCode, 409);

      const dm409 = await app.inject({
        method: 'DELETE',
        url: '/api/pins/1098245059167667976/daily-metrics/2026-11-10',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(dm409.statusCode, 409);

      const creatorPinSnap409 = await app.inject({
        method: 'DELETE',
        url: '/api/creators/pin-snapshot?id=2026-11-10&pin_id=1098245059167667976',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(creatorPinSnap409.statusCode, 409);
      assert.equal(creatorPinSnap409.json().error, 'PIN_SNAPSHOT_SHARED');
    } finally {
      await app.close();
    }
  });

  it('parses Pinterest idea URLs, annotation slugs, exact UTC feed update dates, and resolves stored annotations intel', async () => {
    assert.equal(extractIdeaIdFromUrl('https://www.pinterest.com/ideas/boho-living-room/912345678/'), '912345678');
    assert.equal(extractSlugFromIdeaUrl('https://www.pinterest.com/ideas/boho-living-room/912345678/'), 'boho-living-room');
    assert.equal(slugifyAnnotationTerm('Boho Living Room!'), 'boho-living-room');
    assert.equal(
      buildIdeasLink({ urlName: 'boho-living-room', annotationId: '912345678', term: 'Boho Living Room' }),
      'https://www.pinterest.com/ideas/boho-living-room/912345678/'
    );
    assert.equal(formatFeedUpdateTime('2026-11-15T12:00:00Z'), 'Nov 15, 2026');
    assert.equal(formatFeedUpdateTime('1970-01-01T00:00:00Z'), null);
    assert.equal(formatFeedUpdateTime(null), null);

    const stored = extractStoredPinAnnotations({
      visual_annotations: ['Boho Living Room'],
      metadata: {
        annotations_with_links: {
          'Boho Living Room': 'https://www.pinterest.com/ideas/boho-living-room/912345678/'
        }
      }
    });
    assert.ok(Array.isArray(stored.items) && stored.items.length >= 1);
    assert.equal(stored.items[0].idea_id, '912345678');
    const intel = await resolveAnnotationsIntel({
      annotations: stored.items,
      fetchInterestFn: async () => ({
        success: true,
        id: '912345678',
        url_name: 'boho-living-room',
        internal_search_count: 15000,
        seo_breadcrumbs: ['Home Decor']
      })
    });
    assert.ok(intel && Array.isArray(intel.annotations));
    assert.equal(intel.resolved_count, 1);
    assert.equal(intel.total_search_volume, 15000);

    // fetchPinAnnotationsIntel reads universal_master_pins + workspace_newborn_pins (0 newborn_candidates) and decodes HTML entities
    const annSql = createMockSql(() => [{
      pin_id: '888777666555444',
      visual_annotations: ['Boho &amp; Modern Living'],
      metadata: {},
      newborn_metadata: {
        annotations_with_links: [
          { name: 'Cozy &amp; Warm', url: 'https://www.pinterest.com/ideas/cozy-warm/987654321/' }
        ]
      }
    }]);
    const fetchedIntel = await fetchPinAnnotationsIntel({
      sql: annSql,
      pinId: '888777666555444',
      workspaceId: 2,
      fetchInterestFn: async (term) => ({
        success: true,
        id: '987654321',
        url_name: slugifyAnnotationTerm(term),
        internal_search_count: 4200,
        seo_breadcrumbs: ['Home Decor']
      })
    });
    assert.equal(fetchedIntel.found, true);
    assert.deepEqual(
      fetchedIntel.payload.annotations.map((a) => a.annotation),
      ['Boho & Modern Living', 'Cozy & Warm']
    );
    assert.ok(
      annSql.calls[0].sql.includes('workspace_newborn_pins') && !/\bnewborn_candidates\b/i.test(annSql.calls[0].sql),
      'fetchPinAnnotationsIntel must query workspace_newborn_pins and never newborn_candidates'
    );
  });

  it('accepts POST /api/internal/ingest with valid API key and rejects unauthorized calls', async () => {
    const sql = createMockSql(() => [{ pin_id: '555666777888999', is_inserted: true }]);
    const app = makeTestApp({ sql });
    try {
      const unauth = await app.inject({
        method: 'POST',
        url: '/api/internal/ingest',
        payload: { pins: [{ pin_id: '555666777888999' }] }
      });
      assert.equal(unauth.statusCode, 401);

      const ok = await app.inject({
        method: 'POST',
        url: '/api/internal/ingest',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: {
          creator: 'testcreator',
          pins: [{ pin_id: '555666777888999', save_count: 100 }]
        }
      });
      assert.equal(ok.statusCode, 202);
      assert.equal(ok.json().queued, true);
      assert.equal(ok.json().received, 1);
    } finally {
      await app.close();
    }
  });

  it('calls PinResource/get PRIMARY on POST /api/pins/:pin_id/sync and skips SSR HTML when explicit metrics exist (falling back to HTML only when metrics are missing)', async () => {
    const htmlFixture = await loadFixtureText('pin-ssr-page.html');
    const makeSyncSql = (pinId) => createMockSql((q) => {
      if (q.includes('WITH pin_workspaces AS')) {
        return [{ owned: true, other_workspace_count: 0 }];
      }
      if (q.includes('INSERT INTO universal_master_pins')) {
        return [{ pin_id: pinId, is_inserted: false }];
      }
      if (q.includes('FROM universal_master_pins')) {
        return [{
          pin_id: pinId,
          title: 'Synced Pin',
          save_count: 410,
          repin_count: 64,
          is_hydrated: true,
          visual_annotations: ['Garlic Pasta'],
          metadata: {}
        }];
      }
      return [];
    });

    try {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();

      // Case 1: PinResource/get returns explicit metrics -> 1 request only, SSR HTML skipped completely
      const appPrimary = makeTestApp({ sql: makeSyncSql('123456789012345678') });
      try {
        const mockPrimaryFetch = createMockFetchRouter([
          {
            match: /PinResource\/get/i,
            json: {
              resource_response: {
                data: {
                  id: '123456789012345678',
                  title: 'Primary PinResource Pasta',
                  repin_count: 64,
                  created_at: 'Mon, 02 Nov 2026 12:00:00 +0000',
                  aggregated_pin_data: { aggregated_stats: { saves: 410 } },
                  pinner: { username: 'pastachef' },
                  pin_join: { visual_annotation: ['Garlic Pasta'] }
                }
              }
            }
          }
        ]);

        await withMockedGlobalFetch(mockPrimaryFetch, async () => {
          const syncRes = await appPrimary.inject({
            method: 'POST',
            url: '/api/pins/123456789012345678/sync',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
          });
          assert.equal(syncRes.statusCode, 200);
          assert.equal(syncRes.json().synced, true);
        });

        assert.equal(mockPrimaryFetch.requests.length, 1, 'POST /api/pins/:id/sync must stop after 1 PinResource/get call when explicit metrics exist');
        assert.match(mockPrimaryFetch.requests[0].url, /PinResource\/get/i);
        assert.equal(
          mockPrimaryFetch.requests.some((r) => /\/pin\/123456789012345678\/?$/i.test(r.url)),
          false,
          'SSR HTML must be skipped when PinResource/get already returns explicit metrics'
        );
      } finally {
        await appPrimary.close();
      }

      // Case 2: PinResource/get lacks explicit metrics -> PinResource runs FIRST, SSR HTML runs strictly as fallback
      const appFallback = makeTestApp({ sql: makeSyncSql('223456789012345678') });
      try {
        const mockFallbackFetch = createMockFetchRouter([
          {
            match: /PinResource\/get/i,
            json: {
              resource_response: {
                data: {
                  id: '223456789012345678',
                  title: 'Structural Only Pin',
                  aggregated_pin_data: {},
                  pinner: { username: 'structchef' },
                  pin_join: {
                    annotations_with_links: {
                      'Garlic Pasta': '/ideas/garlic-pasta/912345678/'
                    }
                  }
                }
              }
            }
          },
          {
            match: /\/pin\/223456789012345678\/?$/i,
            contentType: 'text/html; charset=utf-8',
            text: htmlFixture.replaceAll('70437491132581', '223456789012345678')
          }
        ]);

        await withMockedGlobalFetch(mockFallbackFetch, async () => {
          const syncRes = await appFallback.inject({
            method: 'POST',
            url: '/api/pins/223456789012345678/sync',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
          });
          assert.equal(syncRes.statusCode, 200);
          assert.equal(syncRes.json().synced, true);
        });

        assert.ok(mockFallbackFetch.requests.length >= 2, 'Missing explicit metrics must trigger SSR HTML fallback');
        assert.match(mockFallbackFetch.requests[0].url, /PinResource\/get/i, 'PinResource/get must execute PRIMARY before SSR HTML');
        assert.match(mockFallbackFetch.requests[1].url, /\/pin\/223456789012345678\/?$/i, 'SSR HTML must execute AFTER PinResource/get as fallback');
      } finally {
        await appFallback.close();
      }

      // Phase 4A.1 P0-2 & P2-2: ingest-normalizer URL sanitization, urls-global-saves decode-first, and idx_ump_creator_clean alignment
      const xssIngestSql = createMockSql(() => []);
      await ingestPinsBatch(xssIngestSql, [
        {
          pin_id: '555666777888991',
          title: 'Safe Entity URL',
          destination_url: 'https://example.com/recipe?a=1&amp;b=2',
          save_count: 10
        },
        {
          pin_id: '555666777888992',
          title: 'Encoded XSS URL',
          destination_url: '&#106;avascript:alert(1)',
          save_count: 10
        }
      ], { pillar: 'creator' });
      const xssUmpCall = xssIngestSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
      const xssRows = JSON.parse(String(xssUmpCall.values[0]));
      const safeRow = xssRows.find((r) => r.pin_id === '555666777888991');
      const badRow = xssRows.find((r) => r.pin_id === '555666777888992');
      assert.equal(safeRow.destination_url, 'https://example.com/recipe?a=1&b=2');
      assert.equal(badRow.destination_url, null, 'Encoded javascript: URI must be rejected as null by ingest-normalizer');

      // urls-global-saves GET & POST decode HTML entities BEFORE sanitizeDestinationUrl
      const urlSavesApp = makeTestApp({ sql: createMockSql(() => []) });
      try {
        const badGet = await urlSavesApp.inject({
          method: 'GET',
          url: '/api/urls/global-saves?url=' + encodeURIComponent('&#106;avascript:alert(1)'),
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
        });
        assert.equal(badGet.statusCode, 400, 'GET /api/urls/global-saves must reject entity-encoded javascript: URI');

        const badBatch = await urlSavesApp.inject({
          method: 'POST',
          url: '/api/urls/batch-global-saves',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: { urls: ['&#106;avascript:alert(1)'] }
        });
        assert.equal(badBatch.statusCode, 200);
        assert.equal(badBatch.json().total, 0, 'POST /api/urls/batch-global-saves must drop entity-encoded javascript: URIs');
      } finally {
        await urlSavesApp.close();
      }

      // P2-2: dossier-queries.mjs creator lookup uses REPLACE(COALESCE(creator_username, ''), '@', '')
      const dossierSql = createMockSql((q) => {
        if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
          return [{ pin_id: '555666777888991', title: 'Test', creator_username: '@chef_clean', save_count: 10 }];
        }
        return [];
      });
      await fetchUniversalPinDossier({ sql: dossierSql, pinId: '555666777888991', workspaceId: 1 });
      const creatorJoinCall = dossierSql.calls.find((c) => c.sql.includes('FROM competitor_profiles cp'));
      assert.ok(
        creatorJoinCall?.sql.includes("TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', ''))"),
        'dossier-queries.mjs must use idx_ump_creator_clean expression'
      );
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });

  it('Phase 4A.5 P2-2: sanitizes javascript:, &#106;avascript:, and control-char schemes across GET /api/pins/:pin_id while preserving valid https://i.pinimg.com and relative /chef/board/ URLs', async () => {
    const validImg = 'https://i.pinimg.com/736x/aa/bb/cc/safe-pin.jpg';
    const validAvatar = 'https://i.pinimg.com/280x280_RS/aa/bb/chef.jpg';
    const validBoard = '/chef/board/';
    const validIdea = '/ideas/safe-tag/9876543/';

    // Direct helper coverage
    assert.equal(decodeSafeOptionalUrl('javascript:alert(1)'), null);
    assert.equal(decodeSafeOptionalUrl('&#106;avascript:alert(1)'), null);
    assert.equal(decodeSafeOptionalUrl('java&#x09;script:alert(1)'), null);
    assert.equal(decodeSafeOptionalUrl(validImg), validImg);
    assert.equal(sanitizeWireUrlOrRelativePath('java&#x09;script:alert(1)'), null);
    assert.equal(sanitizeWireUrlOrRelativePath('data:text/html,<script>1</script>'), null);
    assert.equal(sanitizeWireUrlOrRelativePath('vbscript:msgbox(1)'), null);
    assert.equal(sanitizeWireUrlOrRelativePath('/\\evil.com/x'), null);
    assert.equal(sanitizeWireUrlOrRelativePath('//i.pinimg.com/736x/proto.jpg'), 'https://i.pinimg.com/736x/proto.jpg');
    assert.equal(sanitizeWireUrlOrRelativePath(validBoard), validBoard);
    assert.equal(sanitizeWireUrlOrRelativePath(validIdea), validIdea);

    const cleanedMeta = sanitizeDossierSnapMeta({
      pinner: { username: 'chef', full_name: 'Chef &amp; Co', image_small_url: 'javascript:alert(1)', profile_url: '/chef/' },
      board_url: '&#106;avascript:alert(2)',
      board_cover_url: validImg
    });
    assert.equal(cleanedMeta.pinner.full_name, 'Chef & Co');
    assert.equal(cleanedMeta.pinner.image_small_url, undefined);
    assert.equal(cleanedMeta.pinner.profile_url, '/chef/');
    assert.equal(cleanedMeta.board_url, undefined);
    assert.equal(cleanedMeta.board_cover_url, validImg);

    // End-to-end GET /api/pins/:pin_id with poisoned wire columns + metadata
    const xssDossierSql = createMockSql((q) => {
      if (q.includes('WITH pin_workspaces AS')) return [{ owned: true, other_workspace_count: 0 }];
      if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
        return [{
          pin_id: '777888999000111',
          title: 'Poisoned &amp; Pin',
          image_url: '&#106;avascript:alert(1)',
          destination_url: 'java&#x09;script:alert(2)',
          creator_username: 'chef',
          board_name: 'Chef &amp; Board',
          save_count: 120,
          repin_count: 30,
          visual_annotations: ['Boho &amp; Chic', 'Safe Tag'],
          metadata: {
            pinner: {
              username: 'chef',
              full_name: 'Chef &amp; Co',
              image_small_url: 'javascript:alert(3)',
              avatar_url: '&#106;avascript:alert(4)',
              profile_url: 'javascript:alert(5)'
            },
            origin_pinner: { image_large_url: 'data:text/html,xss' },
            board_url: '&#106;avascript:alert(6)',
            board_cover_url: 'javascript:alert(7)',
            board_thumbnail_url: 'java&#x09;script:alert(8)',
            canonical_pin_url: 'javascript:alert(9)',
            seo_canonical_url: '&#106;avascript:alert(10)',
            video_url: 'javascript:alert(11)',
            utm_link: 'javascript:alert(12)',
            tracked_link: '&#106;avascript:alert(13)',
            annotations_with_links: [
              { name: 'Boho &amp; Chic', url: 'javascript:alert(14)', idea_id: '12345' },
              { name: 'Safe Tag', url: validIdea, idea_id: '9876543' }
            ]
          }
        }];
      }
      if (q.includes('FROM competitor_profiles cp')) {
        return [{
          id: 91,
          username: 'chef',
          display_name: 'Chef &amp; Co',
          avatar_url: '&#106;avascript:alert(15)',
          is_active: true,
          metadata: { website_url: 'javascript:alert(16)', image_url: validImg }
        }];
      }
      if (q.includes('FROM keyword_serp_positions')) {
        return [{
          keyword_id: 5,
          keyword_name: 'boho decor',
          rank_position: 3,
          crawled_at: '2026-11-28T10:00:00Z',
          metadata: { pinner: { image_small_url: 'javascript:alert(17)' } }
        }];
      }
      if (q.includes('FROM pins_daily_metrics')) {
        return [{
          snapshot_date: '2026-11-28',
          save_count: 120,
          repin_count: 30,
          metadata: { image_url: 'javascript:alert(18)' }
        }];
      }
      return [];
    });

    const xssApp = makeTestApp({ sql: xssDossierSql });
    try {
      const res = await xssApp.inject({
        method: 'GET',
        url: '/api/pins/777888999000111',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      const wire = JSON.stringify(body);
      assert.equal(/javascript:|&#106;|vbscript:|data:text\/html/i.test(wire), false, 'Pin dossier wire JSON must contain 0 dangerous URL schemes');
      assert.equal(body.creative.image_url, '');
      assert.equal(body.creative.destination_url, '');
      assert.equal(body.creative.metadata.pinner.image_small_url, undefined);
      assert.equal(body.algorithmic_intelligence.board_metrics.board_url, null);
      assert.equal(body.algorithmic_intelligence.board_metrics.cover_url, null);
      assert.equal(body.algorithmic_intelligence.board_metrics.thumbnail_url, null);
      assert.equal(body.pillar_1_creator_context.competitor_profile.avatar_url, null);
      assert.equal(body.pillar_1_creator_context.competitor_profile.metadata.image_url, validImg);
      const bohoAnn = body.creative.visual_annotations_detailed.find((a) => a.name === 'Boho & Chic');
      const safeAnn = body.creative.visual_annotations_detailed.find((a) => a.name === 'Safe Tag');
      assert.equal(bohoAnn.url, undefined);
      assert.equal(safeAnn.url, validIdea);
    } finally {
      await xssApp.close();
    }

    // Safe URLs remain intact end-to-end
    const safeDossierSql = createMockSql((q) => {
      if (q.includes('WITH pin_workspaces AS')) return [{ owned: true, other_workspace_count: 0 }];
      if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
        return [{
          pin_id: '777888999000222',
          title: 'Safe Pin',
          image_url: validImg,
          destination_url: 'https://example.com/recipe',
          creator_username: 'chef',
          board_name: 'Board',
          save_count: 50,
          metadata: {
            pinner: { username: 'chef', image_small_url: validAvatar, profile_url: '/chef/' },
            board_url: validBoard,
            board_cover_url: validImg,
            board_thumbnail_url: validImg
          }
        }];
      }
      if (q.includes('FROM competitor_profiles cp')) {
        return [{ id: 92, username: 'chef', display_name: 'Chef', avatar_url: validAvatar, is_active: true }];
      }
      return [];
    });
    const safeApp = makeTestApp({ sql: safeDossierSql });
    try {
      const res = await safeApp.inject({
        method: 'GET',
        url: '/api/pins/777888999000222',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.creative.image_url, validImg);
      assert.equal(body.creative.metadata.pinner.image_small_url, validAvatar);
      assert.equal(body.algorithmic_intelligence.board_metrics.board_url, validBoard);
      assert.equal(body.algorithmic_intelligence.board_metrics.cover_url, validImg);
      assert.equal(body.pillar_1_creator_context.board_url, validBoard);
      assert.equal(body.pillar_1_creator_context.competitor_profile.avatar_url, validAvatar);
    } finally {
      await safeApp.close();
    }

    // Phase 4A.6 + 4A.8 P2-8: destination_url rejects /relative paths while sanitizeWireUrlOrRelativePath preserves safe /chef/board/
    assert.equal(sanitizeDestinationUrl('/chef/board/'), '');
    assert.equal(sanitizeWireUrlOrRelativePath('/chef/board/'), '/chef/board/');
    assert.equal(sanitizeDestinationUrl('/chef\\evil.com'), '');
    assert.equal(sanitizeDestinationUrl('foo.bar:payload'), '');
    assert.equal(sanitizeDestinationUrl('//i.pinimg.com/736x/ok.jpg'), 'https://i.pinimg.com/736x/ok.jpg');
    assert.equal(sanitizeDestinationUrl('//evil.example.com/xss'), '');
    assert.equal(sanitizeDestinationUrl('//pinterest.co.evil.io/x'), '');
    assert.equal(sanitizeWireUrlOrRelativePath('//i.pinimg.com/736x/ok.jpg'), 'https://i.pinimg.com/736x/ok.jpg');
    assert.equal(sanitizeWireUrlOrRelativePath('//evil.example.com/xss'), null);
    assert.equal(sanitizeWireUrlOrRelativePath('//pinterest.co.evil.io/xss'), null);

    const formattedOkImg = formatPin({ id: '777888999000333', image_url: '//i.pinimg.com/736x/ok.jpg' });
    const formattedBadImg = formatPin({ id: '777888999000334', image_url: '//evil.example.com/xss.jpg' });
    const formattedSpoofImg = formatPin({ id: '777888999000335', image_url: '//pinterest.co.evil.io/xss.jpg' });
    assert.equal(formattedOkImg.image_url, 'https://i.pinimg.com/736x/ok.jpg');
    assert.equal(formattedBadImg.image_url, '');
    assert.equal(formattedSpoofImg.image_url, '');

    const metaWithCheckpoints = sanitizeDossierSnapMeta({
      discovery_board_url: '//evil.example.com/board',
      pin_board_url: '/chef/dinner/',
      idea_url: 'javascript:alert(1)',
      thumbnail_url: '&#106;avascript:alert(1)',
      custom_href: 'vbscript:msgbox(1)',
      intraday_checkpoints: [
        { recorded_at: '2026-11-28T10:00:00Z', metadata: { image_url: '&#106;avascript:alert(1)', thumbnail_url: '&#x6a;avascript:alert(1)', board_url: '/chef/ok/' } }
      ]
    });
    assert.equal(metaWithCheckpoints.discovery_board_url, undefined);
    assert.equal(metaWithCheckpoints.pin_board_url, '/chef/dinner/');
    assert.equal(metaWithCheckpoints.idea_url, undefined);
    assert.equal(metaWithCheckpoints.thumbnail_url, undefined);
    assert.equal(metaWithCheckpoints.custom_href, undefined);
    assert.equal(metaWithCheckpoints.intraday_checkpoints[0].metadata.image_url, undefined);
    assert.equal(metaWithCheckpoints.intraday_checkpoints[0].metadata.thumbnail_url, undefined);
    assert.equal(metaWithCheckpoints.intraday_checkpoints[0].metadata.board_url, '/chef/ok/');

    const badIdeaLink = buildIdeasLink({ fallbackUrl: '&#106;avascript:alert(1)', term: 'boho decor' });
    assert.equal(/javascript:/i.test(badIdeaLink), false);
    assert.match(badIdeaLink, /^https:\/\/www\.pinterest\.com\/ideas\/boho-decor\//);
    const badSlashIdea = buildIdeasLink({ fallbackUrl: '/ideas/boho\\evil/', term: 'boho' });
    assert.equal(badSlashIdea.includes('\\'), false);

    // WS1 ungrouped keyword serp_positions & source_folder_id creator branches in dossier-queries & snapshot-service
    const ws1DossierSql = createMockSql((q) => {
      if (q.includes('WITH pin_workspaces AS')) return [{ owned: true, other_workspace_count: 0 }];
      if (q.includes('FROM universal_master_pins') && q.includes('first_discovered_pillar')) {
        return [{ pin_id: '777888999000444', title: 'WS1 Ungrouped Pin', save_count: 10 }];
      }
      return [];
    });
    await assertPinInWorkspace(ws1DossierSql, '777888999000444', 1);
    const pinWsCte = ws1DossierSql.calls.find((c) => c.sql.includes('WITH pin_workspaces AS'))?.sql || '';
    assert.match(pinWsCte, /SELECT 1 AS wid FROM keyword_serp_positions ksp_ug/i);
    assert.match(pinWsCte, /cp_s\.source_folder_id/i);
    assert.match(pinWsCte, /workspace_watchlist ww_c/i);

    await fetchUniversalPinDossier({ sql: ws1DossierSql, pinId: '777888999000444', workspaceId: 1 });
    const serpQuery = ws1DossierSql.calls.find((c) => c.sql.includes('FROM keyword_serp_positions ksp') && c.sql.includes('vacuum_opportunity_score'))?.sql || '';
    const cpQuery = ws1DossierSql.calls.find((c) => c.sql.includes('FROM competitor_profiles cp'))?.sql || '';
    assert.match(serpQuery, /NOT EXISTS \(\s*SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any\.keyword_id = ksp\.keyword_id/i);
    assert.match(cpQuery, /kf_src\.id = cp\.source_folder_id/i);
  });
});
