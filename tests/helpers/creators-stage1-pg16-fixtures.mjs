/**
 * tests/helpers/creators-stage1-pg16-fixtures.mjs
 *
 * Realistic PostgreSQL 16 (`postgres@3.4.9`) stringified BIGSERIAL / BIGINT / NUMERIC
 * mock SQL builders for verifying all 8 Fastify v5 `fast-json-stringify` response schemas.
 */

import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';

export const STAGE1_WS_HEADERS = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

export const STAGE1_WORKSPACES = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, owner_user_id: null, campaign_count: '3', created_at: new Date('2026-01-01T00:00:00Z'), updated_at: new Date('2026-01-02T00:00:00Z') },
  { id: 2, name: 'Workspace Two', slug: 'ws-two', icon: 'flame', is_default: false, owner_user_id: null, campaign_count: '2', created_at: new Date('2026-01-03T00:00:00Z'), updated_at: new Date('2026-01-04T00:00:00Z') }
];

export function createPg16AllSchemaRoutesSql() {
  const nowDate = new Date('2026-12-07T10:00:00Z');
  return createMockSql((q) => {
    if (/SELECT 1 as alive/i.test(q)) return [{ alive: 1 }];
    if (/total_active_serp_pins/i.test(q) && /pins_gaining_in_window/i.test(q)) {
      return [{
        total_active_serp_pins: '120',
        active_pins_24h: '45',
        pins_gaining_in_window: '22',
        active_domains_24h: '12',
        active_creators_24h: '9',
        avg_velocity_24h: '14.25',
        max_velocity_24h: '88.50',
        total_delta_saves_24h: '420',
        rollup_refreshed_at: nowDate
      }];
    }
    if (/FROM workspaces w/i.test(q)) return STAGE1_WORKSPACES;
    if (/FROM workspace_settings/i.test(q)) {
      return [{
        workspace_id: '1',
        max_pin_age_days: '30',
        min_repin_count: '20',
        min_save_count: '5',
        default_serp_top_n: '25',
        auto_track_serp_creators: true,
        default_newborn_cadence_days: '10',
        watchlist_sweep_interval_days: '7',
        execution_mode: 'fleet',
        extraction_targets: { related_pins: { enabled: false } },
        pin_graph_rules: {},
        has_cookie: false,
        cookie_health: 'missing',
        cookie_checked_at: null,
        cookie_last_error: null,
        updated_at: nowDate
      }];
    }
    if (/FROM workspace_watchlist w/i.test(q) && /LEFT JOIN competitor_profiles/i.test(q)) {
      return [
        {
          id: '9001',
          workspace_id: '1',
          entity_type: 'creator',
          entity_key: 'pg16_chef',
          sweep_mode: 'full_sweep',
          is_paused: false,
          last_swept_at: nowDate,
          next_sweep_at: nowDate,
          notes: 'Top niche rival',
          added_from_folder_id: '12',
          created_at: nowDate,
          updated_at: nowDate,
          competitor_id: '7',
          creator_display_name: 'PG16 Chef',
          creator_avatar_url: 'https://i.pinimg.com/avatars/chef.jpg',
          creator_monthly_reach: '12500000',
          creator_profile_views: '25000000',
          creator_total_pins: '420',
          creator_total_boards: '12',
          creator_delta_reach_24h: '12000',
          creator_delta_views_24h: '34000'
        },
        {
          id: '9002',
          workspace_id: '1',
          entity_type: 'domain',
          entity_key: 'recipes.example.com',
          sweep_mode: 'metrics_only',
          is_paused: false,
          notes: '',
          added_from_folder_id: null,
          created_at: nowDate,
          updated_at: nowDate,
          domain_total_pins: '88',
          domain_total_saves: '54000',
          domain_daily_saves_velocity: '42.75',
          domain_ad_network: 'mediavine',
          domain_age_years: '4.50'
        }
      ];
    }
    if (/FROM workspace_watchlist/i.test(q) && /GROUP BY entity_type/i.test(q)) {
      return [
        { entity_type: 'creator', cnt: '1' },
        { entity_type: 'domain', cnt: '1' }
      ];
    }
    if (/WITH target AS/i.test(q) && /FROM competitor_profiles/i.test(q)) {
      return [{
        id: '7',
        username: 'pg16_chef',
        display_name: 'PG16 Chef',
        avatar_url: 'https://i.pinimg.com/avatars/chef.jpg',
        bio: 'Easy dinner recipes',
        website_url: 'https://recipes.example.com/',
        monthly_reach: '12500000',
        profile_views: '25000000',
        follower_count: '45000',
        following_count: '120',
        total_pins: '420',
        total_boards: '12',
        last_synced_at: nowDate,
        created_at: nowDate,
        updated_at: nowDate,
        metadata: { notes: 'Active' },
        owned: true,
        other_workspace_count: 0,
        has_full_sweep: true,
        watchlist_mode: 'full_sweep'
      }];
    }
    if (/FROM competitor_history_snapshots/i.test(q)) {
      return [
        {
          id: '101',
          competitor_id: '7',
          monthly_reach: '12000000',
          profile_views: '24000000',
          follower_count: '44000',
          total_pins: '410',
          total_boards: '12',
          recorded_date: new Date('2026-12-06T00:00:00Z'),
          metadata: {},
          created_at: new Date('2026-12-06T01:00:00Z')
        },
        {
          id: '102',
          competitor_id: '7',
          monthly_reach: '12500000',
          profile_views: '25000000',
          follower_count: '45000',
          total_pins: '420',
          total_boards: '12',
          recorded_date: new Date('2026-12-07T00:00:00Z'),
          metadata: {},
          created_at: nowDate
        }
      ];
    }
    if (/FROM competitor_boards cb/i.test(q)) {
      return [{
        id: '501',
        competitor_id: '7',
        board_id: '777888999',
        name: 'Quick Dinners',
        url: '/pg16_chef/quick-dinners/',
        pin_count: '80',
        follower_count: '900',
        section_count: '3',
        total_saves: '42000',
        total_repins: '8500',
        saves_gain_last_sweep: '350',
        repins_gain_last_sweep: '60',
        pins_gain_last_sweep: '4',
        last_pinned_at: nowDate,
        board_created_at: new Date('2025-01-01T00:00:00Z'),
        created_at: new Date('2025-01-01T00:00:00Z'),
        updated_at: nowDate,
        metadata: {}
      }];
    }
    if (/WITH base_direct_pins AS MATERIALIZED/i.test(q)) {
      return [{
        resolved_primary_domain: 'recipes.example.com',
        total_catalog_pins: '80',
        external_pins_count: '5',
        linkless_pin_count: '2',
        total_saves: '42000',
        external_saves: '1200',
        total_repins: '8500',
        total_shares: '310',
        live_delta_saves_24h: '150.5',
        pins_with_delta_saves: '10',
        live_delta_repins_24h: '25.0',
        pins_with_delta_repins: '10',
        earliest_pin_at: new Date('2025-06-01T00:00:00Z'),
        latest_pin_at: nowDate,
        pins_last_30d: '15',
        dated_pins_count: '80',
        winning_pins_count: '20',
        official_urls_count: '35',
        span_days: '180.5',
        curator_pins: '4',
        curator_saves: '900',
        ecosystem_total_pins: '84',
        ecosystem_total_saves: '42900',
        ecosystem_unique_urls: '37',
        domains_json: [{
          domain: 'recipes.example.com',
          is_primary: true,
          pin_count: '73',
          total_saves: '40800',
          daily_saves_velocity: '35.25',
          delta_saves_24h: '140.4',
          is_watchlisted: true
        }]
      }];
    }
    if (/WITH visible_links/i.test(q)) {
      return [{ owned: true, anchor_ts: '2026-11-01T00:00:00Z' }];
    }
    if (/WITH pin_row AS/i.test(q)) {
      return [{
        pin_id: '900000000777',
        creator_username: 'pg16_chef',
        title: 'Sheet Pan Chicken',
        description: 'Fast weeknight meal',
        alt_text: 'Chicken dinner',
        domain: 'recipes.example.com',
        clean_domain: 'recipes.example.com',
        destination_url: 'https://recipes.example.com/sheet-pan-chicken',
        is_linkless: false,
        image_url: 'https://i.pinimg.com/736x/pin.jpg',
        save_count: '4200',
        repin_count: '950',
        comment_count: '18',
        share_count: '65',
        reaction_count: '12',
        is_hydrated: true,
        url_global_saves: '12500',
        daily_save_velocity: '18.50',
        daily_repin_velocity: '4.25',
        delta_saves_24h: '22',
        delta_repins_24h: '5',
        gains_5d: '90',
        gains_7d: '130',
        gains_10d: '180',
        gains_15d: '250',
        created_at_pinterest: new Date('2026-10-01T00:00:00Z'),
        first_discovered_at: new Date('2026-11-01T00:00:00Z'),
        last_scraped_at: nowDate,
        updated_at: nowDate,
        metadata: {
          category_breadcrumbs: ['Food and Drink', { name: 'Dinner Recipes', url: '/ideas/dinner-recipes/918657583892/' }]
        },
        pin_watchlist_item_id: '888',
        domain_is_watchlisted: true,
        dir_total_pins: '88',
        dir_active_serp_pins: '15',
        dir_catalog_only_pins: '73',
        dir_daily_saves_velocity: '42.75',
        dir_avg_velocity: '11.20',
        dir_refreshed_at: nowDate,
        df_domain: 'recipes.example.com',
        df_age_days: '1642',
        df_age_years: '4.50',
        df_age_status: 'verified',
        df_domain_created_at: new Date('2022-06-01T00:00:00Z'),
        df_ad_network: 'mediavine'
      }];
    }
    if (/FROM pins_daily_metrics/i.test(q)) {
      return [
        { pin_id: '900000000777', recorded_date: '2026-12-06', save_count: '4178', repin_count: '945', is_hydrated: true, scraped_at: new Date('2026-12-06T10:00:00Z') },
        { pin_id: '900000000777', recorded_date: '2026-12-07', save_count: '4200', repin_count: '950', is_hydrated: true, scraped_at: nowDate }
      ];
    }
    if (/FROM domain_intelligence_rollup/i.test(q) && /total_filtered_domains/i.test(q)) {
      return [{
        domain: 'recipes.example.com',
        total_pins: '88',
        catalog_only_pins: '73',
        unique_urls: '35',
        pins_per_url: '2.51',
        active_serp_pins: '15',
        top3_pins: '3',
        top10_pins: '8',
        rank_11_50_pins: '7',
        displaced_pins: '1',
        best_rank: '2',
        avg_rank: '6.40',
        visibility_score: '912.34',
        total_saves: '54000',
        avg_saves: '613.64',
        total_repins: '12000',
        daily_saves_velocity: '42.75',
        avg_velocity: '11.20',
        accounts_count: '2',
        sample_accounts: ['pg16_chef'],
        domain_created_at: '2022-06-01T00:00:00Z',
        domain_expires_at: '2028-06-01T00:00:00Z',
        age_days: '1642',
        age_years: '4.50',
        age_status: 'verified',
        ad_network: 'mediavine',
        ads_txt_status: 'verified',
        decay_rate_pct: '6.2',
        arbitrage_score: '84.50',
        total_filtered_domains: 1,
        global_top10_slots: 8,
        top5_global_slots: 8,
        baby_giants_count: 0,
        multi_account_domains_count: 1,
        global_avg_multiplier: '2.51'
      }];
    }
    return [];
  });
}
