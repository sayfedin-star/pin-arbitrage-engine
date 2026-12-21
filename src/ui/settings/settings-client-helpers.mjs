/**
 * src/ui/settings/settings-client-helpers.mjs
 *
 * Pure JS constants, default form builder, formatters, and settings form hydration fragment
 * injected into `window.settingsApp()` by `src/ui/settings/settings-client-app.mjs`.
 */

export function getSettingsClientConstantsAndDefaultsJs() {
  return `
  const VALID_HEALTH_STATES = ['missing', 'untested', 'valid', 'expired', 'decrypt_failed'];
  const VALID_SWEEP_INTERVALS = [7, 14, 21, 30];
  const VALID_NEWBORN_CADENCES = [0, 7, 10, 14, 30];
  const VALID_TAXONOMY_REFRESH_DAYS = [0, 7, 14, 30];
  const VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS = [14, 30, 60, 90];
  const VALID_TAXONOMY_UNMAPPED_RETRY_DAYS = [14, 30, 60, 90];
  const VALID_TAXONOMY_MIN_ANNOTATION_PINS = [1, 2, 3, 5];
  const VALID_EMPTY_ANNOTATION_RETRY_DAYS = [3, 7, 10, 14];
  const VALID_CAPSULE_MODES = ['smart_compound', 'raw_capsule'];
  const VALID_ENGINE_MODES = ['seo_pure', 'personalized', 'both'];

  const buildDefaultForm = () => ({
    max_pin_age_days: 30,
    min_repin_count: 1500,
    min_save_count: 0,
    default_serp_top_n: 25,
    auto_track_serp_creators: true,
    guest_only_discovery: false,
    default_newborn_cadence_days: 10,
    newborn_max_daily_campaigns: 5,
    retention_enabled: false,
    retention_days: 95,
    default_taxonomy_refresh_days: 7,
    taxonomy_annotation_cooldown_days: 60,
    taxonomy_unmapped_retry_days: 30,
    taxonomy_min_annotation_pins: 1,
    taxonomy_scope_include_related: true,
    empty_annotation_retry_enabled: true,
    empty_annotation_retry_days: 7,
    watchlist_daily_metrics_enabled: true,
    watchlist_full_sweep_enabled: true,
    watchlist_sweep_interval_days: 7,
    watchlist_pins_auto_related_enabled: false,
    watchlist_pins_related_limit: 30,
    auth_max_concurrent_shards_per_cookie: 4,
    execution_mode: 'fleet',
    default_capsule_mode: 'smart_compound',
    extraction_targets: {
      search: { enabled: true, target_pins: 500 },
      boards: { enabled: true, max_boards_per_keyword: 5, target_pins_per_board: 100 },
      idea_page: { enabled: true, target_pins: 250 },
      home_feed: { enabled: false, target_pins: 250 }
    },
    pin_graph_rules: {
      min_saves: 100,
      min_repins: 1500,
      max_pin_age_days: 30,
      match_mode: 'all',
      linkless_only: false,
      max_pages: 20,
      seed_dedup_days: 14,
      engine_mode: 'seo_pure'
    }
  });

  const buildDefaultZoneAGuard = () => ({
    daily_requests: 0,
    daily_date: null,
    cooldown_until: null,
    is_cooling_down: false,
    parallel_mode: true,
    pool_size: 0,
    healthy_count: 0,
    cooling_count: 0,
    expired_count: 0
  });
  `;
}

