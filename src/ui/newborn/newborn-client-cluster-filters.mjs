/**
 * src/ui/newborn/newborn-client-cluster-filters.mjs
 *
 * Cluster keyword filtering, sorting, numbered pagination, and bulk selection
 * helpers for Discovery Studio Tab 2 (`4-Source Cluster Builder`).
 */

export function getNewbornClientClusterFiltersJs() {
  return `
        _syncSelectedClusterSet() {
          this._selectedClusterSet = new Set((this.selectedClusterKeywords || []).map((k) => String(k || '').trim().toLowerCase()).filter(Boolean));
        },

        isClusterKeywordSelected(term) {
          const norm = String(term || '').trim().toLowerCase();
          if (!norm) return false;
          if (!this._selectedClusterSet || this._selectedClusterSet.size !== (this.selectedClusterKeywords || []).length) {
            this._syncSelectedClusterSet();
          }
          return this._selectedClusterSet.has(norm);
        },

        hasActiveClusterFilters() {
          return Boolean(String(this.clusterFilters.q || '').trim()) ||
            this.clusterFilters.source !== 'all' ||
            Boolean(this.clusterFilters.taxonomyOnly) ||
            Number(this.clusterFilters.minVolume || 0) > 0 ||
            this.clusterIncludeTerms.length > 0 ||
            this.clusterExcludeTerms.length > 0;
        },

        toggleClusterFilterPopover(kind) {
          this.clusterFilterPopover = this.clusterFilterPopover === kind ? '' : kind;
        },

        onClusterFilterChange() {
          this.clusterPage = 1;
          if (typeof this._isClusterServerMode === 'function' && this._isClusterServerMode()) {
            this.fetchClusterKeywordsPage(1);
          }
        },

        onClusterSearchInput() {
          this.clusterPage = 1;
          if (typeof this._isClusterServerMode !== 'function' || !this._isClusterServerMode()) return;
          if (this._clusterSearchTimer) clearTimeout(this._clusterSearchTimer);
          this._clusterSearchTimer = setTimeout(() => {
            this._clusterSearchTimer = null;
            this.fetchClusterKeywordsPage(1);
          }, 250);
        },

        _addClusterFilterTerms(listKey, draftKey) {
          const parsed = this.parseFilterTerms(this[draftKey]);
          this[draftKey] = '';
          this.clusterFilterPopover = '';
          if (parsed.length === 0) return;
          this[listKey] = Array.from(new Set([...this[listKey], ...parsed]));
          this.onClusterFilterChange();
        },

        addClusterIncludeTerms() { this._addClusterFilterTerms('clusterIncludeTerms', 'clusterIncludeDraft'); },
        addClusterExcludeTerms() { this._addClusterFilterTerms('clusterExcludeTerms', 'clusterExcludeDraft'); },

        removeClusterIncludeTerm(term) {
          const target = String(term || '').trim().toLowerCase();
          this.clusterIncludeTerms = this.clusterIncludeTerms.filter((t) => t !== target);
          this.onClusterFilterChange();
        },

        removeClusterExcludeTerm(term) {
          const target = String(term || '').trim().toLowerCase();
          this.clusterExcludeTerms = this.clusterExcludeTerms.filter((t) => t !== target);
          this.onClusterFilterChange();
        },

        resetClusterFilters() {
          Object.assign(this.clusterFilters, { q: '', source: 'all', taxonomyOnly: false, minVolume: 0, sort: 'score', sortDir: 'desc' });
          this.clusterIncludeTerms = [];
          this.clusterExcludeTerms = [];
          this.clusterIncludeDraft = '';
          this.clusterExcludeDraft = '';
          this.clusterFilterPopover = '';
          this.onClusterFilterChange();
        },

        toggleClusterSort(col) {
          if (!col) return;
          if (this.clusterFilters.sort === col) {
            this.clusterFilters.sortDir = this.clusterFilters.sortDir === 'asc' ? 'desc' : 'asc';
          } else {
            this.clusterFilters.sort = col;
            this.clusterFilters.sortDir = col === 'keyword' ? 'asc' : 'desc';
          }
          this.onClusterFilterChange();
        },

        setClusterSortBy(col) {
          const next = String(col || 'score');
          this.clusterFilters.sort = next;
          this.clusterFilters.sortDir = next === 'keyword' ? 'asc' : 'desc';
          this.onClusterFilterChange();
        },

        getFilteredClusterKeywords() {
          const list = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
          if (typeof this._isClusterServerMode === 'function' && this._isClusterServerMode()) return list;
          const q = String(this.clusterFilters.q || '').trim().toLowerCase();
          const minVol = Number(this.clusterFilters.minVolume || 0);
          const inc = (this.clusterIncludeTerms || []).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean);
          const exc = (this.clusterExcludeTerms || []).map((t) => String(t || '').trim().toLowerCase()).filter(Boolean);
          const filtered = list.filter((kw) => {
            const kwLower = String(kw.keyword || '').toLowerCase();
            if (q && !kwLower.includes(q)) return false;
            if (inc.length > 0 && !inc.some((tok) => kwLower.includes(tok))) return false;
            if (exc.length > 0 && exc.some((tok) => kwLower.includes(tok))) return false;
            if (this.clusterFilters.taxonomyOnly && !kw.has_taxonomy) return false;
            if (minVol > 0 && Number(kw.volume || 0) < minVol) return false;
            if (this.clusterFilters.source !== 'all' && !this._matchesClusterSource(kw, this.clusterFilters.source)) return false;
            return true;
          });
          const sort = this.clusterFilters.sort || 'score';
          const sortDir = this.clusterFilters.sortDir === 'asc' ? 'asc' : 'desc';
          const mult = sortDir === 'asc' ? 1 : -1;
          const numOrNull = (v) => (typeof window !== 'undefined' && window.PAE && typeof window.PAE.parseOptionalFiniteNumber === 'function')
            ? window.PAE.parseOptionalFiniteNumber(v)
            : (v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
          const cmpNull = (av, bv, d = sortDir) => (typeof window !== 'undefined' && window.PAE && typeof window.PAE.compareNullable === 'function')
            ? window.PAE.compareNullable(av, bv, d)
            : (av === null && bv === null ? 0 : (av === null ? 1 : (bv === null ? -1 : (d === 'asc' ? av - bv : bv - av))));
          const cmpDate = (av, bv, d = sortDir) => (typeof window !== 'undefined' && window.PAE && typeof window.PAE.compareNullableDate === 'function')
            ? window.PAE.compareNullableDate(av, bv, d)
            : (() => { const ta = av ? Date.parse(String(av)) : NaN; const tb = bv ? Date.parse(String(bv)) : NaN; return cmpNull(Number.isFinite(ta) ? ta : null, Number.isFinite(tb) ? tb : null, d); })();
          const posVol = (v) => { const n = numOrNull(v); return n !== null && n > 0 ? n : null; };
          return filtered.slice().sort((a, b) => {
            if (sort === 'keyword') return String(a.keyword || '').toLowerCase().localeCompare(String(b.keyword || '').toLowerCase()) * mult;
            if (sort === 'taxonomy') {
              const diff = (a.has_taxonomy ? 1 : 0) - (b.has_taxonomy ? 1 : 0);
              return diff !== 0 ? diff * mult : cmpNull(posVol(a.volume), posVol(b.volume), 'desc');
            }
            if (sort === 'last_enriched') return cmpDate(a.last_enriched_at, b.last_enriched_at, sortDir);
            if (sort === 'score') {
              const volDiff = cmpNull(posVol(a.volume), posVol(b.volume), sortDir);
              if (volDiff !== 0) return volDiff;
              const scoreDiff = cmpNull(numOrNull(a.sort_score ?? a.cluster_score ?? a.score), numOrNull(b.sort_score ?? b.cluster_score ?? b.score), sortDir);
              if (scoreDiff !== 0) return scoreDiff;
              return String(a.keyword || '').toLowerCase().localeCompare(String(b.keyword || '').toLowerCase());
            }
            const fieldMap = { volume: 'volume', weekly: 'weekly_change', monthly: 'monthly_change', yearly: 'yearly_change', predicted_90d: 'predicted_90d_growth' };
            const va = fieldMap[sort] ? (sort === 'volume' ? posVol(a[fieldMap[sort]]) : numOrNull(a[fieldMap[sort]])) : numOrNull(a.sort_score ?? a.cluster_score ?? a.score);
            const vb = fieldMap[sort] ? (sort === 'volume' ? posVol(b[fieldMap[sort]]) : numOrNull(b[fieldMap[sort]])) : numOrNull(b.sort_score ?? b.cluster_score ?? b.score);
            return cmpNull(va, vb, sortDir);
          });
        },

        resetClusterPage() { this.onClusterFilterChange(); },

        getClusterFilteredTotalCount() {
          if (typeof this._isClusterServerMode === 'function' && this._isClusterServerMode()) {
            return Math.max(0, Number(this.clusterFilteredTotal || 0));
          }
          return this.getFilteredClusterKeywords().length;
        },

        _clusterPageMeta() {
          const size = Math.max(1, Number(this.clusterPageSize) || 10);
          if (typeof this._isClusterServerMode === 'function' && this._isClusterServerMode()) {
            const total = Math.max(0, Number(this.clusterFilteredTotal || 0));
            const totalPages = Math.max(1, Math.ceil(total / size));
            const page = Math.min(Math.max(1, Math.floor(Number(this.clusterPage) || 1)), totalPages);
            const rows = (Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : []).slice(0, size);
            const start = total === 0 ? 0 : (page - 1) * size + 1;
            const end = total === 0 ? 0 : Math.min(total, start + rows.length - 1);
            return {
              total,
              totalPages,
              page,
              items: rows,
              rangeText: total === 0 ? 'Showing 0 of 0' : ('Showing ' + start + '–' + end + ' of ' + total)
            };
          }
          const items = this.getFilteredClusterKeywords();
          if (typeof this.paePaginateList === 'function') return this.paePaginateList(items, this.clusterPage, size);
          const total = items.length;
          const totalPages = Math.max(1, Math.ceil(total / size));
          const page = Math.min(Math.max(1, Math.floor(Number(this.clusterPage) || 1)), totalPages);
          const start = total === 0 ? 0 : (page - 1) * size + 1;
          const end = Math.min(total, page * size);
          return {
            total,
            totalPages,
            page,
            items: items.slice((page - 1) * size, page * size),
            rangeText: total === 0 ? 'Showing 0 of 0' : ('Showing ' + start + '–' + end + ' of ' + total)
          };
        },

        getClusterTotalPages() { return this._clusterPageMeta().totalPages; },
        getSafeClusterPage() { return this._clusterPageMeta().page; },
        getPaginatedClusterKeywords() { return this._clusterPageMeta().items; },
        getClusterPageRangeText() { return this._clusterPageMeta().rangeText; },

        setClusterPage(nextPage) {
          const safe = Math.max(1, Math.min(this.getClusterTotalPages(), Math.floor(Number(nextPage) || 1)));
          this.clusterPage = safe;
          if (typeof this._isClusterServerMode === 'function' && this._isClusterServerMode()) {
            this.fetchClusterKeywordsPage(safe);
          }
        },
        prevClusterPage() { this.setClusterPage(this.getSafeClusterPage() - 1); },
        nextClusterPage() { this.setClusterPage(this.getSafeClusterPage() + 1); },

        setClusterPageSize(nextSize) {
          const n = Number(nextSize);
          this.clusterPageSize = (n === 10 || n === 25 || n === 50) ? n : 10;
          this.clusterPage = 1;
          if (typeof this._isClusterServerMode === 'function' && this._isClusterServerMode()) {
            this.fetchClusterKeywordsPage(1);
          }
        },

        areAllCurrentPageClusterKeywordsSelected() {
          const pageItems = this.getPaginatedClusterKeywords();
          return pageItems.length > 0 && pageItems.every((k) => this.isClusterKeywordSelected(k.keyword));
        },

        toggleSelectCurrentClusterPage() {
          const pageKeywords = this.getPaginatedClusterKeywords().map((k) => k.keyword);
          if (pageKeywords.length === 0) return;
          if (this.areAllCurrentPageClusterKeywordsSelected()) {
            const pageSet = new Set(pageKeywords.map((k) => String(k).toLowerCase()));
            this.selectedClusterKeywords = this.selectedClusterKeywords.filter((k) => !pageSet.has(String(k).toLowerCase()));
            this._syncSelectedClusterSet();
            this.removeKeywordsFromBasket(pageKeywords);
            return;
          }
          this.selectedClusterKeywords = Array.from(new Set([...this.selectedClusterKeywords, ...pageKeywords]));
          this._syncSelectedClusterSet();
          this.addKeywordsToBasket(pageKeywords, { clusterId: this.activeCluster?.id || null });
        },

        toggleClusterKeyword(term) {
          if (!term) return;
          if (this.isClusterKeywordSelected(term)) {
            const norm = String(term).trim().toLowerCase();
            this.selectedClusterKeywords = this.selectedClusterKeywords.filter((k) => String(k).trim().toLowerCase() !== norm);
            this._syncSelectedClusterSet();
            this.removeFromBasket(term);
          } else {
            this.selectedClusterKeywords = [...this.selectedClusterKeywords, term];
            this._syncSelectedClusterSet();
            this.addKeywordsToBasket([term], { clusterId: this.activeCluster?.id || null });
          }
        },

        async selectTopClusterKeywords(n = 5) {
          const count = Math.max(1, Math.min(500, Number(n) || 5));
          const clusterId = this.activeCluster?.id || null;
          let picked = [];
          if (typeof this._isClusterServerMode === 'function' && this._isClusterServerMode() && (this.clusterPage > 1 || this.getPaginatedClusterKeywords().length < count)) {
            try {
              const params = this._buildClusterKeywordsQueryParams({ page: 1, limit: count, fields: 'keywords_only' });
              const { data } = await this.apiJson('/api/newborn/clusters/' + encodeURIComponent(clusterId) + '/keywords?' + params.toString());
              const raw = Array.isArray(data?.keywords) ? data.keywords : [];
              picked = raw.map((item) => (typeof item === 'string' ? item : item?.keyword)).filter(Boolean).slice(0, count);
            } catch (err) {
              if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Failed to select top keywords: ' + err.message, 'error');
              return;
            }
          } else {
            picked = this.getFilteredClusterKeywords().slice(0, count).map((k) => k.keyword);
          }
          this.selectedClusterKeywords = picked;
          this._syncSelectedClusterSet();
          this.addKeywordsToBasket(picked, { clusterId });
        },

        async selectAllMatchingClusterKeywords() {
          const clusterId = this.activeCluster?.id || null;
          if (typeof this._isClusterServerMode === 'function' && this._isClusterServerMode() && clusterId) {
            if (this.isSelectingAllMatching) return;
            this.isSelectingAllMatching = true;
            try {
              const params = this._buildClusterKeywordsQueryParams({ page: 1, limit: 500, fields: 'keywords_only' });
              const { data } = await this.apiJson('/api/newborn/clusters/' + encodeURIComponent(clusterId) + '/keywords?' + params.toString());
              const raw = Array.isArray(data?.keywords) ? data.keywords : [];
              const picked = raw.map((item) => (typeof item === 'string' ? item : item?.keyword)).filter(Boolean).slice(0, 500);
              this.selectedClusterKeywords = picked;
              this._syncSelectedClusterSet();
              this.addKeywordsToBasket(picked, { clusterId });
              const totalMatching = Number(data?.pagination?.total ?? data?.total ?? picked.length);
              if (totalMatching > 500) {
                this.toast('Selected first 500 of ' + totalMatching + ' matching keywords (batch cap).', 'info');
              } else {
                this.toast('Selected ' + picked.length + ' matching keyword(s) into Basket.', 'success');
              }
            } catch (err) {
              if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Select all matching failed: ' + err.message, 'error');
            } finally {
              this.isSelectingAllMatching = false;
            }
            return;
          }
          const picked = this.getFilteredClusterKeywords().slice(0, 500).map((k) => k.keyword);
          this.selectedClusterKeywords = picked;
          this._syncSelectedClusterSet();
          this.addKeywordsToBasket(picked, { clusterId });
        },

        clearClusterSelection() {
          const prev = [...this.selectedClusterKeywords];
          this.selectedClusterKeywords = [];
          this._syncSelectedClusterSet();
          this.removeKeywordsFromBasket(prev);
        },

        async huntSingleClusterKeyword(term) {
          const clean = this.decodeText(term || '').trim();
          if (!clean) return;
          this.huntInput = clean;
          await this.runFocusedHunt(clean);
        },
  `;
}
