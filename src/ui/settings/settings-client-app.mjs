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
import { getSettingsCookiePoolClientMembersJs } from './settings-cookie-pool.mjs';
import { getSettingsStorageClientMembersJs } from './settings-storage-client.mjs';

export function getSettingsClientAppJs() {
  return `
window.settingsApp = function settingsApp() {
  const reqJson = async (url, opts = {}) => {
    if (window.PAE && typeof window.PAE.apiJson === 'function') return window.PAE.apiJson(url, opts);
    const headers = Object.assign({ Accept: 'application/json' }, opts.json !== undefined ? { 'Content-Type': 'application/json' } : {}, opts.headers || {});
    const res = await (window.PAE?.apiFetch || window.PAE?.fetch)(url, { method: opts.method || 'GET', headers, ...(opts.json !== undefined ? { body: JSON.stringify(opts.json) } : {}) });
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
    cookieError: '',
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
${getSettingsCookiePoolClientMembersJs()},
${getSettingsStorageClientMembersJs()},

    async init() {
      const shell = typeof window !== 'undefined' && window.PAE && typeof window.PAE.readStudioShellState === 'function'
        ? window.PAE.readStudioShellState()
        : null;
      this.isDark = typeof document !== 'undefined' && document.documentElement
        ? document.documentElement.classList.contains('dark')
        : Boolean(shell && shell.isDark);
      try {
        this.isSidebarCollapsed = shell ? shell.isSidebarCollapsed : localStorage.getItem('pae_sidebar_collapsed') === 'true';
      } catch (_) {}

      await this.loadAll(false);
      await this.loadStorageTelemetry({ syncSettings: true });
      this._refreshIcons();
    },

    _applyZoneAGuard(guard) {
      if (!guard || typeof guard !== 'object') return;
      const reqs = Number(guard.daily_requests);
      this.zoneAGuard = {
        daily_requests: Number.isFinite(reqs) && reqs >= 0 ? Math.floor(reqs) : 0,
        daily_date: guard.daily_date ? String(guard.daily_date) : null,
        cooldown_until: guard.cooldown_until ? String(guard.cooldown_until) : null,
        is_cooling_down: Boolean(guard.is_cooling_down),
        parallel_mode: guard.parallel_mode !== false,
        pool_size: Number(guard.pool_size ?? this.poolSummary?.pool_size ?? 0),
        healthy_count: Number(guard.healthy_count ?? this.poolSummary?.healthy_count ?? 0),
        cooling_count: Number(guard.cooling_count ?? this.poolSummary?.cooling_count ?? 0),
        expired_count: Number(guard.expired_count ?? this.poolSummary?.expired_count ?? 0)
      };
    },

    _applyCookiePayload(data, mode) {
      const cData = data || {};
      this.cookieError = '';
      this._applyZoneAGuard(cData.zone_a_guard);
      this._applyPoolSummary(cData);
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
        const bs = bootSettings && bootSettings.success !== false ? bootSettings.settings : null;
        const hasBootSettings = Boolean(
          bs && typeof bs === 'object' && bs.pin_graph_rules && bs.extraction_targets &&
          ['taxonomy_annotation_cooldown_days', 'taxonomy_unmapped_retry_days', 'taxonomy_min_annotation_pins', 'empty_annotation_retry_enabled', 'empty_annotation_retry_days'].every((k) => bs[k] !== undefined)
        );
        const settingsPromise = hasBootSettings ? Promise.resolve({ ok: true, data: bootSettings }) : reqJson('/api/workspaces/settings');
        const hasBootCookie = Boolean(!forceRefresh && bootSettings && bootSettings.success !== false && bootSettings.cookie_status && typeof bootSettings.cookie_status === 'object');
        const cookiePromise = hasBootCookie
          ? Promise.resolve({ ok: true, data: bootSettings.cookie_status })
          : reqJson('/api/workspaces/cookie');

        const [settingsRes, cookieRes, wData] = await Promise.all([
          settingsPromise,
          cookiePromise,
          this._loadWorkspacesSlice(forceRefresh),
          this.loadCookiePool(),
          ...(forceRefresh ? [this.loadStorageTelemetry()] : [])
        ]);

        if (!settingsRes.ok) throw new Error(settingsRes.error || 'Failed to load workspace settings');
        const sData = settingsRes.data || {};
        this.workspaceId = Number(sData.workspace_id || 1);
        this._hydrateSettingsForm(sData.settings || {}, sData);
        this._applyZoneAGuard(sData.zone_a_guard);
        if (cookieRes.ok && this.cookiePool.length === 0) this._applyCookiePayload(cookieRes.data, 'load');
        else if (!cookieRes.ok && this.cookiePool.length === 0) this.cookieError = cookieRes.error || 'Failed to load session cookie status';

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
        this.form.default_serp_top_n = Number(this.form.default_serp_top_n);
        this.form.auth_max_concurrent_shards_per_cookie = Number(this.form.auth_max_concurrent_shards_per_cookie);
        this.form.newborn_max_daily_campaigns = Number(this.form.newborn_max_daily_campaigns);
        this.form.retention_enabled = Boolean(this.form.retention_enabled);
        this.form.retention_days = Number(this.form.retention_days);
        this.form.default_capsule_mode = this.defaultCapsuleMode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
        const res = await reqJson('/api/workspaces/settings', { method: 'PATCH', json: this.form });
        if (!res.ok) throw new Error(res.error || 'Failed to save workspace settings');
        invalidateBoot('workspace_settings');
        if (res.data.settings && typeof res.data.settings === 'object') {
          this._hydrateSettingsForm(res.data.settings, res.data);
        }
        this._applyZoneAGuard(res.data.zone_a_guard);
        this._applyPoolSummary(res.data.cookie_status || res.data.settings);
        this._syncCookieZoneModeAfterSave();
        this.setDefaultCapsuleMode(this.defaultCapsuleMode);
        this.notify('Workspace settings saved', 'success');
      } catch (err) {
        this.errorMessage = err.message || 'Could not save settings';
        this.notify(this.errorMessage, 'error');
      } finally {
        this.isSaving = false;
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
          if (k && (k.startsWith('pae_ws_') || k === 'pae_pin_breadcrumb_ctx' || k === 'pae_default_capsule_mode')) doomed.push(k);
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
      this.isSavingWorkspace = true;
      try {
        const res = await reqJson('/api/workspaces/' + encodeURIComponent(ws.id), { method: 'DELETE' });
        if (!res.ok) throw new Error(res.error || 'Failed to delete workspace');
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
