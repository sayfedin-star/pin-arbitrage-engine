/**
 * Keywords Client App — Dashboard Filters, Metrics, Bulk Actions & Campaign Folders
 */
export function getKeywordsClientDashboardMembers() {
  return `        get activeSlug() {
          const term = this.selectedKeyword?.keyword || this.activeKeywordQuery || '';
          return String(term).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        },

        get activeFolder() {
          if (!this.activeFolderId) return null;
          return (this.folders || []).find(f => Number(f.id) === Number(this.activeFolderId)) || null;
        },

        get activeFolderName() {
          const f = this.activeFolder;
          return f ? this.decodeText(f.name) : (this.activeFolderId ? ('Campaign #' + this.activeFolderId) : '');
        },

        get omnibarTrackedMatches() {
          const q = (this.omnibarQuery || '').trim().toLowerCase();
          if (!q) return (this.keywords || []).slice(0, 6);
          return (this.keywords || []).filter(k => String(k.keyword || '').toLowerCase().includes(q)).slice(0, 8);
        },

        get filteredDashboardKeywords() {
          let list = Array.isArray(this.keywords) ? [...this.keywords] : [];
          const q = (this.dashboardSearch || '').trim().toLowerCase();
          if (q) {
            list = list.filter(k => {
              const kwMatch = String(k.keyword || '').toLowerCase().includes(q);
              const catMatch = String(k.category || '').toLowerCase().includes(q);
              const fMatch = this.getKeywordFolders(k).some(f => String(f.name || '').toLowerCase().includes(q));
              return kwMatch || catMatch || fMatch;
            });
          }
          if (!this.activeFolderId && this.dashboardFolderFilter !== 'ALL') {
            if (this.dashboardFolderFilter === 'UNASSIGNED') {
              list = list.filter(k => this.getKeywordFolders(k).length === 0);
            } else {
              const targetId = Number(this.dashboardFolderFilter);
              list = list.filter(k => this.getKeywordFolders(k).some(f => Number(f.id) === targetId));
            }
          }
          if (this.dashboardCategoryFilter !== 'ALL') {
            list = list.filter(k => String(k.category || 'Uncategorized') === this.dashboardCategoryFilter);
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

        get dashboardTotalPages() {
          const total = this.filteredDashboardKeywords.length;
          if (this.dashboardPageSize === 'all' || !Number(this.dashboardPageSize)) return 1;
          return Math.max(1, Math.ceil(total / Number(this.dashboardPageSize)));
        },

        get paginatedDashboardKeywords() {
          const list = this.filteredDashboardKeywords;
          if (this.dashboardPageSize === 'all') return list;
          const size = Math.max(1, Number(this.dashboardPageSize) || 25);
          const page = Math.min(Math.max(1, this.dashboardPage), this.dashboardTotalPages);
          const start = (page - 1) * size;
          return list.slice(start, start + size);
        },

        get dashboardRangeStart() {
          const total = this.filteredDashboardKeywords.length;
          if (total === 0) return 0;
          if (this.dashboardPageSize === 'all') return 1;
          const size = Math.max(1, Number(this.dashboardPageSize) || 25);
          return ((Math.min(this.dashboardPage, this.dashboardTotalPages) - 1) * size) + 1;
        },

        get dashboardRangeEnd() {
          const total = this.filteredDashboardKeywords.length;
          if (total === 0) return 0;
          if (this.dashboardPageSize === 'all') return total;
          const size = Math.max(1, Number(this.dashboardPageSize) || 25);
          return Math.min(Math.min(this.dashboardPage, this.dashboardTotalPages) * size, total);
        },

        get dashboardPageNumbers() {
          const total = this.dashboardTotalPages;
          const cur = this.dashboardPage;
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
          this.dashboardPage = Math.min(Math.max(1, num), this.dashboardTotalPages);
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
          this.dashboardPage = 1;
        },

        clearFolderFilter() {
          this.dashboardFolderFilter = 'ALL';
          this.dashboardPage = 1;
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
          try { localStorage.setItem('pae_kw_visible_cols_v5', JSON.stringify(this.visibleColumns)); } catch (_) {}
        },

        resetColumns() {
          this.visibleColumns = { preview: true, keyword: true, total_pins: true, status: true, created_at: true, last_crawled: true, actions: true };
          try { localStorage.removeItem('pae_kw_visible_cols_v5'); } catch (_) {}
        },

        get activeVisibleColumnCount() {
          return Object.values(this.visibleColumns || {}).filter(Boolean).length;
        },

        get activeKeywordsCount() {
          return (this.keywords || []).filter(k => k.is_active !== false).length;
        },

        get pausedKeywordsCount() {
          return (this.keywords || []).filter(k => k.is_active === false).length;
        },

        get totalMonitoredPins() {
          return (this.keywords || []).reduce((acc, k) => acc + this.getKeywordTotalPins(k), 0);
        },

        get totalActivePinsCount() {
          return (this.keywords || []).reduce((acc, k) => acc + Number(k.active_pins_count ?? k.current_pin_count ?? 0), 0);
        },

        get totalDisplacedPinsCount() {
          return (this.keywords || []).reduce((acc, k) => acc + Number(k.displaced_pins_count ?? k.vault_pin_count ?? 0), 0);
        },

        get averageFleetVelocity() {
          const vals = (this.keywords || [])
            .map(k => this.getKeywordVelocity(k))
            .filter(v => v !== null && Number.isFinite(v));
          if (vals.length === 0) return null;
          const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
          return Number(avg.toFixed(1));
        },

        get uniqueCategories() {
          const set = new Set((this.keywords || []).map(k => String(k.category || 'Uncategorized')));
          return Array.from(set).sort();
        },

        get nightlySyncCountdown() {
          const now = new Date();
          const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 2, 0, 0));
          const diffMs = Math.max(0, next.getTime() - now.getTime());
          const hrs = Math.floor(diffMs / 3600000);
          const mins = Math.floor((diffMs % 3600000) / 60000);
          return 'Next cycle in ' + hrs + 'h ' + mins + 'm UTC';
        },

        getKeywordVelocity(kw) {
          if (!kw) return null;
          const raw = kw.avg_daily_velocity ?? kw.daily_velocity ?? kw.avg_velocity;
          if (raw === null || raw === undefined || raw === '') return null;
          const n = Number(raw);
          return Number.isFinite(n) ? Number(n.toFixed(1)) : null;
        },

        getKeywordVelocityTierLabel(kw) {
          const v = this.getKeywordVelocity(kw);
          if (v === null) return '—';
          if (v >= 50) return 'Surge';
          if (v >= 10) return 'Rising';
          if (v > 0) return 'Steady';
          return 'Flat';
        },

        getKeywordVelocityTierClass(kw) {
          const v = this.getKeywordVelocity(kw);
          if (v !== null && v > 0) {
            return 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400';
          }
          return 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400';
        },

        getActiveSerpPercentage(kw) {
          const total = this.getKeywordTotalPins(kw);
          if (!total) return 0;
          const active = Number(kw?.active_pins_count ?? kw?.current_pin_count ?? 0);
          return Math.min(100, Math.round((active / total) * 100));
        },

        getKeywordSaveDelta(kw) {
          const v = kw?.saves_24h_delta ?? kw?.save_delta_24h;
          return v == null ? null : Number(v);
        },

        getKeywordRepinDelta(kw) {
          const v = kw?.repins_24h_delta ?? kw?.repin_delta_24h;
          return v == null ? null : Number(v);
        },

        async fetchKeywords(forceRefresh = false) {
          this.isKeywordsLoading = true;
          try {
            const qs = new URLSearchParams();
            if (this.activeFolderId) qs.set('folder_id', String(this.activeFolderId));
            if (forceRefresh) qs.set('refresh', 'true');
            const suffix = qs.toString() ? ('?' + qs.toString()) : '';
            const url = this.getApiUrl('/api/keywords' + suffix);
            const res = await (window.apiFetch || fetch)(url);
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            const rows = Array.isArray(data) ? data : (data.keywords || data.data || []);
            this.keywords = rows.map(k => this.normalizeKeyword(k));
            this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
          } catch (err) {
            console.error('fetchKeywords error:', err);
            this.showToast('Failed to load keywords: ' + err.message, 'error');
          } finally {
            this.isKeywordsLoading = false;
          }
        },

        async refreshWorkspace(force = true) {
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
