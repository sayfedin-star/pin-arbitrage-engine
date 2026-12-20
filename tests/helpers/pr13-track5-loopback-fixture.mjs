/**
 * tests/helpers/pr13-track5-loopback-fixture.mjs
 *
 * Offline multi-workspace SQL fixture for Track 5 V6 live read-only verifier loopback tests:
 * - WS 1 ("Alpha Auth Workspace"): populated authenticated profile (real AES-256-GCM enc:v1: cookie),
 *   campaign folder #11, keyword #31, external + linkless ("uploaded by user") domains with partial
 *   enrichment coverage, and a 65-annotation / 4-campaign Pin Dossier.
 * - WS 2 ("Empty Cookie-Less Workspace"): 0 campaigns, 0 keywords, 0 creators, 0 domains, 0 pins, no cookie.
 */

import { encryptSecret, buildWorkspaceCookieAad } from '../../src/lib/secret-crypto.mjs';
import { createMockSql, TEST_ENCRYPTION_KEY_HEX } from './mock-harness.mjs';

export const TRACK5_POPULATED_PIN_ID = '1098245059167667976';

export function buildMultiWorkspaceV6MockSql() {
  const encCookie = encryptSecret('_pinterest_sess=v6-test-secret-token-xyz', {
    aad: buildWorkspaceCookieAad(1),
    env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
  });
  const annotations65 = Array.from({ length: 65 }, (_, i) => `Boho Kitchen Tag ${i + 1}`);
  const campaigns4 = [
    { folder_id: 11, folder_name: 'Q4 Boho Lighting', folder_color: '#0f172a', source_type: 'manual', membership_type: 'tracked', can_remove: true },
    { folder_id: 12, folder_name: 'Kitchen Decor Picks', folder_color: '#334155', source_type: 'serp', membership_type: 'cluster_serp', can_remove: false },
    { folder_id: 13, folder_name: 'Organic Winner Vault', folder_color: '#475569', source_type: 'newborn', membership_type: 'tracked', can_remove: true },
    { folder_id: 14, folder_name: 'High Velocity Watch', folder_color: '#64748b', source_type: 'related', membership_type: 'tracked', can_remove: true }
  ];

  return createMockSql((q, vals) => {
    const reqWid = Number(vals.find((v) => v === 1 || v === 2) || 1);

    if (/^\s*SELECT\s+1\b/i.test(q)) return [{ alive: 1 }];

    // 1. Domain enrichment rollup status stats (WHOIS & ads.txt)
    if (q.includes('AS checked_domains') || q.includes('AS total_checked')) {
      return reqWid === 1
        ? [{ total_domains: 4, checked_domains: 2, total_checked: 2, resolved_domains: 2, failed_domains: 0, unchecked_domains: 2, percent_complete: 50, has_watchlist_restriction: false }]
        : [{ total_domains: 0, checked_domains: 0, total_checked: 0, resolved_domains: 0, failed_domains: 0, unchecked_domains: 0, percent_complete: 0, has_watchlist_restriction: false }];
    }

    // 2. Domain leaderboard (external + organic linkless separation)
    if (q.includes('WITH rollup_union AS')) {
      if (reqWid === 2) return [];
      const linklessRow = {
        domain: null, clean_domain: null, is_linkless: true,
        total_pins: 5, unique_urls: 0, pins_per_url: null, active_serp_pins: 2, top3_pins: 1, top10_pins: 2,
        rank_11_50_pins: 0, displaced_pins: 0, visibility_score: 40, total_saves: 1200, avg_saves: 240, total_repins: 90,
        daily_saves_velocity: 9.2, avg_velocity: 9.2, accounts_count: 1, sample_accounts: ['organic_pinner'],
        age_days: null, age_years: null, age_status: 'organic_unlinked', ad_network: 'organic_unlinked', ads_txt_status: 'organic_unlinked',
        total_filtered_domains: 1, external_ranked_domains: 0, global_top10_slots: 0, top5_global_slots: 0,
        baby_giants_count: 0, multi_account_domains_count: 0, global_avg_multiplier: null
      };
      if (q.includes('FROM workspace_linkless_rollup wlr') && !q.includes('FROM domain_intelligence_rollup r')) return [linklessRow];
      const extRow = {
        domain: 'bohokitchen.com', clean_domain: 'bohokitchen.com', is_linkless: false,
        total_pins: 22, unique_urls: 11, pins_per_url: 2.0, active_serp_pins: 8, top3_pins: 3, top10_pins: 6,
        rank_11_50_pins: 2, displaced_pins: 0, visibility_score: 120, total_saves: 8400, avg_saves: 381, total_repins: 710,
        daily_saves_velocity: 26.5, avg_velocity: 26.5, accounts_count: 2, sample_accounts: ['boho_chef'],
        age_days: 540, age_years: 1.48, age_status: 'resolved', ad_network: 'mediavine', ads_txt_status: 'verified',
        total_filtered_domains: 2, external_ranked_domains: 1, global_top10_slots: 6, top5_global_slots: 6,
        baby_giants_count: 1, multi_account_domains_count: 1, global_avg_multiplier: 2.0
      };
      if (!q.includes('FROM workspace_linkless_rollup wlr')) {
        return [{ ...extRow, total_filtered_domains: 1 }];
      }
      return [extRow, { ...linklessRow, total_filtered_domains: 2, external_ranked_domains: 1, global_top10_slots: 6, top5_global_slots: 6, baby_giants_count: 1, multi_account_domains_count: 1, global_avg_multiplier: 2.0 }];
    }

    // 3. Pin Dossier provenance, visibility & master record (65 annotations, 4 untruncated campaigns)
    if (q.includes('AS campaigns_json')) {
      return reqWid === 1
        ? [{ serp_json: [{ keyword_id: 31, keyword_name: 'boho kitchen', rank_position: 3, is_displaced: false }], campaigns_json: campaigns4, newborn_json: null }]
        : [{ serp_json: [], campaigns_json: [], newborn_json: null }];
    }
    if (q.includes('FROM visible_links')) {
      return reqWid === 1 && vals.includes(TRACK5_POPULATED_PIN_ID)
        ? [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }]
        : [{ owned: false, anchor_ts: null }];
    }
    if (q.includes('AS allowed') && q.includes('universal_master_pins')) {
      return [{ allowed: reqWid === 1 }];
    }
    if (q.includes('WITH serp_base AS MATERIALIZED') && reqWid === 1 && vals.includes('bohokitchen.com')) {
      return [{
        pin_id: TRACK5_POPULATED_PIN_ID, keyword_id: 31, keyword_name: 'boho kitchen', keyword_slug: 'boho-kitchen',
        rank_position: 3, prev_rank_position: 5, guest_rank_position: 3, prev_guest_rank_position: 4,
        last_known_rank: 3, last_known_guest_rank: 3, serp_presence: 'both', is_displaced: false, displaced_date: null,
        first_seen_at: '2026-12-01T00:00:00.000Z', vacuum_opportunity_score: 72,
        title: 'Boho Kitchen Pendant Light', clean_domain: 'bohokitchen.com', destination_url: 'https://bohokitchen.com/pendant',
        is_linkless: false, is_repin: false, is_hydrated: true, creator_username: 'boho_chef',
        save_count: 920, repin_count: 145, daily_save_velocity: 19.5, delta_saves_24h: 19, gains_7d: 110,
        image_url: 'https://i.pinimg.com/736x/aa/bb/pendant.jpg', visual_annotations: ['Boho Kitchen', 'Pendant Light'], metadata: {}
      }];
    }
    if (q.includes('FROM universal_master_pins') && vals.includes(TRACK5_POPULATED_PIN_ID)) {
      return [{
        pin_id: TRACK5_POPULATED_PIN_ID, title: 'Boho Kitchen Pendant Light', description: 'Warm rattan pendant',
        domain: 'bohokitchen.com', clean_domain: 'bohokitchen.com', destination_url: 'https://bohokitchen.com/pendant',
        is_linkless: false, is_repin: false, is_hydrated: true, is_deleted: false,
        creator_username: 'boho_chef', pinner_username: 'boho_chef',
        save_count: 920, repin_count: 145, daily_save_velocity: 19.5,
        visual_annotations: annotations65, metadata: {}
      }];
    }
    if (q.includes('COALESCE(ump.is_linkless, FALSE) = TRUE') && q.includes('ump.clean_domain IS NULL') && !q.includes('FROM keyword_folders') && !q.includes('daily_save_velocity')) {
      return reqWid === 1
        ? [{ pin_id: '900000000001', title: 'Organic Upload Pin', save_count: 400, repin_count: 35, total_pins: 5, active_serp_pins: 2, total_saves: 1200 }]
        : [];
    }

    // 4. Workspaces, Folders, Taxonomy & Keywords
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Alpha Auth Workspace', slug: 'alpha-auth', icon: 'briefcase', is_default: true, campaign_count: 1, folders_count: 1 },
        { id: 2, name: 'Empty Cookie-Less Workspace', slug: 'empty-guest', icon: 'compass', is_default: false, campaign_count: 0, folders_count: 0 }
      ];
    }
    if (q.includes('FROM workspaces') && q.includes('WHERE id =')) {
      const wid = Number(vals[0]);
      if (wid === 1) return [{ id: 1, name: 'Alpha Auth Workspace', slug: 'alpha-auth', is_default: true }];
      if (wid === 2) return [{ id: 2, name: 'Empty Cookie-Less Workspace', slug: 'empty-guest', is_default: false }];
      return [];
    }
    if (q.includes('AS row_kind')) {
      return reqWid === 1
        ? [{ row_kind: 'counts', all_count: 2, active_serp_count: 2, displaced_vault_count: 0, newborn_count: 0, related_count: 0, zero_annotation_pins_count: 0 }]
        : [];
    }
    if (q.includes('FROM keyword_folders') && q.includes('WHERE id =')) {
      const fid = Number(vals[0]);
      const wid = Number(vals[1] ?? 1);
      return fid === 11 && wid === 1 ? [{ id: 11, workspace_id: 1, name: 'Q4 Boho Lighting', metadata: {}, pin_graph_seeds_count: 0 }] : [];
    }
    if (q.includes('FROM keyword_folders')) {
      return reqWid === 1
        ? [{ id: 11, workspace_id: 1, name: 'Q4 Boho Lighting', description: '', color: '#0f172a', metadata: {}, keyword_count: 1, pin_graph_seeds_count: 0 }]
        : [];
    }
    if (q.includes('FROM workspace_cookie_pool')) {
      if (reqWid === 2) return [];
      return [{
        id: 1, workspace_id: 1, label: 'Alpha Primary', cookie_enc: encCookie,
        is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-10T00:00:00.000Z',
        cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: '2026-12-10',
        auth_daily_requests: 0, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-10T00:00:00.000Z'
      }];
    }
    if (q.includes('FROM workspace_settings')) {
      if (reqWid === 2) {
        return [{
          workspace_id: 2, min_repin_count: 10, default_serp_top_n: 25, default_country: 'US',
          watchlist_sweep_interval_days: 7, guest_only_discovery: true,
          auth_max_concurrent_shards_per_cookie: 4,
          extraction_targets: { boards: { max_boards_per_keyword: 8, enabled: true } },
          pin_graph_rules: { min_repins: 150, max_pages: 10 }
        }];
      }
      return [{
        workspace_id: 1, min_repin_count: 5, default_serp_top_n: 20, default_country: 'US',
        watchlist_sweep_interval_days: 7, guest_only_discovery: false,
        auth_max_concurrent_shards_per_cookie: 4,
        extraction_targets: { boards: { max_boards_per_keyword: 12, enabled: true } },
        pin_graph_rules: { min_repins: 200, max_pages: 20 }
      }];
    }
    if (/WITH kw_workspaces AS|BOOL_OR\(wid\s*=/i.test(q)) {
      return reqWid === 1 ? [{ owned: true, other_workspace_count: 0 }] : [{ owned: false, other_workspace_count: 1 }];
    }
    if (q.includes('WITH paged_keywords AS')) {
      return reqWid === 1 ? [{ id: 31, keyword: 'boho kitchen', category: 'Home', active_pin_count: 25, is_active: true }] : [];
    }
    if (q.includes('FROM tracked_keywords tk') && q.includes('WHERE tk.id =')) {
      return reqWid === 1 ? [{ keyword_id: 31, term: 'boho kitchen', canonical_keyword: 'boho kitchen', slug: 'boho-kitchen' }] : [];
    }
    if (q.includes('FROM workspace_newborn_pins') && !q.includes('WITH raw_occurrences')) {
      return reqWid === 1
        ? [{ workspace_id: 1, folder_id: 11, pin_id: TRACK5_POPULATED_PIN_ID, stage: 'discovered', save_count: 920, repin_count: 145, daily_save_velocity: 19.5, title: 'Boho Kitchen Pendant Light', domain: 'bohokitchen.com' }]
        : [];
    }
    if (q.includes('FROM workspace_watchlist')) {
      if (reqWid !== 1) return [];
      if (q.includes('GROUP BY entity_type')) return [{ entity_type: 'creator', cnt: 1 }];
      return [{ id: 1, workspace_id: 1, entity_type: 'creator', entity_key: 'boho_chef', sweep_mode: 'full_sweep', is_paused: false, competitor_id: 55, creator_display_name: 'Boho Chef', creator_monthly_reach: 120000, creator_total_pins: 240, creator_total_boards: 6 }];
    }
    if (q.includes('FROM competitor_profiles')) {
      if (reqWid !== 1) return [];
      if (q.includes('COUNT(') && !q.includes('username')) {
        return [{ total: 1, tracked_profiles: 1, pins_tracked: 240, combined_reach: 120000, total_impressions: 290000 }];
      }
      return [{ id: 55, username: 'boho_chef', display_name: 'Boho Chef', monthly_reach: 120000, profile_views: 290000, total_pins: 240, total_boards: 6, follower_count: 9800, is_active: true }];
    }
    if (q.includes('COUNT(*)') || q.includes('AS total')) {
      return reqWid === 1 ? [{ total: 1, total_domains: 1, cnt: 1, count: 1 }] : [{ total: 0, total_domains: 0, cnt: 0, count: 0 }];
    }
    return [];
  });
}
