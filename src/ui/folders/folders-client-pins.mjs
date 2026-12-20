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
        onlyBreakoutBabyDomains: false,
        onlyVacuumPins: false,
        onlyFreshRockets: false,
        onlySurging24h: false,
        pinTagsPopover: { open: false, pinId: null, tags: [], x: 0, y: 0, mode: 'crossover' },
        _pinsCacheKey: '',
        _cachedFilteredPins: null,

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
          const pins = this.crossoverData?.all_pins || this.crossoverData?.super_pins || [];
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
          const pins = this.crossoverData?.all_pins || this.crossoverData?.super_pins || [];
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
          }
          if (this.onlySurging24h) params.set('surging_24h', 'true');
          if (this.onlyFreshRockets) params.set('fresh', 'true');
          if (this.onlyBreakoutBabyDomains) params.set('young_domains', 'true');
          if (this.onlyVacuumPins) params.set('linkless', 'true');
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
              if (Array.isArray(rawCross.super_pins)) rawCross.super_pins = _fr(rawCross.super_pins);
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
            this._pinsCacheKey = '';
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
              this.crossoverLoading = false;
              this._refreshIcons();
            }
          }
        },

        _triggerServerFilterReload(resetPage = true) {
          if (resetPage) this.currentPage = 1;
          this._pinsCacheKey = '';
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

        toggleSignalFilter(key, forceVal = null) {
          const apply = (cur) => (typeof forceVal === 'boolean' ? forceVal : !cur);
          if (key === 'surging_24h') this.onlySurging24h = apply(this.onlySurging24h);
          else if (key === 'fresh') this.onlyFreshRockets = apply(this.onlyFreshRockets);
          else if (key === 'young_domains') this.onlyBreakoutBabyDomains = apply(this.onlyBreakoutBabyDomains);
          else if (key === 'linkless' || key === 'vacuum') this.onlyVacuumPins = apply(this.onlyVacuumPins);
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

        setEntityFilter(type, value) {
          if (!value) return;
          this.entityFilter = { type, value };
          this.showToast('Filtered pins by ' + type + ': ' + value, 'info');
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
          if (this._crossoverServerPaginated) return Math.max(0, Number(this.crossoverPagination?.total_filtered ?? 0));
          return this.filteredPinsList().length;
        },

        filteredPinsList() {
          if (this._crossoverServerPaginated) return Array.isArray(this.crossoverData?.all_pins) ? this.crossoverData.all_pins : [];
          const allCount = (this.crossoverData?.all_pins?.length || 0);
          const superCount = (this.crossoverData?.super_pins?.length || 0);
          const matrixKey = this.activeMatrixFilter ? (this.activeMatrixFilter.type + ':' + this.activeMatrixFilter.label) : '';
          const currentKey = this.scopeFilter + '|' + this.sortBy + '|' + this.selectedTimeWindow + '|' + this.searchQuery + '|' + matrixKey + '|' + (this.entityFilter.type || '') + ':' + (this.entityFilter.value || '') + '|' + (this.onlyBreakoutBabyDomains ? '1' : '0') + '|' + (this.onlyVacuumPins ? '1' : '0') + '|' + (this.onlyFreshRockets ? '1' : '0') + '|' + (this.onlySurging24h ? '1' : '0') + '|' + allCount + ':' + superCount;
          if (this._pinsCacheKey === currentKey && this._cachedFilteredPins) return this._cachedFilteredPins;

          const source = (this.crossoverData?.all_pins && this.crossoverData.all_pins.length > 0) ? this.crossoverData.all_pins : (this.crossoverData?.super_pins || []);
          let list = source;
          if (this.scopeFilter === 'super_only') list = source.filter((p) => p.is_super_pin || (p.overlap_count || 0) >= 2);
          else if (this.scopeFilter === 'active_only') list = source.filter((p) => p.has_active_rank && !p.is_deleted);
          else if (this.scopeFilter === 'vault_only') list = source.filter((p) => !p.has_active_rank && p.has_vault_rank);
          else if (this.scopeFilter === 'tracked_only') list = source.filter((p) => !p.has_active_rank && !p.has_vault_rank && Boolean(p.is_tracked_pin));
          else if (this.scopeFilter === 'newborn_only') list = source.filter((p) => Boolean(p.is_newborn_tracked));
          else if (this.scopeFilter === 'related_only') list = source.filter((p) => Array.isArray(p.tracked_sources) && p.tracked_sources.includes('related'));
          else if (this.scopeFilter !== 'all') {
            const kw = this.scopeFilter.toLowerCase().trim();
            list = source.filter((p) => (p.rankings || []).some((r) => (r.keyword || '').toLowerCase().trim() === kw) || (p.newborn_seed_query || '').toLowerCase().trim() === kw);
          }
          if (this.entityFilter.type === 'domain') list = list.filter((p) => (p.domain || '').toLowerCase().includes((this.entityFilter.value || '').toLowerCase().trim()));
          else if (this.entityFilter.type === 'creator') list = list.filter((p) => (p.creator_username || 'anonymous').toLowerCase() === (this.entityFilter.value || '').toLowerCase().trim());
          if (this.activeMatrixFilter && this.activeMatrixFilter.item) list = list.filter((p) => this.pinMatchesMatrixItem(p, this.activeMatrixFilter.item, this.activeMatrixFilter.type));
          if (this.searchQuery.trim()) {
            const q = this.searchQuery.toLowerCase().trim();
            list = list.filter((p) => String(p.pin_id || '').toLowerCase().includes(q) || (p.title || '').toLowerCase().includes(q) || (p.domain || '').toLowerCase().includes(q) || (p.creator_username || '').toLowerCase().includes(q) || (p.visual_annotations || []).some((va) => String(typeof va === 'object' && va !== null ? (va.name || va.tag || '') : (va || '')).toLowerCase().includes(q)));
          }
          if (this.onlyBreakoutBabyDomains) list = list.filter((p) => typeof p.is_breakout_baby_domain === 'boolean' ? p.is_breakout_baby_domain : (Number(p.domain_age_days || 0) > 0 && Number(p.domain_age_days) <= 730 && ((p.gains_3d != null && Number(p.gains_3d) >= 5) || Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) > 0)));
          if (this.onlyVacuumPins) list = list.filter((p) => typeof p.is_vacuum_pin === 'boolean' ? p.is_vacuum_pin : Boolean(p.image_url && this.isLinklessVacuumDomain(p.domain) && Number(p.save_count || 0) >= 100));
          if (this.onlyFreshRockets) list = list.filter((p) => p.pin_age_days != null && Number(p.pin_age_days) <= 14 && (Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) > 0 || Number(p.delta_repins_24h || 0) > 0));
          if (this.onlySurging24h) list = list.filter((p) => Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) > 0 || Number(p.delta_repins_24h || 0) > 0);

          const cmpDescNullable = (aVal, bVal) => { const aN = aVal === null || aVal === undefined; const bN = bVal === null || bVal === undefined; if (aN && bN) return 0; if (aN) return 1; if (bN) return -1; return bVal - aVal; };
          if (this.sortBy === 'velocity_desc') list = list.slice().sort((a, b) => cmpDescNullable(this.getPinWindowGain(a), this.getPinWindowGain(b)) || (b.save_count || 0) - (a.save_count || 0));
          else if (this.sortBy === 'repins_24h_desc') list = list.slice().sort((a, b) => cmpDescNullable(this.getPinWindowRepins(a), this.getPinWindowRepins(b)));
          else if (this.sortBy === 'saves_desc') list = list.slice().sort((a, b) => (b.save_count || 0) - (a.save_count || 0));
          else if (this.sortBy === 'saves_asc') list = list.slice().sort((a, b) => (a.save_count || 0) - (b.save_count || 0));
          else if (this.sortBy === 'pin_age_asc') list = list.slice().sort((a, b) => (a.pin_age_days != null ? Number(a.pin_age_days) : Infinity) - (b.pin_age_days != null ? Number(b.pin_age_days) : Infinity));
          else if (this.sortBy === 'pin_age_desc') list = list.slice().sort((a, b) => (b.pin_age_days != null ? Number(b.pin_age_days) : -Infinity) - (a.pin_age_days != null ? Number(a.pin_age_days) : -Infinity));
          else if (this.sortBy === 'folder_age_desc') list = list.slice().sort((a, b) => (b.folder_age_days ?? -1) - (a.folder_age_days ?? -1));
          else if (this.sortBy === 'rank_asc') list = list.slice().sort((a, b) => (a.min_rank || 999) - (b.min_rank || 999));
          else if (this.sortBy === 'overlap_desc') list = list.slice().sort((a, b) => (b.overlap_count || 0) - (a.overlap_count || 0));
          else if (this.sortBy === 'title_asc') list = list.slice().sort((a, b) => (a.title || '').localeCompare(b.title || ''));

          this._pinsCacheKey = currentKey;
          this._cachedFilteredPins = list;
          return list;
        },

        totalPages() {
          if (this._crossoverServerPaginated) return Math.max(1, Number(this.crossoverPagination?.total_pages || 1));
          const total = this.filteredPinsList().length;
          const ps = Math.max(1, parseInt(this.pageSize, 10) || 10);
          return Math.max(1, Math.ceil(total / ps));
        },

        paginatedPins() {
          if (this._crossoverServerPaginated) return Array.isArray(this.crossoverData?.all_pins) ? this.crossoverData.all_pins : [];
          const list = this.filteredPinsList();
          const ps = Math.max(1, parseInt(this.pageSize, 10) || 10);
          const maxPage = Math.max(1, Math.ceil(list.length / ps));
          let page = parseInt(this.currentPage, 10);
          if (!page || isNaN(page) || page < 1) page = 1;
          if (page > maxPage) page = maxPage;
          return list.slice((page - 1) * ps, page * ps);
        }`;
}
