/**
 * src/ui/newborn/newborn-client-lifecycle.mjs
 *
 * Lifecycle initialization, API fetch wrapper, Escape key dismissal, workspace `/settings`
 * synchronization (`[5, 50]` SERP Top-N clamp), and navigation helpers for Discovery Studio.
 */

export function getNewbornClientLifecycleJs() {
  return `
        async init() {
          const shellState = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.readStudioShellState === 'function')
            ? window.PAE.readStudioShellState()
            : { isDark: typeof document !== 'undefined' && document.documentElement ? document.documentElement.classList.contains('dark') : false, isSidebarCollapsed: false };
          this.isDark = shellState.isDark;
          this.isSidebarCollapsed = shellState.isSidebarCollapsed;

          if (typeof window !== 'undefined' && window.location && window.location.search) {
            try {
              const qp = new URLSearchParams(window.location.search);
              const qFolder = qp.get('folder_id');
              if (qFolder && !this.scopedFolderId) this.scopedFolderId = qFolder;
              const qSeed = qp.get('q') || qp.get('seed');
              if (qSeed) {
                this.huntInput = qSeed;
                this.trendsQuery = qSeed;
                this.clusterForm.seed_keyword = qSeed;
              }
              const qSearch = (qp.get('search') || '').trim();
              if (qSearch) {
                this.filters.search = qSearch;
                if (!this.huntInput) this.huntInput = qSearch;
                if (!initialMode && !this.scopedFolderId) this.activeView = 'results';
              }
            } catch (_) {}
          }

          const readSlice = (k) => (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice(k)
            : (typeof window !== 'undefined' ? (window.__PAE_SSR_BOOTSTRAP__?.slices?.[k] ?? null) : null);
          if (!this.overview) {
            const dc = readSlice('discover_counts');
            if (dc && typeof dc === 'object') {
              this.overview = { counts: { golden_pins_count: dc.golden_pins_count ?? null, linkless_vacuum_count: dc.linkless_vacuum_count ?? null } };
            }
          }
          const bootFolders = readSlice('folders');
          if (bootFolders && Array.isArray(bootFolders.folders)) {
            if (!this.foldersList || this.foldersList.length === 0) {
              this.foldersList = bootFolders.folders;
              this._foldersListPartial = Boolean(bootFolders.partial);
            }
            if (this.scopedFolderId && !this.activeFolder) {
              const m = bootFolders.folders.find((f) => String(f?.id) === String(this.scopedFolderId)) || null;
              if (m) this.activeFolder = { ...m };
            }
            if (!this.targetCampaignFolderId && this.foldersList.length > 0) {
              this.targetCampaignFolderId = this.scopedFolderId ? String(this.scopedFolderId) : String(this.foldersList[0].id);
            }
          }

          const bootTasks = [];
          if (!this.workspaceSettingsLoaded) bootTasks.push(this.loadSettingsAndCatalogs());
          const hasScopedBootFolder = Boolean(this.scopedFolderId && this.activeFolder && String(this.activeFolder.id) === String(this.scopedFolderId));
          const hasCompleteFolders = Boolean(this.foldersList.length > 0 && !this._foldersListPartial);
          if (!hasScopedBootFolder && !hasCompleteFolders) bootTasks.push(this.loadFoldersList());
          if (this.overview && this.overview.counts && this.activeView !== 'history') {
            bootTasks.push(this.loadRunsPage(false));
          } else {
            bootTasks.push(this.loadOverviewAndRuns());
          }
          if (this.activeView === 'results') bootTasks.push(this.loadCandidates(true));
          else if (this.activeView === 'cluster') bootTasks.push(this.loadRecentClusters());
          await Promise.all(bootTasks);

          const running = (this.runs || []).find((r) => this.isRunActiveStatus(r.status));
          if (running) {
            this.activeRunId = Number(running.id);
            this.activeRun = running;
            this.startPollingRun(this.activeRunId);
          }
        },

        ensureFoldersListLoaded() {
          if (this.foldersList && this.foldersList.length > 0 && !this._foldersListPartial) return;
          this.loadFoldersList().catch(() => {});
        },

        destroy() {
          if (this._clusterSearchTimer) { clearTimeout(this._clusterSearchTimer); this._clusterSearchTimer = null; }
          if (this._autoHydrateTimerId) { clearTimeout(this._autoHydrateTimerId); this._autoHydrateTimerId = null; }
          if (typeof this.stopPollingRun === 'function') this.stopPollingRun();
        },

        async apiJson(url, options = {}) {
          if (typeof this.paeRequestJson === 'function') return this.paeRequestJson(url, options);
          return window.PAE.requestJson(url, options);
        },

        handleEscapeKey() {
          if (this.isVisualFeedModalOpen && typeof this.closeVisualFeedModal === 'function') { this.closeVisualFeedModal(); return; }
          if (this.pinTargetsPopoverOpen) { this.pinTargetsPopoverOpen = false; return; }
          if (this.trendsFilterPopover) { this.trendsFilterPopover = ''; return; }
          if (this.clusterFilterPopover) { this.clusterFilterPopover = ''; return; }
          if (this.quickCampaignModalOpen) { this.closeQuickCampaignModal(); return; }
          if (this.basketCampaignModalOpen) { this.basketCampaignModalOpen = false; return; }
          if (this.promoteModalOpen) { this.promoteModalOpen = false; return; }
          if (this.runDetailsModalOpen) { this.runDetailsModalOpen = false; return; }
          if (this.dossierOpen) { this.dossierOpen = false; }
        },

        getActiveMaxPinAgeDays() {
          const raw = this.activeFolder?.max_pin_age_days ??
            this.activeFolder?.pin_graph_rules?.max_pin_age_days ??
            this.workspaceSettings?.max_pin_age_days ??
            30;
          const n = Number(raw);
          return Number.isFinite(n) && n > 0 ? Math.round(n) : 30;
        },

        getActiveSurfacesCount() {
          const p = this.huntPaths || {};
          return ['search', 'idea_page', 'boards', 'home_feed'].filter((k) => Boolean(p[k]?.enabled)).length;
        },

        getIdeaPageTotalPivotsCount() {
          const info = this.activeIdeaPage;
          if (!info) return 0;
          return (Array.isArray(info.ideas_pivots) ? info.ideas_pivots.length : 0) +
            (Array.isArray(info.related_interests) ? info.related_interests.length : 0);
        },

        getVisibleIdeaRelatedInterests() {
          const list = Array.isArray(this.activeIdeaPage?.related_interests) ? this.activeIdeaPage.related_interests : [];
          return this.ideaPageShowAllRelated ? list : list.slice(0, 10);
        },

        setCapsuleMode(mode) {
          this.capsuleMode = mode === 'raw_capsule' ? 'raw_capsule' : 'smart_compound';
        },

        async loadSettingsAndCatalogs() {
          const applySettingsPayload = (wsData) => {
            const ws = wsData?.settings || null;
            if (ws) {
              this.workspaceSettings = ws;
              this.workspaceSettingsLoaded = true;
              if (!this.guestOnlyOverrideTouched) this.guestOnlyDiscovery = Boolean(ws.guest_only_discovery);
              const rawTopN = Number(ws.default_serp_top_n ?? 25);
              this.basketCampaignForm.serpTopN = Number.isFinite(rawTopN) ? Math.min(50, Math.max(5, Math.round(rawTopN))) : 25;
              if (ws.default_capsule_mode === 'raw_capsule' || ws.default_capsule_mode === 'smart_compound') {
                this.capsuleMode = ws.default_capsule_mode;
              }
              const et = ws.extraction_targets || {};
              this.huntPaths = {
                search: { enabled: et.search?.enabled !== false, target_pins: Number(et.search?.target_pins ?? 500) },
                boards: { enabled: et.boards?.enabled !== false, max_boards_per_keyword: Number(et.boards?.max_boards_per_keyword ?? 5), target_pins_per_board: Number(et.boards?.target_pins_per_board ?? 100) },
                idea_page: { enabled: et.idea_page?.enabled !== false, target_pins: Number(et.idea_page?.target_pins ?? 250) },
                home_feed: { enabled: Boolean(et.home_feed?.enabled), target_pins: Number(et.home_feed?.target_pins ?? 250) }
              };
              this.basketCampaignForm.guestOnlyDiscovery = Boolean(this.guestOnlyDiscovery);
              this.basketCampaignForm.surfaces = {
                search: et.search?.enabled !== false,
                idea_page: et.idea_page?.enabled !== false,
                boards: et.boards?.enabled !== false,
                home_feed: Boolean(et.home_feed?.enabled)
              };
            }
            const staticCat = typeof window !== 'undefined' ? window.PAE_DISCOVER_CATALOGS : null;
            if (wsData?.cookie_status) this.cookieStatus = wsData.cookie_status;
            if (Array.isArray(staticCat?.l1_interests_catalog)) this.l1InterestsCatalog = staticCat.l1_interests_catalog;
            if (Array.isArray(staticCat?.supported_countries)) this.supportedCountries = staticCat.supported_countries;
          };
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('workspace_settings')
            : null;
          if (boot && typeof boot === 'object' && boot.settings && typeof boot.settings === 'object') {
            applySettingsPayload(boot);
            return;
          }
          try {
            const wsRes = await this.apiJson('/api/workspaces/settings').catch(() => null);
            applySettingsPayload(wsRes?.data || null);
          } catch (err) {
            if (typeof console !== 'undefined' && typeof console.warn === 'function') {
              console.warn('[Discovery Studio] Failed loading workspace settings:', err?.message || err);
            }
          }
        },

        settingsDefaultsReadout() {
          const ws = this.workspaceSettings || {};
          const age = ws.max_pin_age_days ?? 30;
          const repins = ws.min_repin_count ?? 1500;
          const saves = ws.min_save_count ?? 0;
          const rawTopN = Number(ws.default_serp_top_n ?? 25);
          const topN = Number.isFinite(rawTopN) ? Math.min(50, Math.max(5, Math.round(rawTopN))) : 25;
          const guestSuffix = ws.guest_only_discovery === true ? ' · GUEST' : '';
          return 'Age <= ' + age + 'd · Min Re-pins ' + repins + ' · Min Saves ' + saves + ' · Top ' + topN + guestSuffix;
        },

        async saveSettings(patch = {}) {
          const { data } = await this.apiJson('/api/workspaces/settings', {
            method: 'PATCH',
            body: JSON.stringify(patch || {})
          });
          if (data?.settings) this.workspaceSettings = data.settings;
          if (data?.cookie_status) this.cookieStatus = data.cookie_status;
          return data;
        },

        async savePinTargetsToWorkspaceSettings() {
          if (this.isSavingPinTargets) return;
          this.isSavingPinTargets = true;
          try {
            const p = this.huntPaths || {};
            const extraction_targets = {
              search: { enabled: Boolean(p.search?.enabled), target_pins: Math.max(10, Math.min(1000, Math.round(Number(p.search?.target_pins)) || 500)) },
              idea_page: { enabled: Boolean(p.idea_page?.enabled), target_pins: Math.max(10, Math.min(1000, Math.round(Number(p.idea_page?.target_pins)) || 250)) },
              boards: { enabled: Boolean(p.boards?.enabled), max_boards_per_keyword: Math.max(1, Math.min(50, Math.round(Number(p.boards?.max_boards_per_keyword)) || 5)), target_pins_per_board: Math.max(10, Math.min(400, Math.round(Number(p.boards?.target_pins_per_board)) || 100)) },
              home_feed: { enabled: Boolean(p.home_feed?.enabled), target_pins: Math.max(10, Math.min(2000, Math.round(Number(p.home_feed?.target_pins)) || 250)) }
            };
            await this.saveSettings({ extraction_targets });
            this.pinTargetsPopoverOpen = false;
            this.toast('Saved surface pin targets to Workspace Settings', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) {
              this.toast('Failed to save pin targets: ' + err.message, 'error');
            }
          } finally {
            this.isSavingPinTargets = false;
          }
        },

        onCountryChanged() {
          if (this.huntInput && this.huntInput.trim().length >= 2) this.lookupIdeaPage(this.huntInput);
          this.trendsPage = 1;
        },

        async switchView(view) {
          this.activeView = resolveTab(view, Boolean(this.scopedFolderId));
          if (this.activeView === 'cluster' && this.recentClusters.length === 0) await this.loadRecentClusters();
          else if (this.activeView === 'results') await this.loadCandidates(false);
          else if (this.activeView === 'history') await this.loadOverviewAndRuns();
        },

        async refreshWorkspace(force = true) {
          if (force !== false && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
            window.PAE.invalidateBootstrap();
          }
          await Promise.all([
            this.loadSettingsAndCatalogs(),
            this.loadFoldersList(),
            this.loadOverviewAndRuns(),
            this.loadCandidates(false)
          ]);
        },

        extractOmnibarPinId(raw) {
          const s = String(raw || '').trim();
          if (!s) return '';
          if (/^\\d{10,30}$/.test(s)) return s;
          const m = s.match(/pinterest\\.[a-z.]+\\/pin\\/(\\d{10,30})/i);
          return m ? m[1] : '';
        },

        async onOmnibarSubmit() {
          const pinId = this.extractOmnibarPinId(this.huntInput);
          if (pinId) {
            await this.scrollRelatedPins([pinId]);
            return;
          }
          await this.runFocusedHunt(this.huntInput);
        },
  `;
}
