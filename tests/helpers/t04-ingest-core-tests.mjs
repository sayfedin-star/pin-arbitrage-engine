/**
 * tests/helpers/t04-ingest-core-tests.mjs
 *
 * Suite 04: ingestPinsBatch Snowflake dedupe, creator_hub gating, and 13 canonical UMP columns + is_hydrated tests.
 */

import assert from 'node:assert/strict';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { createMockSql } from './mock-harness.mjs';

export async function runIngestBatchSnowflakeDedupeTests() {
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
}

export async function runIngestCreatorHubFilterTests() {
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
}

export async function runIngestCanonicalUmpHydrationTests() {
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
  assert.equal(row.is_linkless, false);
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
}
