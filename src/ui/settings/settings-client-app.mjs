/**
 * src/ui/settings/settings-client-app.mjs
 *
 * Alpine.js client controller for Centralized Workspace Settings (`/settings`),
 * including Session Cookie Vault and Workspace Switcher / CRUD lifecycle.
 */

import {
  getSettingsClientConstantsAndDefaultsJs,
  getSettingsClientFormHelpersJs
} from './settings-client-helpers.mjs';

export function getSettingsClientAppJs() {
  return `
window.settingsApp = function settingsApp() {
  const reqFetch = (url, opts) => (
    typeof window !== 'undefined'
      ? (window.apiFetch || window.PAE?.safeApiFetch || window.PAE?.fetch || fetch)(url, opts)
      : fetch(url, opts)
  );
  const reqJson = async (url, opts = {}) => {
    if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.apiJson === 'function') {
      return window.PAE.apiJson(url, opts);
    }
    const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    const reqOpts = { method: opts.method || 'GET', headers };
    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      reqOpts.body = JSON.stringify(opts.json);
    }
    const res = await reqFetch(url, reqOpts);
    const data = await res.json().catch(() => ({}));
    const ok = Boolean(res && res.ok && data && data.success !== false);
    return { ok, status: res ? res.status : 0, data, error: ok ? '' : (data.message || data.error || ('HTTP ' + (res ? res.status : 'ERR'))) };
  };
  const invalidateBoot = (slice) => {
    if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
      window.PAE.invalidateBootstrap(slice);
    }
  };
${getSettingsClientConstantsAndDefaultsJs()}

  return {
    ...window.PAE.createStudioBaseMethods({ toastMethodName: 'notify' }),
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
    zoneAGuard: buildDefaultZoneAGuard(),

    workspaces: [],
    newWorkspaceName: '',
    editingWorkspaceId: null,
    editingWorkspaceName: '',
    isSavingWorkspace: false,
    isSwitchingWorkspace: false,
${getSettingsClientFormHelpersJs()},

    async init() {
      const shell = typeof window !== 'undefined' && window.PAE && typeof window.PAE.readStudioShellState === 'function'
        ? window.PAE.readStudioShellState()
        : null;
      this.isDark = typeof document !== 'undefined' && document.documentElement
        ? document.documentElement.classList.contains('dark')
        : Boolean(shell && shell.isDark);
      try {
        this.isSidebarCollapsed = shell ? shell.isSidebarCollapsed : localStorage.getItem('pae_sidebar_collapsed') === 'true';
        const savedCapsule = localStorage.getItem('pae_default_capsule_mode');
        if (savedCapsule === 'raw_capsule' || savedCapsule === 'smart_compound') this.defaultCapsuleMode = savedCapsule;
      } catch (_) {}

      await this.loadAll(false);
      this._refreshIcons();
    },

    _applyZoneAGuard(guard) {
      if (!guard || typeof guard !== 'object') return;
      const cap = Number(guard.daily_cap);
      const reqs = Number(guard.daily_requests);
      this.zoneAGuard = {
        daily_requests: Number.isFinite(reqs) && reqs >= 0 ? Math.floor(reqs) : 0,
        daily_cap: Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 1200,
        daily_date: guard.daily_date ? String(guard.daily_date) : null,
        cooldown_until: guard.cooldown_until ? String(guard.cooldown_until) : null,
        is_cooling_down: Boolean(guard.is_cooling_down),
        lease_active: Boolean(guard.lease_active)
      };
    },

    _applyCookiePayload(data, mode) {
      const cData = data || {};
      this._applyZoneAGuard(cData.zone_a_guard);
      if (mode !== 'test' && (cData.misconfigured || cData.cookie_health === 'decrypt_failed')) {
        this.cookieHealth = 'decrypt_failed';
        this.hasCookie = false;
        this.cookieCheckedAt = cData.cookie_checked_at || null;
        this.cookieLastError = cData.cookie_last_error || cData.error_code || 'SECRET_DECRYPT_FAILED';
        this.cookieZoneMode = cData.zone_routing_mode || 'misconfigured_cookie_vault';
        return 'decrypt_failed';
      }
      const rawHealth = String(cData.cookie_health || '').trim().toLowerCase();
      const fallback = mode === 'test'
        ? (cData.misconfigured ? 'decrypt_failed' : (cData.has_cookie ? 'valid' : 'expired'))
        : (cData.has_cookie ? 'untested' : 'missing');
      const resolved = VALID_HEALTH_STATES.includes(rawHealth) ? rawHealth : fallback;
      this.cookieHealth = resolved;
      this.cookieCheckedAt = cData.cookie_checked_at || (mode === 'test' ? new Date().toISOString() : null);
      this.cookieLastError = cData.cookie_last_error || null;
      this.hasCookie = mode === 'test'
        ? resolved === 'valid'
        : (resolved === 'valid' || (resolved === 'untested' && Boolean(cData.has_cookie)));
      this.cookieZoneMode = cData.zone_routing_mode || (
        resolved === 'valid'
          ? 'two_zone_auth_plus_zero_cookie'
          : (resolved === 'decrypt_failed' ? 'misconfigured_cookie_vault' : 'guest_zero_cookie_fallback')
      );
      return resolved;
    },

    async loadAll(forceRefresh = false) {
      this.isLoading = true;
      this.errorMessage = '';
      if (forceRefresh) invalidateBoot();
      try {
        const bootSettings = !forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function'
          ? window.PAE.getBootstrapSlice('workspace_settings')
          : null;
        const hasBootSettings = Boolean(bootSettings && bootSettings.success !== false && bootSettings.settings && typeof bootSettings.settings === 'object');
        const settingsPromise = hasBootSettings
          ? Promise.resolve({ ok: true, data: bootSettings })
          : reqJson('/api/workspaces/settings');

        const [settingsRes, cookieRes, wData] = await Promise.all([
          settingsPromise,
          reqJson('/api/workspaces/cookie'),
          this._loadWorkspacesSlice(forceRefresh)
        ]);

        if (!settingsRes.ok) throw new Error(settingsRes.error || 'Failed to load workspace settings');
        const sData = settingsRes.data || {};
        this.workspaceId = Number(sData.workspace_id || 1);
        this._hydrateSettingsForm(sData.settings || {}, sData);
        this._applyZoneAGuard(sData.zone_a_guard);
        this._applyCookiePayload(cookieRes.data, 'load');

        if (wData && Array.isArray(wData.workspaces)) {
          this.workspaces = wData.workspaces;
          if (wData.active_workspace_id) this.workspaceId = Number(wData.active_workspace_id);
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
        const rawTopN = (this.form.default_serp_top_n === null || this.form.default_serp_top_n === undefined || this.form.default_serp_top_n === '') ? NaN : Number(this.form.default_serp_top_n);
        this.form.default_serp_top_n = Number.isFinite(rawTopN) ? Math.min(50, Math.max(5, Math.round(rawTopN))) : 25;
        this.form.default_capsule_mode = this.defaultCapsuleMode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
        const res = await reqJson('/api/workspaces/settings', { method: 'PATCH', json: this.form });
        if (!res.ok) throw new Error(res.error || 'Failed to save workspace settings');
        if (res.data.settings && typeof res.data.settings === 'object') {
          this._hydrateSettingsForm(res.data.settings, res.data);
        }
        this._applyZoneAGuard(res.data.zone_a_guard);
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
        const res = await reqJson('/api/workspaces/cookie', { method: 'POST', json: { cookie: raw } });
        if (!res.ok) throw new Error(res.error || 'Failed to save session cookie');
        this.cookieInput = '';
        this._applyCookiePayload(res.data, 'save');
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
        const res = await reqJson('/api/workspaces/cookie/test', { method: 'POST' });
        if (!res.ok) throw new Error(res.error || ('Cookie probe failed (HTTP ' + res.status + ')'));
        const nextHealth = this._applyCookiePayload(res.data, 'test');
        if (nextHealth === 'valid') this.notify('Session cookie verified live with Pinterest', 'success');
        else if (nextHealth === 'decrypt_failed') this.notify('Cookie decryption failed. Check encryption key or re-save cookie.', 'error');
        else if (nextHealth === 'missing') this.notify('No session cookie configured', 'info');
        else this.notify('Session cookie expired or rejected by Pinterest', 'error');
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
        const res = await reqJson('/api/workspaces/cookie', { method: 'DELETE' });
        if (!res.ok) throw new Error(res.error || 'Failed to clear session cookie');
        this.cookieInput = '';
        this.hasCookie = false;
        this.cookieHealth = 'missing';
        this.cookieCheckedAt = res.data.cookie_checked_at || null;
        this.cookieLastError = null;
        this.cookieZoneMode = res.data.zone_routing_mode || (this.form.guest_only_discovery ? 'pure_guest_discovery_override' : 'guest_zero_cookie_fallback');
        this.notify('Session cookie cleared', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not clear cookie', 'error');
      } finally {
        this.isSavingCookie = false;
      }
    },

    async _loadWorkspacesSlice(forceRefresh = false) {
      if (!forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function') {
        const bootWs = window.PAE.getBootstrapSlice('workspaces');
        if (bootWs && Array.isArray(bootWs.workspaces) && bootWs.workspaces.length > 0 && !bootWs.partial) return bootWs;
      }
      const res = await reqJson('/api/workspaces').catch(() => null);
      return res && res.ok ? res.data : null;
    },

    clearWorkspaceClientCaches() {
      const sweep = (store) => {
        if (!store || typeof store.length !== 'number') return;
        const doomed = [];
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (k && (k.startsWith('pae_ws_') || k === 'pae_pin_breadcrumb_ctx')) doomed.push(k);
        }
        doomed.forEach((k) => { try { store.removeItem(k); } catch (_) {} });
      };
      try { if (typeof localStorage !== 'undefined') sweep(localStorage); } catch (_) {}
      try { if (typeof sessionStorage !== 'undefined') sweep(sessionStorage); } catch (_) {}
    },

    _notifyWorkspacesChanged() {
      try {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('pae:workspaces-changed', { detail: { workspace_id: this.workspaceId } }));
        }
      } catch (_) {}
    },

    _applyWorkspaceSwitch(nextId, toastMsg) {
      this.workspaceId = nextId;
      if (typeof window !== 'undefined') {
        window.__PAE_ACTIVE_WORKSPACE_ID__ = nextId;
        if (window.PAE && typeof window.PAE.notifyWorkspaceSwitch === 'function') {
          window.PAE.notifyWorkspaceSwitch(nextId);
        }
      }
      this.clearWorkspaceClientCaches();
      this.notify(toastMsg, 'success');
      if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
        window.location.reload();
        return true;
      }
      return false;
    },

    async createWorkspace() {
      const name = String(this.newWorkspaceName || '').trim();
      if (!name || this.isSavingWorkspace) return;
      this.isSavingWorkspace = true;
      try {
        const res = await reqJson('/api/workspaces', { method: 'POST', json: { name } });
        if (!res.ok) throw new Error(res.error || 'Failed to create workspace');
        this.newWorkspaceName = '';
        invalidateBoot('workspaces');
        await this.loadAll(true);
        this._notifyWorkspacesChanged();
        this.notify('Workspace created', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not create workspace', 'error');
      } finally {
        this.isSavingWorkspace = false;
      }
    },

    startRenameWorkspace(ws) {
      if (!ws || !ws.id) return;
      this.editingWorkspaceId = ws.id;
      this.editingWorkspaceName = this.decodeText(ws.name || '');
    },

    async saveWorkspaceRename(id) {
      const name = String(this.editingWorkspaceName || '').trim();
      if (!id || !name || this.isSavingWorkspace) return;
      this.isSavingWorkspace = true;
      try {
        const res = await reqJson('/api/workspaces/' + encodeURIComponent(id), { method: 'PATCH', json: { name } });
        if (!res.ok) throw new Error(res.error || 'Failed to rename workspace');
        this.editingWorkspaceId = null;
        this.editingWorkspaceName = '';
        invalidateBoot('workspaces');
        await this.loadAll(true);
        this._notifyWorkspacesChanged();
        this.notify('Workspace renamed', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not rename workspace', 'error');
      } finally {
        this.isSavingWorkspace = false;
      }
    },

    async switchActiveWorkspace(targetId) {
      const id = Number(targetId);
      if (!Number.isInteger(id) || id <= 0 || this.isSwitchingWorkspace) return;
      this.isSwitchingWorkspace = true;
      try {
        const res = await reqJson('/api/workspaces/switch', { method: 'POST', json: { workspace_id: id } });
        if (!res.ok) throw new Error(res.error || 'Failed to switch workspace');
        if (!this._applyWorkspaceSwitch(id, 'Switched active workspace')) {
          await this.loadAll(true);
        }
      } catch (err) {
        this.notify(err.message || 'Could not switch workspace', 'error');
      } finally {
        this.isSwitchingWorkspace = false;
      }
    },

    async deleteWorkspaceItem(ws) {
      if (this.isWorkspaceDeleteDisabled(ws)) return;
      const confirmed = await this.confirmAction({
        title: 'Delete Workspace',
        message: 'Delete workspace "' + this.decodeText(ws.name || ('#' + ws.id)) + '" and its scoped campaigns? This cannot be undone.',
        confirmLabel: 'Delete Workspace',
        cancelLabel: 'Cancel',
        destructive: true
      });
      if (!confirmed) return;
      const deletedActive = Number(ws.id) === Number(this.workspaceId);
      this.isSavingWorkspace = true;
      try {
        const res = await reqJson('/api/workspaces/' + encodeURIComponent(ws.id), { method: 'DELETE' });
        if (!res.ok) throw new Error(res.error || 'Failed to delete workspace');
        if (deletedActive && this._applyWorkspaceSwitch(Number(res.data?.active_workspace_id || 1), 'Workspace deleted')) return;
        invalidateBoot('workspaces');
        await this.loadAll(true);
        this._notifyWorkspacesChanged();
        this.notify('Workspace deleted', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not delete workspace', 'error');
      } finally {
        this.isSavingWorkspace = false;
      }
    }
  };
};
`;
}
