/**
 * tests/pg16/helpers/pr33-toxic-payload-fortress-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR #33 (`<= 490 NL`, 0 `node:fs`):
 * Proves zero `22021`, `54000`, `22001`, `22003`, `21000`, `22007`, `22008`, `22P02`, `23502`,
 * `23503`, `23514` crashes on hostile live payloads across all 7 fortress pillars:
 *  1. P1-11: Direct `TEXT`/`TEXT[]` bindings with `\u0000` (root `sql`, `tx`, `sql.unsafe`) + `BYTEA` preservation
 *  2. P1-09: 1,024+ 4-byte emoji `destination_url` (`idx_ump_dest_url_prefix`) & >240-char `seed_query` (`workspace_newborn_pins`)
 *  3. P1-10 + P2-28/29: Hostile `ads.txt` (100-char `managerdomain`, 140-char `pub-`, `\u0000` comment) + WHOIS bounds -> `domain_facts`
 *  4. P1-13: Over-length `board_name` (>300), `display_name` (>300), `board_id` (>100) -> `universal_master_pins` / `competitor_boards` / `competitor_profiles`
 *  5. P2-27: Colliding `"kw"` + `"kw\uD800"` + `"kw\u0000"` keyword batch registration without `21000`
 *  6. P1-12: `domain_intelligence_rollup` `LEAST(...)` overflow safety (`pins_per_url`, `avg_saves`, `avg_rank`, `daily_saves_velocity`, NULL `avg_rank`)
 *  7. P2-31: `taxonomy-manifest-planner` `saveHarvestManifestSnapshot` with `\u0000` & lone surrogate without `22P02`
 */

import assert from 'node:assert/strict';

import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import { upsertStagedCandidatesBatch } from '../../../src/modules/newborn/harvester-db.mjs';
import { fetchAndCacheDomainAdNetwork } from '../../../src/modules/domains/ad-network-fetcher.mjs';
import { upsertDomainFactsAdsBatchSql } from '../../../src/modules/domains/domain-facts-batch-upsert.mjs';
import { upsertDomainFactsWhoisBatchSql } from '../../../src/modules/domains/whois-batch-upsert.mjs';
import { refreshDomainIntelligenceRollup } from '../../../src/modules/domains/rollup-refresh-service.mjs';
import { trackCompetitor } from '../../../src/modules/creators/competitors-profile-sync.mjs';
import { upsertCompetitorBoardsBatchTx } from '../../../src/modules/creators/boards-upsert-sql.mjs';
import { batchRegisterKeywords } from '../../../src/modules/keywords/keyword-batch-registration.mjs';
import {
  saveHarvestManifestSnapshot,
  loadHarvestManifestSnapshot
} from '../../../scripts/lib/taxonomy-manifest-planner.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr33_rollback__');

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

async function createIsolatedWorkspace(tx, slug) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 PR33 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

async function proveDirectNulBindingSanitization(sql) {
  const [rootRow] = await sql`
    SELECT ${'alpha\u0000beta'}::text AS clean_text,
           ${['one\u0000two', 'clean']}::text[] AS clean_arr,
           ${Buffer.from([0, 1, 2])}::bytea AS raw_bytes;
  `;
  assert.equal(rootRow.clean_text, 'alphabeta');
  assert.deepEqual(rootRow.clean_arr, ['onetwo', 'clean']);
  assert.deepEqual([...Buffer.from(rootRow.raw_bytes)], [0, 1, 2]);

  const [unsafeRow] = await sql.unsafe('SELECT $1::text AS s, $2::text[] AS arr;', ['u\u0000v', ['x\u0000y']]);
  assert.equal(unsafeRow.s, 'uv');
  assert.deepEqual(unsafeRow.arr, ['xy']);

  await withRolledBackTx(sql, async (tx) => {
    const [txRow] = await tx`
      SELECT ${'tx\u0000ok'}::text AS s, ${['t\u00001', 't2']}::text[] AS arr;
    `;
    assert.equal(txRow.s, 'txok');
    assert.deepEqual(txRow.arr, ['t1', 't2']);
  });
}

