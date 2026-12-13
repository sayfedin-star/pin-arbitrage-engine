/**
 * src/ui/settings/settings-client-app.mjs
 *
 * Alpine.js client controller for the Centralized Workspace Settings page (`/settings`).
 * Uses unified `window.PAE.toast()`, `window.PAE.confirm()`, and `window.PAE.decodeHtmlEntities()`.
 */

import {
  getSettingsClientConstantsAndDefaultsJs,
  getSettingsClientFormHelpersJs
} from './settings-client-helpers.mjs';
import { getSettingsProfilesAndWorkspacesJs } from './settings-client-workspaces.mjs';

export function getSettingsClientAppJs() {
  return `
window.settingsApp = function settingsApp() {
  const reqFetch = (url, opts) => (
    typeof window !== 'undefined'
      ? (window.apiFetch || window.PAE?.safeApiFetch || fetch)(url, opts)
      : fetch(url, opts)
  );
${getSettingsClientConstantsAndDefaultsJs()}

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
${getSettingsClientFormHelpersJs()},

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

      await this.loadAll(false);
      this._refreshIcons();
    },

    async loadAll(forceRefresh = false) {
      this.isLoading = true;
      this.errorMessage = '';
      if (forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
        window.PAE.invalidateBootstrap();
      }
      try {
        const bootSettings = !forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function'
          ? window.PAE.getBootstrapSlice('workspace_settings')
          : null;
        const hasBootSettings = Boolean(bootSettings && bootSettings.success !== false && bootSettings.settings && typeof bootSettings.settings === 'object');
        const settingsPromise = hasBootSettings
          ? Promise.resolve({ ok: true, _bootData: bootSettings })
          : reqFetch('/api/workspaces/settings', { headers: { Accept: 'application/json' } });

        const [settingsRes, cookieRes, wData] = await Promise.all([
          settingsPromise,
          reqFetch('/api/workspaces/cookie', { headers: { Accept: 'application/json' } }),
          this._loadWorkspacesSlice(forceRefresh)
        ]);

        const sData = settingsRes && settingsRes._bootData
          ? settingsRes._bootData
          : await settingsRes.json().catch(() => ({}));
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

        if (wData && Array.isArray(wData.workspaces)) {
          this.workspaces = wData.workspaces;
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
