/**
 * tests/234-pr04-dossiers-related-and-settings-ssot.test.mjs
 *
 * PR-04 Wave 2 Behavioral Regression Suite (`<= 450 NL`, zero fs reads):
 * 1. V-21 + P2 #8: Domain Dossier deduped `serp_pin_ids`/`serp_pin_spans` `ws_span` & post-LIMIT `DOMAIN_MASTER`
 * 2. V-13: Domain Dossier per-pin & aggregate nullability (`summary`, `money_urls`, `keyword_monopoly`, `accounts`)
 * 3. V-12: Pin Dossier Pidgets-hydrated trajectory & Newborn fallback nullability
 * 4. V-17 (Backend): Related Pins `IS NOT NULL` SQL filter & `computeSummaryFromNodes` (`top_saves`/`top_velocity`)
 * 5. P2 #5 Autocomplete `domains[].total_saves`, P2 #6 Rollup filter/formatter, P2 #8 `projectWorkspaceSettingsScalars`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  queryDomainSerpPins,
  queryDomainMasterPins
} from '../src/modules/domains/dossier-blueprint-queries.mjs';
import { consolidateDomainPins } from '../src/modules/domains/dossier-blueprint-aggregators.mjs';
import { getDomainDeepDossier } from '../src/modules/domains/dossier-blueprint-service.mjs';
import {
  buildModularFilterAndSortSql,
  formatDomainsLeaderboardResponse
} from '../src/modules/domains/rollup-filter-format.mjs';
import { execComposedSql } from '../src/lib/sql-fragments.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { buildNewbornFallbackMasterRecord } from '../src/modules/pins/dossier-master-record-helpers.mjs';
import { projectCanonicalDailyRow } from '../src/modules/pins/dossier-trajectory.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import {
  buildEmptyRelatedSummary,
  computeSummaryFromNodes
} from '../src/modules/pins/dossier-related-helpers.mjs';
import { queryAutocompleteDomains } from '../src/modules/search/autocomplete-queries.mjs';
import { searchMultiEntityAutocomplete } from '../src/modules/search/autocomplete-service.mjs';
import { projectWorkspaceSettingsScalars } from '../src/routes/workspaces-settings-payload.mjs';
import { DEFAULT_WORKSPACE_SETTINGS } from '../src/modules/workspaces/settings-helpers.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

function flattenFrag(frag) {
  let sqlText = '';
  let values = [];
  execComposedSql((strings, ...vals) => {
    sqlText = strings.join('?');
    values = vals;
    return [];
  }, ['', ''], frag);
  return { sqlText, values };
}

describe('234.1 [V-21 + P2 #8] Domain Dossier Deduped SERP ws_span & Post-LIMIT DOMAIN_MASTER', () => {
  it('computes ws_vel/ws_span ONCE per distinct pin_id in serp_pin_spans and caps all 4 DOMAIN_MASTER branches pre-lateral', async () => {
    const sql = createMockSql(() => []);
    const noopTimeout = (e) => { throw e; };

    await queryDomainSerpPins(sql, { cleanDomain: 'payhip.com', isOrganicVault: false, fId: null, kId: null, wid: 2, guardQueryTimeout: noopTimeout });
    await queryDomainSerpPins(sql, { cleanDomain: 'payhip.com', isOrganicVault: false, fId: null, kId: null, wid: null, guardQueryTimeout: noopTimeout });
    await queryDomainMasterPins(sql, { cleanDomain: 'payhip.com', isOrganicVault: false, fId: null, kId: null, wid: 2, guardQueryTimeout: noopTimeout });
    await queryDomainMasterPins(sql, { cleanDomain: null, isOrganicVault: true, fId: null, kId: null, wid: 2, guardQueryTimeout: noopTimeout });
    await queryDomainMasterPins(sql, { cleanDomain: 'payhip.com', isOrganicVault: false, fId: null, kId: null, wid: null, guardQueryTimeout: noopTimeout });
    await queryDomainMasterPins(sql, { cleanDomain: 'payhip.com', isOrganicVault: false, fId: 14, kId: null, wid: 2, guardQueryTimeout: noopTimeout });

    assert.equal(sql.calls.length, 6);

    for (const idx of [0, 1]) {
      const q = sql.calls[idx].sql;
      assert.match(q, /serp_pin_ids\s+AS\s+MATERIALIZED\s*\([\s\S]*GROUP\s+BY\s+pin_id/i);
      assert.match(q, /serp_pin_spans\s+AS\s+MATERIALIZED\s*\([\s\S]*FROM\s+serp_pin_ids\s+sp[\s\S]*ws_vel[\s\S]*ws_span/i);
      const outerSelect = q.slice(q.lastIndexOf('FROM serp_base sb'));
      assert.match(outerSelect, /JOIN\s+serp_pin_spans\s+sps\s+ON\s+sps\.pin_id\s*=\s*sb\.pin_id/i);
      assert.equal(/LEFT\s+JOIN\s+LATERAL/i.test(outerSelect), false, 'Outer SERP SELECT must NOT re-run LATERAL per un-deduped row');
      assert.equal(/ws_span\./i.test(outerSelect), false);
    }

    for (const idx of [2, 3, 4, 5]) {
      const q = sql.calls[idx].sql;
      const limitPos = q.search(/ORDER\s+BY\s+ump\.save_count\s+DESC\s+NULLS\s+LAST[\s\S]{0,60}LIMIT\s+5000/i);
      const spanPos = q.search(/ws_span\s+ON\s+TRUE/i);
      assert.ok(limitPos > 0 && spanPos > limitPos, `DOMAIN_MASTER branch #${idx - 1} must apply LIMIT 5000 strictly BEFORE ws_span`);
      const tailAfterSpan = q.slice(spanPos);
      assert.equal(/LIMIT\s+5000/i.test(tailAfterSpan), false, `DOMAIN_MASTER branch #${idx - 1} must NOT defer LIMIT 5000 after ws_span`);
    }
  });
});

describe('234.2 [V-13] Domain Dossier Backend Nullability Across Pins & All Aggregates', () => {
  it('emits null per-pin engagement and null group/summary totals on all-unhydrated domains while preserving honest 0 and NULLS LAST', async () => {
    const unhydratedSql = createMockSql((q) => {
      if (q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')) {
        return [
          {
            pin_id: '234100000001', keyword_id: 10, keyword_name: 'clay mug', rank_position: 1, is_displaced: false,
            title: 'Unhydrated Null Pin', destination_url: 'https://unhydsite.com/mug', image_url: 'https://i.pinimg.com/736x/a.jpg',
            creator_username: 'null_maker', saves: null, is_hydrated: false, repins: null, comments: null, shares: null, reactions: null,
            velocity: null, delta_saves_24h: null, delta_repins_24h: null, gains_7d: null
          },
          {
            pin_id: '234100000002', keyword_id: 10, keyword_name: 'clay mug', rank_position: 4, is_displaced: false,
            title: 'Unhydrated Default-0 Pin', destination_url: 'https://unhydsite.com/mug', image_url: 'https://i.pinimg.com/736x/b.jpg',
            creator_username: 'null_maker', saves: 0, is_hydrated: false, repins: null, comments: 0, shares: 0, reactions: 0,
            velocity: null, delta_saves_24h: null, delta_repins_24h: null, gains_7d: null
          }
        ];
      }
      return [];
    });

    const nullDossier = await getDomainDeepDossier(unhydratedSql, 'unhydsite.com', { workspaceId: 2, fastPath: true });
    for (const p of nullDossier.ranked_pins) {
      assert.deepEqual([p.saves, p.repins, p.comments, p.shares, p.reactions], [null, null, null, null, null]);
    }
    assert.deepEqual([
      nullDossier.summary.total_saves, nullDossier.summary.active_total_saves, nullDossier.summary.visual_saves,
      nullDossier.summary.total_repins, nullDossier.summary.total_comments,
      nullDossier.summary.total_shares, nullDossier.summary.total_reactions, nullDossier.summary.avg_saves
    ], [null, null, null, null, null, null, null, null]);
    assert.deepEqual([
      nullDossier.money_urls[0].total_saves, nullDossier.money_urls[0].total_repins,
      nullDossier.money_urls[0].total_comments, nullDossier.money_urls[0].total_shares,
      nullDossier.money_urls[0].total_reactions, nullDossier.money_urls[0].pins, nullDossier.money_urls[0].pin_ids.length
    ], [null, null, null, null, null, undefined, 2]);
    assert.deepEqual([
      nullDossier.keyword_monopoly[0].total_saves, nullDossier.keyword_monopoly[0].active_total_saves,
      nullDossier.keyword_monopoly[0].top_slot_share_pct, nullDossier.keyword_monopoly[0].slots,
      nullDossier.keyword_monopoly[0].slot_refs.length
    ], [null, null, 0, undefined, 2]);
    assert.equal(nullDossier.accounts[0].total_saves, null);
    assert.equal(Buffer.byteLength(JSON.stringify(nullDossier), 'utf8') < 65 * 1024, true);

    // Mixed: one hydrated-0 pin, one Pidgets-hydrated (saves=42, engagement=null), one unhydrated-null account
    const mixedSql = createMockSql((q) => {
      if (q.includes('FROM keyword_serp_positions ksp') && q.includes('LEFT JOIN tracked_keywords tk')) {
        return [
          {
            pin_id: '234100000011', keyword_id: 20, keyword_name: 'linen', rank_position: 2, is_displaced: false,
            title: 'Hydrated Zero Pin', destination_url: 'https://mixsite.com/zero', image_url: 'https://i.pinimg.com/736x/z.jpg',
            creator_username: 'acct_zero', saves: 0, is_hydrated: true, repins: 0, comments: 0, shares: 0, reactions: 0,
            velocity: 0, delta_saves_24h: 0, delta_repins_24h: 0, gains_7d: 0
          },
          {
            pin_id: '234100000012', keyword_id: 21, keyword_name: 'cotton', rank_position: 3, is_displaced: false,
            title: 'Pidgets Pin', destination_url: 'https://mixsite.com/pidgets', image_url: 'https://i.pinimg.com/736x/p.jpg',
            creator_username: 'acct_pidgets', saves: 42, is_hydrated: true, repins: null, comments: null, shares: null, reactions: null,
            velocity: null, delta_saves_24h: null, delta_repins_24h: null, gains_7d: null
          },
          {
            pin_id: '234100000013', keyword_id: 22, keyword_name: 'wool', rank_position: 5, is_displaced: false,
            title: 'Unhydrated Pin', destination_url: 'https://mixsite.com/null', image_url: '',
            creator_username: 'acct_null', saves: null, is_hydrated: false, repins: null, comments: null, shares: null, reactions: null,
            velocity: null, delta_saves_24h: null, delta_repins_24h: null, gains_7d: null
          }
        ];
      }
      return [];
    });

    const mixedDossier = await getDomainDeepDossier(mixedSql, 'mixsite.com', { workspaceId: 2, fastPath: true });
    assert.deepEqual([
      mixedDossier.summary.total_saves, mixedDossier.summary.active_total_saves,
      mixedDossier.summary.total_repins, mixedDossier.summary.total_comments,
      mixedDossier.summary.total_shares, mixedDossier.summary.total_reactions
    ], [42, 42, 0, 0, 0, 0]);
    const pidgetsUrl = mixedDossier.money_urls.find((u) => u.clean_slug === '/pidgets');
    const zeroUrl = mixedDossier.money_urls.find((u) => u.clean_slug === '/zero');
    const nullUrl = mixedDossier.money_urls.find((u) => u.clean_slug === '/null');
    assert.deepEqual([pidgetsUrl.total_saves, pidgetsUrl.total_repins, pidgetsUrl.total_comments, pidgetsUrl.total_shares, pidgetsUrl.total_reactions], [42, null, null, null, null]);
    assert.deepEqual([zeroUrl.total_saves, zeroUrl.total_repins, zeroUrl.total_comments, zeroUrl.total_shares, zeroUrl.total_reactions], [0, 0, 0, 0, 0]);
    assert.deepEqual([nullUrl.total_saves, nullUrl.total_repins, nullUrl.total_comments], [null, null, null]);
    assert.deepEqual(mixedDossier.money_urls.map((u) => u.clean_slug), ['/pidgets', '/zero', '/null'], 'money_urls must sort total_saves NULLS LAST');
    assert.deepEqual(mixedDossier.accounts.map((a) => [a.username, a.total_saves]), [['acct_pidgets', 42], ['acct_zero', 0], ['acct_null', null]], 'accounts must sort total_saves NULLS LAST');

    // Duplicate pin merge upgrades null -> measured 0 and preserves monotonic max
    const merged = consolidateDomainPins({
      serpPins: [{ pin_id: '234100000099', saves: null, is_hydrated: false, comments: null, shares: 5, reactions: null }],
      umpPins: [{ pin_id: '234100000099', saves: 0, is_hydrated: true, comments: 0, shares: 2, reactions: null }]
    });
    const m = merged.pinsMap.get('234100000099');
    assert.deepEqual([m.saves, m.comments, m.shares, m.reactions], [0, 0, 5, null]);
  });
});

describe('234.3 [V-12] Pin Dossier Trajectory & Newborn Fallback Nullability', () => {
  it('keeps Pidgets-hydrated null engagement counts and Newborn fallback null metrics free of 0-coercion', () => {
    // 1. Pidgets-hydrated pin (no trajectoryRows -> synthesized Day-1 baseline from masterRecord)
    const pidgetsSynth = buildUnifiedDossier({
      cleanPinId: '234200000001',
      pin: {
        pin_id: '234200000001', title: 'Pidgets Hydrated', is_hydrated: true,
        save_count: 42, repin_count: null, comment_count: null, share_count: null, reaction_count: null,
        last_scraped_at: '2026-12-08T10:00:00Z', metadata: {}
      },
      trajectoryRows: []
    });
    assert.deepEqual([
      pidgetsSynth.creative.save_count, pidgetsSynth.creative.comment_count,
      pidgetsSynth.creative.share_count, pidgetsSynth.creative.reaction_count
    ], [42, null, null, null]);
    assert.equal(pidgetsSynth.trajectory.daily_rows.length, 1);
    assert.deepEqual([
      pidgetsSynth.trajectory.daily_rows[0].comment_count,
      pidgetsSynth.trajectory.daily_rows[0].share_count,
      pidgetsSynth.trajectory.daily_rows[0].reaction_count
    ], [null, null, null]);

    // 2. Pidgets-hydrated pin with explicit trajectory + intraday checkpoint + legacy unhydrated 0 row
    const pidgetsTraj = buildUnifiedDossier({
      cleanPinId: '234200000002',
      pin: {
        pin_id: '234200000002', title: 'Pidgets Multi-Day', is_hydrated: true,
        save_count: 42, repin_count: null, comment_count: null, share_count: null, reaction_count: null,
        metadata: {
          intraday_snapshots: [{
            id: 'cp-1', snapshot_date: '2026-12-08', recorded_at: '2026-12-08T18:00:00Z',
            save_count: 45, repin_count: null, comment_count: null, share_count: null, reaction_count: null, is_hydrated: true
          }]
        }
      },
      trajectoryRows: [
        { snapshot_date: '2026-12-07', save_count: null, is_hydrated: false, comment_count: 0, share_count: 0, reaction_count: 0 },
        { snapshot_date: '2026-12-08', save_count: 42, is_hydrated: true, comment_count: null, share_count: null, reaction_count: null }
      ]
    });
    assert.deepEqual([pidgetsTraj.creative.comment_count, pidgetsTraj.creative.share_count, pidgetsTraj.creative.reaction_count], [null, null, null]);
    for (const r of pidgetsTraj.trajectory.daily_rows) {
      assert.deepEqual([r.comment_count, r.share_count, r.reaction_count], [null, null, null]);
    }

    // 3. Direct projectCanonicalDailyRow preserves null vs genuine hydrated 0
    const nullRow = projectCanonicalDailyRow({ snapshot_date: '2026-12-08', save_count: 42, comment_count: null, share_count: null, reaction_count: null });
    const zeroRow = projectCanonicalDailyRow({ snapshot_date: '2026-12-08', save_count: 0, is_hydrated: true, comment_count: 0, share_count: 0, reaction_count: 0 });
    assert.deepEqual([nullRow.comment_count, nullRow.share_count, nullRow.reaction_count], [null, null, null]);
    assert.deepEqual([zeroRow.comment_count, zeroRow.share_count, zeroRow.reaction_count], [0, 0, 0]);

    // 4. buildNewbornFallbackMasterRecord with all-null metrics emits null (never 0)
    const fallback = buildNewbornFallbackMasterRecord({
      wnp: {
        pin_id: '234200000003', title: 'Newborn Unhydrated',
        save_count: null, repin_count: null, comment_count: null, share_count: null, reaction_count: null,
        daily_save_delta: null, save_per_day: null, daily_repin_delta: null, repin_per_day: null
      },
      cleanPinId: '234200000003', wnpCreatorUsername: 'maker', wnpBoardName: 'Ideas', wnpAnns: [],
      firstSeenIso: '2026-12-08T00:00:00Z', lastSeenIso: '2026-12-08T00:00:00Z', updatedIso: '2026-12-08T00:00:00Z',
      resolvedIsVideo: false, trueIdeaPin: false, isDeleted: false, resolvedMethod: 'pinterest_platform', mergedMeta: {}
    });
    assert.deepEqual([
      fallback.save_count, fallback.repin_count, fallback.comment_count,
      fallback.share_count, fallback.reaction_count,
      fallback.daily_save_velocity, fallback.daily_repin_velocity
    ], [null, null, null, null, null, null, null]);

    const newbornOnlyDossier = buildUnifiedDossier({
      cleanPinId: '234200000003',
      pin: null,
      newbornContextRow: {
        pin_id: '234200000003', title: 'Newborn Only Stub', is_hydrated: false,
        save_count: null, repin_count: null, comment_count: 0, share_count: 0, reaction_count: 0,
        daily_save_delta: null, save_per_day: null, first_seen_at: '2026-12-08T00:00:00Z'
      }
    });
    assert.deepEqual([
      newbornOnlyDossier.creative.save_count, newbornOnlyDossier.creative.comment_count,
      newbornOnlyDossier.creative.share_count, newbornOnlyDossier.creative.reaction_count,
      newbornOnlyDossier.creative.daily_save_velocity, newbornOnlyDossier.creative.daily_repin_velocity
    ], [null, null, null, null, null, null]);
  });
});

describe('234.4 [V-17 Backend] Related Pins SQL Filter & Summary Aggregator', () => {
  it('excludes NULL save/repin rows on minSaves=0/minRepins=0, avoids COALESCE(MAX, 0), and distinguishes null vs hydrated 0 in summary', async () => {
    const sql = createMockSql(() => [{
      seed_count: 1, has_crawled: true, seed_status: 'crawled', total_related_pins: 2, filtered_total: 2,
      live_fresh_30d_count: 0, linked_count: 2, linkless_count: 0, unique_domains_count: 1, tracked_count: 0,
      top_saves: null, top_velocity: null,
      nodes_json: [
        { candidate_pin_id: '234300000001', seed_pin_id: '234300000099', save_count: null, repin_count: null, daily_save_velocity: null, has_ws_vel: false, domain: 'a.example', is_linkless: false }
      ],
      reverse_edges_json: []
    }]);

    const ctx = await loadPinRelatedPinsContext(sql, '234300000099', {
      workspaceId: 2, minSaves: 0, minRepins: 0
    });
    const q = sql.calls[0].sql;
    assert.match(q, /MAX\(save_count\)::bigint\s+AS\s+top_saves/i);
    assert.equal(/COALESCE\(\s*MAX\(save_count\)\s*,\s*0\s*\)/i.test(q), false);
    assert.match(q, /save_count\s+IS\s+NOT\s+NULL\s+AND\s+save_count\s*>=\s*/i);
    assert.match(q, /repin_count\s+IS\s+NOT\s+NULL\s+AND\s+repin_count\s*>=\s*/i);
    assert.equal(/COALESCE\(\s*save_count\s*,\s*0\s*\)\s*>=/i.test(q), false);
    assert.equal(/COALESCE\(\s*repin_count\s*,\s*0\s*\)\s*>=/i.test(q), false);
    assert.deepEqual([ctx.summary.top_saves, ctx.summary.top_velocity], [null, null]);

    const emptySum = buildEmptyRelatedSummary();
    assert.deepEqual([emptySum.top_saves, emptySum.top_velocity], [null, null]);

    const allNullSum = computeSummaryFromNodes([
      { is_linkless: false, clean_domain: 'a.example', is_tracked: false, save_count: null, daily_save_velocity: null }
    ], 1, 0, null);
    assert.deepEqual([allNullSum.top_saves, allNullSum.top_velocity], [null, null]);

    const zeroHydratedSum = computeSummaryFromNodes([
      { is_linkless: false, clean_domain: 'a.example', is_tracked: false, save_count: 0, daily_save_velocity: 0 },
      { is_linkless: false, clean_domain: 'b.example', is_tracked: false, save_count: null, daily_save_velocity: null }
    ], 2, 0, null);
    assert.deepEqual([zeroHydratedSum.top_saves, zeroHydratedSum.top_velocity], [0, 0]);

    const zeroDbStatsSum = computeSummaryFromNodes([], 1, 0, {
      linked_count: 1, linkless_count: 0, unique_domains_count: 1, tracked_count: 0, top_saves: 0, top_velocity: 0
    });
    assert.deepEqual([zeroDbStatsSum.top_saves, zeroDbStatsSum.top_velocity], [0, 0]);
  });
});

