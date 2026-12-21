/**
 * src/ui/settings/settings-client-helpers.mjs
 *
 * Pure JS constants, default form builder (Cards 1–4), strict integer validation,
 * dirty-state diffing, formatters, and settings form hydration injected into
 * `window.settingsApp()` by `src/ui/settings/settings-client-app.mjs`.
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

  const parseStrictSettingInt = (raw, min, max, label) => {
    if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') {
      return { ok: false, error: label + ' is required (integer ' + min + '–' + max + ').' };
    }
    const str = typeof raw === 'string' ? raw.trim() : String(raw);
    if (!/^-?\\d+$/.test(str)) {
      return { ok: false, error: label + ' must be a whole number between ' + min + ' and ' + max + '.' };
    }
    const n = Number(str);
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      return { ok: false, error: label + ' must be an integer between ' + min + ' and ' + max + '.' };
    }
    return { ok: true, value: n };
  };

  const buildDefaultForm = () => ({
    max_pin_age_days: 30,
    min_repin_count: 1500,
    min_save_count: 0,
    default_serp_top_n: 25,
    auto_track_serp_creators: true,
    guest_only_discovery: false,
    default_newborn_cadence_days: 10,
    newborn_max_daily_campaigns: 5,
    taxonomy_refresh_days: 7,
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
    default_capsule_mode: 'smart_compound',
    extraction_targets: {
      search: { enabled: true, target_pins: 500 },
      boards: { enabled: true, max_boards_per_keyword: 5, target_pins_per_board: 100 },
      idea_page: { enabled: true, target_pins: 250 },
      home_feed: { enabled: false, target_pins: 250 }
    },
    pin_graph_rules: {
      min_saves: 100, min_repins: 1500, max_pin_age_days: 30,
      match_mode: 'all', linkless_only: false, max_pages: 20, seed_dedup_days: 14, engine_mode: 'seo_pure'
    }
  });

  const cloneDefaultsForm = (src) => {
    const f = src && typeof src === 'object' ? src : buildDefaultForm();
    const def = buildDefaultForm();
    return {
      ...f,
      extraction_targets: {
        search: { ...(f.extraction_targets?.search || def.extraction_targets.search) },
        boards: { ...(f.extraction_targets?.boards || def.extraction_targets.boards) },
        idea_page: { ...(f.extraction_targets?.idea_page || def.extraction_targets.idea_page) },
        home_feed: { ...(f.extraction_targets?.home_feed || def.extraction_targets.home_feed) }
      },
      pin_graph_rules: { ...(f.pin_graph_rules || def.pin_graph_rules) }
    };
  };

  const normDiffScalar = (v) => (typeof v === 'boolean' ? v : ((v === '' || v === null || v === undefined) ? '' : String(v).trim()));

  const DEFAULTS_TOP_KEYS = [
    'max_pin_age_days', 'min_repin_count', 'min_save_count', 'default_serp_top_n',
    'auto_track_serp_creators', 'guest_only_discovery', 'default_newborn_cadence_days',
    'newborn_max_daily_campaigns', 'taxonomy_refresh_days', 'taxonomy_annotation_cooldown_days',
    'taxonomy_unmapped_retry_days', 'taxonomy_min_annotation_pins', 'taxonomy_scope_include_related',
    'empty_annotation_retry_enabled', 'empty_annotation_retry_days', 'watchlist_daily_metrics_enabled',
    'watchlist_full_sweep_enabled', 'watchlist_sweep_interval_days', 'watchlist_pins_auto_related_enabled',
    'watchlist_pins_related_limit', 'default_capsule_mode'
  ];
  const PIN_GRAPH_KEYS = ['min_saves', 'min_repins', 'max_pin_age_days', 'match_mode', 'linkless_only', 'max_pages', 'seed_dedup_days', 'engine_mode'];

  const countDefaultsFormDiffs = (cur, saved) => {
    if (!cur || !saved) return 0;
    let diffs = 0;
    const cmp = (a, b) => { if (normDiffScalar(a) !== normDiffScalar(b)) diffs += 1; };
    for (const k of DEFAULTS_TOP_KEYS) cmp(cur[k], saved[k]);
    const cExt = cur.extraction_targets || {};
    const sExt = saved.extraction_targets || {};
    for (const [s, ks] of [['search', ['enabled', 'target_pins']], ['boards', ['enabled', 'max_boards_per_keyword', 'target_pins_per_board']], ['idea_page', ['enabled', 'target_pins']], ['home_feed', ['enabled', 'target_pins']]]) {
      for (const k of ks) cmp(cExt[s]?.[k], sExt[s]?.[k]);
    }
    for (const k of PIN_GRAPH_KEYS) cmp(cur.pin_graph_rules?.[k], saved.pin_graph_rules?.[k]);
    return diffs;
  };

  const validateDefaultsForm = (form) => {
    const f = form || {};
    const checkEnum = (raw, allowed, label) => {
      const p = parseStrictSettingInt(raw, Math.min(...allowed), Math.max(...allowed), label);
      return (!p.ok || !allowed.includes(p.value)) ? { ok: false, error: label + ' must be one of: ' + allowed.join(', ') + '.' } : p;
    };
    const specs = [
      ['max_pin_age_days', parseStrictSettingInt(f.max_pin_age_days, 1, 3650, 'Max Pin Age')],
      ['min_repin_count', parseStrictSettingInt(f.min_repin_count, 0, 10000000, 'Min Re-pins')],
      ['min_save_count', parseStrictSettingInt(f.min_save_count, 0, 10000000, 'Min Saves')],
      ['default_serp_top_n', parseStrictSettingInt(f.default_serp_top_n, 5, 50, 'Default SERP Top N')],
      ['default_newborn_cadence_days', checkEnum(f.default_newborn_cadence_days, VALID_NEWBORN_CADENCES, 'Default Newborn Cadence')],
      ['newborn_max_daily_campaigns', parseStrictSettingInt(f.newborn_max_daily_campaigns, 1, 50, 'Daily Re-Hunt Cap')],
      ['taxonomy_refresh_days', checkEnum(f.taxonomy_refresh_days, VALID_TAXONOMY_REFRESH_DAYS, 'Default Taxonomy Refresh Cadence')],
      ['taxonomy_annotation_cooldown_days', checkEnum(f.taxonomy_annotation_cooldown_days, VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS, 'Pin Annotation Cooldown')],
      ['taxonomy_unmapped_retry_days', checkEnum(f.taxonomy_unmapped_retry_days, VALID_TAXONOMY_UNMAPPED_RETRY_DAYS, 'Unmapped Retry Cooldown')],
      ['taxonomy_min_annotation_pins', checkEnum(f.taxonomy_min_annotation_pins, VALID_TAXONOMY_MIN_ANNOTATION_PINS, 'Scheduled Min Pin Support')],
      ['empty_annotation_retry_days', checkEnum(f.empty_annotation_retry_days, VALID_EMPTY_ANNOTATION_RETRY_DAYS, 'Empty-Annotation Retry Interval')],
      ['watchlist_sweep_interval_days', checkEnum(f.watchlist_sweep_interval_days, VALID_SWEEP_INTERVALS, 'Watchlist Full-Sweep Interval')],
      ['watchlist_pins_related_limit', parseStrictSettingInt(f.watchlist_pins_related_limit, 10, 50, 'Watchlist Seed Pins / Run')],
      ['ext_search', parseStrictSettingInt(f.extraction_targets?.search?.target_pins, 10, 1000, 'Search target pins')],
      ['ext_boards_max', parseStrictSettingInt(f.extraction_targets?.boards?.max_boards_per_keyword, 1, 50, 'Boards / Keyword')],
      ['ext_boards_pins', parseStrictSettingInt(f.extraction_targets?.boards?.target_pins_per_board, 10, 400, 'Pins / Board')],
      ['ext_idea', parseStrictSettingInt(f.extraction_targets?.idea_page?.target_pins, 10, 1000, 'Idea Page target pins')],
      ['ext_home', parseStrictSettingInt(f.extraction_targets?.home_feed?.target_pins, 10, 2000, 'Home Feed target pins')],
      ['pg_saves', parseStrictSettingInt(f.pin_graph_rules?.min_saves, 0, 10000000, 'Related Pins Min Saves')],
      ['pg_repins', parseStrictSettingInt(f.pin_graph_rules?.min_repins, 0, 10000000, 'Related Pins Min Re-pins')],
      ['pg_age', parseStrictSettingInt(f.pin_graph_rules?.max_pin_age_days, 1, 3650, 'Related Pins Max Pin Age')],
      ['pg_pages', parseStrictSettingInt(f.pin_graph_rules?.max_pages, 1, 200, 'Related Pins Max Graph Pages')],
      ['pg_dedup', parseStrictSettingInt(f.pin_graph_rules?.seed_dedup_days, 1, 365, 'Related Pins Seed Dedup')]
    ];
    const v = {};
    for (const [k, res] of specs) {
      if (!res.ok) return { ok: false, error: res.error };
      v[k] = res.value;
    }
    const rawCap = String(f.default_capsule_mode || '').trim().toLowerCase();
    const rawEng = String(f.pin_graph_rules?.engine_mode || '').trim().toLowerCase();
    return {
      ok: true,
      payload: {
        max_pin_age_days: v.max_pin_age_days, min_repin_count: v.min_repin_count, min_save_count: v.min_save_count,
        default_serp_top_n: v.default_serp_top_n, auto_track_serp_creators: Boolean(f.auto_track_serp_creators),
        guest_only_discovery: Boolean(f.guest_only_discovery), default_newborn_cadence_days: v.default_newborn_cadence_days,
        newborn_max_daily_campaigns: v.newborn_max_daily_campaigns, taxonomy_refresh_days: v.taxonomy_refresh_days,
        taxonomy_annotation_cooldown_days: v.taxonomy_annotation_cooldown_days, taxonomy_unmapped_retry_days: v.taxonomy_unmapped_retry_days,
        taxonomy_min_annotation_pins: v.taxonomy_min_annotation_pins, taxonomy_scope_include_related: Boolean(f.taxonomy_scope_include_related),
        empty_annotation_retry_enabled: Boolean(f.empty_annotation_retry_enabled), empty_annotation_retry_days: v.empty_annotation_retry_days,
        watchlist_daily_metrics_enabled: Boolean(f.watchlist_daily_metrics_enabled), watchlist_full_sweep_enabled: Boolean(f.watchlist_full_sweep_enabled),
        watchlist_sweep_interval_days: v.watchlist_sweep_interval_days, watchlist_pins_auto_related_enabled: Boolean(f.watchlist_pins_auto_related_enabled),
        watchlist_pins_related_limit: v.watchlist_pins_related_limit,
        default_capsule_mode: VALID_CAPSULE_MODES.includes(rawCap) ? rawCap : 'smart_compound',
        extraction_targets: {
          search: { enabled: Boolean(f.extraction_targets?.search?.enabled), target_pins: v.ext_search },
          boards: { enabled: Boolean(f.extraction_targets?.boards?.enabled), max_boards_per_keyword: v.ext_boards_max, target_pins_per_board: v.ext_boards_pins },
          idea_page: { enabled: Boolean(f.extraction_targets?.idea_page?.enabled), target_pins: v.ext_idea },
          home_feed: { enabled: Boolean(f.extraction_targets?.home_feed?.enabled), target_pins: v.ext_home }
        },
        pin_graph_rules: {
          min_saves: v.pg_saves, min_repins: v.pg_repins, max_pin_age_days: v.pg_age,
          match_mode: String(f.pin_graph_rules?.match_mode || 'all').toLowerCase() === 'any' ? 'any' : 'all',
          linkless_only: Boolean(f.pin_graph_rules?.linkless_only), max_pages: v.pg_pages, seed_dedup_days: v.pg_dedup,
          engine_mode: VALID_ENGINE_MODES.includes(rawEng) ? rawEng : 'seo_pure'
        }
      }
    };
  };

  const buildDefaultZoneAGuard = () => ({
    daily_requests: 0, daily_date: null, cooldown_until: null, is_cooling_down: false,
    parallel_mode: true, pool_size: 0, healthy_count: 0, cooling_count: 0, expired_count: 0
  });
  `;
}

export function getSettingsClientFormHelpersJs() {
  return `
    isStrictIntEqual(raw, target) {
      if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') return false;
      const str = typeof raw === 'string' ? raw.trim() : String(raw);
      return /^-?\\d+$/.test(str) && Number(str) === Number(target);
    },

    formatNewbornCadence(days) {
      const n = Number(days);
      return n === 0 ? 'Once only' : ('Every ' + (VALID_NEWBORN_CADENCES.includes(n) ? n : 10) + 'd');
    },

    formatTaxonomyRefresh(days) {
      const n = Number(days);
      return n === 0 ? 'Manual' : ('Every ' + (VALID_TAXONOMY_REFRESH_DAYS.includes(n) ? n : 7) + 'd');
    },

    formatTaxonomyUnmappedRetry(days) {
      const n = Number(days);
      return 'Every ' + (VALID_TAXONOMY_UNMAPPED_RETRY_DAYS.includes(n) ? n : 30) + 'd';
    },

    boardPagesHint() {
      const p = parseStrictSettingInt(this.form.extraction_targets?.boards?.target_pins_per_board, 10, 400, 'Pins / Board');
      const pages = Math.max(1, Math.ceil((p.ok ? p.value : 100) / 250));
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
      if (/^\\d{4}-\\d{2}-\\d{2}$/.test(s)) return s + ' UTC';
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
      return Boolean(ws.is_default) || Number(ws.id) === 1 || Number(ws.id) === Number(this.workspaceId)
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
      this.errorMessage = '';
      this.notify('Defaults restored in Workspace Defaults (Cards 1–4). Click Save Workspace Settings to apply.', 'info');
    },

    _hydrateOperationalPolicies(s, opts = {}) {
      if (!s || typeof s !== 'object') return;
      if (!opts.skipShardCap) {
        const cap = parseStrictSettingInt(s.auth_max_concurrent_shards_per_cookie, 0, 20, 'Max Concurrent Shards / Cookie');
        if (cap.ok) { this.savedShardCap = cap.value; this.shardCapInput = cap.value; this.shardCapError = ''; }
      }
      if (typeof s.retention_enabled === 'boolean') { this.savedRetentionEnabled = s.retention_enabled; this.retentionEnabled = s.retention_enabled; }
      const rDays = parseStrictSettingInt(s.retention_days, 30, 3650, 'Retention Window');
      if (rDays.ok) { this.savedRetentionDays = rDays.value; this.retentionDaysInput = rDays.value; }
      this.retentionPolicyError = '';
    },

    _hydrateSettingsForm(s) {
      if (!s || typeof s !== 'object') return;
      const pickBool = (k, def) => (typeof s[k] === 'boolean' ? s[k] : (typeof this.form[k] === 'boolean' ? this.form[k] : def));
      const pickDiscrete = (k, allowed, def) => {
        const v = (s[k] !== undefined && s[k] !== null && s[k] !== '') ? Number(s[k]) : Number(this.form[k] ?? def);
        return allowed.includes(v) ? v : def;
      };
      const pickClamped = (k, min, max, def) => {
        const v = (s[k] !== undefined && s[k] !== null && s[k] !== '') ? Number(s[k]) : Number(this.form[k] ?? def);
        return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;
      };
      this.form.max_pin_age_days = pickClamped('max_pin_age_days', 1, 3650, 30);
      this.form.min_repin_count = pickClamped('min_repin_count', 0, 10000000, 1500);
      this.form.min_save_count = pickClamped('min_save_count', 0, 10000000, 0);
      this.form.default_serp_top_n = pickClamped('default_serp_top_n', 5, 50, 25);
      this.form.auto_track_serp_creators = pickBool('auto_track_serp_creators', true);
      this.form.guest_only_discovery = pickBool('guest_only_discovery', false);
      this.form.watchlist_daily_metrics_enabled = pickBool('watchlist_daily_metrics_enabled', true);
      this.form.watchlist_full_sweep_enabled = pickBool('watchlist_full_sweep_enabled', true);
      this.form.watchlist_pins_auto_related_enabled = pickBool('watchlist_pins_auto_related_enabled', false);
      this.form.watchlist_pins_related_limit = pickClamped('watchlist_pins_related_limit', 10, 50, 30);
      this.form.newborn_max_daily_campaigns = pickClamped('newborn_max_daily_campaigns', 1, 50, 5);
      this.form.default_newborn_cadence_days = pickDiscrete('default_newborn_cadence_days', VALID_NEWBORN_CADENCES, 10);
      this.form.taxonomy_refresh_days = pickDiscrete('taxonomy_refresh_days', VALID_TAXONOMY_REFRESH_DAYS, 7);
      this.form.taxonomy_annotation_cooldown_days = pickDiscrete('taxonomy_annotation_cooldown_days', VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS, 60);
      this.form.taxonomy_unmapped_retry_days = pickDiscrete('taxonomy_unmapped_retry_days', VALID_TAXONOMY_UNMAPPED_RETRY_DAYS, 30);
      this.form.taxonomy_min_annotation_pins = pickDiscrete('taxonomy_min_annotation_pins', VALID_TAXONOMY_MIN_ANNOTATION_PINS, 1);
      this.form.taxonomy_scope_include_related = pickBool('taxonomy_scope_include_related', true);
      this.form.empty_annotation_retry_enabled = pickBool('empty_annotation_retry_enabled', true);
      this.form.empty_annotation_retry_days = pickDiscrete('empty_annotation_retry_days', VALID_EMPTY_ANNOTATION_RETRY_DAYS, 7);
      this.form.watchlist_sweep_interval_days = pickDiscrete('watchlist_sweep_interval_days', VALID_SWEEP_INTERVALS, 7);
      const dbCapsule = String(s.default_capsule_mode ?? '').trim().toLowerCase();
      this.form.default_capsule_mode = VALID_CAPSULE_MODES.includes(dbCapsule) ? dbCapsule : 'smart_compound';

      const ext = s.extraction_targets || this.form.extraction_targets || {};
      const clampExt = (val, min, max, def) => {
        const n = (val !== undefined && val !== null && val !== '') ? Number(val) : def;
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
      };
      this.form.extraction_targets = {
        search: { enabled: ext.search?.enabled !== false, target_pins: clampExt(ext.search?.target_pins, 10, 1000, 500) },
        boards: { enabled: ext.boards?.enabled !== false, max_boards_per_keyword: clampExt(ext.boards?.max_boards_per_keyword, 1, 50, 5), target_pins_per_board: clampExt(ext.boards?.target_pins_per_board, 10, 400, 100) },
        idea_page: { enabled: ext.idea_page?.enabled !== false, target_pins: clampExt(ext.idea_page?.target_pins, 10, 1000, 250) },
        home_feed: { enabled: Boolean(ext.home_feed?.enabled), target_pins: clampExt(ext.home_feed?.target_pins, 10, 2000, 250) }
      };

      const pg = s.pin_graph_rules || this.form.pin_graph_rules || {};
      const rawEngineMode = String(pg.engine_mode || this.form.pin_graph_rules?.engine_mode || 'seo_pure').trim().toLowerCase();
      this.form.pin_graph_rules = {
        min_saves: clampExt(pg.min_saves, 0, 10000000, 100), min_repins: clampExt(pg.min_repins, 0, 10000000, 1500),
        max_pin_age_days: clampExt(pg.max_pin_age_days, 1, 3650, 30),
        match_mode: String(pg.match_mode || 'all').toLowerCase() === 'any' ? 'any' : 'all',
        linkless_only: Boolean(pg.linkless_only), max_pages: clampExt(pg.max_pages, 1, 200, 20),
        seed_dedup_days: clampExt(pg.seed_dedup_days, 1, 365, 14),
        engine_mode: VALID_ENGINE_MODES.includes(rawEngineMode) ? rawEngineMode : 'seo_pure'
      };
      this.savedFormSnapshot = cloneDefaultsForm(this.form);
    }
  `;
}