export function getSettingsClientFormHelpersJs() {
  return `
    setDefaultCapsuleMode(mode) {
      const clean = mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
      this.defaultCapsuleMode = clean;
      if (this.form) this.form.default_capsule_mode = clean;
    },

    _syncCookieZoneModeAfterSave() {
      if (this.cookieHealth === 'decrypt_failed') return;
      this.cookieZoneMode = this.form.guest_only_discovery
        ? 'pure_guest_discovery_override'
        : (this.cookieHealth === 'expired'
          ? 'guest_zero_cookie_fallback'
          : (this.hasCookie ? 'two_zone_auth_plus_zero_cookie' : 'guest_zero_cookie_fallback'));
    },

    formatNewbornCadence(days) {
      const n = Number(days);
      if (n === 0) return 'Once only';
      return 'Every ' + (VALID_NEWBORN_CADENCES.includes(n) ? n : 10) + 'd';
    },

    formatTaxonomyRefresh(days) {
      const n = Number(days);
      if (n === 0) return 'Manual';
      return 'Every ' + (VALID_TAXONOMY_REFRESH_DAYS.includes(n) ? n : 7) + 'd';
    },

    formatTaxonomyUnmappedRetry(days) {
      const n = Number(days);
      return 'Every ' + (VALID_TAXONOMY_UNMAPPED_RETRY_DAYS.includes(n) ? n : 30) + 'd';
    },

    boardPagesHint() {
      const perBoard = Number(this.form.extraction_targets?.boards?.target_pins_per_board) || 100;
      const pages = Math.max(1, Math.ceil(perBoard / 250));
      return '~' + pages + (pages === 1 ? ' pg' : ' pgs');
    },

    formatWorkspaceCreatedAt(raw) {
      if (!raw) return '';
      const utcDate = typeof this.formatUtcDateOnly === 'function' ? this.formatUtcDateOnly(raw) : '';
      if (utcDate) return 'Created ' + utcDate + ' UTC';
      const d = new Date(raw);
      return Number.isNaN(d.getTime()) ? '' : ('Created ' + d.toISOString().slice(0, 10) + ' UTC');
    },

    formatCookieCheckedAtUtc(iso) {
      if (!iso) return '\u2014';
      const lbl = typeof this.formatUtcDateTime === 'function' ? this.formatUtcDateTime(iso) : '';
      if (lbl && lbl !== '\u2014') return lbl;
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? String(iso) : (d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC');
    },

    formatZoneADailyDate(raw) {
      if (!raw) return '';
      const utcDate = typeof this.formatUtcDateOnly === 'function' ? this.formatUtcDateOnly(raw) : '';
      if (utcDate) return utcDate + ' UTC';
      const s = String(raw).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + ' UTC';
      const d = new Date(raw);
      return Number.isNaN(d.getTime()) ? '' : (d.toISOString().slice(0, 10) + ' UTC');
    },

    formatZoneACooldownUntil(iso) {
      if (!iso) return 'shortly';
      const lbl = typeof this.formatUtcDateTime === 'function' ? this.formatUtcDateTime(iso) : '';
      if (lbl && lbl !== '\u2014') return lbl;
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? String(iso) : (d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC');
    },

    formatZoneACooldownStatus() {
      const g = this.zoneAGuard || {};
      if (!g.is_cooling_down) return '';
      const untilLbl = this.formatZoneACooldownUntil(g.cooldown_until);
      const ms = g.cooldown_until ? Date.parse(g.cooldown_until) : NaN;
      if (Number.isFinite(ms)) {
        const remSec = Math.max(0, Math.ceil((ms - Date.now()) / 1000));
        if (remSec > 0) return 'Cooldown (' + remSec + 's \u00b7 until ' + untilLbl + ')';
      }
      return 'Cooldown until ' + untilLbl;
    },

    isWorkspaceDeleteDisabled(ws) {
      if (!ws) return true;
      return Boolean(ws.is_default)
        || Number(ws.id) === 1
        || Number(ws.id) === Number(this.workspaceId)
        || (Array.isArray(this.workspaces) && this.workspaces.length <= 1);
    },

    workspaceDeleteTooltip(ws) {
      if (!ws) return '';
      if (Boolean(ws.is_default) || Number(ws.id) === 1) return 'Default Workspace #1 cannot be deleted';
      if (Number(ws.id) === Number(this.workspaceId)) return 'Switch to another workspace before deleting the active workspace';
      if (Array.isArray(this.workspaces) && this.workspaces.length <= 1) return 'Cannot delete the only remaining workspace';
      return 'Delete workspace';
    },

    resetDefaults() {
      this.form = buildDefaultForm();
      this.setDefaultCapsuleMode('smart_compound');
      this.notify('Defaults restored. Click Save Workspace Settings to apply.', 'info');
    },

    _hydrateSettingsForm(s, sData) {
      if (!s || typeof s !== 'object') return;
      const pickBool = (k, def) => (typeof s[k] === 'boolean' ? s[k] : (typeof sData?.[k] === 'boolean' ? sData[k] : (typeof this.form[k] === 'boolean' ? this.form[k] : def)));
      const pickDiscrete = (k, allowed, def) => {
        const src = s[k] !== undefined ? s[k] : sData?.[k];
        const v = (src !== undefined && src !== null && src !== '') ? Number(src) : Number(this.form[k] ?? def);
        return allowed.includes(v) ? v : def;
      };
      const pickClamped = (k, min, max, def) => {
        const src = s[k] !== undefined ? s[k] : sData?.[k];
        const v = (src !== undefined && src !== null && src !== '') ? Number(src) : Number(this.form[k] ?? def);
        return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;
      };
      this.form.max_pin_age_days = Number(s.max_pin_age_days ?? this.form.max_pin_age_days ?? 30);
      this.form.min_repin_count = Number(s.min_repin_count ?? this.form.min_repin_count ?? 1500);
      this.form.min_save_count = Number(s.min_save_count ?? this.form.min_save_count ?? 0);
      this.form.default_serp_top_n = pickClamped('default_serp_top_n', 5, 50, 25);
      this.form.auto_track_serp_creators = pickBool('auto_track_serp_creators', true);
      this.form.guest_only_discovery = pickBool('guest_only_discovery', false);
      this.form.watchlist_daily_metrics_enabled = pickBool('watchlist_daily_metrics_enabled', true);
      this.form.watchlist_full_sweep_enabled = pickBool('watchlist_full_sweep_enabled', true);
      this.form.watchlist_pins_auto_related_enabled = pickBool('watchlist_pins_auto_related_enabled', false);
      this.form.watchlist_pins_related_limit = pickClamped('watchlist_pins_related_limit', 10, 50, 30);
      this.form.auth_max_concurrent_shards_per_cookie = pickClamped('auth_max_concurrent_shards_per_cookie', 0, 20, 4);
      this.form.newborn_max_daily_campaigns = pickClamped('newborn_max_daily_campaigns', 1, 50, 5);
      this.form.retention_enabled = pickBool('retention_enabled', false);
      this.form.retention_days = pickClamped('retention_days', 30, 3650, 95);
      this.form.default_newborn_cadence_days = pickDiscrete('default_newborn_cadence_days', VALID_NEWBORN_CADENCES, 10);
      this.form.default_taxonomy_refresh_days = pickDiscrete('default_taxonomy_refresh_days', VALID_TAXONOMY_REFRESH_DAYS, 7);
      this.form.taxonomy_annotation_cooldown_days = pickDiscrete('taxonomy_annotation_cooldown_days', VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS, 60);
      this.form.taxonomy_unmapped_retry_days = pickDiscrete('taxonomy_unmapped_retry_days', VALID_TAXONOMY_UNMAPPED_RETRY_DAYS, 30);
      this.form.taxonomy_min_annotation_pins = pickDiscrete('taxonomy_min_annotation_pins', VALID_TAXONOMY_MIN_ANNOTATION_PINS, 1);
      this.form.taxonomy_scope_include_related = pickBool('taxonomy_scope_include_related', true);
      this.form.empty_annotation_retry_enabled = pickBool('empty_annotation_retry_enabled', true);
      this.form.empty_annotation_retry_days = pickDiscrete('empty_annotation_retry_days', VALID_EMPTY_ANNOTATION_RETRY_DAYS, 7);
      this.form.watchlist_sweep_interval_days = pickDiscrete('watchlist_sweep_interval_days', VALID_SWEEP_INTERVALS, 7);
      this.form.execution_mode = ['direct', 'fleet'].includes(String(s.execution_mode || '')) ? s.execution_mode : 'fleet';
      const dbCapsule = String(s.default_capsule_mode ?? sData?.default_capsule_mode ?? '').trim().toLowerCase();
      if (VALID_CAPSULE_MODES.includes(dbCapsule)) {
        this.form.default_capsule_mode = dbCapsule;
        this.defaultCapsuleMode = dbCapsule;
      } else {
        this.form.default_capsule_mode = this.defaultCapsuleMode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
      }

      const ext = s.extraction_targets || this.form.extraction_targets || {};
      const rawMaxBoards = ext.boards?.max_boards_per_keyword;
      const maxBoardsNum = (rawMaxBoards !== undefined && rawMaxBoards !== null && rawMaxBoards !== '') ? Number(rawMaxBoards) : 5;
      this.form.extraction_targets = {
        search: {
          enabled: ext.search?.enabled !== false,
          target_pins: Number(ext.search?.target_pins ?? 500)
        },
        boards: {
          enabled: ext.boards?.enabled !== false,
          max_boards_per_keyword: Number.isFinite(maxBoardsNum) ? Math.min(50, Math.max(1, Math.round(maxBoardsNum))) : 5,
          target_pins_per_board: Number(ext.boards?.target_pins_per_board ?? 100)
        },
        idea_page: {
          enabled: ext.idea_page?.enabled !== false,
          target_pins: Number(ext.idea_page?.target_pins ?? 250)
        },
        home_feed: {
          enabled: Boolean(ext.home_feed?.enabled),
          target_pins: Number(ext.home_feed?.target_pins ?? 250)
        }
      };

      const pg = s.pin_graph_rules || this.form.pin_graph_rules || {};
      const rawEngineMode = String(pg.engine_mode || this.form.pin_graph_rules?.engine_mode || 'seo_pure').trim().toLowerCase();
      const rawMaxPages = Number(pg.max_pages ?? this.form.pin_graph_rules?.max_pages ?? 20);
      this.form.pin_graph_rules = {
        min_saves: Number(pg.min_saves ?? 100),
        min_repins: Number(pg.min_repins ?? 1500),
        max_pin_age_days: Number(pg.max_pin_age_days ?? 30),
        match_mode: String(pg.match_mode || 'all').toLowerCase() === 'any' ? 'any' : 'all',
        linkless_only: Boolean(pg.linkless_only),
        max_pages: Number.isFinite(rawMaxPages) ? Math.min(200, Math.max(1, Math.round(rawMaxPages))) : 20,
        seed_dedup_days: Number(pg.seed_dedup_days ?? 14),
        engine_mode: VALID_ENGINE_MODES.includes(rawEngineMode) ? rawEngineMode : 'seo_pure'
      };
    }
  `;
}