describe('234.5 [P2 #5 / #6 / #8] Autocomplete Domains, Rollup Filter/Format & Settings Scalars', () => {
  it('preserves nullable domain total_saves in Autocomplete SQL/service and Rollup filter/formatter', async () => {
    const acSql = createMockSql((q) => (/FROM all_domain_keys k/i.test(q) ? [
      { domain: 'unhyd-dom.example', is_linkless: false, total_pins: 3, active_serp_pins: 1, total_saves: null, avg_velocity: null },
      { domain: 'zero-dom.example', is_linkless: false, total_pins: 2, active_serp_pins: 1, total_saves: 0, avg_velocity: 0 },
      { domain: 'pos-dom.example', is_linkless: false, total_pins: 4, active_serp_pins: 2, total_saves: '850', avg_velocity: 12.5 }
    ] : []));

    const acOut = await searchMultiEntityAutocomplete(acSql, { query: 'dom', types: 'domains', workspaceId: 2, forceRefresh: true });
    const domQuery = acSql.calls[0].sql;
    assert.match(domQuery, /SUM\(ump\.save_count\)::bigint\s+AS\s+total_saves/i);
    assert.match(domQuery, /COALESCE\(rd\.total_saves,\s*ld\.total_saves\)::bigint\s+AS\s+total_saves/i);
    assert.match(domQuery, /COALESCE\(rd\.total_saves,\s*ld\.total_saves\)\s+DESC\s+NULLS\s+LAST/i);
    assert.equal(/COALESCE\(rd\.total_saves,\s*ld\.total_saves,\s*0\)/i.test(domQuery), false);
    assert.deepEqual(
      acOut.entities.domains.map((d) => [d.domain, d.total_saves]),
      [['unhyd-dom.example', null], ['zero-dom.example', 0], ['pos-dom.example', 850]]
    );

    // Direct queryAutocompleteDomains check
    const rawAcSql = createMockSql(() => []);
    await queryAutocompleteDomains(rawAcSql, { wid: 2, norm: { matchPattern: '%dom%', prefixPattern: 'dom%' }, lim: 5 });
    assert.equal(/SUM\(COALESCE\(ump\.save_count,\s*0\)\)/i.test(rawAcSql.calls[0].sql), false);

    // Rollup modular filter & formatter
    const { sqlText: rollupFilterSql } = flattenFrag(buildModularFilterAndSortSql({
      sourceCteName: 'rollup_src', minSaves: 0, limit: 20, offset: 0
    }));
    assert.match(rollupFilterSql, /s\.total_saves\s+IS\s+NOT\s+NULL\s+AND\s+s\.total_saves::numeric\s*>=/i);
    assert.equal(/COALESCE\(s\.total_saves,\s*0\)/i.test(rollupFilterSql), false);

    const lb = formatDomainsLeaderboardResponse([
      {
        domain: 'null-dom.example', total_pins: 4, total_saves: null, avg_saves: null, total_repins: null,
        daily_saves_velocity: -1, avg_velocity: -1, total_filtered_domains: 2, external_ranked_domains: 2
      },
      {
        domain: 'zero-dom.example', total_pins: 2, total_saves: 0, avg_saves: 0, total_repins: 0,
        daily_saves_velocity: 0, avg_velocity: 0, total_filtered_domains: 2, external_ranked_domains: 2
      }
    ], { page: 1, limit: 20 });
    assert.deepEqual([lb.domains[0].total_saves, lb.domains[0].avg_saves, lb.domains[0].total_repins], [null, null, null]);
    assert.deepEqual([lb.domains[1].total_saves, lb.domains[1].avg_saves, lb.domains[1].total_repins], [0, 0, 0]);
  });

  it('clamps default_serp_top_n to [5, 50], guards Number.isFinite directly, and maintains 17/17 scalar parity', () => {
    assert.equal(projectWorkspaceSettingsScalars({ default_serp_top_n: 100 }, 2).default_serp_top_n, 50);
    assert.equal(projectWorkspaceSettingsScalars({ default_serp_top_n: 1 }, 2).default_serp_top_n, 5);
    assert.equal(projectWorkspaceSettingsScalars({ default_serp_top_n: 0 }, 2).default_serp_top_n, 5);
    assert.equal(projectWorkspaceSettingsScalars({ default_serp_top_n: 'not_a_number' }, 2).default_serp_top_n, 25);
    assert.equal(projectWorkspaceSettingsScalars({ default_serp_top_n: Number.NaN }, 2).default_serp_top_n, 25);
    assert.equal(projectWorkspaceSettingsScalars({ default_serp_top_n: true }, 2).default_serp_top_n, 25);

    const corrupt = projectWorkspaceSettingsScalars({
      max_pin_age_days: 'bad', min_repin_count: -50, retention_days: 5, watchlist_sweep_interval_days: 'oops'
    }, 3);
    assert.deepEqual(
      [corrupt.workspace_id, corrupt.max_pin_age_days, corrupt.min_repin_count, corrupt.retention_days, corrupt.watchlist_sweep_interval_days],
      [3, 30, 0, 30, 7]
    );

    const expectedScalarKeys = Object.keys(DEFAULT_WORKSPACE_SETTINGS).filter((k) => k !== 'pin_graph_rules').sort();
    const projected = projectWorkspaceSettingsScalars({}, 2);
    assert.equal(expectedScalarKeys.length, 17);
    assert.deepEqual(Object.keys(projected).sort(), expectedScalarKeys);
    for (const k of expectedScalarKeys) {
      if (k === 'workspace_id') assert.equal(projected[k], 2);
      else assert.equal(projected[k], DEFAULT_WORKSPACE_SETTINGS[k], `Scalar key '${k}' must match DEFAULT_WORKSPACE_SETTINGS`);
    }
  });
});
