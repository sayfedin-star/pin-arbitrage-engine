/**
 * src/ui/settings/settings-client-app.mjs
 *
 * Alpine.js client controller for the Centralized Workspace Settings page (`/settings`).
 * Uses unified `window.PAE.toast()`, `window.PAE.confirm()`, and `window.PAE.decodeHtmlEntities()`.
 */

import { getSettingsProfilesAndWorkspacesJs } from './settings-client-workspaces.mjs';

export function getSettingsClientAppJs() {
  return `
window.settingsApp = function settingsApp() {
  const reqFetch = (url, opts) => (
    typeof window !== 'undefined'
      ? (window.apiFetch || window.PAE?.safeApiFetch || fetch)(url, opts)
      : fetch(url, opts)
  );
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
    default_taxonomy_refresh_days: 7,
    taxonomy_annotation_cooldown_days: 60,
    taxonomy_unmapped_retry_days: 30,
    taxonomy_daily_harvest_limit: 1500,
    taxonomy_interactive_sync_limit: 5000,
    taxonomy_min_annotation_pins: 1,
    taxonomy_scope_include_related: true,
    empty_annotation_retry_enabled: true,
    empty_annotation_retry_days: 7,
    watchlist_daily_metrics_enabled: true,
    watchlist_full_sweep_enabled: true,
    watchlist_sweep_interval_days: 7,
    watchlist_pins_auto_related_enabled: false,
    watchlist_pins_related_limit: 30,
    execution_mode: 'fleet',
    default_capsule_mode: 'smart_compound',
    extraction_targets: {
      search: { enabled: true, target_pins: 500 },
      boards: { enabled: true, max_boards: 10, target_pins_per_board: 100 },
      idea_page: { enabled: true, target_pins: 250 },
      home_feed: { enabled: false, target_pins: 250 },
      related_pins: { enabled: false, target_pins: 300 }
    },
    pin_graph_rules: {
      auto_trigger_enabled: false,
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

  return {
    ...window.PAE.createStudioBaseMethods({
      toastMethodName: 'notify'
    }),
    isDark: false,
    isSidebarCollapsed: false,
    isMobileMenuOpen: false,

    isLoading: false,
    isSaving: false,
    errorMessage: '',

    workspaceId: 1,
    defaultCapsuleMode: 'smart_compound',

    form: buildDefaultForm(),

    hasCookie: false,
    cookieHealth: 'missing',
    cookieCheckedAt: null,
    cookieLastError: null,
    cookieZoneMode: 'guest_zero_cookie_fallback',
    cookieInput: '',
    isSavingCookie: false,
    isTestingCookie: false,

    workspaces: [],
    newWorkspaceName: '',
    editingWorkspaceId: null,
    editingWorkspaceName: '',
    isSavingWorkspace: false,
    isSwitchingWorkspace: false,

    setDefaultCapsuleMode(mode) {
      const clean = mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
      this.defaultCapsuleMode = clean;
      if (this.form) this.form.default_capsule_mode = clean;
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('pae_default_capsule_mode', clean);
        }
      } catch (_) {}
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

    resetDefaults() {
      this.form = buildDefaultForm();
      this.setDefaultCapsuleMode('smart_compound');
      this.notify('Defaults restored. Click Save Workspace Settings to apply.', 'info');
    },

    async init() {
      this.isDark = typeof document !== 'undefined' && document.documentElement
        ? document.documentElement.classList.contains('dark')
        : false;
      try {
        this.isSidebarCollapsed = localStorage.getItem('pae_sidebar_collapsed') === 'true';
        const savedCapsule = localStorage.getItem('pae_default_capsule_mode');
        if (savedCapsule === 'raw_capsule' || savedCapsule === 'smart_compound') {
          this.defaultCapsuleMode = savedCapsule;
        }
      } catch (_) {}

      await this.loadAll();
      this._refreshIcons();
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
      this.form.default_serp_top_n = Number(s.default_serp_top_n ?? this.form.default_serp_top_n ?? 25);
      this.form.auto_track_serp_creators = pickBool('auto_track_serp_creators', true);
      this.form.guest_only_discovery = pickBool('guest_only_discovery', false);
      this.form.watchlist_daily_metrics_enabled = pickBool('watchlist_daily_metrics_enabled', true);
      this.form.watchlist_full_sweep_enabled = pickBool('watchlist_full_sweep_enabled', true);
      this.form.watchlist_pins_auto_related_enabled = pickBool('watchlist_pins_auto_related_enabled', false);
      this.form.watchlist_pins_related_limit = pickClamped('watchlist_pins_related_limit', 10, 50, 30);
      this.form.default_newborn_cadence_days = pickDiscrete('default_newborn_cadence_days', VALID_NEWBORN_CADENCES, 10);
      this.form.default_taxonomy_refresh_days = pickDiscrete('default_taxonomy_refresh_days', VALID_TAXONOMY_REFRESH_DAYS, 7);
      this.form.taxonomy_annotation_cooldown_days = pickDiscrete('taxonomy_annotation_cooldown_days', VALID_TAXONOMY_ANNOTATION_COOLDOWN_DAYS, 60);
      this.form.taxonomy_unmapped_retry_days = pickDiscrete('taxonomy_unmapped_retry_days', VALID_TAXONOMY_UNMAPPED_RETRY_DAYS, 30);
      this.form.taxonomy_daily_harvest_limit = pickClamped('taxonomy_daily_harvest_limit', 100, 5000, 1500);
      this.form.taxonomy_interactive_sync_limit = pickClamped('taxonomy_interactive_sync_limit', 50, 5000, 5000);
      this.form.taxonomy_min_annotation_pins = pickDiscrete('taxonomy_min_annotation_pins', VALID_TAXONOMY_MIN_ANNOTATION_PINS, 1);
      this.form.taxonomy_scope_include_related = pickBool('taxonomy_scope_include_related', true);
      this.form.empty_annotation_retry_enabled = pickBool('empty_annotation_retry_enabled', true);
      this.form.empty_annotation_retry_days = pickDiscrete('empty_annotation_retry_days', VALID_EMPTY_ANNOTATION_RETRY_DAYS, 7);
      this.form.watchlist_sweep_interval_days = pickDiscrete('watchlist_sweep_interval_days', VALID_SWEEP_INTERVALS, 7);
      this.form.execution_mode = ['auto', 'direct', 'fleet'].includes(String(s.execution_mode || '')) ? s.execution_mode : 'fleet';
      const dbCapsule = String(s.default_capsule_mode ?? sData?.default_capsule_mode ?? '').trim().toLowerCase();
      if (VALID_CAPSULE_MODES.includes(dbCapsule)) {
        this.form.default_capsule_mode = dbCapsule;
        this.defaultCapsuleMode = dbCapsule;
        try { if (typeof localStorage !== 'undefined') localStorage.setItem('pae_default_capsule_mode', dbCapsule); } catch (_) {}
      } else {
        this.form.default_capsule_mode = this.defaultCapsuleMode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
      }

      const ext = s.extraction_targets || this.form.extraction_targets || {};
      this.form.extraction_targets = {
        search: {
          enabled: ext.search?.enabled !== false,
          target_pins: Number(ext.search?.target_pins ?? 500)
        },
        boards: {
          enabled: ext.boards?.enabled !== false,
          max_boards: Number(ext.boards?.max_boards ?? 10),
          target_pins_per_board: Number(ext.boards?.target_pins_per_board ?? 100)
        },
        idea_page: {
          enabled: ext.idea_page?.enabled !== false,
          target_pins: Number(ext.idea_page?.target_pins ?? 250)
        },
        home_feed: {
          enabled: Boolean(ext.home_feed?.enabled),
          target_pins: Number(ext.home_feed?.target_pins ?? 250)
        },
        related_pins: {
          enabled: Boolean(ext.related_pins?.enabled),
          target_pins: Number(ext.related_pins?.target_pins ?? 300)
        }
      };

      const pg = s.pin_graph_rules || this.form.pin_graph_rules || {};
      const rawEngineMode = String(pg.engine_mode || this.form.pin_graph_rules?.engine_mode || 'seo_pure').trim().toLowerCase();
      const rawMaxPages = Number(pg.max_pages ?? this.form.pin_graph_rules?.max_pages ?? 20);
      this.form.pin_graph_rules = {
        auto_trigger_enabled: Boolean(pg.auto_trigger_enabled),
        min_saves: Number(pg.min_saves ?? 100),
        min_repins: Number(pg.min_repins ?? 1500),
        max_pin_age_days: Number(pg.max_pin_age_days ?? 30),
        match_mode: String(pg.match_mode || 'all').toLowerCase() === 'any' ? 'any' : 'all',
        linkless_only: Boolean(pg.linkless_only),
        max_pages: Number.isFinite(rawMaxPages) ? Math.min(200, Math.max(1, Math.round(rawMaxPages))) : 20,
        seed_dedup_days: Number(pg.seed_dedup_days ?? 14),
        engine_mode: VALID_ENGINE_MODES.includes(rawEngineMode) ? rawEngineMode : 'seo_pure'
      };
    },

    async loadAll() {
      this.isLoading = true;
      this.errorMessage = '';
      try {
        const [settingsRes, cookieRes, wsRes] = await Promise.all([
          reqFetch('/api/workspaces/settings', { headers: { Accept: 'application/json' } }),
          reqFetch('/api/workspaces/cookie', { headers: { Accept: 'application/json' } }),
          reqFetch('/api/workspaces', { headers: { Accept: 'application/json' } }).catch(() => null)
        ]);

        const sData = await settingsRes.json().catch(() => ({}));
        if (!settingsRes.ok || sData.success === false) {
          throw new Error(sData.message || sData.error || 'Failed to load workspace settings');
        }
        this.workspaceId = Number(sData.workspace_id || 1);
        this._hydrateSettingsForm(sData.settings || {}, sData);

        const cData = await cookieRes.json().catch(() => ({}));
        if (cData.misconfigured || cData.cookie_health === 'decrypt_failed') {
          this.cookieHealth = 'decrypt_failed';
          this.hasCookie = false;
          this.cookieCheckedAt = cData.cookie_checked_at || null;
          this.cookieLastError = cData.cookie_last_error || cData.error_code || 'SECRET_DECRYPT_FAILED';
          this.cookieZoneMode = cData.zone_routing_mode || 'misconfigured_cookie_vault';
        } else {
          const rawHealth = String(cData.cookie_health || '').trim().toLowerCase();
          const resolvedHealth = VALID_HEALTH_STATES.includes(rawHealth)
            ? rawHealth
            : (cData.has_cookie ? 'untested' : 'missing');
          this.cookieHealth = resolvedHealth;
          this.cookieCheckedAt = cData.cookie_checked_at || null;
          this.cookieLastError = cData.cookie_last_error || null;
          this.hasCookie = resolvedHealth === 'valid' || (resolvedHealth === 'untested' && Boolean(cData.has_cookie));
          this.cookieZoneMode = cData.zone_routing_mode || (
            resolvedHealth === 'valid'
              ? 'two_zone_auth_plus_zero_cookie'
              : 'guest_zero_cookie_fallback'
          );
        }

        if (wsRes && wsRes.ok) {
          const wData = await wsRes.json().catch(() => ({}));
          this.workspaces = Array.isArray(wData.workspaces) ? wData.workspaces : [];
          if (wData.active_workspace_id) {
            this.workspaceId = Number(wData.active_workspace_id);
          }
        }
      } catch (err) {
        this.errorMessage = err.message || 'Failed to load settings.';
      } finally {
        this.isLoading = false;
        this._refreshIcons();
      }
    },

    formatCookieCheckedAt(iso) {
      if (!iso) return '—';
      try {
        const dt = new Date(iso);
        if (Number.isNaN(dt.getTime())) return String(iso);
        return dt.toLocaleString();
      } catch (_) {
        return String(iso);
      }
    },

    async saveSettings() {
      if (this.isSaving) return;
      this.isSaving = true;
      this.errorMessage = '';
      try {
        this.form.default_capsule_mode = this.defaultCapsuleMode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
        const res = await reqFetch('/api/workspaces/settings', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(this.form)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Failed to save workspace settings');
        }
        if (data.settings && typeof data.settings === 'object') {
          this._hydrateSettingsForm(data.settings, data);
        }
        if (this.cookieHealth !== 'decrypt_failed') {
          this.cookieZoneMode = this.form.guest_only_discovery
            ? 'pure_guest_discovery_override'
            : (this.cookieHealth === 'expired'
                ? 'guest_zero_cookie_fallback'
                : (this.hasCookie ? 'two_zone_auth_plus_zero_cookie' : 'guest_zero_cookie_fallback'));
        }
        this.setDefaultCapsuleMode(this.defaultCapsuleMode);
        this.notify('Workspace settings saved', 'success');
      } catch (err) {
        this.errorMessage = err.message || 'Could not save settings';
        this.notify(this.errorMessage, 'error');
      } finally {
        this.isSaving = false;
      }
    },

    async saveZoneACookie() {
      if (this.isSavingCookie) return;
      const raw = String(this.cookieInput || '').trim();
      if (raw.length <= 10) {
        this.notify('Paste a valid Pinterest session cookie string (> 10 chars)', 'warning');
        return;
      }
      this.isSavingCookie = true;
      try {
        const res = await reqFetch('/api/workspaces/cookie', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ cookie: raw })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Failed to save session cookie');
        }
        this.cookieInput = '';
        const rawHealth = String(data.cookie_health || '').trim().toLowerCase();
        const nextHealth = VALID_HEALTH_STATES.includes(rawHealth)
          ? rawHealth
          : (data.has_cookie ? 'untested' : 'missing');
        this.cookieHealth = nextHealth;
        this.cookieCheckedAt = data.cookie_checked_at || null;
        this.cookieLastError = data.cookie_last_error || null;
        this.hasCookie = nextHealth === 'valid' || (nextHealth === 'untested' && Boolean(data.has_cookie));
        this.cookieZoneMode = data.zone_routing_mode || (this.hasCookie ? 'two_zone_auth_plus_zero_cookie' : 'guest_zero_cookie_fallback');
        this.notify('Session cookie saved. Click Test Cookie to verify live.', 'success');
      } catch (err) {
        this.notify(err.message || 'Cookie save failed', 'error');
      } finally {
        this.isSavingCookie = false;
      }
    },

    async testZoneACookie() {
      if (this.isTestingCookie || this.isSavingCookie) return;
      this.isTestingCookie = true;
      try {
        const res = await reqFetch('/api/workspaces/cookie/test', {
          method: 'POST',
          headers: { Accept: 'application/json' }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.error || data.message || ('Cookie probe failed (HTTP ' + res.status + ')'));
        }
        const rawHealth = String(data.cookie_health || '').trim().toLowerCase();
        const nextHealth = VALID_HEALTH_STATES.includes(rawHealth)
          ? rawHealth
          : (data.misconfigured ? 'decrypt_failed' : (data.has_cookie ? 'valid' : 'expired'));
        this.cookieHealth = nextHealth;
        this.cookieCheckedAt = data.cookie_checked_at || new Date().toISOString();
        this.cookieLastError = data.cookie_last_error || null;
        this.hasCookie = nextHealth === 'valid';
        this.cookieZoneMode = data.zone_routing_mode || (
          nextHealth === 'valid'
            ? 'two_zone_auth_plus_zero_cookie'
            : (nextHealth === 'decrypt_failed' ? 'misconfigured_cookie_vault' : 'guest_zero_cookie_fallback')
        );
        if (nextHealth === 'valid') {
          this.notify('Session cookie verified live with Pinterest', 'success');
        } else if (nextHealth === 'decrypt_failed') {
          this.notify('Cookie decryption failed. Check encryption key or re-save cookie.', 'error');
        } else if (nextHealth === 'missing') {
          this.notify('No session cookie configured', 'info');
        } else {
          this.notify('Session cookie expired or rejected by Pinterest', 'error');
        }
      } catch (err) {
        this.cookieLastError = err.message || 'Cookie probe failed';
        this.notify(this.cookieLastError, 'error');
      } finally {
        this.isTestingCookie = false;
      }
    },

    async clearZoneACookie() {
      if (this.isSavingCookie || this.isTestingCookie) return;
      const confirmed = await this.confirmAction({
        title: 'Clear Session Cookie',
        message: 'Clear the stored Pinterest session cookie for this workspace? Authenticated surfaces will fall back to guest mode.',
        confirmLabel: 'Clear Cookie',
        cancelLabel: 'Cancel',
        destructive: true
      });
      if (!confirmed) return;
      this.isSavingCookie = true;
      try {
        const res = await reqFetch('/api/workspaces/cookie', {
          method: 'DELETE',
          headers: { Accept: 'application/json' }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Failed to clear session cookie');
        }
        this.cookieInput = '';
        this.hasCookie = false;
        this.cookieHealth = 'missing';
        this.cookieCheckedAt = data.cookie_checked_at || null;
        this.cookieLastError = null;
        this.cookieZoneMode = data.zone_routing_mode || (this.form.guest_only_discovery ? 'pure_guest_discovery_override' : 'guest_zero_cookie_fallback');
        this.notify('Session cookie cleared', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not clear cookie', 'error');
      } finally {
        this.isSavingCookie = false;
      }
    },
${getSettingsProfilesAndWorkspacesJs()}
  };
};
`;
}
