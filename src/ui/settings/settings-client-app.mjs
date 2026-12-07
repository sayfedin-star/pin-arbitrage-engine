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
    typeof window !== 'undefined' && typeof window.apiFetch === 'function'
      ? window.apiFetch(url, opts)
      : fetch(url, opts)
  );
  const VALID_HEALTH_STATES = ['missing', 'untested', 'valid', 'expired', 'decrypt_failed'];
  const VALID_SWEEP_INTERVALS = [7, 14, 21, 30];
  const VALID_NEWBORN_CADENCES = [0, 7, 10, 14, 30];

  return {
    isDark: false,
    isSidebarCollapsed: false,
    isMobileMenuOpen: false,

    isLoading: false,
    isSaving: false,
    errorMessage: '',

    workspaceId: 1,
    defaultCapsuleMode: 'smart_compound',

    form: {
      max_pin_age_days: 30,
      min_repin_count: 20,
      min_save_count: 0,
      default_serp_top_n: 25,
      auto_track_serp_creators: true,
      default_newborn_cadence_days: 10,
      watchlist_sweep_interval_days: 7,
      execution_mode: 'fleet',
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
        min_repins: 200,
        max_pin_age_days: 30,
        match_mode: 'any',
        linkless_only: false,
        max_pages: 20,
        seed_dedup_days: 14
      }
    },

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

    decodeText(val) {
      if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.decodeHtmlEntities === 'function') {
        return window.PAE.decodeHtmlEntities(val);
      }
      return String(val == null ? '' : val);
    },

    notify(msg, type) {
      if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toast === 'function') {
        window.PAE.toast(String(msg || ''), type || 'info');
      }
    },

    async confirmAction(opts) {
      if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.confirm === 'function') {
        return await window.PAE.confirm(opts);
      }
      return true;
    },

    setDefaultCapsuleMode(mode) {
      const clean = mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
      this.defaultCapsuleMode = clean;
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

    async init() {
      this.isDark = typeof document !== 'undefined' && document.documentElement
        ? document.documentElement.classList.contains('dark')
        : false;
      try {
        this.isSidebarCollapsed = (
          localStorage.getItem('pae_sidebar_collapsed') === 'true' ||
          localStorage.getItem('pa_sidebar_collapsed') === 'true'
        );
        const savedCapsule = localStorage.getItem('pae_default_capsule_mode');
        if (savedCapsule === 'raw_capsule' || savedCapsule === 'smart_compound') {
          this.defaultCapsuleMode = savedCapsule;
        }
      } catch (_) {}

      await this.loadAll();
      this.$nextTick(() => {
        if (typeof window !== 'undefined' && window.lucide && typeof window.lucide.createIcons === 'function') {
          window.lucide.createIcons();
        }
      });
    },

    toggleTheme() {
      if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toggleTheme === 'function') {
        this.isDark = window.PAE.toggleTheme();
      } else {
        this.isDark = !this.isDark;
        if (typeof document !== 'undefined' && document.documentElement) {
          document.documentElement.classList.toggle('dark', this.isDark);
        }
        try { localStorage.setItem('pa_theme', this.isDark ? 'dark' : 'light'); } catch (_) {}
      }
      this.$nextTick(() => {
        if (typeof window !== 'undefined' && window.lucide && typeof window.lucide.createIcons === 'function') {
          window.lucide.createIcons();
        }
      });
    },

    toggleSidebar() {
      if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.toggleSidebar === 'function') {
        this.isSidebarCollapsed = window.PAE.toggleSidebar();
        return;
      }
      this.isSidebarCollapsed = !this.isSidebarCollapsed;
      try { localStorage.setItem('pae_sidebar_collapsed', String(this.isSidebarCollapsed)); } catch (_) {}
    },

    _hydrateSettingsForm(s, sData) {
      if (!s || typeof s !== 'object') return;
      this.form.max_pin_age_days = Number(s.max_pin_age_days ?? this.form.max_pin_age_days ?? 30);
      this.form.min_repin_count = Number(s.min_repin_count ?? this.form.min_repin_count ?? 20);
      this.form.min_save_count = Number(s.min_save_count ?? this.form.min_save_count ?? 0);
      this.form.default_serp_top_n = Number(s.default_serp_top_n ?? this.form.default_serp_top_n ?? 25);
      this.form.auto_track_serp_creators = typeof s.auto_track_serp_creators === 'boolean'
        ? s.auto_track_serp_creators
        : (typeof this.form.auto_track_serp_creators === 'boolean' ? this.form.auto_track_serp_creators : true);
      const rawCadence = (s.default_newborn_cadence_days !== undefined && s.default_newborn_cadence_days !== null && s.default_newborn_cadence_days !== '')
        ? Number(s.default_newborn_cadence_days)
        : Number(this.form.default_newborn_cadence_days ?? 10);
      this.form.default_newborn_cadence_days = VALID_NEWBORN_CADENCES.includes(rawCadence) ? rawCadence : 10;
      const rawInterval = Number(s.watchlist_sweep_interval_days ?? sData?.watchlist_sweep_interval_days ?? this.form.watchlist_sweep_interval_days ?? 7);
      this.form.watchlist_sweep_interval_days = VALID_SWEEP_INTERVALS.includes(rawInterval) ? rawInterval : 7;
      this.form.execution_mode = ['auto', 'direct', 'fleet'].includes(String(s.execution_mode || '')) ? s.execution_mode : 'fleet';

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
      this.form.pin_graph_rules = {
        auto_trigger_enabled: Boolean(pg.auto_trigger_enabled),
        min_saves: Number(pg.min_saves ?? 100),
        min_repins: Number(pg.min_repins ?? 200),
        max_pin_age_days: Number(pg.max_pin_age_days ?? 30),
        match_mode: String(pg.match_mode || 'any').toLowerCase() === 'all' ? 'all' : 'any',
        linkless_only: Boolean(pg.linkless_only),
        max_pages: Number(pg.max_pages ?? 20),
        seed_dedup_days: Number(pg.seed_dedup_days ?? 14)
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
        this.$nextTick(() => {
          if (typeof window !== 'undefined' && window.lucide && typeof window.lucide.createIcons === 'function') {
            window.lucide.createIcons();
          }
        });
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
        this.cookieZoneMode = 'guest_zero_cookie_fallback';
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
