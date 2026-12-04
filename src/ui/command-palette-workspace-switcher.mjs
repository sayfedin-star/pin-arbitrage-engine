/**
 * src/ui/command-palette-workspace-switcher.mjs
 *
 * Pure JS runtime fragment for `window.paeWorkspaceSwitcher`, Lucide icon
 * refresh scheduler, and `Ctrl+B` / `Cmd+B` sidebar toggle shortcut.
 * Composed into `src/ui/command-palette-client-app.mjs`.
 */

export function getWorkspaceSwitcherAndBootstrapJs() {
  return `
    (function() {
      var _iconTimer = null;
      var _iconRaf = null;
      var _lastIconRunTs = 0;

      function runLucidePass() {
        _iconTimer = null;
        _iconRaf = null;
        if (typeof window === 'undefined' || !window.lucide || typeof window.lucide.createIcons !== 'function') {
          return;
        }
        if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
          var pendingIcon = document.querySelector('i[data-lucide], [data-lucide]:not(svg)');
          if (!pendingIcon) return;
        }
        _lastIconRunTs = Date.now();
        window.lucide.createIcons();
      }

      function refreshAppSidebarIcons() {
        if (typeof window === 'undefined') return;
        if (_iconTimer !== null && typeof clearTimeout === 'function') {
          clearTimeout(_iconTimer);
          _iconTimer = null;
        }
        if (_iconRaf !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(_iconRaf);
          _iconRaf = null;
        }
        var now = Date.now();
        var elapsed = now - _lastIconRunTs;
        if (elapsed >= 60 && typeof requestAnimationFrame === 'function') {
          _iconRaf = requestAnimationFrame(runLucidePass);
        } else if (typeof setTimeout === 'function') {
          _iconTimer = setTimeout(runLucidePass, 60);
        } else {
          runLucidePass();
        }
      }

      var _sharedWorkspacesPromise = null;
      var _sharedWorkspacesData = null;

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
                if (!_sharedWorkspacesData) {
                  if (!_sharedWorkspacesPromise) {
                    var apiFetch = window.safeApiFetch || fetch;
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
                  await _sharedWorkspacesPromise;
                }
                var data = _sharedWorkspacesData;
                if (data && Array.isArray(data.workspaces) && data.workspaces.length > 0) {
                  this.workspaces = data.workspaces;
                  this.activeWorkspaceId = Number(data.active_workspace_id || data.workspaces[0].id || 1);
                  if (typeof window !== 'undefined') {
                    window.__PAE_ACTIVE_WORKSPACE_ID__ = this.activeWorkspaceId;
                  }
                }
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
                var apiFetch = window.safeApiFetch || fetch;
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
                if (typeof window !== 'undefined') {
                  window.__PAE_ACTIVE_WORKSPACE_ID__ = targetId;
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
                  if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.length === 'number' && typeof localStorage.key === 'function') {
                    var staleLocalKeys = [];
                    for (var li = 0; li < localStorage.length; li++) {
                      var lk = localStorage.key(li);
                      if (lk && lk.indexOf('pae_ws_') === 0) staleLocalKeys.push(lk);
                    }
                    for (var lj = 0; lj < staleLocalKeys.length; lj++) {
                      localStorage.removeItem(staleLocalKeys[lj]);
                    }
                  }
                } catch (_) {}
                if (typeof window !== 'undefined' && window.location) {
                  var rawPath = String(window.location.pathname || '/');
                  var cleanPath = rawPath.replace(/\\/+$/, '') || '/';
                  var currentSearch = String(window.location.search || '');
                  var isAllowedReloadPath = /^\\/(?:|radar|watchlist|settings|campaigns|keywords|domains|creators|discover(?:\\/.*)?)$/i.test(cleanPath);
                  var hasEntityQueryParam = /[?&](?:folder_id|run_id|keyword_id|q|keyword|slug|domain|creator|competitor|folder|pin_id|seed_pin_id)=/i.test(currentSearch);
                  if (!isAllowedReloadPath || hasEntityQueryParam) {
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
                var apiFetch = window.safeApiFetch || fetch;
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
        if (window.PAE && !window.PAE.refreshIcons) {
          window.PAE.refreshIcons = refreshAppSidebarIcons;
        }
        if (window.__paeSidebarBootstrapped) {
          refreshAppSidebarIcons();
          return;
        }
        window.__paeSidebarBootstrapped = true;
      }

      if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', refreshAppSidebarIcons, { once: true });
        } else {
          refreshAppSidebarIcons();
        }
        if (typeof window !== 'undefined') {
          window.addEventListener('load', refreshAppSidebarIcons, { once: true });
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
        document.addEventListener('alpine:initialized', refreshAppSidebarIcons, { once: true });
      }
    })();`;
}
