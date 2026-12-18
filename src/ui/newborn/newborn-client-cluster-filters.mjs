/**
 * src/ui/newborn/newborn-client-cluster-filters.mjs
 *
 * Cluster keyword filtering, sorting, numbered pagination, and bulk selection
 * helpers for Discovery Studio Tab 2 (`4-Source Cluster Builder`).
 */

export function getNewbornClientClusterFiltersJs() {
  return `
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

        _addClusterFilterTerms(listKey, draftKey) {
          const parsed = this.parseFilterTerms(this[draftKey]);
          this[draftKey] = '';
          this.clusterFilterPopover = '';
          if (parsed.length === 0) return;
          this[listKey] = Array.from(new Set([...this[listKey], ...parsed]));
          this.clusterPage = 1;
        },

        addClusterIncludeTerms() { this._addClusterFilterTerms('clusterIncludeTerms', 'clusterIncludeDraft'); },
        addClusterExcludeTerms() { this._addClusterFilterTerms('clusterExcludeTerms', 'clusterExcludeDraft'); },

        removeClusterIncludeTerm(term) {
          const target = String(term || '').trim().toLowerCase();
          this.clusterIncludeTerms = this.clusterIncludeTerms.filter((t) => t !== target);
          this.clusterPage = 1;
        },

        removeClusterExcludeTerm(term) {
          const target = String(term || '').trim().toLowerCase();
          this.clusterExcludeTerms = this.clusterExcludeTerms.filter((t) => t !== target);
          this.clusterPage = 1;
        },

        resetClusterFilters() {
          Object.assign(this.clusterFilters, { q: '', source: 'all', taxonomyOnly: false, minVolume: 0, sort: 'score', sortDir: 'desc' });
          this.clusterIncludeTerms = [];
          this.clusterExcludeTerms = [];
          this.clusterIncludeDraft = '';
          this.clusterExcludeDraft = '';
          this.clusterFilterPopover = '';
          this.clusterPage = 1;
        },

        toggleClusterSort(col) {
          if (!col) return;
          if (this.clusterFilters.sort === col) {
            this.clusterFilters.sortDir = this.clusterFilters.sortDir === 'asc' ? 'desc' : 'asc';
          } else {
            this.clusterFilters.sort = col;
            this.clusterFilters.sortDir = col === 'keyword' ? 'asc' : 'desc';
          }
          this.clusterPage = 1;
        },

        setClusterSortBy(col) {
          const next = String(col || 'score');
          this.clusterFilters.sort = next;
          this.clusterFilters.sortDir = next === 'keyword' ? 'asc' : 'desc';
          this.clusterPage = 1;
        },

        getFilteredClusterKeywords() {
          const list = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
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
          const mult = this.clusterFilters.sortDir === 'asc' ? 1 : -1;
          const numOrNull = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
          return filtered.slice().sort((a, b) => {
            if (sort === 'keyword') {
              return String(a.keyword || '').toLowerCase().localeCompare(String(b.keyword || '').toLowerCase()) * mult;
            }
            if (sort === 'taxonomy') {
              const diff = (a.has_taxonomy ? 1 : 0) - (b.has_taxonomy ? 1 : 0);
              return diff !== 0 ? diff * mult : (Number(b.volume || 0) - Number(a.volume || 0));
            }
            const fieldMap = { volume: 'volume', weekly: 'weekly_change', monthly: 'monthly_change', yearly: 'yearly_change' };
            const va = fieldMap[sort] ? numOrNull(a[fieldMap[sort]]) : Number(a.cluster_score || a.score || 0);
            const vb = fieldMap[sort] ? numOrNull(b[fieldMap[sort]]) : Number(b.cluster_score || b.score || 0);
            if (va === null && vb === null) return 0;
            if (va === null) return 1;
            if (vb === null) return -1;
            return (va - vb) * mult;
          });
        },

        resetClusterPage() { this.clusterPage = 1; },

        _clusterPageMeta() {
          const items = this.getFilteredClusterKeywords();
          const size = Math.max(1, Number(this.clusterPageSize) || 10);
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
        setClusterPage(nextPage) { this.clusterPage = Math.max(1, Math.min(this.getClusterTotalPages(), Math.floor(Number(nextPage) || 1))); },
        prevClusterPage() { this.setClusterPage(this.getSafeClusterPage() - 1); },
        nextClusterPage() { this.setClusterPage(this.getSafeClusterPage() + 1); },

        setClusterPageSize(nextSize) {
          const n = Number(nextSize);
          this.clusterPageSize = (n === 10 || n === 25 || n === 50) ? n : 10;
          this.clusterPage = 1;
        },

        areAllCurrentPageClusterKeywordsSelected() {
          const pageItems = this.getPaginatedClusterKeywords();
          return pageItems.length > 0 && pageItems.every((k) => this.selectedClusterKeywords.includes(k.keyword));
        },

        toggleSelectCurrentClusterPage() {
          const pageKeywords = this.getPaginatedClusterKeywords().map((k) => k.keyword);
          if (pageKeywords.length === 0) return;
          if (this.areAllCurrentPageClusterKeywordsSelected()) {
            const pageSet = new Set(pageKeywords.map((k) => String(k).toLowerCase()));
            this.selectedClusterKeywords = this.selectedClusterKeywords.filter((k) => !pageSet.has(String(k).toLowerCase()));
            this.clusterBasket = this.clusterBasket.filter((k) => !pageSet.has(String(k).toLowerCase()));
            return;
          }
          this.selectedClusterKeywords = Array.from(new Set([...this.selectedClusterKeywords, ...pageKeywords]));
          this.addKeywordsToBasket(pageKeywords);
        },

        toggleClusterKeyword(term) {
          if (!term) return;
          if (this.selectedClusterKeywords.includes(term)) {
            this.selectedClusterKeywords = this.selectedClusterKeywords.filter((k) => k !== term);
            this.removeFromBasket(term);
          } else {
            this.selectedClusterKeywords = [...this.selectedClusterKeywords, term];
            this.addKeywordsToBasket([term]);
          }
        },

        selectTopClusterKeywords(n = 5) {
          const picked = this.getFilteredClusterKeywords().slice(0, n).map((k) => k.keyword);
          this.selectedClusterKeywords = picked;
          this.addKeywordsToBasket(picked);
        },

        selectAllClusterKeywords() {
          const picked = this.getFilteredClusterKeywords().map((k) => k.keyword);
          this.selectedClusterKeywords = picked;
          this.addKeywordsToBasket(picked);
        },

        clearClusterSelection() {
          const prev = new Set(this.selectedClusterKeywords.map((k) => String(k).toLowerCase()));
          this.selectedClusterKeywords = [];
          this.clusterBasket = this.clusterBasket.filter((k) => !prev.has(String(k).toLowerCase()));
        },

        async huntSingleClusterKeyword(term) {
          const clean = this.decodeText(term || '').trim();
          if (!clean) return;
          this.huntInput = clean;
          await this.runFocusedHunt(clean);
        },
  `;
}
