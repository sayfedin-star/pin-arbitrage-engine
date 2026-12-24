/**
 * Campaign Folders Client Mixin — Server-Paginated Overview, Telemetry & Filtering (< 400 LOC)
 */
export function getFoldersClientPinsMembers() {
  return `
        selectedTimeWindow: '24h',
        selectedStudioPinIds: [],
        dismissingSelectedPins: false,
        pinGraphSeeds: [],
        pinGraphSeedsLoaded: false,
        pinGraphSeedsLoading: false,
        pinGraphSeedsCount: null,
        pinGraphExpanded: false,
        manualPinGraphSeedInput: '',
        queueingPinGraphSeeds: false,
        scopeFilter: 'all',
        sortBy: 'velocity_desc',
        currentPage: 1,
        pageSize: 10,
        crossoverPagination: { page: 1, page_size: 10, total: 0, total_filtered: 0, total_pages: 1, has_prev: false, has_next: false },
        _crossoverServerPaginated: false,
        _crossoverBooted: false,
        _crossoverReqSeq: 0,
        _crossoverAbortController: null,
        searchQuery: '',
        entityFilter: { type: null, value: null },
        activeMatrixFilter: null,
        expandedPinRanks: {},
        pinTagsPopover: { open: false, pinId: null, tags: [], x: 0, y: 0, mode: 'crossover' },

        _toSignedInt(v) {
          if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
          const n = Number(v);
          return Number.isFinite(n) ? Math.round(n) : null;
        },

        getSelectedWindowLabel() {
          return ({ '24h': '24h Velocity', '3d': '3d Gains', all: 'All-Time Saves' })[this.selectedTimeWindow] || 'Daily Velocity';
        },

        getPinWindowGain(sp) {
          if (!sp) return null;
          const win = this.selectedTimeWindow;
          if (win === '24h') return this._toSignedInt(sp.effective_velocity ?? sp.delta_saves_24h ?? sp.daily_save_velocity);
          if (win === 'all') { const v = this._toSignedInt(sp.save_count); return v !== null ? Math.max(0, v) : null; }
          if (win === '3d') return this._toSignedInt(sp.gains_3d);
          return null;
        },

        getPinWindowRepins(sp) {
          if (!sp) return null;
          const win = this.selectedTimeWindow;
          if (win === 'all') { const v = this._toSignedInt(sp.repin_count); return v !== null ? Math.max(0, v) : null; }
          if (win === '24h') return this._toSignedInt(sp.delta_repins_24h ?? sp.daily_repin_velocity);
          if (win === '3d') return this._toSignedInt(sp.repins_gains_3d);
          return null;
        },

        formatPinWindowPrimary(sp) {
          const gain = this.getPinWindowGain(sp);
          if (gain === null) return (this.selectedTimeWindow === '24h' && sp?.is_day1_blocked) ? 'Day 1' : '—';
          if (this.selectedTimeWindow === '24h') return (gain > 0 ? '+' : '') + this.formatNumber(gain) + '/d';
          if (this.selectedTimeWindow === 'all') return this.formatNumber(gain) + ' saves';
          return (gain > 0 ? '+' : '') + this.formatNumber(gain) + ' (' + this.selectedTimeWindow + ')';
        },

        canRemoveCampaignPin(sp) {
          if (!sp || typeof sp !== 'object') return false;
          if (sp.has_active_rank === true) return false;
          if (sp.can_remove_tracked === true) return true;
          return Boolean(sp.is_tracked_pin || sp.is_newborn_tracked || (Array.isArray(sp.tracked_sources) && sp.tracked_sources.length > 0));
        },

        _computeClusterWindowSum(metricKey, covKey, pinGetter) {
          const win = this.selectedTimeWindow;
          const summaryWin = this.crossoverData?.summary?.multi_window_gains?.[win];
          if (summaryWin && summaryWin[metricKey] !== undefined && summaryWin[metricKey] !== null && Number.isFinite(Number(summaryWin[metricKey]))) {
            if (win !== '24h' && win !== 'all' && summaryWin[covKey] === 0) return null;
            const rounded = Math.round(Number(summaryWin[metricKey]));
            return win === 'all' ? Math.max(0, rounded) : rounded;
          }
          const pins = this.crossoverData?.all_pins || [];
          if (!pins.length) return null;
          let sum = 0; let covered = 0;
          for (const p of pins) {
            const v = pinGetter.call(this, p);
            if (v !== null) { sum += v; covered++; }
          }
          return covered === 0 ? null : sum;
        },

        get clusterWindowSavesGains() {
          return this._computeClusterWindowSum('saves', 'saves_coverage', this.getPinWindowGain);
        },

        get clusterWindowRepinsGains() {
          return this._computeClusterWindowSum('repins', 'repins_coverage', this.getPinWindowRepins);
        },

        get clusterAvgVelocity() {
          const summaryAvg = this.crossoverData?.summary?.avg_daily_velocity;
          if (summaryAvg !== undefined && summaryAvg !== null && summaryAvg !== '' && Number.isFinite(Number(summaryAvg))) {
            return Number(summaryAvg).toFixed(1);
          }
          const pins = this.crossoverData?.all_pins || [];
          const valid = pins.filter((p) => p.daily_save_velocity !== null && p.daily_save_velocity !== undefined && p.daily_save_velocity !== '' && Number.isFinite(Number(p.daily_save_velocity)));
          if (!valid.length) return null;
          const totalVel = valid.reduce((sum, p) => sum + Number(p.daily_save_velocity), 0);
          return (totalVel / valid.length).toFixed(1);
        },

        get clusterCompetitorAudienceGains() {
          const win = this.selectedTimeWindow;
          if (win !== '24h' && win !== '3d' && win !== 'all') return null;
          const fullRollup = this.crossoverData?.summary?.competitor_audience_gains;
          if (fullRollup && Object.prototype.hasOwnProperty.call(fullRollup, win)) {
            const rawVal = fullRollup[win];
            if (rawVal === null || rawVal === undefined) return null;
            const num = Number(rawVal);
            return Number.isFinite(num) ? Math.max(0, Math.round(num)) : null;
          }
          const creators = this.crossoverData?.top_creators || [];
          if (!creators.length) return null;
          if (win === '3d') {
            let sum3d = 0; let has3d = false;
            for (const c of creators) {
              if (c.reach_delta_3d !== null && c.reach_delta_3d !== undefined && Number.isFinite(Number(c.reach_delta_3d))) {
                sum3d += Math.max(0, Number(c.reach_delta_3d));
                has3d = true;
              }
            }
            return has3d ? Math.round(sum3d) : null;
          }
          return creators.reduce((sum, c) => {
            const val = win === '24h' ? Number(c.delta_reach_24h ?? c.delta_monthly_reach ?? 0) : Number(c.monthly_reach ?? 0);
            return sum + Math.max(0, Number.isFinite(val) ? val : 0);
          }, 0);
        },

        buildCrossoverQueryString({ refresh = false, pageOverride = null } = {}) {
          const params = new URLSearchParams();
          const pg = Math.max(1, parseInt(pageOverride ?? this.currentPage, 10) || 1);
          const ps = [10, 25, 50].includes(Number(this.pageSize)) ? Number(this.pageSize) : 10;
          const win = ['24h', '3d', 'all'].includes(this.selectedTimeWindow) ? this.selectedTimeWindow : '24h';
          params.set('page', String(pg));
          params.set('page_size', String(ps));
          params.set('window', win);
          params.set('scope', String(this.scopeFilter || 'all'));
          params.set('sort', String(this.sortBy || 'velocity_desc'));
          if (this.entityFilter?.type === 'domain' && this.entityFilter.value) params.set('domain', String(this.entityFilter.value));
          if (this.entityFilter?.type === 'creator' && this.entityFilter.value) params.set('creator', String(this.entityFilter.value));
          if (this.activeMatrixFilter?.item) {
            const tags = Array.isArray(this.activeMatrixFilter.item.tags) ? this.activeMatrixFilter.item.tags.filter(Boolean) : [];
            if (tags.length > 1) params.set('tags', tags.join(','));
            else if (tags.length === 1) params.set('tag', String(tags[0]));
            else if (this.activeMatrixFilter.label) params.set('tag', String(this.activeMatrixFilter.label));
            if (this.activeMatrixFilter.type === 'modifiers' || this.activeMatrixFilter.type === 'guided') {
              params.set('tag_mode', String(this.activeMatrixFilter.type));
            }
          }
          const cleanQ = String(this.searchQuery || '').trim();
          if (cleanQ) params.set('q', cleanQ);
          if (refresh === true) params.set('refresh', 'true');
          return params.toString();
        },

        async fetchCrossoverPage({ refresh = false, resetPage = false, autoStepBack = false, notifyRefresh = false, _steppedBack = false } = {}) {
          if (!this.activeFolderId) return null;
          if (resetPage) this.currentPage = 1;
          if (this._crossoverAbortController) {
            try { this._crossoverAbortController.abort(); } catch (_) {}
          }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._crossoverAbortController = controller;
          const signal = controller ? controller.signal : undefined;
          const reqSeq = ++this._crossoverReqSeq;
          this.crossoverLoading = true;
          try {
            const qs = this.buildCrossoverQueryString({ refresh });
            const url = '/api/folders/' + encodeURIComponent(this.activeFolderId) + '/crossover?' + qs;
            const res = await (window.PAE?.apiFetch || window.apiFetch)(url, { timeout: 30000, retries: 1, ...(signal ? { signal } : {}) });
            if (reqSeq !== this._crossoverReqSeq || (signal && signal.aborted)) return null;
            if (!res.ok) {
              const errData = await res.json().catch(() => ({}));
              this.showToast(errData?.message || errData?.error || 'Failed to load campaign overview', 'error');
              return null;
            }
            const cdata = await res.json().catch(() => ({}));
            if (reqSeq !== this._crossoverReqSeq || (signal && signal.aborted)) return null;
            const rawCross = cdata.crossover || cdata;
            if (rawCross && typeof rawCross === 'object') {
              const _fr = (arr) => (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') ? window.PAE.freezeRows(arr) : arr;
              if (Array.isArray(rawCross.all_pins)) rawCross.all_pins = _fr(rawCross.all_pins);
              if (rawCross.folder) this._applyActiveFolderMetadata(rawCross.folder);
              if (this.activeFolder && rawCross.summary && typeof rawCross.summary === 'object') {
                const nextCounts = {
                  ...(this.activeFolder.header_counts && typeof this.activeFolder.header_counts === 'object' ? this.activeFolder.header_counts : {}),
                  ...(rawCross.folder?.header_counts && typeof rawCross.folder.header_counts === 'object' ? rawCross.folder.header_counts : {}),
                  ...(rawCross.summary.total_unique_pins != null ? { unique_pins_count: Number(rawCross.summary.total_unique_pins) } : {}),
                  ...(rawCross.summary.total_keywords != null ? { keyword_count: Number(rawCross.summary.total_keywords) } : {}),
                  ...(rawCross.summary.pin_graph_seeds_count != null ? { pin_graph_seeds_count: Number(rawCross.summary.pin_graph_seeds_count) } : {})
                };
                this.activeFolder = {
                  ...this.activeFolder,
                  ...(nextCounts.unique_pins_count != null ? { unique_pins_count: nextCounts.unique_pins_count } : {}),
                  ...(nextCounts.keyword_count != null ? { keyword_count: nextCounts.keyword_count } : {}),
                  header_counts: nextCounts
                };
              }
              if (rawCross.summary?.pin_graph_seeds_count != null && !this.pinGraphSeedsLoaded) {
                this.pinGraphSeedsCount = Number(rawCross.summary.pin_graph_seeds_count);
              }
              if (rawCross.pagination && typeof rawCross.pagination === 'object') {
                this._crossoverServerPaginated = true;
                this.crossoverPagination = { ...rawCross.pagination };
                this.currentPage = Math.max(1, Number(rawCross.pagination.page || this.currentPage || 1));
                const filteredTotal = Number(rawCross.pagination.total_filtered ?? rawCross.pagination.total ?? 0);
                const pageSize = Math.max(1, Number(rawCross.pagination.page_size || this.pageSize || 10));
                const step = !_steppedBack && typeof this.paeStepBackIfEmptyPage === 'function'
                  ? this.paeStepBackIfEmptyPage({ itemsLength: (rawCross.all_pins || []).length, total: filteredTotal, page: this.currentPage, pageSize })
                  : null;
                if (step?.shouldRetry || (autoStepBack && !_steppedBack && (rawCross.all_pins || []).length === 0 && filteredTotal > 0 && this.currentPage > 1)) {
                  this.currentPage = step?.shouldRetry ? step.nextPage : Math.max(1, Math.min(this.currentPage - 1, Number(rawCross.pagination.total_pages || 1)));
                  return await this.fetchCrossoverPage({ refresh: false, resetPage: false, autoStepBack: false, notifyRefresh, _steppedBack: true });
                }
              } else {
                this._crossoverServerPaginated = false;
                const len = (rawCross.all_pins || []).length;
                const ps = Math.max(1, Number(this.pageSize || 10));
                this.crossoverPagination = { page: this.currentPage, page_size: ps, total: len, total_filtered: len, total_pages: Math.max(1, Math.ceil(len / ps)), has_prev: this.currentPage > 1, has_next: false };
              }
            }
            this.crossoverData = rawCross;
            this._crossoverBooted = true;
            if (notifyRefresh) {
              const isCooldown = Boolean(cdata.crossover?.cooldown_cached || cdata.cooldown_cached);
              this.showToast(isCooldown ? 'Using recent snapshot (refresh cooldown active)' : 'Workspace refreshed', 'success');
            }
            return rawCross;
          } catch (e) {
            if ((signal && signal.aborted) || (e && e.name === 'AbortError')) return null;
            if (reqSeq !== this._crossoverReqSeq) return null;
            this.showToast('Campaign overview request timed out or failed', 'error');
            return null;
          } finally {
            if (reqSeq === this._crossoverReqSeq && (!signal || !signal.aborted)) {
              this._crossoverBooted = true;
              this.crossoverLoading = false;
              this._refreshIcons();
            }
          }
        },

        _triggerServerFilterReload(resetPage = true) {
          if (resetPage) this.currentPage = 1;
          if (this.activeFolderId && this.currentRoom === 'crossover' && this._crossoverBooted) {
            this.fetchCrossoverPage({ resetPage }).catch(() => {});
          }
        },

        setTimeWindow(win) {
          const clean = String(win || '24h').trim().toLowerCase();
          if (!['24h', '3d', 'all'].includes(clean)) return;
          this.selectedTimeWindow = clean;
          this._triggerServerFilterReload(true);
        },

        setScopeFilter(scope) {
          this.scopeFilter = String(scope || 'all').trim() || 'all';
          this._triggerServerFilterReload(true);
        },

        setSortBy(nextSort) {
          this.sortBy = String(nextSort || 'velocity_desc');
          this._triggerServerFilterReload(true);
        },

        toggleSort(col) {
          if (col === 'saves') this.sortBy = this.sortBy === 'saves_desc' ? 'saves_asc' : 'saves_desc';
          else if (col === 'velocity') this.sortBy = this.sortBy === 'velocity_desc' ? 'saves_desc' : 'velocity_desc';
          else if (col === 'pin_age') this.sortBy = this.sortBy === 'pin_age_asc' ? 'pin_age_desc' : 'pin_age_asc';
          else if (col === 'folder_age') this.sortBy = this.sortBy === 'folder_age_desc' ? 'folder_age_asc' : 'folder_age_desc';
          this.setSortBy(this.sortBy);
        },

        formatEntityFilterLabel(filter = this.entityFilter) {
          const val = String(filter?.value || '');
          if (filter?.type === 'domain' && val.toLowerCase() === '__linkless__') {
            return 'Uploaded by user (Linkless)';
          }
          return val;
        },

        setEntityFilter(type, value) {
          if (!value) return;
          this.entityFilter = { type, value };
          this.showToast('Filtered pins by ' + type + ': ' + this.formatEntityFilterLabel(this.entityFilter), 'info');
          this.scrollToSection('pins-table-section');
          this._triggerServerFilterReload(true);
        },

        clearEntityFilter() {
          this.entityFilter = { type: null, value: null };
          this._triggerServerFilterReload(true);
        },

        setPageSize(size) {
          const n = Number(size);
          this.pageSize = [10, 25, 50].includes(n) ? n : 10;
          this._triggerServerFilterReload(true);
        },

        goToPage(nextPage) {
          const maxP = this.totalPages();
          const target = Math.min(maxP, Math.max(1, parseInt(nextPage, 10) || 1));
          if (target === this.currentPage && this._crossoverServerPaginated) return;
          this.currentPage = target;
          this._triggerServerFilterReload(false);
        },

        totalFilteredPins() {
          if (this._crossoverServerPaginated) {
            return Math.max(0, Number(this.crossoverPagination?.total_filtered ?? this.crossoverPagination?.total ?? 0));
          }
          const pgTotal = Number(this.crossoverPagination?.total_filtered ?? this.crossoverPagination?.total ?? 0);
          if (pgTotal > 0) return pgTotal;
          return Array.isArray(this.crossoverData?.all_pins) ? this.crossoverData.all_pins.length : 0;
        },

        totalPages() {
          if (this._crossoverServerPaginated) return Math.max(1, Number(this.crossoverPagination?.total_pages || 1));
          const pgTotal = Number(this.crossoverPagination?.total_filtered ?? this.crossoverPagination?.total ?? 0);
          const ps = Math.max(1, parseInt(this.pageSize, 10) || 10);
          if (pgTotal > 0) return Math.max(1, Number(this.crossoverPagination?.total_pages || Math.ceil(pgTotal / ps)));
          return Math.max(1, Math.ceil(this.totalFilteredPins() / ps));
        },

        paginatedPins() {
          return Array.isArray(this.crossoverData?.all_pins) ? this.crossoverData.all_pins : [];
        }`;
}
