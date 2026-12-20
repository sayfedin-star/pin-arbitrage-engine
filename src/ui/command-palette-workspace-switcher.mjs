/**
 * src/ui/command-palette-workspace-switcher.mjs
 *
 * Pure JS runtime fragment for `window.paeWorkspaceSwitcher` and
 * `Ctrl+B` / `Cmd+B` sidebar toggle shortcut. Icon hydration is owned
 * centrally by `PAE.refreshIcons` in `public/shell/pae-studio-base.js`.
 */

export function getWorkspaceSwitcherAndBootstrapJs() {
  return `
    (function() {
      var _sharedWorkspacesPromise = null;
      var _sharedWorkspacesData = null;
      var _switcherInstances = [];

      function applyWorkspacesPayload(inst, data) {
        if (!inst || !data || !Array.isArray(data.workspaces) || data.workspaces.length === 0) return;
        inst.workspaces = data.workspaces;
        inst.activeWorkspaceId = Number(data.active_workspace_id || data.workspaces[0].id || 1);
        if (typeof window !== 'undefined') {
          window.__PAE_ACTIVE_WORKSPACE_ID__ = inst.activeWorkspaceId;
        }
      }

      function fetchSharedWorkspaces(forceNetwork) {
        if (!forceNetwork && !_sharedWorkspacesData && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function') {
          var bootSlice = window.PAE.getBootstrapSlice('workspaces');
          if (bootSlice && Array.isArray(bootSlice.workspaces) && bootSlice.workspaces.length > 0 && !bootSlice.partial) {
            _sharedWorkspacesData = bootSlice;
            return Promise.resolve(_sharedWorkspacesData);
          }
        }
        if (!forceNetwork && _sharedWorkspacesData) return Promise.resolve(_sharedWorkspacesData);
        if (forceNetwork) {
          _sharedWorkspacesData = null;
          _sharedWorkspacesPromise = null;
        }
        if (!_sharedWorkspacesPromise) {
          var apiFetch = (window.PAE && window.PAE.apiFetch) || window.apiFetch;
          _sharedWorkspacesPromise = apiFetch('/api/workspaces', { credentials: 'same-origin' })
            .then(function(res) { return res && res.ok ? res.json() : null; })
            .then(function(payload) {
              if (payload && Array.isArray(payload.workspaces) && payload.workspaces.length > 0) {
                _sharedWorkspacesData = payload;
              }
              return _sharedWorkspacesData;
            })
            .catch(function() { return null; })
            .finally(function() { _sharedWorkspacesPromise = null; });
        }
        return _sharedWorkspacesPromise;
      }

      if (typeof window !== 'undefined' && typeof window.paeWorkspaceSwitcher !== 'function') {
        window.paeWorkspaceSwitcher = function paeWorkspaceSwitcher() {
          return {
            open: false,
            creating: false,
            saving: false,
            errorMsg: '',
            newWorkspaceName: '',
            activeWorkspaceId: 1,
            workspaces: [{ id: 1, name: 'Default Workspace', slug: 'default', is_default: true, campaign_count: 0 }],

            init: async function() {
              try {
                if (_switcherInstances.indexOf(this) === -1) _switcherInstances.push(this);
                if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function') {
                  var partialBoot = window.PAE.getBootstrapSlice('workspaces');
                  if (partialBoot && partialBoot.partial && Array.isArray(partialBoot.workspaces) && partialBoot.workspaces.length > 0) {
                    applyWorkspacesPayload(this, partialBoot);
                  }
                }
                var data = await fetchSharedWorkspaces(false);
                applyWorkspacesPayload(this, data);
              } catch (_) {}
            },

            refreshWorkspaces: async function() {
              try {
                var data = await fetchSharedWorkspaces(true);
                applyWorkspacesPayload(this, data);
              } catch (_) {}
            },

            activeWorkspaceName: function() {
              for (var i = 0; i < this.workspaces.length; i++) {
                if (Number(this.workspaces[i].id) === Number(this.activeWorkspaceId)) {
                  return this.workspaces[i].name || 'Default Workspace';
                }
              }
              return 'Default Workspace';
            },

            switchWorkspace: async function(id) {
              var targetId = Number(id);
              if (!targetId || targetId === Number(this.activeWorkspaceId)) {
                this.open = false;
                return;
              }
              this.errorMsg = '';
              try {
                var apiFetch = (window.PAE && window.PAE.apiFetch) || window.apiFetch;
                var res = await apiFetch('/api/workspaces/switch', {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ workspace_id: targetId })
                });
                if (!res.ok) {
                  this.errorMsg = 'Failed to switch workspace.';
                  return;
                }
                this.activeWorkspaceId = targetId;
                this.open = false;
                _sharedWorkspacesData = null;
                if (typeof window !== 'undefined') {
                  window.__PAE_ACTIVE_WORKSPACE_ID__ = targetId;
                  if (window.PAE && typeof window.PAE.notifyWorkspaceSwitch === 'function') {
                    window.PAE.notifyWorkspaceSwitch(targetId);
                  }
                }
                try {
                  if (typeof sessionStorage !== 'undefined' && sessionStorage) {
                    sessionStorage.removeItem('pae_pin_breadcrumb_ctx');
                    if (typeof sessionStorage.length === 'number' && typeof sessionStorage.key === 'function') {
                      var staleSessionKeys = [];
                      for (var si = 0; si < sessionStorage.length; si++) {
                        var sk = sessionStorage.key(si);
                        if (sk && sk.indexOf('pae_ws_') === 0) staleSessionKeys.push(sk);
                      }
                      for (var sj = 0; sj < staleSessionKeys.length; sj++) {
                        sessionStorage.removeItem(staleSessionKeys[sj]);
                      }
                    }
                  }
                } catch (_) {}
                try {
                  if (typeof localStorage !== 'undefined' && localStorage) {
                    localStorage.removeItem('pae_pin_breadcrumb_ctx');
                    if (typeof localStorage.length === 'number' && typeof localStorage.key === 'function') {
                      var staleLocalKeys = [];
                      for (var li = 0; li < localStorage.length; li++) {
                        var lk = localStorage.key(li);
                        if (lk && lk.indexOf('pae_ws_') === 0) staleLocalKeys.push(lk);
                      }
                      for (var lj = 0; lj < staleLocalKeys.length; lj++) {
                        localStorage.removeItem(staleLocalKeys[lj]);
                      }
                    }
                  }
                } catch (_) {}
                if (typeof window !== 'undefined' && window.location) {
                  var rawPath = String(window.location.pathname || '/');
                  var cleanPath = rawPath.replace(/\\/+$/, '') || '/';
                  var currentSearch = String(window.location.search || '');
                  var isDiscoverClusterDetail = /^\\/discover\\/cluster\\/.+/i.test(cleanPath);
                  var isAllowedReloadPath = /^\\/(?:|radar|watchlist|settings|campaigns|keywords|domains|creators|discover(?:\\/(?:trends|cluster|results|history))?)$/i.test(cleanPath);
                  var hasEntityQueryParam = /[?&](?:folder_id|run_id|keyword_id|q|keyword|slug|domain|creator|competitor|folder|pin_id|seed_pin_id)=/i.test(currentSearch);
                  if (isDiscoverClusterDetail) {
                    if (typeof window.location.assign === 'function') {
                      window.location.assign('/discover');
                    } else {
                      window.location.href = '/discover';
                    }
                  } else if (!isAllowedReloadPath || hasEntityQueryParam) {
                    if (typeof window.location.assign === 'function') {
                      window.location.assign('/radar');
                    } else {
                      window.location.href = '/radar';
                    }
                  } else if (typeof window.location.reload === 'function') {
                    window.location.reload();
                  }
                }
              } catch (_) {
                this.errorMsg = 'Network error while switching workspace.';
              }
            },

            createNewWorkspace: async function() {
              var clean = String(this.newWorkspaceName || '').trim();
              if (!clean || this.saving) return;
              this.saving = true;
              this.errorMsg = '';
              try {
                var apiFetch = (window.PAE && window.PAE.apiFetch) || window.apiFetch;
                var res = await apiFetch('/api/workspaces', {
                  method: 'POST',
                  credentials: 'same-origin',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ name: clean })
                });
                var data = await res.json().catch(function() { return {}; });
                if (!res.ok || !data.workspace) {
                  this.errorMsg = data.message || data.error || 'Could not create workspace.';
                  return;
                }
                this.workspaces.push(data.workspace);
                _sharedWorkspacesData = null;
                if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
                  window.PAE.invalidateBootstrap('workspaces');
                }
                this.newWorkspaceName = '';
                this.creating = false;
                await this.switchWorkspace(data.workspace.id);
              } catch (_) {
                this.errorMsg = 'Network error while creating workspace.';
              } finally {
                this.saving = false;
              }
            }
          };
        };
      }

      if (typeof window !== 'undefined') {
        if (!window.__paeWorkspacesChangedBound && typeof window.addEventListener === 'function') {
          window.__paeWorkspacesChangedBound = true;
          window.addEventListener('pae:workspaces-changed', function() {
            _sharedWorkspacesData = null;
            _sharedWorkspacesPromise = null;
            if (window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
              window.PAE.invalidateBootstrap('workspaces');
            }
            for (var idx = 0; idx < _switcherInstances.length; idx++) {
              if (_switcherInstances[idx] && typeof _switcherInstances[idx].refreshWorkspaces === 'function') {
                _switcherInstances[idx].refreshWorkspaces();
              }
            }
          });
        }
        if (window.__paeSidebarBootstrapped) {
          if (window.PAE && typeof window.PAE.refreshIcons === 'function') window.PAE.refreshIcons();
          return;
        }
        window.__paeSidebarBootstrapped = true;
        if (typeof document !== 'undefined') {
          window.addEventListener('keydown', function(e) {
            if ((e.metaKey || e.ctrlKey) && (e.key === 'b' || e.key === 'B')) {
              var activeEl = document.activeElement;
              var tag = activeEl && activeEl.tagName ? String(activeEl.tagName).toUpperCase() : '';
              if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (activeEl && activeEl.isContentEditable)) {
                return;
              }
              e.preventDefault();
              if (window.Alpine && typeof window.Alpine.$data === 'function') {
                var el = document.querySelector('[x-data]');
                if (el) {
                  var data = window.Alpine.$data(el);
                  if (data && typeof data.toggleSidebar === 'function') {
                    data.toggleSidebar();
                  }
                }
              }
            }
          });
        }
      }
    })();`;
}
