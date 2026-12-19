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

          if (typeof this.$watch === 'function') {
            this.$watch('clusterFilters', () => { this.clusterPage = 1; });
            this.$watch('clusterPageSize', () => { this.clusterPage = 1; });
          }

          await Promise.all([
            this.loadSettingsAndCatalogs(),
            this.loadFoldersList(),
            this.loadOverviewAndRuns(),
            this.loadCandidates(true)
          ]);

          if (this.activeView === 'cluster') await this.loadRecentClusters();

          const running = (this.runs || []).find((r) => this.isRunActiveStatus(r.status));
          if (running) {
            this.activeRunId = Number(running.id);
            this.activeRun = running;
            this.startPollingRun(this.activeRunId);
          }
        },

        async apiJson(url, options = {}) {
          if (typeof this.paeRequestJson === 'function') {
            return this.paeRequestJson(url, options);
          }
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.requestJson === 'function') {
            return window.PAE.requestJson(url, options);
          }
          const fetcher = (typeof window !== 'undefined' && (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch));
          const headers = this.getAuthHeaders({ Accept: 'application/json', ...(options.headers || {}) });
          if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
          const res = await fetcher(url, { ...options, headers });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data?.success === false) {
            const err = new Error(data?.message || data?.error || ('HTTP ' + res.status));
            err.status = res.status;
            err.data = data;
            throw err;
          }
          return { ok: true, res, status: res.status, data };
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
          return ['search', 'idea_page', 'boards', 'related', 'home_feed'].filter((k) => Boolean(p[k]?.enabled)).length;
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
              this.relatedAutoTriggerEnabled = Boolean(ws.pin_graph_rules?.auto_trigger_enabled);
              const rawTopN = Number(ws.default_serp_top_n ?? 25);
              this.basketCampaignForm.serpTopN = Number.isFinite(rawTopN) ? Math.min(50, Math.max(5, Math.round(rawTopN))) : 25;
              if (ws.default_capsule_mode === 'raw_capsule' || ws.default_capsule_mode === 'smart_compound') {
                this.capsuleMode = ws.default_capsule_mode;
              }
              const et = ws.extraction_targets || {};
              this.huntPaths = {
                search: { enabled: et.search?.enabled !== false, target_pins: Number(et.search?.target_pins ?? 500) },
                boards: { enabled: et.boards?.enabled !== false, max_boards: Number(et.boards?.max_boards ?? 10), target_pins_per_board: Number(et.boards?.target_pins_per_board ?? 100) },
                idea_page: { enabled: et.idea_page?.enabled !== false, target_pins: Number(et.idea_page?.target_pins ?? 250) },
                related: { enabled: Boolean(et.related_pins?.enabled), target_pins: Number(et.related_pins?.target_pins ?? 300) },
                home_feed: { enabled: Boolean(et.home_feed?.enabled), target_pins: Number(et.home_feed?.target_pins ?? 250) }
              };
              this.basketCampaignForm.surfaces = {
                search: et.search?.enabled !== false,
                idea_page: et.idea_page?.enabled !== false,
                boards: et.boards?.enabled !== false,
                related_pins: Boolean(et.related_pins?.enabled),
                home_feed: Boolean(et.home_feed?.enabled)
              };
            }
            const staticCat = typeof window !== 'undefined' ? (window.PAE_DISCOVER_CATALOGS || window.PAE?.catalogs) : null;
            if (wsData) {
              if (wsData.cookie_status) this.cookieStatus = wsData.cookie_status;
              if (Array.isArray(wsData.l1_interests_catalog) && wsData.l1_interests_catalog.length > 0) this.l1InterestsCatalog = wsData.l1_interests_catalog;
              if (Array.isArray(wsData.supported_countries) && wsData.supported_countries.length > 0) this.supportedCountries = wsData.supported_countries;
            }
            if ((!Array.isArray(this.l1InterestsCatalog) || this.l1InterestsCatalog.length === 0) && Array.isArray(staticCat?.l1_interests_catalog)) {
              this.l1InterestsCatalog = staticCat.l1_interests_catalog;
            }
            if ((!Array.isArray(this.supportedCountries) || this.supportedCountries.length === 0) && Array.isArray(staticCat?.supported_countries)) {
              this.supportedCountries = staticCat.supported_countries;
            }
          };
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
            ? window.PAE.getBootstrapSlice('workspace_settings')
            : null;
          if (boot && typeof boot === 'object') {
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
          const mode = String(ws.execution_mode || 'fleet').toUpperCase();
          const rawTopN = Number(ws.default_serp_top_n ?? 25);
          const topN = Number.isFinite(rawTopN) ? Math.min(50, Math.max(5, Math.round(rawTopN))) : 25;
          const guestSuffix = ws.guest_only_discovery === true ? ' · GUEST' : '';
          return 'Age <= ' + age + 'd · Min Re-pins ' + repins + ' · Min Saves ' + saves + ' · Top ' + topN + ' · ' + mode + guestSuffix;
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
              search: { enabled: Boolean(p.search?.enabled), target_pins: Math.max(25, Math.min(1000, Number(p.search?.target_pins) || 500)) },
              idea_page: { enabled: Boolean(p.idea_page?.enabled), target_pins: Math.max(10, Math.min(1000, Number(p.idea_page?.target_pins) || 250)) },
              boards: { enabled: Boolean(p.boards?.enabled), max_boards: Math.max(1, Math.min(50, Number(p.boards?.max_boards) || 10)), target_pins_per_board: Math.max(25, Math.min(400, Number(p.boards?.target_pins_per_board) || 100)) },
              related_pins: { enabled: Boolean(p.related?.enabled), target_pins: Math.max(25, Math.min(2000, Number(p.related?.target_pins) || 300)) },
              home_feed: { enabled: Boolean(p.home_feed?.enabled), target_pins: Math.max(25, Math.min(2000, Number(p.home_feed?.target_pins) || 250)) }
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

        async toggleRelatedAutoTrigger(checked) {
          const nextVal = Boolean(checked);
          const prevVal = this.relatedAutoTriggerEnabled;
          this.relatedAutoTriggerEnabled = nextVal;
          this.isTogglingRelatedAutoTrigger = true;
          try {
            const currentRules = (this.workspaceSettings && this.workspaceSettings.pin_graph_rules) || {};
            await this.saveSettings({ pin_graph_rules: { ...currentRules, auto_trigger_enabled: nextVal } });
            this.toast('Related Auto-Trigger ' + (nextVal ? 'enabled' : 'disabled'), 'success');
          } catch (err) {
            this.relatedAutoTriggerEnabled = prevVal;
            if (!(err?.name === 'AbortError' || err?.aborted)) {
              this.toast('Could not update Related Auto-Trigger: ' + err.message, 'error');
            }
          } finally {
            this.isTogglingRelatedAutoTrigger = false;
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

        async onOmnibarSubmit() {
          await this.runFocusedHunt(this.huntInput);
        },
  `;
}
