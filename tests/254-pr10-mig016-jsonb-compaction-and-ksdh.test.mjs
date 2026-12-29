/**
 * tests/254-pr10-mig016-jsonb-compaction-and-ksdh.test.mjs
 *
 * Offline Behavioral & Contract Suite for PR-10 Migration 016 (<= 490 NL, LF-only, 0 BOM, 0 node:fs):
 *  (A) 13-key BLOATED_UMP_METADATA_KEYS SSOT vs 25-key FORBIDDEN_UMP_METADATA_KEYS across all 10 writers
 *  (B) 100% lossless annotations_with_links compaction (8 non-standard classes) + /api/pins/:pin_id round-trip
 *  (C) Positional taxonomy tuple diet (related_interests & ideas_pivots) + untouched breadcrumbs + double-pack/unpack
 *  (D) Workspace-expanded KSDH SQL predicates (deletePinAtomicallyInWorkspace & buildPinSerpCampaignsAndNewbornSql)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { validateMigrationContent, splitSqlStatements } from '../scripts/migrate.mjs';
import { formatPin } from '../src/core/pinterest/pins.mjs';
import { BLOATED_UMP_METADATA_KEYS, FORBIDDEN_UMP_METADATA_KEYS, buildRichPinMetadataPayload } from '../src/domain/pin-intelligence-meta.mjs';
import { slimAnnotationsWithLinks, expandAnnotationsWithLinks } from '../src/domain/pin-intelligence-slim.mjs';
import {
  packCompactBreadcrumbs, unpackCompactBreadcrumbs,
  packCompactRelatedInterests, unpackCompactRelatedInterests,
  packCompactIdeasPivots, unpackCompactIdeasPivots
} from '../src/domain/taxonomy-diet.mjs';
import { enrichSerpPinsDeepDna } from '../src/modules/keywords/serp-crawler-deep-dna.mjs';
import { fetchPinterestInterestTaxonomyOutcome } from '../src/modules/keywords/trends-interest.mjs';
import { buildInspectedPinRecord } from '../scripts/lib/keyword-velocity-inspect-record.mjs';
import { prepareFourPillarSyncInput } from '../src/modules/pins/four-pillar-sync-helpers.mjs';
import { executeUmpUpsertBatchSql } from '../src/modules/pins/repository-upsert-sql.mjs';
import { TOAST_BLOAT_ARRAY_LITERAL, executeUmpInsertMissingOnlyBatchSql } from '../src/modules/pins/repository-insert-missing-sql.mjs';
import { upsertMasterCatalogNonDestructiveTx } from '../src/modules/pins/catalog-hydration.mjs';
import { tombstoneMasterPins } from '../src/modules/pins/tombstone.mjs';
import { recheckPinAnnotationsZeroCookie } from '../src/modules/pins/annotations-recheck.mjs';
import { buildPinSerpCampaignsAndNewbornSql } from '../src/modules/pins/dossier-serp-history-sql.mjs';
import { deletePinAtomicallyInWorkspace } from '../src/routes/pins-helpers.mjs';
import { createMockSql, loadMigrationBytes, makeTestApp, makeWsHeaders } from './helpers/mock-harness.mjs';

const DEAD_BOARD_KEYS = ['board_cover_url', 'board_thumbnail_url', 'board_name'];
const EXPECTED_BLOAT_KEYS = [
  'rich_metadata', 'story_pin_data', 'carousel_data', 'embed_data', 'native_pin_stats',
  'pin_join_annotations', 'shopping_data', 'videos', 'images', 'raw_pin',
  'board_cover_url', 'board_thumbnail_url', 'board_name'
];

function assertNoDeadBoardKeys(obj, label) {
  assert.ok(obj && typeof obj === 'object', `${label}: expected object`);
  for (const k of DEAD_BOARD_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(obj, k), false, `${label}: dead key '${k}' must be absent`);
  }
}

function assertSqlStripsDeadBoardKeys(sqlText, label) {
  for (const k of DEAD_BOARD_KEYS) assert.ok(sqlText.includes(`'${k}'`), `${label}: SQL must strip '${k}'`);
}

describe('254A. BLOATED_UMP_METADATA_KEYS (13-Key SSOT) vs FORBIDDEN_UMP_METADATA_KEYS (25-Key Lock)', () => {
  it('locks 13-key BLOATED vs 25-key FORBIDDEN SSOT, 016 DDL hygiene, and all 10 writers preserving live metadata & ump.board_name', async () => {
    assert.equal(FORBIDDEN_UMP_METADATA_KEYS.length, 25);
    assert.equal(BLOATED_UMP_METADATA_KEYS.length, 13);
    assert.deepEqual([...BLOATED_UMP_METADATA_KEYS], EXPECTED_BLOAT_KEYS);
    for (const k of DEAD_BOARD_KEYS) {
      assert.equal(BLOATED_UMP_METADATA_KEYS.includes(k), true);
      assert.equal(FORBIDDEN_UMP_METADATA_KEYS.includes(k), false, `${k} belongs in BLOATED, not 25-key FORBIDDEN`);
    }
    assertSqlStripsDeadBoardKeys(TOAST_BLOAT_ARRAY_LITERAL, 'TOAST_BLOAT_ARRAY_LITERAL');

    // Migration 016 DDL hygiene (0 CRLF, 0 BOM, transactional, DROP INDEX LAST)
    const raw016 = await loadMigrationBytes('016_pg16_jsonb_compaction_and_safe_indexes.sql');
    assert.equal(raw016.filter((b) => b === 13).length, 0);
    assert.equal(raw016[0] === 0xef && raw016[1] === 0xbb && raw016[2] === 0xbf, false);
    const sql016 = raw016.toString('utf8');
    const val016 = validateMigrationContent({ version: '016', filename: '016_pg16_jsonb_compaction_and_safe_indexes.sql', numericPrefix: 16 }, sql016);
    assert.deepEqual([val016.valid, val016.hasConcurrently, val016.skippedStrict], [true, false, false]);
    const stmts016 = splitSqlStatements(sql016.replace(/^\s*--.*$/gm, ''));
    assert.equal(stmts016.length, 5);
    assert.match(stmts016.at(-1).trim(), /^DROP\s+INDEX\s+IF\s+EXISTS\s+public\.idx_ksdh_pin_id$/i);

    const livePinner = { username: 'chef_live', full_name: 'Chef Live', follower_count: 4200 };
    const liveOfficial = { username: 'brand_official', full_name: 'Brand Official', follower_count: 9100 };

    // 1. formatPin
    const fmt = formatPin({
      id: '910100000000000001', title: 'Autumn Pasta Bake', description: 'Main pin body description for pasta.',
      seo_title: 'Distinct SEO Autumn Pasta', seo_description: 'Distinct search meta description for cozy baked pasta.',
      board: { id: '777000111', name: 'Cozy Fall Dinners', url: '/chef_live/cozy-fall-dinners/', cover_image_url: 'https://i.pinimg.com/200x/cover.jpg', image_thumbnail_url: 'https://i.pinimg.com/200x/thumb.jpg' },
      pinner: livePinner, domain_official_user: liveOfficial, aggregated_pin_data: { aggregated_stats: { saves: 250 } }
    });
    assert.deepEqual([fmt.board_name, 'board_cover_url' in fmt, 'board_thumbnail_url' in fmt], ['Cozy Fall Dinners', false, false]);
    assert.deepEqual([fmt.pinner.username, fmt.domain_official_user.username, fmt.seo_title, fmt.seo_description], ['chef_live', 'brand_official', 'Distinct SEO Autumn Pasta', 'Distinct search meta description for cozy baked pasta.']);

    // 2. buildRichPinMetadataPayload
    const richMeta = buildRichPinMetadataPayload(
      {
        pin_id: '910100000000000001', title: 'Autumn Pasta Bake', description: 'Main pin body description for pasta.',
        board_name: 'Cozy Fall Dinners', seo_title: 'Distinct SEO Autumn Pasta', seo_description: 'Distinct search meta description for cozy baked pasta.',
        domain_official_user: liveOfficial,
        metadata: { pinner: livePinner, board_cover_url: 'https://i.pinimg.com/200x/cover.jpg', board_thumbnail_url: 'https://i.pinimg.com/200x/thumb.jpg', board_name: 'Meta Board Dup' }
      },
      { board_cover_url: 'https://i.pinimg.com/200x/old-cover.jpg', board_thumbnail_url: 'https://i.pinimg.com/200x/old-thumb.jpg', board_name: 'Old Meta Board' }
    );
    assertNoDeadBoardKeys(richMeta, 'buildRichPinMetadataPayload');
    assert.deepEqual([richMeta.pinner.username, richMeta.domain_official_user.username, richMeta.seo_title, richMeta.seo_description], ['chef_live', 'brand_official', 'Distinct SEO Autumn Pasta', 'Distinct search meta description for cozy baked pasta.']);

    // 3. enrichSerpPinsDeepDna
    const preparedPins = [{ pin_id: '910100000000000002', title: 'Pin 910100000000000002', board_name: 'Fall Soups', metadata: { pinner: livePinner } }];
    await enrichSerpPinsDeepDna({
      preparedPins, baselineMap: new Map(), baselineSnapshotDate: null, masterCacheMap: new Map(), recomputeVelocityAfterEnrich: () => {},
      fetchPinHybridFn: async () => ({
        ok: true, pinResourceChecked: true,
        pin: {
          pin_id: '910100000000000002', title: 'Roasted Squash Soup', save_count: 340, has_explicit_saves: true,
          board_name: 'Fall Soups', board_cover_url: 'https://i.pinimg.com/cover2.jpg', board_thumbnail_url: 'https://i.pinimg.com/thumb2.jpg',
          seo_title: 'SEO Squash Soup', seo_description: 'SEO description for roasted squash soup.', domain_official_user: liveOfficial
        }
      })
    });
    assertNoDeadBoardKeys(preparedPins[0].metadata, 'enrichSerpPinsDeepDna');
    assert.deepEqual([preparedPins[0].board_name, preparedPins[0].metadata.pinner.username, preparedPins[0].metadata.domain_official_user.username, preparedPins[0].metadata.seo_title, preparedPins[0].metadata.seo_description], ['Fall Soups', 'chef_live', 'brand_official', 'SEO Squash Soup', 'SEO description for roasted squash soup.']);

    // 4. buildInspectedPinRecord
    const inspected = buildInspectedPinRecord(
      { pin_id: '910100000000000003', title: 'Inspected Pin', board_name: 'Original Board', metadata: { board_cover_url: 'https://i.pinimg.com/old-c.jpg', board_thumbnail_url: 'https://i.pinimg.com/old-t.jpg', board_name: 'Old Meta Board' } },
      {
        title: 'Inspected Pin', save_count: 150, has_explicit_saves: true, creator_username: 'chef_live', creator_name: 'Chef Live', creator_followers: 4200,
        domain_official_user: liveOfficial, seo_title: 'Inspected SEO Title', seo_description: 'Inspected SEO Description',
        board: { name: 'Autumn Craft Board' }, board_cover_url: 'https://i.pinimg.com/new-c.jpg', board_thumbnail_url: 'https://i.pinimg.com/new-t.jpg',
        annotations_with_links: [{ name: 'Cozy Boho Kitchen', idea_id: '901122334455', url: '/ideas/cozy-boho-kitchen/901122334455/' }]
      },
      { fetchRes: { ok: true, status: 200 }, isDead: false, pinResourceChecked: true },
      { keyword_id: 10 }
    );
    assert.equal(inspected.board_name, 'Autumn Craft Board');
    assertNoDeadBoardKeys(inspected.extra_meta, 'buildInspectedPinRecord');
    assert.deepEqual([inspected.extra_meta.pinner.username, inspected.extra_meta.domain_official_user.username, inspected.extra_meta.seo_title, inspected.extra_meta.seo_description], ['chef_live', 'brand_official', 'Inspected SEO Title', 'Inspected SEO Description']);
    assert.deepEqual(inspected.extra_meta.annotations_with_links, [{ name: 'Cozy Boho Kitchen', idea_id: '901122334455' }]);

    // 5. prepareFourPillarSyncInput
    const syncIn = prepareFourPillarSyncInput({
      pin_id: '910100000000000004', title: 'Sync Pin', board_name: 'Sync Top Board',
      board_cover_url: 'https://i.pinimg.com/sc.jpg', board_thumbnail_url: 'https://i.pinimg.com/st.jpg',
      pinner: livePinner, domain_official_user: liveOfficial, seo_title: 'Sync SEO Title', seo_description: 'Sync SEO Description',
      saves: 90, has_explicit_saves: true,
      annotations_with_links: [{ name: 'Cozy Boho Kitchen', idea_id: '901122334455', url: 'https://www.pinterest.com/ideas/cozy-boho-kitchen/901122334455/' }]
    }, '910100000000000004');
    assertNoDeadBoardKeys(syncIn.metaToStore, 'prepareFourPillarSyncInput');
    assert.deepEqual([syncIn.metaToStore.pinner.username, syncIn.metaToStore.domain_official_user.username, syncIn.metaToStore.seo_title, syncIn.metaToStore.seo_description], ['chef_live', 'brand_official', 'Sync SEO Title', 'Sync SEO Description']);
    assert.deepEqual(syncIn.metaToStore.annotations_with_links, [{ name: 'Cozy Boho Kitchen', idea_id: '901122334455' }]);

    // 6. executeUmpUpsertBatchSql
    const upsertSql = createMockSql(() => []);
    await executeUmpUpsertBatchSql(upsertSql, [{ pin_id: '910100000000000005', board_name: 'Top Board 5', save_count: 80, metadata: { board_cover_url: 'https://i.pinimg.com/c.jpg', board_thumbnail_url: 'https://i.pinimg.com/t.jpg', board_name: 'Meta 5', pinner: livePinner } }], { isLiveSync: true });
    const upsertCall = upsertSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.ok(upsertCall && upsertCall.sql.includes('cb.board_name'));
    assertSqlStripsDeadBoardKeys(upsertCall.sql, 'executeUmpUpsertBatchSql');

    // 7. executeUmpInsertMissingOnlyBatchSql
    const insMissingSql = createMockSql(() => []);
    await executeUmpInsertMissingOnlyBatchSql(insMissingSql, [{ pin_id: '910100000000000006', board_name: 'Top Board 6', metadata: { board_cover_url: 'https://i.pinimg.com/c.jpg', board_thumbnail_url: 'https://i.pinimg.com/t.jpg', board_name: 'Meta 6', pinner: livePinner } }]);
    const insCall = insMissingSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.ok(insCall && insCall.sql.includes('rb.board_name'));
    assertSqlStripsDeadBoardKeys(insCall.sql, 'executeUmpInsertMissingOnlyBatchSql');

    // 8. upsertMasterCatalogNonDestructiveTx
    const hydSql = createMockSql((q) => (q.includes('INSERT INTO universal_master_pins') ? [{ cnt: 1 }] : []));
    await upsertMasterCatalogNonDestructiveTx(hydSql, [{
      pin_id: '910100000000000007', board_name: 'Hydrated Top Board', save_count: 110, is_hydrated: true,
      pinner: livePinner, domain_official_user: liveOfficial,
      metadata_patch: { board_cover_url: 'https://i.pinimg.com/hc.jpg', board_thumbnail_url: 'https://i.pinimg.com/ht.jpg', board_name: 'Hyd Meta Board', seo_title: 'Hyd SEO Title', seo_description: 'Hyd SEO Description' }
    }], { skipGuestPromotion: true });
    const hydCall = hydSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
    assert.ok(hydCall);
    assertSqlStripsDeadBoardKeys(hydCall.sql, 'upsertMasterCatalogNonDestructiveTx');
    const hydChunk = JSON.parse(String(hydCall.values[0]));
    assert.equal(hydChunk[0].board_name, 'Hydrated Top Board');
    assertNoDeadBoardKeys(hydChunk[0].metadata_patch, 'upsertMasterCatalogNonDestructiveTx payload');
    assert.deepEqual([hydChunk[0].metadata_patch.pinner.username, hydChunk[0].metadata_patch.domain_official_user.username, hydChunk[0].metadata_patch.seo_title, hydChunk[0].metadata_patch.seo_description], ['chef_live', 'brand_official', 'Hyd SEO Title', 'Hyd SEO Description']);

    // 9. tombstoneMasterPins (single + batch)
    const tombSql = createMockSql((q) => (/UPDATE universal_master_pins/i.test(q) ? [{ cnt: 1 }] : []));
    await tombstoneMasterPins(tombSql, { pin_id: '910100000000000008', status: 404 }, { inTransaction: true, displaceSerp: false });
    await tombstoneMasterPins(tombSql, [{ pin_id: '910100000000000009', status: 410 }], { inTransaction: true, displaceSerp: false });
    const tombCalls = tombSql.calls.filter((c) => /UPDATE universal_master_pins/i.test(c.sql));
    assert.equal(tombCalls.length, 2);
    for (const tc of tombCalls) {
      assertSqlStripsDeadBoardKeys(tc.sql, 'tombstoneMasterPins');
      assert.equal(tc.sql.includes("'annotations_with_links'"), false, 'Tombstone must never strip annotations_with_links');
    }

    // 10. recheckPinAnnotationsZeroCookie
    const recheckSql = createMockSql((q) => (/SELECT visual_annotations/i.test(q) ? [{ visual_annotations: [], metadata: { board_cover_url: 'x', board_name: 'y', pinner: livePinner } }] : []));
    const rcRes = await recheckPinAnnotationsZeroCookie({
      sql: recheckSql, pinId: '910100000000000010', workspaceId: 1,
      fetchPinResourceFn: async () => ({
        ok: true,
        pin: {
          pin_id: '910100000000000010', visual_annotations: ['Cozy Boho Kitchen', 'Funny Christmas Games'],
          annotations_with_links: [
            { name: 'Cozy Boho Kitchen', idea_id: '901122334455', url: 'https://www.pinterest.com/ideas/cozy-boho-kitchen/901122334455/' },
            { name: 'Funny Christmas Games', url: '/shopping/funny-christmas-games/925963044688/' }
          ]
        }
      })
    });
    assert.equal(rcRes.ok, true);
    assert.deepEqual(rcRes.annotations_with_links, [
      { name: 'Cozy Boho Kitchen', idea_id: '901122334455', url: '/ideas/cozy-boho-kitchen/901122334455/' },
      { name: 'Funny Christmas Games', url: '/shopping/funny-christmas-games/925963044688/' }
    ]);
    const rcUpd = recheckSql.calls.find((c) => /UPDATE universal_master_pins/i.test(c.sql));
    assert.ok(rcUpd);
    assertSqlStripsDeadBoardKeys(rcUpd.sql, 'recheckPinAnnotationsZeroCookie');
    assert.deepEqual(JSON.parse(String(rcUpd.values[2])).annotations_with_links, [
      { name: 'Cozy Boho Kitchen', idea_id: '901122334455' },
      { name: 'Funny Christmas Games', url: '/shopping/funny-christmas-games/925963044688/' }
    ]);
  });
});

describe('254B. 100% Lossless annotations_with_links Compaction & Pin Dossier Round-Trip', () => {
  it('strips derivable /ideas/ URLs while preserving url on all 8 non-standard classes without fabricating IDs', () => {
    const batch1 = [
      { name: 'Cozy Boho Kitchen', idea_id: '901122334455', url: '/ideas/cozy-boho-kitchen/901122334455/' },
      { name: 'Warm Fall Living', url: 'https://www.pinterest.com/ideas/warm-fall-living/901122334456/' },
      { name: 'Funny Christmas Games', url: '/shopping/funny-christmas-games/925963044688/' },
      { name: 'How To Do Christmas Nail Art', url: '/answers/how-to-do-christmas-nail-art/929927311511/' },
      { name: 'Recette Sant\u00e9', idea_id: '956400406326', url: '/ideas/recette-sant\u00e9/956400406326/' },
      { name: "Libby's Pumpkin Pie Recipe", idea_id: '904045420376', url: '/ideas/libby%27s-pumpkin-pie-recipe/904045420376/' },
      { name: 'Reese\u2019s Christmas Cookies', idea_id: '905611541444', url: '/ideas/reese%E2%80%99s-christmas-cookies/905611541444/' },
      { name: '\u06a9\u0648\u06a9\u06cc', idea_id: '902226605871', url: '/ideas/%DA%A9%D9%88%DA%A9%DB%8C/902226605871/' },
      { name: 'How To Make Perfect Brussels Sprouts', idea_id: '912320156882', url: '/ideas/how-to-make-brussels-sprouts/912320156882/' }
    ];
    const batch2 = [
      { name: 'Simple Fall Christmas Nails', idea_id: '897256120791', url: '/ideas/simple-fall--christmas-nails/897256120791/' },
      { name: 'Fall Soup', idea_id: '12345', url: '/ideas/fall-soup/12345/?utm=1#top' },
      { name: 'Tag Only' }
    ];

    const slim1 = slimAnnotationsWithLinks(batch1);
    assert.deepEqual(slim1, [
      { name: 'Cozy Boho Kitchen', idea_id: '901122334455' },
      { name: 'Warm Fall Living', idea_id: '901122334456' },
      { name: 'Funny Christmas Games', url: '/shopping/funny-christmas-games/925963044688/' },
      { name: 'How To Do Christmas Nail Art', url: '/answers/how-to-do-christmas-nail-art/929927311511/' },
      { name: 'Recette Sant\u00e9', idea_id: '956400406326', url: '/ideas/recette-sant%C3%A9/956400406326/' },
      { name: "Libby's Pumpkin Pie Recipe", idea_id: '904045420376', url: '/ideas/libby%27s-pumpkin-pie-recipe/904045420376/' },
      { name: 'Reese\u2019s Christmas Cookies', idea_id: '905611541444', url: '/ideas/reese%E2%80%99s-christmas-cookies/905611541444/' },
      { name: '\u06a9\u0648\u06a9\u06cc', idea_id: '902226605871', url: '/ideas/%DA%A9%D9%88%DA%A9%DB%8C/902226605871/' },
      { name: 'How To Make Perfect Brussels Sprouts', idea_id: '912320156882', url: '/ideas/how-to-make-brussels-sprouts/912320156882/' }
    ]);
    assert.equal('idea_id' in slim1[2], false, '/shopping/ must NOT fabricate idea_id');
    assert.equal('idea_id' in slim1[3], false, '/answers/ must NOT fabricate idea_id');

    const slim2 = slimAnnotationsWithLinks(batch2);
    assert.deepEqual(slim2, [
      { name: 'Simple Fall Christmas Nails', idea_id: '897256120791', url: '/ideas/simple-fall--christmas-nails/897256120791/' },
      { name: 'Fall Soup', idea_id: '12345', url: '/ideas/fall-soup/12345/?utm=1#top' },
      { name: 'Tag Only' }
    ]);
    assert.deepEqual([slimAnnotationsWithLinks(slim1), slimAnnotationsWithLinks(slim2)], [slim1, slim2]);

    const exp1 = expandAnnotationsWithLinks(slim1, { absolute: true });
    assert.deepEqual(
      [exp1[0].url, exp1[1].url, exp1[2].url, exp1[3].url, exp1[8].url],
      [
        'https://www.pinterest.com/ideas/cozy-boho-kitchen/901122334455/',
        'https://www.pinterest.com/ideas/warm-fall-living/901122334456/',
        'https://www.pinterest.com/shopping/funny-christmas-games/925963044688/',
        'https://www.pinterest.com/answers/how-to-do-christmas-nail-art/929927311511/',
        'https://www.pinterest.com/ideas/how-to-make-brussels-sprouts/912320156882/'
      ]
    );
    const exp2 = expandAnnotationsWithLinks(slim2, { absolute: true });
    assert.deepEqual([exp2[0].url, exp2[1].url, exp2[2]], ['https://www.pinterest.com/ideas/simple-fall--christmas-nails/897256120791/', 'https://www.pinterest.com/ideas/fall-soup/12345/?utm=1#top', { name: 'Tag Only' }]);
  });

  it('reconstructs compacted & non-standard annotations_with_links 100% losslessly via GET /api/pins/:pin_id', async () => {
    const pinId = '910254000000000001';
    const compactAwl = [
      { name: 'Cozy Boho Kitchen', idea_id: '901122334455' },
      { name: 'Funny Christmas Games', url: '/shopping/funny-christmas-games/925963044688/' },
      { name: 'How To Do Christmas Nail Art', url: '/answers/how-to-do-christmas-nail-art/929927311511/' },
      { name: 'How To Make Perfect Brussels Sprouts', idea_id: '912320156882', url: '/ideas/how-to-make-brussels-sprouts/912320156882/' }
    ];
    const mockSql = createMockSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
      if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00Z' }];
      if (/WITH pin_row AS/i.test(q)) {
        return [{
          pin_id: pinId, title: 'Holiday Hosting Guide', domain: 'makerblog.example', clean_domain: 'makerblog.example',
          destination_url: 'https://makerblog.example/holiday', is_linkless: false, board_name: 'Holiday Hosting',
          save_count: 420, repin_count: 85, is_hydrated: true, pin_status: 'live', db_today_utc: '2026-12-28',
          visual_annotations: compactAwl.map((a) => a.name), taxonomy_cache_rows: [], sibling_tag_rows: [],
          metadata: { annotations_with_links: compactAwl, pinner: { username: 'hostchef', full_name: 'Host Chef' }, seo_title: 'Holiday Hosting SEO' }
        }];
      }
      if (/AS daily_serp_history_json/i.test(q)) return [{ serp_json: [], campaigns_json: [], newborn_json: null, daily_serp_history_json: [], popular_pins_history_json: [] }];
      return [];
    });

    const app = makeTestApp({ sql: mockSql });
    try {
      const res = await app.inject({ method: 'GET', url: `/api/pins/${pinId}?refresh=true`, headers: makeWsHeaders(1) });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.success, true);

      const det = new Map(body.creative.visual_annotations_detailed.map((a) => [a.name, a]));
      assert.deepEqual([det.get('Cozy Boho Kitchen')?.url, det.get('Cozy Boho Kitchen')?.idea_id], ['https://www.pinterest.com/ideas/cozy-boho-kitchen/901122334455/', '901122334455']);
      assert.deepEqual([det.get('Funny Christmas Games')?.url, det.get('Funny Christmas Games')?.idea_id ?? null], ['https://www.pinterest.com/shopping/funny-christmas-games/925963044688/', null]);
      assert.deepEqual([det.get('How To Do Christmas Nail Art')?.url, det.get('How To Do Christmas Nail Art')?.idea_id ?? null], ['https://www.pinterest.com/answers/how-to-do-christmas-nail-art/929927311511/', null]);
      assert.deepEqual([det.get('How To Make Perfect Brussels Sprouts')?.url, det.get('How To Make Perfect Brussels Sprouts')?.idea_id], ['https://www.pinterest.com/ideas/how-to-make-brussels-sprouts/912320156882/', '912320156882']);

      const cat = new Map(body.seo.pin_category_rows.map((r) => [r.term, r]));
      assert.deepEqual(
        [cat.get('Cozy Boho Kitchen')?.idea_url, cat.get('How To Make Perfect Brussels Sprouts')?.idea_url, cat.get('Funny Christmas Games')?.idea_url, cat.get('How To Do Christmas Nail Art')?.idea_url],
        ['https://www.pinterest.com/ideas/cozy-boho-kitchen/901122334455/', 'https://www.pinterest.com/ideas/how-to-make-brussels-sprouts/912320156882/', 'https://www.pinterest.com/ideas/funny-christmas-games/', 'https://www.pinterest.com/ideas/how-to-do-christmas-nail-art/']
      );
    } finally {
      await app.close();
    }
  });
});

describe('254C. Positional Taxonomy Tuple Diet (taxonomy-diet.mjs)', () => {
  it('round-trips standard/non-standard/missing-ID/entity-encoded tuples, preserves breadcrumbs objects, and is double-pack/unpack idempotent', async () => {
    const rawRel = [
      { name: 'Food &amp; Drink', id: '900101', url: '/ideas/food-drink/900101/' },
      { name: 'Bare Interest' },
      { name: 'Custom Alias', id: '900102', url: '/ideas/editorial-slug/900102/' },
      { name: 'Shopping Hub', url: '/shopping/holiday-gifts/900103/' },
      { name: 'Double &amp;amp; Amp', id: '900104', url: '/ideas/double-amp-amp/900104/' }
    ];
    const packedRel = packCompactRelatedInterests(rawRel);
    assert.deepEqual(packedRel, [
      ['Food &amp; Drink', '900101'], ['Bare Interest'],
      ['Custom Alias', '900102', '/ideas/editorial-slug/900102/'],
      ['Shopping Hub', null, '/shopping/holiday-gifts/900103/'],
      ['Double &amp;amp; Amp', '900104']
    ]);
    assert.deepEqual(packCompactRelatedInterests(packedRel), packedRel, 'related_interests double-pack idempotency');

    const rawUnpackRel = unpackCompactRelatedInterests(packedRel, { decode: false });
    assert.deepEqual([rawUnpackRel[0].name, rawUnpackRel[0].url, rawUnpackRel[1].id, rawUnpackRel[1].url], ['Food &amp; Drink', '/ideas/food-drink/900101/', '', '/ideas/bare-interest/']);
    assert.deepEqual([rawUnpackRel[2].url, rawUnpackRel[3].id, rawUnpackRel[3].url], ['/ideas/editorial-slug/900102/', '', '/shopping/holiday-gifts/900103/']);
    assert.deepEqual(unpackCompactRelatedInterests(rawUnpackRel, { decode: false }), rawUnpackRel, 'related_interests double-unpack idempotency');
    const decRel = unpackCompactRelatedInterests(packedRel, { decode: true });
    assert.deepEqual([decRel[0].name, decRel[4].name], ['Food & Drink', 'Double &amp; Amp']);

    const rawPivots = [
      { label: 'Boho &amp; Cozy', full_name: 'Boho &amp; Cozy', url: '/ideas/boho-cozy/900201/' },
      { label: 'Short Label', full_name: 'Full Expanded &amp; Name', url: '/ideas/full-expanded-name/900202/' },
      { label: 'No ID Pivot', full_name: 'No ID Full Name' },
      { label: 'Same Label Q', full_name: 'Same Label Q', url: '/ideas/same-label-q/900203/?q=1#h' },
      { label: 'Distinct NonStd', full_name: 'Distinct Full', url: '/ideas/editorial-piv/900204/' },
      { label: 'Answers Pivot', full_name: 'Answers Pivot', url: '/answers/how-to-paint/900205/' },
      'Plain String Pivot'
    ];
    const packedPiv = packCompactIdeasPivots(rawPivots);
    assert.deepEqual(packedPiv, [
      ['Boho &amp; Cozy', '900201'],
      ['Short Label', '900202', 'Full Expanded &amp; Name'],
      ['No ID Pivot', null, 'No ID Full Name'],
      ['Same Label Q', '900203', null, '/ideas/same-label-q/900203/?q=1#h'],
      ['Distinct NonStd', '900204', 'Distinct Full', '/ideas/editorial-piv/900204/'],
      ['Answers Pivot', null, null, '/answers/how-to-paint/900205/'],
      ['Plain String Pivot']
    ]);
    assert.deepEqual(packCompactIdeasPivots(packedPiv), packedPiv, 'ideas_pivots double-pack idempotency');

    const rawUnpackPiv = unpackCompactIdeasPivots(packedPiv, { decode: false });
    assert.deepEqual(rawUnpackPiv[0], { label: 'Boho &amp; Cozy', full_name: 'Boho &amp; Cozy', url: '/ideas/boho-cozy/900201/', id: '900201' });
    assert.deepEqual(rawUnpackPiv[1], { label: 'Short Label', full_name: 'Full Expanded &amp; Name', url: '/ideas/full-expanded-name/900202/', id: '900202' });
    assert.deepEqual(rawUnpackPiv[5], { label: 'Answers Pivot', full_name: 'Answers Pivot', url: '/answers/how-to-paint/900205/', id: '' });
    assert.deepEqual(unpackCompactIdeasPivots(rawUnpackPiv, { decode: false }), rawUnpackPiv, 'ideas_pivots double-unpack idempotency');
    assert.equal(unpackCompactIdeasPivots(packedPiv, { decode: true })[1].full_name, 'Full Expanded & Name');

    // Breadcrumbs MUST remain object shape (never positional arrays)
    const packedBc = packCompactBreadcrumbs([
      { name: 'Home Decor', id: '910001', url: 'https://www.pinterest.com/ideas/home-decor/910001/' },
      { name: 'Living Room', id: '910002', url: 'https://www.pinterest.com/ideas/custom-living/910002/' }
    ]);
    assert.equal(Array.isArray(packedBc[0]), false, 'packCompactBreadcrumbs must keep object elements');
    assert.deepEqual(packedBc, [{ name: 'Home Decor', id: '910001' }, { name: 'Living Room', id: '910002', url: 'https://www.pinterest.com/ideas/custom-living/910002/' }]);
    assert.equal(unpackCompactBreadcrumbs(packedBc).seo_breadcrumb_links[0].url, 'https://www.pinterest.com/ideas/home-decor/910001/');

    // Double-unpack through trends-cache -> hydrateMappedFromTaxonomyCache (via fetchPinterestInterestTaxonomyOutcome)
    const taxSql = createMockSql((q) => (/FROM pinterest_interest_taxonomy/i.test(q) ? [{
      slug: 'autumn-decor', mapped: true, interest_id: '9111222', name: 'Autumn Decor', url_name: 'autumn-decor',
      canonical_url: 'https://www.pinterest.com/ideas/autumn-decor/9111222/', search_volume: 55000, has_explicit_volume: true,
      breadcrumbs: packedBc, related_interests: packedRel, ideas_pivots: packedPiv,
      updated_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400_000).toISOString()
    }] : []));
    const out = await fetchPinterestInterestTaxonomyOutcome('Autumn Decor', { sql: taxSql, country: 'US', persistExpansions: false });
    assert.deepEqual([out.outcome, out.cached], ['mapped', true]);
    assert.deepEqual(out.data.seo_related_objects, rawUnpackRel);
    assert.deepEqual(out.data.ideas_pivots, rawUnpackPiv);
  });
});

describe('254D. Workspace-Expanded KSDH SQL Predicates (0 Unindexed pin_id-Only Queries)', () => {
  it('emits SARGable workspace_id predicates on deletePinAtomicallyInWorkspace sole-owner & buildPinSerpCampaignsAndNewbornSql', async () => {
    const pinId = '910254000000000099';
    const delSql = createMockSql((q) => {
      if (/FOR UPDATE/i.test(q)) return [{ pin_id: pinId }];
      if (/other_workspace_count/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      return [];
    });
    const delRes = await deletePinAtomicallyInWorkspace(delSql, pinId, 2);
    assert.equal(delRes.isSoleOwner, true);

    const ksdhDeletes = delSql.calls.filter((c) => /DELETE\s+FROM\s+keyword_serp_daily_history/i.test(c.sql));
    assert.equal(ksdhDeletes.length, 1, 'Sole-owner delete must execute only the single caller-WS KSDH delete (0 dead cross-WS 2nd delete)');
    assert.match(ksdhDeletes[0].sql, /WHERE\s+workspace_id\s*=\s*\$\d+\s+AND\s+pin_id\s*=\s*\$\d+/i);
    const ownerCheck = delSql.calls.find((c) => /other_workspace_count/i.test(c.sql));
    assert.match(ownerCheck?.sql || '', /FROM\s+keyword_serp_daily_history\s+ksdh\s+WHERE\s+ksdh\.workspace_id\s*=\s*ANY\s*\(\s*ARRAY\s*\(\s*SELECT\s+id\s+FROM\s+(?:public\.)?workspaces\s+WHERE\s+id\s*<>\s*\$\d+\s*\)\s*\)\s+AND\s+ksdh\.pin_id\s*=\s*\$\d+/i);
    for (const c of ksdhDeletes) assert.equal(/WHERE\s+pin_id\s*=/i.test(c.sql), false, 'Zero unindexed pin_id-only KSDH DELETE queries allowed');

    // buildPinSerpCampaignsAndNewbornSql with cleanWid = 2
    const wid2Sql = createMockSql(() => []);
    await buildPinSerpCampaignsAndNewbornSql(wid2Sql, pinId, 2);
    const dshWid2 = wid2Sql.calls[0].sql.match(/daily_serp_hist\s+AS\s*\(([\s\S]*?)popular_pins_hist\s+AS/i)?.[1] || '';
    assert.ok(dshWid2.length > 0, 'Must contain daily_serp_hist CTE');
    assert.match(dshWid2, /WHERE\s+ksdh\.workspace_id\s*=\s*\$\d+\s+AND\s+ksdh\.pin_id\s*=\s*\$\d+/i);
    assert.match(dshWid2, /ON\s+ksdh\.workspace_id\s*=\s*\$\d+\s+AND\s+ksdh\.image_signature\s*=\s*ts\.image_signature\s+AND\s+ksdh\.pin_id\s+IS\s+NULL/i);
    assert.equal(/IS\s+NULL\s+OR\s+ksdh\.workspace_id/i.test(dshWid2), false);

    // buildPinSerpCampaignsAndNewbornSql with cleanWid = null
    const nullWidSql = createMockSql(() => []);
    await buildPinSerpCampaignsAndNewbornSql(nullWidSql, pinId, null);
    const dshNull = nullWidSql.calls[0].sql.match(/daily_serp_hist\s+AS\s*\(([\s\S]*?)popular_pins_hist\s+AS/i)?.[1] || '';
    assert.ok(dshNull.length > 0);
    assert.match(dshNull, /WHERE\s+ksdh\.workspace_id\s*=\s*ANY\s*\(\s*ARRAY\s*\(\s*SELECT\s+id\s+FROM\s+workspaces\s*\)\s*\)\s+AND\s+ksdh\.pin_id\s*=\s*\$\d+/i);
    assert.match(dshNull, /ON\s+ksdh\.workspace_id\s*=\s*ANY\s*\(\s*ARRAY\s*\(\s*SELECT\s+id\s+FROM\s+workspaces\s*\)\s*\)\s+AND\s+ksdh\.image_signature\s*=\s*ts\.image_signature\s+AND\s+ksdh\.pin_id\s+IS\s+NULL/i);
    assert.equal(/IS\s+NULL\s+OR\s+ksdh\.workspace_id/i.test(dshNull), false);
  });
});