async function proveBtreeIndexAndVarcharFortress(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid = await createIsolatedWorkspace(tx, `pr33-fortress-${suffix}`);
    invalidateWorkspaceCaches(wid);
    const [folder] = await tx`
      INSERT INTO public.keyword_folders (workspace_id, name, project_id)
      VALUES (${wid}, 'PR33 Fortress Camp', 'default')
      RETURNING id;
    `;
    const fid = Number(folder.id);

    // P1-09a: 1,024+ 4-byte emoji destination_url into universal_master_pins (idx_ump_dest_url_prefix)
    const emojiUrl = `https://pr33-emoji.example.com/${'🔥'.repeat(1100)}`;
    const emojiPinId = '999833000000000001';
    await ingestPinsBatch(tx, [{
      pin_id: emojiPinId,
      title: 'Emoji URL\u0000 Pin',
      link: emojiUrl,
      save_count: 150,
      is_hydrated: true
    }], { inTransaction: true, skipGuestPromotion: true });

    const [umpEmoji] = await tx`
      SELECT title, destination_url, clean_domain
      FROM public.universal_master_pins
      WHERE pin_id = ${emojiPinId};
    `;
    assert.ok(umpEmoji, 'Emoji destination_url pin must persist cleanly without SQLSTATE 54000');
    assert.equal(umpEmoji.title.includes('\u0000'), false);
    assert.equal(umpEmoji.clean_domain, 'pr33-emoji.example.com');
    assert.ok(Buffer.byteLength(umpEmoji.destination_url.slice(0, 1024), 'utf8') <= 1024);

    // P1-09b: >240-char seed_query + NaN/non-numeric NOT NULL fields into workspace_newborn_pins
    const hugeSeedQuery = `${'🚀'.repeat(400)} ${'longquery'.repeat(80)}`;
    const newbornPinId = '999833000000000002';
    const wnpRes = await upsertStagedCandidatesBatch(tx, [{
      pin_id: newbornPinId,
      title: 'PR33 Huge Seed Query Pin',
      save_count: 200,
      repin_count: 50,
      seed_query: hugeSeedQuery,
      golden_score: Number.NaN,
      snowball_hop: 'bad-hop',
      is_golden_pin: true
    }], { workspaceId: wid, folderId: fid });
    assert.equal(wnpRes.upserted, 1);

    const [wnpRow] = await tx`
      SELECT seed_query, golden_score, snowball_hop
      FROM public.workspace_newborn_pins
      WHERE workspace_id = ${wid} AND pin_id = ${newbornPinId};
    `;
    assert.ok(wnpRow.seed_query && wnpRow.seed_query.length <= 240);
    assert.equal(Number(wnpRow.golden_score), 0);
    assert.equal(Number(wnpRow.snowball_hop), 0);

    // P1-13: Over-length board_name (>300), display_name (>300), board_id (>100) across UMP, boards & profiles
    const creator = await trackCompetitor(tx, {
      username: 'pr33_fortress_creator',
      display_name: `${'D'.repeat(320)}\u0000`,
      workspaceId: wid,
      monthly_reach: 12000,
      profile_views: 25000,
      is_synced: true
    });
    assert.ok(creator?.id, 'Creator profile with >300-char display_name must persist without 22001');
    const [cpRow] = await tx`
      SELECT display_name FROM public.competitor_profiles WHERE id = ${creator.id};
    `;
    assert.ok(cpRow.display_name.length > 0 && cpRow.display_name.length <= 255);
    assert.equal(cpRow.display_name.includes('\u0000'), false);

    const boardRes = await upsertCompetitorBoardsBatchTx(tx, creator.id, [
      {
        board_id: 'b'.repeat(120),
        name: `${'B'.repeat(320)}\u0000`,
        url: 'https://www.pinterest.com/pr33_fortress_creator/long-board/',
        pin_count: 9e12,
        follower_count: Number.POSITIVE_INFINITY,
        last_pinned_at: '+275760-09-13T00:00:00Z',
        board_created_at: '-000001-01-01T00:00:00Z'
      },
      {
        board_id: 'pr33_dup_board',
        name: 'Board A',
        url: 'https://www.pinterest.com/pr33_fortress_creator/board-a/'
      },
      {
        board_id: 'pr33_dup_board\uD800',
        name: 'Board A Duplicate After Strip',
        url: 'https://www.pinterest.com/pr33_fortress_creator/board-a/'
      }
    ], { forceRefresh: true });
    assert.equal(boardRes.syncedCount, 2, 'Over-length board and colliding NUL/surrogate board_id must upsert without 22001/21000');

    const cbRows = await tx`
      SELECT board_id, name FROM public.competitor_boards WHERE competitor_id = ${creator.id};
    `;
    assert.equal(cbRows.every((r) => r.board_id.length <= 64 && r.name.length <= 255), true);

    const longBoardPinId = '999833000000000003';
    await ingestPinsBatch(tx, [{
      pin_id: longBoardPinId,
      title: 'Over-length Board Pin',
      board_id: 'x'.repeat(120),
      board_name: 'N'.repeat(350),
      dominant_color: '#'.repeat(80),
      save_count: 80,
      is_hydrated: true
    }], { inTransaction: true, skipGuestPromotion: true });

    const [umpBoard] = await tx`
      SELECT board_id, board_slug, dominant_color
      FROM public.universal_master_pins
      WHERE pin_id = ${longBoardPinId};
    `;
    assert.ok(umpBoard.board_id.length <= 64);
    assert.ok(umpBoard.board_slug.length <= 256);
    assert.ok(umpBoard.dominant_color.length <= 32);

    // P2-27: Colliding "kw" + "kw\uD800" + "kw\u0000" keyword batch registration without SQLSTATE 21000
    const kwTerm = `pr33 kw dedup ${suffix}`;
    const regRes = await batchRegisterKeywords(tx, {
      keywords: [kwTerm, `${kwTerm}\uD800`, `${kwTerm}\u0000`],
      workspaceId: wid,
      folderId: fid
    });
    assert.equal(regRes.length, 1, 'Colliding lone-surrogate & NUL keywords must collapse to 1 row without 21000');
    assert.equal(regRes[0].keyword, kwTerm);
  });
}

