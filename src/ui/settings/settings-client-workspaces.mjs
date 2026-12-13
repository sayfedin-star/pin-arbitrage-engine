/**
 * src/ui/settings/settings-client-workspaces.mjs
 *
 * Pure JS method fragment for Workspace Switcher/CRUD
 * injected into `window.settingsApp()` by `src/ui/settings/settings-client-app.mjs`.
 */

export function getSettingsProfilesAndWorkspacesJs() {
  return `
    async _loadWorkspacesSlice(forceRefresh = false) {
      if (!forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function') {
        const bootWs = window.PAE.getBootstrapSlice('workspaces');
        if (bootWs && Array.isArray(bootWs.workspaces) && bootWs.workspaces.length > 0) {
          return bootWs;
        }
      }
      const wsRes = await reqFetch('/api/workspaces', { headers: { Accept: 'application/json' } }).catch(() => null);
      if (!wsRes || !wsRes.ok) return null;
      return await wsRes.json().catch(() => ({}));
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

    async createWorkspace() {
      const name = String(this.newWorkspaceName || '').trim();
      if (!name || this.isSavingWorkspace) return;
      this.isSavingWorkspace = true;
      try {
        const res = await reqFetch('/api/workspaces', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ name })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Failed to create workspace');
        }
        this.newWorkspaceName = '';
        if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
          window.PAE.invalidateBootstrap('workspaces');
        }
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
        const res = await reqFetch('/api/workspaces/' + encodeURIComponent(id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ name })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Failed to rename workspace');
        }
        this.editingWorkspaceId = null;
        this.editingWorkspaceName = '';
        if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
          window.PAE.invalidateBootstrap('workspaces');
        }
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
        const res = await reqFetch('/api/workspaces/switch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ workspace_id: id })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Failed to switch workspace');
        }
        this.workspaceId = id;
        if (typeof window !== 'undefined') {
          window.__PAE_ACTIVE_WORKSPACE_ID__ = id;
          if (window.PAE && typeof window.PAE.notifyWorkspaceSwitch === 'function') {
            window.PAE.notifyWorkspaceSwitch(id);
          }
        }
        this.clearWorkspaceClientCaches();
        this.notify('Switched active workspace', 'success');
        if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
          window.location.reload();
        } else {
          await this.loadAll(true);
        }
      } catch (err) {
        this.notify(err.message || 'Could not switch workspace', 'error');
      } finally {
        this.isSwitchingWorkspace = false;
      }
    },

    async deleteWorkspaceItem(ws) {
      if (!ws || !ws.id || ws.is_default || Number(ws.id) === 1 || this.workspaces.length <= 1) return;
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
        const res = await reqFetch('/api/workspaces/' + encodeURIComponent(ws.id), {
          method: 'DELETE',
          headers: { Accept: 'application/json' }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Failed to delete workspace');
        }
        if (deletedActive) {
          const nextId = Number(data?.active_workspace_id || 1);
          this.workspaceId = nextId;
          if (typeof window !== 'undefined') {
            window.__PAE_ACTIVE_WORKSPACE_ID__ = nextId;
            if (window.PAE && typeof window.PAE.notifyWorkspaceSwitch === 'function') {
              window.PAE.notifyWorkspaceSwitch(nextId);
            }
          }
          this.clearWorkspaceClientCaches();
          this.notify('Workspace deleted', 'success');
          if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
            window.location.reload();
            return;
          }
        }
        if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
          window.PAE.invalidateBootstrap('workspaces');
        }
        await this.loadAll(true);
        this._notifyWorkspacesChanged();
        this.notify('Workspace deleted', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not delete workspace', 'error');
      } finally {
        this.isSavingWorkspace = false;
      }
    }
  `;
}
