/**
 * src/ui/settings/settings-client-helpers.mjs
 *
 * Pure JS constants, default form builder (Cards 1–4), strict integer validation,
 * dirty-state diffing, formatters, and settings form hydration injected into
 * `window.settingsApp()` by `src/ui/settings/settings-client-app.mjs`.
 */

import {
  AUTO_ADAPTIVE_SHARDS_PER_COOKIE,
  MANUAL_SHARDS_PER_COOKIE_MIN,
  MANUAL_SHARDS_PER_COOKIE_MAX,
  ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE
} from '../../lib/cookie-runtime-policy.mjs';

export function getSettingsClientConstantsAndDefaultsJs() {
  return `
  const VALID_HEALTH_STATES = ['missing', 'untested', 'valid', 'expired', 'decrypt_failed'];
  const VALID_SWEEP_INTERVALS = [7, 14, 21, 30];
  const VALID_NEWBORN_CADENCES = [0, 7, 10, 14, 30];
  const VALID_TAXONOMY_REFRESH_DAYS = [0, 7, 14, 30];
  const VALID_ENGINE_MODES = ['seo_pure', 'personalized', 'both'];
  const AUTO_ADAPTIVE_SHARDS_PER_COOKIE = ${JSON.stringify(AUTO_ADAPTIVE_SHARDS_PER_COOKIE)};
  const MANUAL_SHARDS_PER_COOKIE_MIN = ${MANUAL_SHARDS_PER_COOKIE_MIN};
  const MANUAL_SHARDS_PER_COOKIE_MAX = ${MANUAL_SHARDS_PER_COOKIE_MAX};
  const ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE = ${ANTI_BAN_RECOMMENDED_MAX_IPS_PER_COOKIE};

  const computeAutoAdaptiveShardsPerCookieClient = (healthyCount, queueDepth = 0, minTargetRps = 2.0) => {
    const k = Math.max(0, Math.floor(Number(healthyCount) || 0));
    if (k <= 0) return MANUAL_SHARDS_PER_COOKIE_MAX;
    const qd = Math.max(0, Number(queueDepth) || 0);
    const rps = Number.isFinite(Number(minTargetRps)) && Number(minTargetRps) > 0 ? Number(minTargetRps) : 2.0;
    if (k === 1) return (qd > 200 && rps >= 3.0) ? 4 : 2;
    return rps < 1.25 ? 3 : 4;
  };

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
    default_serp_top_n: 25,
    auto_track_serp_creators: true,
    guest_only_discovery: false,
    default_newborn_cadence_days: 10,
    taxonomy_refresh_days: 7,
    taxonomy_scope_include_related: true,
    watchlist_daily_metrics_enabled: true,
    watchlist_full_sweep_enabled: true,
    watchlist_sweep_interval_days: 7,
    watchlist_pins_auto_related_enabled: false,
    pin_graph_rules: {
      linkless_only: false, engine_mode: 'seo_pure',
      min_saves: 100, min_repins: 1500, max_pin_age_days: 30
    }
  });

  const cloneDefaultsForm = (src) => {
    const f = src && typeof src === 'object' ? src : buildDefaultForm();
    const def = buildDefaultForm();
    return {
      ...f,
      pin_graph_rules: { ...(f.pin_graph_rules || def.pin_graph_rules) }
    };
  };

  const normDiffScalar = (v) => (typeof v === 'boolean' ? v : ((v === '' || v === null || v === undefined) ? '' : String(v).trim()));

  const DEFAULTS_TOP_KEYS = [
    'max_pin_age_days', 'min_repin_count', 'default_serp_top_n',
    'auto_track_serp_creators', 'guest_only_discovery', 'default_newborn_cadence_days',
    'taxonomy_refresh_days', 'taxonomy_scope_include_related',
    'watchlist_daily_metrics_enabled', 'watchlist_full_sweep_enabled',
    'watchlist_sweep_interval_days', 'watchlist_pins_auto_related_enabled'
  ];
  const PIN_GRAPH_KEYS = ['linkless_only', 'engine_mode', 'min_saves', 'min_repins', 'max_pin_age_days'];

  const countDefaultsFormDiffs = (cur, saved) => {
    if (!cur || !saved) return 0;
    let diffs = 0;
    const cmp = (a, b) => { if (normDiffScalar(a) !== normDiffScalar(b)) diffs += 1; };
    for (const k of DEFAULTS_TOP_KEYS) cmp(cur[k], saved[k]);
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
      ['default_serp_top_n', parseStrictSettingInt(f.default_serp_top_n, 5, 50, 'Default SERP Top N')],
      ['default_newborn_cadence_days', checkEnum(f.default_newborn_cadence_days, VALID_NEWBORN_CADENCES, 'Default Newborn Cadence')],
      ['taxonomy_refresh_days', checkEnum(f.taxonomy_refresh_days, VALID_TAXONOMY_REFRESH_DAYS, 'Default Taxonomy Refresh Cadence')],
      ['watchlist_sweep_interval_days', checkEnum(f.watchlist_sweep_interval_days, VALID_SWEEP_INTERVALS, 'Watchlist Full-Sweep Interval')],
      ['pg_saves', parseStrictSettingInt(f.pin_graph_rules?.min_saves, 0, 10000000, 'Related Pins Min Saves')],
      ['pg_repins', parseStrictSettingInt(f.pin_graph_rules?.min_repins, 0, 10000000, 'Related Pins Min Re-pins')],
      ['pg_age', parseStrictSettingInt(f.pin_graph_rules?.max_pin_age_days, 1, 3650, 'Related Pins Max Pin Age')]
    ];
    const v = {};
    for (const [k, res] of specs) {
      if (!res.ok) return { ok: false, error: res.error };
      v[k] = res.value;
    }
    const rawEng = String(f.pin_graph_rules?.engine_mode || '').trim().toLowerCase();
    return {
      ok: true,
      payload: {
        max_pin_age_days: v.max_pin_age_days, min_repin_count: v.min_repin_count,
        default_serp_top_n: v.default_serp_top_n, auto_track_serp_creators: Boolean(f.auto_track_serp_creators),
        guest_only_discovery: Boolean(f.guest_only_discovery), default_newborn_cadence_days: v.default_newborn_cadence_days,
        taxonomy_refresh_days: v.taxonomy_refresh_days, taxonomy_scope_include_related: Boolean(f.taxonomy_scope_include_related),
        watchlist_daily_metrics_enabled: Boolean(f.watchlist_daily_metrics_enabled), watchlist_full_sweep_enabled: Boolean(f.watchlist_full_sweep_enabled),
        watchlist_sweep_interval_days: v.watchlist_sweep_interval_days, watchlist_pins_auto_related_enabled: Boolean(f.watchlist_pins_auto_related_enabled),
        pin_graph_rules: {
          linkless_only: Boolean(f.pin_graph_rules?.linkless_only),
          engine_mode: VALID_ENGINE_MODES.includes(rawEng) ? rawEng : 'seo_pure',
          min_saves: v.pg_saves, min_repins: v.pg_repins, max_pin_age_days: v.pg_age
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
      if (!opts.skipShardCap && Object.prototype.hasOwnProperty.call(s, 'auth_max_concurrent_shards_per_cookie')) {
        const rawCap = s.auth_max_concurrent_shards_per_cookie;
        if (rawCap === null || rawCap === undefined) {
          this.savedShardCap = AUTO_ADAPTIVE_SHARDS_PER_COOKIE;
          this.shardCapInput = AUTO_ADAPTIVE_SHARDS_PER_COOKIE;
        } else {
          const cap = parseStrictSettingInt(rawCap, MANUAL_SHARDS_PER_COOKIE_MIN, MANUAL_SHARDS_PER_COOKIE_MAX, 'Max Concurrent Shards / Cookie');
          const nextCap = cap.ok ? cap.value : AUTO_ADAPTIVE_SHARDS_PER_COOKIE;
          this.savedShardCap = nextCap;
          this.shardCapInput = nextCap;
        }
        this.shardCapError = '';
      }
      if (typeof s.retention_enabled === 'boolean') { this.savedRetentionEnabled = s.retention_enabled; this.retentionEnabled = s.retention_enabled; }
      const rDays = parseStrictSettingInt(s.retention_days, 30, 3650, 'Retention Window');
      if (rDays.ok) { this.savedRetentionDays = rDays.value; this.retentionDaysInput = rDays.value; }
      this.retentionPolicyError = '';
      if (typeof s.capture_promoted_ads === 'boolean') { this.savedCapturePromotedAds = s.capture_promoted_ads; this.capturePromotedAds = s.capture_promoted_ads; }
      this.capturePromotedError = '';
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
      this.form.default_serp_top_n = pickClamped('default_serp_top_n', 5, 50, 25);
      this.form.auto_track_serp_creators = pickBool('auto_track_serp_creators', true);
      this.form.guest_only_discovery = pickBool('guest_only_discovery', false);
      this.form.watchlist_daily_metrics_enabled = pickBool('watchlist_daily_metrics_enabled', true);
      this.form.watchlist_full_sweep_enabled = pickBool('watchlist_full_sweep_enabled', true);
      this.form.watchlist_pins_auto_related_enabled = pickBool('watchlist_pins_auto_related_enabled', false);
      this.form.default_newborn_cadence_days = pickDiscrete('default_newborn_cadence_days', VALID_NEWBORN_CADENCES, 10);
      this.form.taxonomy_refresh_days = pickDiscrete('taxonomy_refresh_days', VALID_TAXONOMY_REFRESH_DAYS, 7);
      this.form.taxonomy_scope_include_related = pickBool('taxonomy_scope_include_related', true);
      this.form.watchlist_sweep_interval_days = pickDiscrete('watchlist_sweep_interval_days', VALID_SWEEP_INTERVALS, 7);

      const clampPg = (val, min, max, def) => {
        const n = (val !== undefined && val !== null && val !== '') ? Number(val) : def;
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
      };
      const pg = s.pin_graph_rules || this.form.pin_graph_rules || {};
      const rawEngineMode = String(pg.engine_mode || this.form.pin_graph_rules?.engine_mode || 'seo_pure').trim().toLowerCase();
      this.form.pin_graph_rules = {
        linkless_only: Boolean(pg.linkless_only),
        engine_mode: VALID_ENGINE_MODES.includes(rawEngineMode) ? rawEngineMode : 'seo_pure',
        min_saves: clampPg(pg.min_saves, 0, 10000000, 100),
        min_repins: clampPg(pg.min_repins, 0, 10000000, 1500),
        max_pin_age_days: clampPg(pg.max_pin_age_days, 1, 3650, 30)
      };
      this.savedFormSnapshot = cloneDefaultsForm(this.form);
    }
  `;
}
