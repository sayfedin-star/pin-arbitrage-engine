/**
 * Keywords Client App — Dashboard Filters, Metrics, Bulk Actions & Campaign Folders
 */
export function getKeywordsClientDashboardMembers() {
  return `        get activeFolder() {
          if (!this.activeFolderId) return null;
          return (this.folders || []).find(f => Number(f.id) === Number(this.activeFolderId)) || null;
        },

        get switchKeywordMatches() {
          const list = Array.isArray(this.keywords) ? this.keywords : [];
          const q = (this.keywordSwitcherQuery || '').trim().toLowerCase();
          if (!q) return list;
          return list.filter(k => String(k.keyword || '').toLowerCase().includes(q));
        },

        getCanonicalKeywordHref(kw) {
          return this.keywordHref(kw);
        },

        get filteredDashboardKeywords() {
          let list = Array.isArray(this.keywords) ? [...this.keywords] : [];
          if (this.keywordsServerPaginated) return list;
          const q = (this.dashboardSearch || '').trim().toLowerCase();
          if (q) {
            list = list.filter(k => {
              const kwMatch = String(k.keyword || '').toLowerCase().includes(q);
              const fMatch = this.getKeywordFolders(k).some(f => String(f.name || '').toLowerCase().includes(q));
              return kwMatch || fMatch;
            });
          }
          if (!this.activeFolderId && this.dashboardFolderFilter !== 'ALL') {
            const targetId = Number(this.dashboardFolderFilter);
            list = list.filter(k => this.getKeywordFolders(k).some(f => Number(f.id) === targetId));
          }
          if (this.dashboardStatusFilter === 'ACTIVE') {
            list = list.filter(k => k.is_active !== false);
          } else if (this.dashboardStatusFilter === 'PAUSED') {
            list = list.filter(k => k.is_active === false);
          }
          const sortBy = this.dashboardSort || 'total_pins';
          list.sort((a, b) => {
            if (sortBy === 'name') return String(a.keyword || '').localeCompare(String(b.keyword || ''));
            if (sortBy === 'created_desc') return new Date(b.created_at || 0) - new Date(a.created_at || 0);
            if (sortBy === 'created_asc') return new Date(a.created_at || 0) - new Date(b.created_at || 0);
            if (sortBy === 'crawled') return new Date(b.last_crawled_at || 0) - new Date(a.last_crawled_at || 0);
            return this.getKeywordTotalPins(b) - this.getKeywordTotalPins(a);
          });
          return list;
        },

        get effectiveDashboardPageSize() {
          const n = Number(this.dashboardPageSize);
          return (Number.isFinite(n) && n > 0) ? Math.min(50, Math.max(10, Math.floor(n))) : 10;
        },

        get effectiveDashboardTotalCount() {
          return this.keywordsServerPaginated ? Math.max(Number(this.keywordsTotal || 0), (this.keywords || []).length) : this.filteredDashboardKeywords.length;
        },

        get dashboardTotalPages() {
          return Math.max(1, Math.ceil(this.effectiveDashboardTotalCount / this.effectiveDashboardPageSize));
        },

        get effectiveDashboardPage() {
          return Math.min(Math.max(1, Number(this.dashboardPage) || 1), this.dashboardTotalPages);
        },

        get paginatedDashboardKeywords() {
          const list = this.filteredDashboardKeywords;
          if (this.keywordsServerPaginated) return list;
          const size = this.effectiveDashboardPageSize;
          const start = (this.effectiveDashboardPage - 1) * size;
          return list.slice(start, start + size);
        },

        get dashboardRangeStart() {
          const total = this.effectiveDashboardTotalCount;
          if (total === 0) return 0;
          return ((this.effectiveDashboardPage - 1) * this.effectiveDashboardPageSize) + 1;
        },

        get dashboardRangeEnd() {
          const total = this.effectiveDashboardTotalCount;
          if (total === 0) return 0;
          return Math.min(this.effectiveDashboardPage * this.effectiveDashboardPageSize, total);
        },

        get dashboardPageNumbers() {
          const total = this.dashboardTotalPages;
          const cur = this.effectiveDashboardPage;
          if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
          const pages = [1];
          if (cur > 3) pages.push('...');
          for (let i = Math.max(2, cur - 1); i <= Math.min(total - 1, cur + 1); i++) pages.push(i);
          if (cur < total - 2) pages.push('...');
          pages.push(total);
          return pages;
        },

        setDashboardPage(p) {
          const num = Number(p);
          if (!Number.isFinite(num)) return;
          const next = Math.min(Math.max(1, num), this.dashboardTotalPages);
          if (next === this.dashboardPage && this.keywordsServerPaginated) return;
          this.dashboardPage = next;
          if (this.keywordsServerPaginated) this.fetchKeywords(false);
        },

        onDashboardFilterChange() {
          this.dashboardPage = 1;
          if (this.keywordsServerPaginated) this.fetchKeywords(false);
        },

        onDashboardSearchInput() {
          this.dashboardPage = 1;
          if (!this.keywordsServerPaginated) return;
          if (this._keywordsSearchTimer) clearTimeout(this._keywordsSearchTimer);
          this._keywordsSearchTimer = setTimeout(() => {
            this._keywordsSearchTimer = null;
            this.fetchKeywords(false);
          }, 200);
        },

        getKeywordTotalPins(kw) {
          if (!kw) return 0;
          const active = Number(kw.active_pins_count ?? kw.current_pin_count ?? 0);
          const displaced = Number(kw.displaced_pins_count ?? kw.vault_pin_count ?? 0);
          const explicit = Number(kw.total_pins ?? 0);
          return Math.max(explicit, active + displaced);
        },

        getKeywordFolders(kw) {
          if (!kw) return [];
          if (Array.isArray(kw.folders) && kw.folders.length > 0) return kw.folders;
          if (Array.isArray(kw.folder_ids) && kw.folder_ids.length > 0) {
            return kw.folder_ids
              .map(fid => (this.folders || []).find(f => Number(f.id) === Number(fid)))
              .filter(Boolean);
          }
          return [];
        },

        getFolderKeywordCount(f) {
          if (!f) return 0;
          if (f.keyword_count !== undefined && f.keyword_count !== null) return Number(f.keyword_count);
          return (this.keywords || []).filter(k => this.getKeywordFolders(k).some(kf => Number(kf.id) === Number(f.id))).length;
        },

        filterByFolder(folderId) {
          this.dashboardFolderFilter = folderId;
          this.onDashboardFilterChange();
        },

        openQuickFolderModal(kw) {
          if (!kw?.id) return;
          this.selectedKeywordIds = [kw.id];
          this.openBulkFolderModal();
        },

        toggleColumn(key) {
          const def = this.columnDefinitions.find(c => c.key === key);
          if (!def || def.required) return;
          this.visibleColumns[key] = !this.visibleColumns[key];
          try { localStorage.setItem('pae_kw_visible_cols_v6', JSON.stringify(this.visibleColumns)); } catch (_) {}
        },

        resetColumns() {
          this.visibleColumns = { preview: true, keyword: true, total_pins: true, status: true, created_at: true, last_crawled: true };
          try { localStorage.removeItem('pae_kw_visible_cols_v6'); } catch (_) {}
        },

        get activeVisibleColumnCount() {
          return 1 + Object.values(this.visibleColumns || {}).filter(Boolean).length;
        },

        get activeKeywordsCount() {
          if (this.keywordsServerPaginated && this.keywordsActiveCount !== null && this.keywordsActiveCount !== undefined) return Number(this.keywordsActiveCount);
          return (this.keywords || []).filter(k => k.is_active !== false).length;
        },

        get pausedKeywordsCount() {
          if (this.keywordsServerPaginated && this.keywordsPausedCount !== null && this.keywordsPausedCount !== undefined) return Number(this.keywordsPausedCount);
          return (this.keywords || []).filter(k => k.is_active === false).length;
        },

        get totalMonitoredPins() {
          if (this.keywordsServerPaginated && this.keywordsTotalMonitoredPins !== null && this.keywordsTotalMonitoredPins !== undefined) {
            return Number(this.keywordsTotalMonitoredPins);
          }
          return (this.keywords || []).reduce((acc, k) => acc + this.getKeywordTotalPins(k), 0);
        },

        get totalActivePinsCount() {
          if (this.keywordsServerPaginated && this.keywordsTotalActivePins !== null && this.keywordsTotalActivePins !== undefined) {
            return Number(this.keywordsTotalActivePins);
          }
          return (this.keywords || []).reduce((acc, k) => acc + Number(k.active_pins_count ?? k.current_pin_count ?? 0), 0);
        },

        get totalDisplacedPinsCount() {
          if (this.keywordsServerPaginated && this.keywordsTotalDisplacedPins !== null && this.keywordsTotalDisplacedPins !== undefined) {
            return Number(this.keywordsTotalDisplacedPins);
          }
          return (this.keywords || []).reduce((acc, k) => acc + Number(k.displaced_pins_count ?? k.vault_pin_count ?? 0), 0);
        },

        formatKeywordSearchVolume(kwOrVal) {
          const raw = (kwOrVal && typeof kwOrVal === 'object')
            ? (kwOrVal.search_volume ?? kwOrVal.leaf_search_volume ?? kwOrVal.monthly_volume)
            : kwOrVal;
          if (raw === null || raw === undefined || raw === '') return '—';
          const n = Number(raw);
          if (!Number.isFinite(n) || n <= 0) return '—';
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatKeywordSearchVolume === 'function') {
            const fmt = window.PAE.formatKeywordSearchVolume(kwOrVal);
            return fmt && fmt !== '0' ? fmt : '—';
          }
          return this.formatNumber(Math.round(n));
        },

        get campaignSearchVolumeTotal() {
          const vals = (this.keywords || [])
            .map(k => (k?.search_volume !== null && k?.search_volume !== undefined && k?.search_volume !== '' ? Number(k.search_volume) : null))
            .filter(v => v !== null && Number.isFinite(v) && v > 0);
          if (vals.length === 0) return null;
          return Math.round(vals.reduce((a, b) => a + b, 0));
        },

        get knownVolumeKeywordsCount() {
          return (this.keywords || []).filter(k => k?.search_volume !== null && k?.search_volume !== undefined && k?.search_volume !== '' && Number.isFinite(Number(k.search_volume)) && Number(k.search_volume) > 0).length;
        },

        get scheduledSyncStatusBadge() {
          if (this.effectiveDashboardTotalCount === 0) {
            return { label: 'Idle (0 KW)', cls: 'kw-p' };
          }
          if (this.activeKeywordsCount === 0) {
            return { label: 'Paused', cls: 'kw-amb' };
          }
          return { label: 'Operational', cls: 'kw-em' };
        },

        get nightlySyncCountdown() {
          const nowMs = Date.now() + (this.syncClockTick ? 0 : 0);
          const now = new Date(nowMs);
          let nextMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 1, 17, 0);
          if (nextMs <= nowMs) {
            nextMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 1, 17, 0);
          }
          const diffMs = Math.max(0, nextMs - nowMs);
          const hrs = Math.floor(diffMs / 3600000);
          const mins = Math.floor((diffMs % 3600000) / 60000);
          return 'Next cycle 01:17 UTC (in ' + hrs + 'h ' + mins + 'm)';
        },

        getActiveSerpPercentage(kw) {
          const total = this.getKeywordTotalPins(kw);
          if (!total) return 0;
          const active = Number(kw?.active_pins_count ?? kw?.current_pin_count ?? 0);
          return Math.min(100, Math.round((active / total) * 100));
        },

        async fetchKeywords(forceRefresh = false, opts = {}) {
          const req = typeof this._getReqGate === 'function' ? this._getReqGate('keywords').next() : { isCurrent: () => true, signal: null };
          this.isKeywordsLoading = true;
          try {
            const isForce = forceRefresh === true;
            if (isForce && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
              window.PAE.invalidateBootstrap();
            }
            const lim = this.effectiveDashboardPageSize;
            const page = Math.max(1, Number(this.dashboardPage) || 1);
            const offset = (page - 1) * lim;
            const qs = new URLSearchParams({ limit: String(lim), offset: String(offset), fields: 'slim' });
            const effectiveFolder = this.activeFolderId || (this.dashboardFolderFilter && this.dashboardFolderFilter !== 'ALL' ? this.dashboardFolderFilter : '');
            if (effectiveFolder) qs.set('folder_id', String(effectiveFolder));
            const cleanQ = String(this.dashboardSearch || '').trim();
            if (cleanQ) qs.set('q', cleanQ);
            if (this.dashboardStatusFilter === 'ACTIVE' || this.dashboardStatusFilter === 'PAUSED') qs.set('status', this.dashboardStatusFilter);
            if (this.dashboardSort) qs.set('sort', String(this.dashboardSort));
            if (isForce) qs.set('refresh', 'true');
            const url = this.getApiUrl('/api/keywords?' + qs.toString());
            let data = null;
            if (!isForce && typeof window !== 'undefined' && typeof window.__PAE_CONSUME_PRELOAD__ === 'function') {
              const preP = window.__PAE_CONSUME_PRELOAD__(url);
              if (preP) {
                const pre = await preP.catch(() => null);
                if (!req.isCurrent()) return;
                if (pre && pre.ok && pre.data) data = pre.data;
              }
            }
            if (!data) {
              const fetchOpts = { ...(isForce ? { cache: 'no-store' } : {}), ...(req.signal ? { signal: req.signal } : {}) };
              const res = await (window.PAE?.apiFetch || window.apiFetch)(url, Object.keys(fetchOpts).length ? fetchOpts : undefined);
              if (!req.isCurrent()) return;
              if (!res.ok) throw new Error('HTTP ' + res.status);
              data = await res.json();
              if (!req.isCurrent()) return;
            }
            const rows = Array.isArray(data) ? data : (data.keywords || data.data || []);
            if (data && typeof data === 'object' && !Array.isArray(data) && data.total !== undefined && data.total !== null) {
              const total = Math.max(0, Number(data.total));
              const step = !opts?._steppedBack && typeof this.paeStepBackIfEmptyPage === 'function'
                ? this.paeStepBackIfEmptyPage({ itemsLength: rows.length, total, page, pageSize: lim })
                : null;
              if (step?.shouldRetry) {
                this.dashboardPage = step.nextPage;
                return await this.fetchKeywords(false, { _steppedBack: true });
              }
              this.keywordsServerPaginated = true;
              this.keywordsTotal = total;
              this.keywordsActiveCount = data.active_count != null ? Number(data.active_count) : null;
              this.keywordsPausedCount = data.paused_count != null ? Number(data.paused_count) : null;
              const rawMonitored = data.total_monitored_pins ?? data.kpis?.total_monitored_pins;
              const rawActPins = data.total_active_pins ?? data.kpis?.total_active_pins;
              const rawDispPins = data.total_displaced_pins ?? data.kpis?.total_displaced_pins;
              this.keywordsTotalMonitoredPins = rawMonitored != null && Number.isFinite(Number(rawMonitored)) ? Number(rawMonitored) : null;
              this.keywordsTotalActivePins = rawActPins != null && Number.isFinite(Number(rawActPins)) ? Number(rawActPins) : null;
              this.keywordsTotalDisplacedPins = rawDispPins != null && Number.isFinite(Number(rawDispPins)) ? Number(rawDispPins) : null;
            } else {
              this.keywordsServerPaginated = false;
              this.keywordsTotal = rows.length;
              this.keywordsActiveCount = null;
              this.keywordsPausedCount = null;
              this.keywordsTotalMonitoredPins = null;
              this.keywordsTotalActivePins = null;
              this.keywordsTotalDisplacedPins = null;
            }
            this.keywords = this._freezeRows(rows.map(k => this.normalizeKeyword(k)));
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            console.error('fetchKeywords error:', err);
            this.showToast('Failed to load keywords: ' + err.message, 'error');
          } finally {
            if (req.isCurrent()) this.isKeywordsLoading = false;
          }
        },

        async refreshWorkspace(force = true) {
          if (force && typeof window !== 'undefined' && window.PAE && typeof window.PAE.invalidateBootstrap === 'function') {
            window.PAE.invalidateBootstrap();
          }
          await Promise.all([this.fetchKeywords(force), this.fetchFolders()]);
          if (this.viewModeLevel === 'serp_studio' && this.selectedKeyword) {
            await this.selectKeyword(this.selectedKeyword, false);
          }
        },

        toggleDashboardKeywordSelection(kwId) {
          if (this.selectedKeywordIds.includes(kwId)) {
            this.selectedKeywordIds = this.selectedKeywordIds.filter(id => id !== kwId);
          } else {
            this.selectedKeywordIds = [...this.selectedKeywordIds, kwId];
          }
        },

        toggleSelectAllDashboardKeywords() {
          const pageIds = this.paginatedDashboardKeywords.map(k => k.id);
          const allSelected = pageIds.length > 0 && pageIds.every(id => this.selectedKeywordIds.includes(id));
          if (allSelected) {
            this.selectedKeywordIds = this.selectedKeywordIds.filter(id => !pageIds.includes(id));
          } else {
            this.selectedKeywordIds = Array.from(new Set([...this.selectedKeywordIds, ...pageIds]));
          }
        },

        isDashboardKeywordSelected(kwId) {
          return this.selectedKeywordIds.includes(kwId);
        },

        clearSelectedKeywords() {
          this.selectedKeywordIds = [];
        }`;
}
