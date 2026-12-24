/**
 * Keywords Client App — Lifecycle, Normalization, Settings & URL Routing
 * Composed into `getKeywordsClientStateMembers()` so `client-assets.mjs` requires zero edits.
 */
export function getKeywordsClientLifecycleMembers() {
  return `        getApiUrl(path) {
          return String(path || '');
        },

        normalizeKeyword(k) {
          if (!k || typeof k !== 'object') return k;
          const activeCount = Number(k.active_pins_count ?? k.current_pin_count ?? k.pin_count ?? 0);
          const displacedCount = Number(k.displaced_pins_count ?? k.vault_pin_count ?? 0);
          const totalCount = Number(k.total_pins ?? (activeCount + displacedCount));
          return {
            ...k,
            active_pins_count: activeCount,
            displaced_pins_count: displacedCount,
            total_pins: totalCount,
            is_active: k.is_active !== false
          };
        },

        extractSlugFromUrl() {
          try {
            const params = new URLSearchParams(window.location.search);
            const qParam = params.get('q');
            if (qParam) return decodeURIComponent(qParam).trim();
            const path = window.location.pathname || '';
            const m = path.match(/^[/]keywords[/]([^/]+)$/i);
            if (m && m[1]) return decodeURIComponent(m[1]).trim();
          } catch (_) {}
          return '';
        },

        async fetchSettings({ requireFull = false } = {}) {
          const applySettings = (data) => {
            const s = data?.settings || (data && typeof data === 'object' && !Array.isArray(data) ? data : null);
            if (!data || data.success === false || !s) return;
            const defaultTopN = Number(s.default_serp_top_n || 25);
            this.appSettings = {
              ...this.appSettings,
              ...s,
              default_serp_top_n: Math.min(50, Math.max(5, defaultTopN || 25)),
              pin_graph_rules: {
                ...(this.appSettings.pin_graph_rules || {}),
                ...(s.pin_graph_rules || {})
              }
            };
            this.intakeForm.serp_top_n = this.appSettings.default_serp_top_n;
            this.intakeForm.serp_top_n_override = false;
            this.intakeForm.guest_only_discovery = Boolean(s.guest_only_discovery);
            if (s.default_country) this.intakeForm.country = String(s.default_country).toUpperCase();
            if (s.default_capsule_mode === 'raw_capsule' || s.default_capsule_mode === 'smart_compound') this.intakeForm.capsule_mode = s.default_capsule_mode;
            if (s.extraction_targets && typeof s.extraction_targets === 'object') {
              const et = s.extraction_targets;
              this.intakeForm.surfaces = {
                search: et.search?.enabled !== false,
                idea_page: et.idea_page?.enabled !== false,
                boards: et.boards?.enabled !== false,
                home_feed: Boolean(et.home_feed?.enabled)
              };
            }
            this.fleetDispatchMaxPins = Math.min(50, Math.max(5, this.appSettings.default_serp_top_n || 25));
            if (s.pin_graph_rules && s.extraction_targets) this._fullSettingsLoaded = true;
          };
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('workspace_settings')
            : null;
          const hasBootScalars = Boolean(boot && typeof boot === 'object' && boot.settings && typeof boot.settings === 'object');
          const hasBootFull = Boolean(hasBootScalars && boot.settings.pin_graph_rules && boot.settings.extraction_targets);
          if (hasBootFull || (!requireFull && hasBootScalars)) {
            applySettings(boot);
            this._fullSettingsLoaded = hasBootFull;
            return;
          }
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)(this.getApiUrl('/api/workspaces/settings'));
            if (res.ok) {
              applySettings(await res.json());
              this._fullSettingsLoaded = true;
            }
          } catch (e) {
            console.error('Failed to fetch settings:', e);
          }
        },

        init() {
          try {
            const savedCols = localStorage.getItem('pae_kw_visible_cols_v6');
            if (savedCols) {
              const parsed = JSON.parse(savedCols);
              if (parsed && typeof parsed === 'object') {
                const nextCols = { ...this.visibleColumns };
                for (const key of Object.keys(nextCols)) {
                  if (typeof parsed[key] === 'boolean') nextCols[key] = parsed[key];
                }
                nextCols.keyword = true;
                this.visibleColumns = nextCols;
              }
            }
            const savedSerpCols = localStorage.getItem('pae_serp_visible_cols_v6');
            if (savedSerpCols) {
              const parsedSerp = JSON.parse(savedSerpCols);
              if (parsedSerp && typeof parsedSerp === 'object') {
                const nextSerpCols = { ...this.serpVisibleColumns };
                for (const key of Object.keys(nextSerpCols)) {
                  if (typeof parsedSerp[key] === 'boolean') nextSerpCols[key] = parsedSerp[key];
                }
                this.serpVisibleColumns = nextSerpCols;
              }
            }
          } catch (_) {}

          const bootFolders = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('folders')
            : null;
          if (bootFolders && Array.isArray(bootFolders.folders) && (!this.folders || this.folders.length === 0)) {
            this.folders = this._freezeRows(bootFolders.folders);
            this._foldersListPartial = Boolean(bootFolders.partial);
          }

          let initialTabParam = '';
          let initialScopeParam = '';
          try {
            if (typeof window !== 'undefined' && window.location && window.location.search) {
              const qp = new URLSearchParams(window.location.search);
              const qSearch = (qp.get('search') || '').trim();
              if (qSearch) {
                this.dashboardSearch = qSearch;
              }
              const qFolderId = (qp.get('folder_id') || '').trim();
              if (!this.activeFolderId && /^[1-9]\\d*$/.test(qFolderId)) {
                const hasCompleteFolders = Array.isArray(this.folders) && this.folders.length > 0 && !this._foldersListPartial;
                if (!hasCompleteFolders || this.folders.some((f) => String(f?.id) === qFolderId)) {
                  this.dashboardFolderFilter = qFolderId;
                }
              }
              initialTabParam = (qp.get('tab') || qp.get('studioTab') || '').trim();
              initialScopeParam = (qp.get('scope') || '').trim();
            }
          } catch (_) {}

          this.fetchSettings();
          if (!(this.activeFolderId && this.activeFolder && String(this.activeFolder.id) === String(this.activeFolderId))) {
            this.fetchFolders();
          }
          this.fetchKeywords(false);

          const initialSlug = (window.__INITIAL_KEYWORD_SLUG__ && String(window.__INITIAL_KEYWORD_SLUG__).trim())
            || this.extractSlugFromUrl();
          if (initialSlug) {
            this.viewModeLevel = 'serp_studio';
            this.activeKeywordQuery = initialSlug.replace(/-/g, ' ');
            this.loadKeywordBySlugOrText(initialSlug, false, false).then(() => {
              if (initialTabParam) this.setStudioTab(initialTabParam);
              if (initialScopeParam && typeof this.setSerpScope === 'function') this.setSerpScope(initialScopeParam);
            });
          } else if (initialTabParam) {
            this.setStudioTab(initialTabParam);
          }

          if (typeof setInterval === 'function') {
            if (this._syncClockTimerId) clearInterval(this._syncClockTimerId);
            this._syncClockTimerId = setInterval(() => { this.syncClockTick = Date.now(); }, 60000);
          }

          window.addEventListener('popstate', () => {
            const slug = this.extractSlugFromUrl();
            if (slug) {
              this.viewModeLevel = 'serp_studio';
              this.loadKeywordBySlugOrText(slug, false, false);
            } else {
              this._abortKeywordScopedGates(true);
              this.viewModeLevel = 'dashboard';
              this.selectedKeyword = null;
              this.selectedKeywordDetails = null;
              if (typeof this._resetSerpStudioSelections === 'function') this._resetSerpStudioSelections();
            }
          });
        },

        destroy() {
          if (this._syncClockTimerId) { clearInterval(this._syncClockTimerId); this._syncClockTimerId = null; }
          if (this._keywordsSearchTimer) { clearTimeout(this._keywordsSearchTimer); this._keywordsSearchTimer = null; }
          if (this._displacedFilterTimer) { clearTimeout(this._displacedFilterTimer); this._displacedFilterTimer = null; }
          if (typeof this._abortKeywordScopedGates === 'function') this._abortKeywordScopedGates(true);
        }`;
}
