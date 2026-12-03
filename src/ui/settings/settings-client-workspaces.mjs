/**
 * src/ui/settings/settings-client-workspaces.mjs
 *
 * Pure JS method fragment for Named Rule Profiles CRUD and Workspace Switcher/CRUD
 * injected into `window.settingsApp()` by `src/ui/settings/settings-client-app.mjs`.
 */

export function getSettingsProfilesAndWorkspacesJs() {
  return `
    openNewRuleForm() {
      this.editingRuleId = null;
      this.editingQualificationConfig = null;
      this.ruleForm = {
        name: '',
        description: '',
        max_age_days: this.form.max_pin_age_days,
        min_repins: this.form.min_repin_count,
        min_saves: this.form.min_save_count,
        is_default: false
      };
      this.showRuleForm = true;
    },

    editRuleProfile(profile) {
      const q = (profile && profile.qualification_config && typeof profile.qualification_config === 'object')
        ? { ...profile.qualification_config }
        : {};
      this.editingRuleId = profile.id;
      this.editingQualificationConfig = q;
      this.ruleForm = {
        name: profile.name || '',
        description: profile.description || '',
        max_age_days: Number(q.max_pin_age_days ?? q.max_age_days ?? 30),
        min_repins: Number(q.min_repin_count ?? q.min_repins ?? 20),
        min_saves: Number(q.min_save_count ?? q.min_saves ?? 0),
        is_default: Boolean(profile.is_default)
      };
      this.showRuleForm = true;
    },

    async submitRuleProfile() {
      const name = String(this.ruleForm.name || '').trim();
      if (!name || this.isSavingRule) return;
      this.isSavingRule = true;
      try {
        const url = this.editingRuleId
          ? ('/api/newborn/rules/' + encodeURIComponent(this.editingRuleId))
          : '/api/newborn/rules';
        const method = this.editingRuleId ? 'PUT' : 'POST';
        const maxAge = Number(this.ruleForm.max_age_days) || 30;
        const baseConfig = (this.editingRuleId && this.editingQualificationConfig && typeof this.editingQualificationConfig === 'object')
          ? { ...this.editingQualificationConfig }
          : {};
        if (Number(baseConfig.max_age_days ?? baseConfig.max_pin_age_days) !== maxAge) {
          delete baseConfig.age_window_preset;
        }
        const res = await reqFetch(url, {
          method,
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            name,
            description: String(this.ruleForm.description || '').trim(),
            is_default: Boolean(this.ruleForm.is_default),
            qualification_config: {
              ...baseConfig,
              max_age_days: maxAge,
              max_pin_age_days: maxAge,
              min_repin_count: Math.max(0, Number(this.ruleForm.min_repins) || 0),
              min_save_count: Math.max(0, Number(this.ruleForm.min_saves) || 0)
            }
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Failed to save rule profile');
        }
        this.showRuleForm = false;
        this.editingRuleId = null;
        this.editingQualificationConfig = null;
        await this.loadAll();
        this.notify('Rule profile saved', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not save rule profile', 'error');
      } finally {
        this.isSavingRule = false;
      }
    },

    async deleteRuleProfile(profile) {
      if (!profile || !profile.id || profile.is_default) return;
      if (!this.deletingRuleIds) this.deletingRuleIds = {};
      if (this.deletingRuleIds[profile.id]) return;
      const confirmed = await this.confirmAction({
        title: 'Delete Rule Profile',
        message: 'Delete rule profile "' + this.decodeText(profile.name || ('#' + profile.id)) + '"?',
        confirmLabel: 'Delete Profile',
        cancelLabel: 'Cancel',
        destructive: true
      });
      if (!confirmed) return;
      this.deletingRuleIds[profile.id] = true;
      try {
        const res = await reqFetch('/api/newborn/rules/' + encodeURIComponent(profile.id), {
          method: 'DELETE',
          headers: { Accept: 'application/json' }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Failed to delete rule profile');
        }
        await this.loadAll();
        this.notify('Rule profile deleted', 'success');
      } catch (err) {
        this.notify(err.message || 'Could not delete rule profile', 'error');
      } finally {
        this.deletingRuleIds[profile.id] = false;
      }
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
        await this.loadAll();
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
        await this.loadAll();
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
        if (typeof window !== 'undefined') window.__PAE_ACTIVE_WORKSPACE_ID__ = id;
        this.clearWorkspaceClientCaches();
        this.notify('Switched active workspace', 'success');
        if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
          window.location.reload();
        } else {
          await this.loadAll();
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
          if (typeof window !== 'undefined') window.__PAE_ACTIVE_WORKSPACE_ID__ = nextId;
          this.clearWorkspaceClientCaches();
          this.notify('Workspace deleted', 'success');
          if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
            window.location.reload();
            return;
          }
        }
        await this.loadAll();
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