async function proveAdsTxtWhoisRollupAndManifestFortress(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid = await createIsolatedWorkspace(tx, `pr33-domains-${suffix}`);
    invalidateWorkspaceCaches(wid);

    // P1-10: Hostile ads.txt (100-char managerdomain, 140-char pub-, \u0000 comment) -> domain_facts
    const mgr100 = `${'a'.repeat(46)}.${'b'.repeat(40)}.pr33-mgr.com`;
    assert.equal(mgr100.length, 100);
    const hostileAds = [
      '# \u0000UTF16LE\u0000 \uD800 Hostile Header',
      `managerdomain=${mgr100}`,
      `google.com, pub-${'9'.repeat(140)}, DIRECT`
    ].join('\n');

    const savedAd = await fetchAndCacheDomainAdNetwork(tx, 'pr33-hostile-ads.com', {
      forceRefresh: true,
      preverifiedEligible: true,
      throwOnDbError: true,
      fetchAdsTxtFn: async () => ({ ok: true, status: 'resolved', content: hostileAds, httpStatus: 200 })
    });
    assert.ok(savedAd.ad_network.length > 0 && savedAd.ad_network.length <= 64);
    assert.equal(savedAd.ad_manager_domain, mgr100);
    assert.equal(savedAd.primary_pub_id, null);

    await upsertDomainFactsAdsBatchSql(tx, [{
      domain: 'pr33-batch-ads.com',
      ad_network: `${'z'.repeat(120)}\u0000`,
      ad_manager_domain: `${'m'.repeat(300)}\uD800`,
      primary_pub_id: `pub-${'8'.repeat(180)}`,
      ads_txt_status: 's'.repeat(60),
      raw_header_snippet: 'batch\u0000\uD800snip'
    }], { forceRefresh: true });

    // P2-28 & P2-29: Hostile negative age_years & extreme RDAP years into domain_facts via WHOIS batch upsert
    await upsertDomainFactsWhoisBatchSql(tx, [{
      domain: 'pr33-hostile-ads.com',
      domain_created_at: '-000001-01-01T00:00:00Z',
      updated_at_whois: '+275760-09-13T00:00:00Z',
      domain_expires_at: '2026-02-31',
      age_days: 9e12,
      age_years: -1500,
      lookup_source: 's'.repeat(60),
      lookup_status: 'resolved'
    }], { forceRefresh: true });

    const [dfRow] = await tx`
      SELECT ad_network, ad_manager_domain, raw_header_snippet, age_days, age_years, lookup_source, domain_created_at
      FROM public.domain_facts
      WHERE domain = 'pr33-hostile-ads.com';
    `;
    assert.ok(dfRow.ad_network.length <= 64);
    assert.equal(dfRow.raw_header_snippet.includes('\u0000'), false);
    assert.equal(Number(dfRow.age_days), 2147483647);
    assert.equal(Number(dfRow.age_years), 0);
    assert.equal(dfRow.lookup_source.length, 32);
    assert.equal(dfRow.domain_created_at, null);

    // P1-12: domain_intelligence_rollup LEAST(...) overflow safety + NULL-safe avg_rank
    const [kw] = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      VALUES (${`pr33 rollup overflow ${suffix}`}, ${`pr33-rollup-overflow-${suffix}`})
      RETURNING id;
    `;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
    const [folder] = await tx`
      INSERT INTO public.keyword_folders (workspace_id, name, project_id)
      VALUES (${wid}, 'PR33 Overflow Camp', 'default')
      RETURNING id;
    `;

    // Seed 10,005 pins on pr33-overflow.com on 1 URL, each with DAILY_VELOCITY_CAP (25,000) velocity:
    //   pins_per_url = 10,005 (> NUMERIC(6,2) max 9999.99)
    //   daily_saves_velocity = 10,005 * 25,000 = 250,125,000 (> NUMERIC(10,2) max 99,999,999.99)
    //   avg_rank = 1,200 (> NUMERIC(5,2) max 999.99)
    // Separate pr33-saves-ov.com pin proves avg_saves = 5e10 (> NUMERIC(12,2) max 9,999,999,999.99) + NULL avg_rank.
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, domain, clean_domain, destination_url, is_linkless,
        save_count, is_hydrated, daily_save_velocity, delta_saves_24h,
        first_discovered_at, last_scraped_at, pin_status
      )
      SELECT
        (999833100000000000::bigint + g)::text,
        'a',
        'pr33-overflow.com',
        'pr33-overflow.com',
        'https://pr33-overflow.com/m',
        FALSE,
        500000::bigint,
        TRUE,
        25000::double precision,
        25000::bigint,
        NOW() - INTERVAL '3 days',
        NOW(),
        'live'
      FROM generate_series(1, 10005) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
      VALUES (${wid}, ${kw.id}, '999833100000000001', 1200, FALSE, NOW() - INTERVAL '3 days');
    `;
    await tx`
      INSERT INTO public.campaign_tracked_pins (workspace_id, folder_id, pin_id, source_type, is_active, added_at)
      SELECT ${wid}, ${folder.id}, (999833100000000000::bigint + g)::text, 'search', TRUE, NOW() - INTERVAL '3 days'
      FROM generate_series(2, 10005) AS g;
    `;
    // Second domain with 5e10 hydrated saves & 0 SERP ranks proves BOTH avg_saves LEAST(9999999999.99) AND NULL avg_rank
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, domain, clean_domain, destination_url, is_linkless, save_count, is_hydrated, pin_status
      )
      VALUES ('999833200000000001', 'PR33 Unranked High-Saves Pin', 'pr33-saves-ov.com', 'pr33-saves-ov.com', 'https://pr33-saves-ov.com/a', FALSE, 50000000000::bigint, TRUE, 'live');
    `;
    await tx`
      INSERT INTO public.campaign_tracked_pins (workspace_id, folder_id, pin_id, source_type, is_active)
      VALUES (${wid}, ${folder.id}, '999833200000000001', 'search', TRUE);
    `;

    const rollupRes = await refreshDomainIntelligenceRollup(tx, { workspaceId: wid, throwOnError: true });
    assert.equal(rollupRes.success, true);

    const [ovRow] = await tx`
      SELECT pins_per_url, avg_rank, avg_saves, daily_saves_velocity, avg_velocity
      FROM public.domain_intelligence_rollup
      WHERE workspace_id = ${wid} AND domain = 'pr33-overflow.com';
    `;
    assert.equal(Number(ovRow.pins_per_url), 9999.99, 'pins_per_url must clamp cleanly to 9999.99 without 22003');
    assert.equal(Number(ovRow.avg_rank), 999.99, 'avg_rank must clamp cleanly to 999.99 without 22003');
    assert.equal(Number(ovRow.daily_saves_velocity), 99999999.99, 'daily_saves_velocity must clamp cleanly to 99999999.99 without 22003');
    assert.equal(Number(ovRow.avg_velocity), 25000, 'avg_velocity must reflect DAILY_VELOCITY_CAP (25000)');

    const [savesOvRow] = await tx`
      SELECT avg_rank, avg_saves FROM public.domain_intelligence_rollup
      WHERE workspace_id = ${wid} AND domain = 'pr33-saves-ov.com';
    `;
    assert.equal(savesOvRow.avg_rank, null, 'Unranked domain avg_rank must remain NULL (not 999.99)');
    assert.equal(Number(savesOvRow.avg_saves), 9999999999.99, 'avg_saves must clamp cleanly to 9999999999.99 without 22003');

    // P2-31: taxonomy-manifest-planner saveHarvestManifestSnapshot with \u0000 & lone surrogate without 22P02
    const manifestKey = `pr33-manifest-${suffix}`;
    const snapRes = await saveHarvestManifestSnapshot(tx, {
      key: manifestKey,
      country: 'US',
      items: [
        { slug: 'pr33\u0000-slug-\uD800', term: 'PR33 \u0000 Term \uDC00' },
        { slug: 'pr33-slug-', term: 'Duplicate After Strip' }
      ]
    });
    assert.equal(snapRes.saved, true);
    assert.equal(snapRes.count, 1, 'Colliding NUL/surrogate manifest slug must dedup cleanly before save');
    const loaded = await loadHarvestManifestSnapshot(tx, { key: manifestKey, country: 'US' });
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].slug, 'pr33-slug-');
    assert.equal(loaded[0].term.includes('\u0000'), false);
  });
}

export async function runPr33ToxicPayloadFortressPg16Tests(sql) {
  await proveDirectNulBindingSanitization(sql);
  await proveBtreeIndexAndVarcharFortress(sql);
  await proveAdsTxtWhoisRollupAndManifestFortress(sql);
}
