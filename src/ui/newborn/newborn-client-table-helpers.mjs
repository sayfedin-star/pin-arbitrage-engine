/**
 * src/ui/newborn/newborn-client-table-helpers.mjs
 *
 * Shared numbered pagination, sortable column helpers, Rising Trends Feed
 * sorting/pagination/sparkline hydration, and page-level exact volume enrichment.
 */

export function getNewbornClientTableHelpersJs() {
  return `
        buildPaginationItems(currentPage, totalPages) {
          if (typeof window !== 'undefined' && window.PAE?.Table?.paeBuildPaginationItems) {
            return window.PAE.Table.paeBuildPaginationItems(currentPage, totalPages);
          }
          const total = Math.max(1, Math.floor(Number(totalPages) || 1));
          return Array.from({ length: total }, (_, i) => ({ key: 'p-' + (i + 1), page: i + 1, label: String(i + 1), isEllipsis: false }));
        },

        getSortIndicator(activeCol, activeDir, col) {
          if (typeof window !== 'undefined' && window.PAE?.Table?.paeGetSortIndicator) {
            return window.PAE.Table.paeGetSortIndicator(activeCol, activeDir, col);
          }
          return activeCol !== col ? '⇅' : (activeDir === 'asc' ? '↑' : '↓');
        },

        getAriaSort(activeCol, activeDir, col) {
          if (typeof window !== 'undefined' && window.PAE?.Table?.paeGetAriaSort) {
            return window.PAE.Table.paeGetAriaSort(activeCol, activeDir, col);
          }
          return activeCol !== col ? 'none' : (activeDir === 'asc' ? 'ascending' : 'descending');
        },

        inspectIdeaPillTerm(rawTerm) {
          const clean = this.decodeText(rawTerm || '').trim();
          if (!clean) return;
          this.huntInput = clean;
          this.trendsQuery = clean;
          this.lookupIdeaPage(clean);
          this.loadTrendsExplorer(false);
        },

        async inspectTrendRow(rawTerm) {
          const clean = this.decodeText(rawTerm || '').trim();
          if (!clean) return;
          this.trendsQuery = clean;
          await this.loadTrendsExplorer(false);
        },

        toggleTrendsSort(col) {
          if (typeof window !== 'undefined' && window.PAE && window.PAE.Table && typeof window.PAE.Table.paeToggleSort === 'function') {
            const next = window.PAE.Table.paeToggleSort(this.trendsSortBy, this.trendsSortDir, col, { defaultCol: 'default', defaultDir: 'desc', ascDefaultCols: ['keyword'] });
            this.trendsSortBy = next.sortBy;
            this.trendsSortDir = next.sortDir;
            this.trendsPage = 1;
            this._autoHydrateVisibleTrendsPage();
            return;
          }
          if (!col || col === 'default') { this.trendsSortBy = 'default'; this.trendsSortDir = 'desc'; }
          else if (this.trendsSortBy === col) { this.trendsSortDir = this.trendsSortDir === 'asc' ? 'desc' : 'asc'; }
          else { this.trendsSortBy = col; this.trendsSortDir = col === 'keyword' ? 'asc' : 'desc'; }
          this.trendsPage = 1;
          this._autoHydrateVisibleTrendsPage();
        },

        setTrendsSortBy(col) {
          const next = String(col || 'default');
          this.trendsSortBy = next;
          this.trendsSortDir = next === 'keyword' ? 'asc' : 'desc';
          this.trendsPage = 1;
          this._autoHydrateVisibleTrendsPage();
        },

        getTrendRowHydration(term) {
          const key = this.decodeText(term || '').trim().toLowerCase();
          return key && this.trendsRowHydration ? (this.trendsRowHydration[key] || null) : null;
        },

        getTrendRowCounts(tr) {
          if (Array.isArray(tr?.counts) && tr.counts.length >= 2) return tr.counts;
          const hyd = this.getTrendRowHydration(tr?.term);
          if (Array.isArray(hyd?.counts) && hyd.counts.length >= 2) return hyd.counts;
          return [];
        },

        getTrendRowExactVolume(tr) {
          const direct = Number(tr?.exact_volume);
          if (Number.isFinite(direct) && direct > 0) return Math.round(direct);
          const hyd = this.getTrendRowHydration(tr?.term);
          const hydVol = Number(hyd?.exact_volume);
          if (Number.isFinite(hydVol) && hydVol > 0) return Math.round(hydVol);
          return null;
        },

        getTrendRowVolIndex(tr) {
          const direct = tr?.vol_index;
          if (direct !== null && direct !== undefined && Number.isFinite(Number(direct))) {
            return Math.max(0, Math.min(100, Math.round(Number(direct))));
          }
          const hyd = this.getTrendRowHydration(tr?.term);
          if (hyd?.vol_index !== null && hyd?.vol_index !== undefined && Number.isFinite(Number(hyd.vol_index))) {
            return Math.max(0, Math.min(100, Math.round(Number(hyd.vol_index))));
          }
          const sc = tr?.search_count;
          if (sc !== null && sc !== undefined && Number.isFinite(Number(sc))) {
            return Math.max(0, Math.min(100, Math.round(Number(sc))));
          }
          const counts = this.getTrendRowCounts(tr);
          if (counts.length > 0) {
            const last = Number(counts[counts.length - 1]);
            if (Number.isFinite(last)) return Math.max(0, Math.min(100, Math.round(last)));
          }
          return null;
        },

        getTrendRowVolBarWidth(tr) {
          const idx = this.getTrendRowVolIndex(tr);
          if (idx !== null) return Math.max(6, Math.min(100, idx));
          const exact = this.getTrendRowExactVolume(tr);
          if (exact && exact > 0) return Math.max(12, Math.min(100, Math.round(Math.log10(exact + 1) * 18)));
          return 0;
        },

        getSortedTrendsFeedItems() {
          const items = this.getFilteredTrendsFeedItems();
          const col = this.trendsSortBy || 'default';
          if (col === 'default') return items;
          const mult = this.trendsSortDir === 'asc' ? 1 : -1;
          const numOrMissing = (val) => {
            if (val === null || val === undefined || val === '') return null;
            const n = Number(val);
            return Number.isFinite(n) ? n : null;
          };
          return items.slice().sort((a, b) => {
            if (col === 'keyword') {
              const ka = this.decodeText(a?.term || '').toLowerCase();
              const kb = this.decodeText(b?.term || '').toLowerCase();
              return ka.localeCompare(kb) * mult;
            }
            let va = null;
            let vb = null;
            if (col === 'volume') {
              va = this.getTrendRowExactVolume(a) ?? this.getTrendRowVolIndex(a);
              vb = this.getTrendRowExactVolume(b) ?? this.getTrendRowVolIndex(b);
            } else if (col === 'weekly') {
              va = numOrMissing(this.getTrendGrowthPct(a, 'weekly'));
              vb = numOrMissing(this.getTrendGrowthPct(b, 'weekly'));
            } else if (col === 'monthly') {
              va = numOrMissing(this.getTrendGrowthPct(a, 'monthly'));
              vb = numOrMissing(this.getTrendGrowthPct(b, 'monthly'));
            } else if (col === 'yearly') {
              va = numOrMissing(this.getTrendGrowthPct(a, 'yearly'));
              vb = numOrMissing(this.getTrendGrowthPct(b, 'yearly'));
            }
            if (va === null && vb === null) return 0;
            if (va === null) return 1;
            if (vb === null) return -1;
            return (va - vb) * mult;
          });
        },

        _trendsPageMeta() {
          const items = this.getSortedTrendsFeedItems();
          const size = Math.max(1, Number(this.trendsPageSize) || 10);
          if (typeof this.paePaginateList === 'function') return this.paePaginateList(items, this.trendsPage, size);
          const total = items.length;
          const totalPages = Math.max(1, Math.ceil(total / size));
          const page = Math.min(Math.max(1, Math.floor(Number(this.trendsPage) || 1)), totalPages);
          const start = total === 0 ? 0 : (page - 1) * size + 1;
          return { total, totalPages, page, items: items.slice((page - 1) * size, page * size), rangeText: total === 0 ? 'Showing 0 of 0' : ('Showing ' + start + '–' + Math.min(total, page * size) + ' of ' + total) };
        },

        getTrendsTotalPages() { return this._trendsPageMeta().totalPages; },
        getSafeTrendsPage() { return this._trendsPageMeta().page; },
        getPaginatedTrendsFeedItems() { return this._trendsPageMeta().items; },
        getTrendsPageRangeText() { return this._trendsPageMeta().rangeText; },
        setTrendsPage(nextPage) {
          this.trendsPage = Math.max(1, Math.min(this.getTrendsTotalPages(), Math.floor(Number(nextPage) || 1)));
          this._autoHydrateVisibleTrendsPage();
        },
        prevTrendsPage() { this.setTrendsPage(this.getSafeTrendsPage() - 1); },
        nextTrendsPage() { this.setTrendsPage(this.getSafeTrendsPage() + 1); },

        setTrendsPageSize(nextSize) {
          const n = Number(nextSize);
          this.trendsPageSize = (n === 10 || n === 25 || n === 50) ? n : 10;
          this.trendsPage = 1;
          this._autoHydrateVisibleTrendsPage();
        },

        areAllCurrentPageTrendsSelected() {
          const pageItems = this.getPaginatedTrendsFeedItems();
          return pageItems.length > 0 && pageItems.every((tr) => this.isInBasket(tr.term));
        },

        toggleSelectCurrentTrendsPage() {
          const terms = this.getPaginatedTrendsFeedItems().map((tr) => tr.term).filter(Boolean);
          if (terms.length === 0) return;
          if (this.areAllCurrentPageTrendsSelected()) {
            const pageSet = new Set(terms.map((t) => this.decodeText(t).trim().toLowerCase()));
            this.clusterBasket = this.clusterBasket.filter((k) => !pageSet.has(String(k).trim().toLowerCase()));
            this.selectedClusterKeywords = this.selectedClusterKeywords.filter((k) => !pageSet.has(String(k).trim().toLowerCase()));
            return;
          }
          this.addKeywordsToBasket(terms);
        },

        addTopTrendsToBasket(count = 10) {
          const picked = this.getSortedTrendsFeedItems().slice(0, count).map((tr) => tr.term).filter(Boolean);
          if (picked.length === 0) return;
          this.addKeywordsToBasket(picked);
          this.toast('Added ' + picked.length + ' trend terms to Basket', 'success');
        },

        _autoHydrateVisibleTrendsPage() {
          if (this._autoHydrateTimerId !== null) {
            clearTimeout(this._autoHydrateTimerId);
            this._autoHydrateTimerId = null;
          }
          const pageRows = this.getPaginatedTrendsFeedItems();
          if (!Array.isArray(pageRows) || pageRows.length === 0) return;
          const seq = ++this._autoHydrateSeq;
          this._autoHydrateTimerId = setTimeout(async () => {
            this._autoHydrateTimerId = null;
            if (seq !== this._autoHydrateSeq) return;
            const queue = [];
            for (const tr of this.getPaginatedTrendsFeedItems()) {
              const term = this.decodeText(tr?.term || '').trim();
              const key = term.toLowerCase();
              const needsSparkline = this.getTrendRowCounts(tr).length < 2;
              const needsVolume = this.getTrendRowExactVolume(tr) == null;
              if (!key || (!needsSparkline && !needsVolume)) continue;
              const prev = this.trendsRowHydration[key];
              if (prev && (prev.loading || prev.done)) continue;
              queue.push({ term, key });
              if (queue.length >= 10) break;
            }
            if (queue.length === 0) return;
            const signal = this._nextAbortSignal('trendsAutoHydrate');
            const patchCache = (key, fields) => {
              const prev = this.trendsRowHydration[key] || {};
              this.trendsRowHydration = { ...this.trendsRowHydration, [key]: { ...prev, ...fields } };
            };
            for (const item of queue) patchCache(item.key, { loading: true });
            const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
              while (queue.length > 0) {
                if (seq !== this._autoHydrateSeq || (signal && signal.aborted)) break;
                const item = queue.shift();
                if (!item) break;
                try {
                  const params = new URLSearchParams({
                    term: item.term,
                    country: this.selectedCountry || 'US'
                  });
                  const { data } = await this.apiJson('/api/keywords/trends?' + params.toString(), signal ? { signal } : {});
                  if (seq !== this._autoHydrateSeq || (signal && signal.aborted)) break;
                  const returnedTerm = String(data?.term || '').trim().toLowerCase();
                  const isExactCurveMatch = !returnedTerm || returnedTerm === item.key;
                  const rawCounts = Array.isArray(data?.counts_52_weeks) && data.counts_52_weeks.length >= 2
                    ? data.counts_52_weeks
                    : (Array.isArray(data?.counts) && data.counts.length >= 2 ? data.counts : null);
                  const counts = isExactCurveMatch ? rawCounts : null;
                  const exactVol = Number(data?.exact_volume ?? data?.estimated_volume ?? 0);
                  const volIdx = isExactCurveMatch && data?.current_index != null && Number.isFinite(Number(data.current_index))
                    ? Math.max(0, Math.min(100, Math.round(Number(data.current_index))))
                    : null;
                  patchCache(item.key, {
                    loading: false,
                    done: true,
                    ...(counts ? { counts } : {}),
                    ...(Number.isFinite(exactVol) && exactVol > 0 ? { exact_volume: Math.round(exactVol) } : {}),
                    ...(volIdx !== null ? { vol_index: volIdx } : {})
                  });
                } catch (_) {
                  patchCache(item.key, { loading: false, done: true });
                }
              }
            });
            await Promise.all(workers);
          }, 180);
        },

        async hydrateVisibleTrendSparklines() {
          if (this.isHydratingSparklines) return;
          const pageRows = this.getPaginatedTrendsFeedItems();
          const queue = [];
          for (const tr of pageRows) {
            const term = this.decodeText(tr?.term || '').trim();
            const key = term.toLowerCase();
            if (!key || this.getTrendRowCounts(tr).length >= 2) continue;
            const prev = this.trendsRowHydration[key];
            if (prev && (prev.loading || prev.done)) continue;
            queue.push({ term, key });
            if (queue.length >= 10) break;
          }
          if (queue.length === 0) {
            this.toast('Visible trend sparklines are already loaded.', 'info');
            return;
          }
          this.isHydratingSparklines = true;
          const patchCache = (key, fields) => {
            const prev = this.trendsRowHydration[key] || {};
            this.trendsRowHydration = { ...this.trendsRowHydration, [key]: { ...prev, ...fields } };
          };
          for (const item of queue) patchCache(item.key, { loading: true });

          try {
            const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
              while (queue.length > 0) {
                const item = queue.shift();
                if (!item) break;
                this._trendsHydrationInFlight++;
                try {
                  const params = new URLSearchParams({
                    term: item.term,
                    country: this.selectedCountry || 'US'
                  });
                  const { data } = await this.apiJson('/api/keywords/trends?' + params.toString());
                  const returnedTerm = String(data?.term || '').trim().toLowerCase();
                  const isExactCurveMatch = !returnedTerm || returnedTerm === item.key;
                  const rawCounts = Array.isArray(data?.counts_52_weeks) && data.counts_52_weeks.length >= 2
                    ? data.counts_52_weeks
                    : (Array.isArray(data?.counts) && data.counts.length >= 2 ? data.counts : null);
                  const counts = isExactCurveMatch ? rawCounts : null;
                  const exactVol = Number(data?.exact_volume ?? data?.estimated_volume ?? 0);
                  const volIdx = isExactCurveMatch && data?.current_index != null && Number.isFinite(Number(data.current_index))
                    ? Math.max(0, Math.min(100, Math.round(Number(data.current_index))))
                    : null;
                  patchCache(item.key, {
                    loading: false,
                    done: true,
                    ...(counts ? { counts } : {}),
                    ...(Number.isFinite(exactVol) && exactVol > 0 ? { exact_volume: Math.round(exactVol) } : {}),
                    ...(volIdx !== null ? { vol_index: volIdx } : {})
                  });
                } catch (_) {
                  patchCache(item.key, { loading: false, done: true });
                } finally {
                  this._trendsHydrationInFlight = Math.max(0, this._trendsHydrationInFlight - 1);
                }
              }
            });
            await Promise.all(workers);
          } finally {
            this.isHydratingSparklines = false;
          }
        },

        async enrichSingleTrendVolume(rawTerm) {
          const term = this.decodeText(rawTerm || '').trim();
          const key = term.toLowerCase();
          if (!key) return null;
          const prev = this.trendsRowHydration[key] || {};
          if (prev.vol_loading) return null;
          this.trendsRowHydration = { ...this.trendsRowHydration, [key]: { ...prev, vol_loading: true } };
          try {
            const params = new URLSearchParams({ q: term, country: this.selectedCountry || 'US' });
            if (this.scopedFolderId) params.set('folder_id', this.scopedFolderId);
            const { data } = await this.apiJson('/api/newborn/idea-intelligence?' + params.toString());
            const exact = Number(data?.internal_search_count ?? data?.exact_volume ?? 0);
            const updated = {
              ...(this.trendsRowHydration[key] || {}),
              vol_loading: false,
              vol_enriched: true,
              exact_volume: Number.isFinite(exact) && exact > 0 ? Math.round(exact) : 0,
              ...(data?.idea_url ? { idea_url: data.idea_url } : {})
            };
            this.trendsRowHydration = { ...this.trendsRowHydration, [key]: updated };
            return updated;
          } catch (_) {
            const cur = this.trendsRowHydration[key] || {};
            this.trendsRowHydration = { ...this.trendsRowHydration, [key]: { ...cur, vol_loading: false } };
            return null;
          }
        },

        async enrichCurrentTrendsPageVolumes() {
          if (this.isEnrichingTrendsPage) return;
          const targets = this.getPaginatedTrendsFeedItems()
            .filter((tr) => this.getTrendRowExactVolume(tr) == null)
            .map((tr) => this.decodeText(tr?.term || '').trim())
            .filter(Boolean);
          if (targets.length === 0) {
            this.toast('All visible trend volumes are already resolved.', 'info');
            return;
          }
          this.isEnrichingTrendsPage = true;
          let resolved = 0;
          try {
            const queue = targets.slice();
            const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
              while (queue.length > 0) {
                const term = queue.shift();
                if (!term) break;
                const res = await this.enrichSingleTrendVolume(term);
                if (res && res.exact_volume > 0) resolved++;
              }
            });
            await Promise.all(workers);
            this.toast('Resolved exact volume for ' + resolved + ' of ' + targets.length + ' terms', 'success');
          } finally {
            this.isEnrichingTrendsPage = false;
          }
        },
  `;
}
