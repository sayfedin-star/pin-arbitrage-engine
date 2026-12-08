/**
 * src/ui/newborn/newborn-client-cluster-selection.mjs
 *
 * Extracted Cluster Pagination & Bulk Selection Methods (`< 125 LOC`)
 * for `src/ui/newborn/newborn-client-cluster.mjs`.
 */

export function getNewbornClientClusterSelectionJs() {
  return `
        resetClusterPage() {
          this.clusterPage = 1;
        },

        getClusterTotalPages() {
          const total = this.getFilteredClusterKeywords().length;
          const size = Math.max(1, Number(this.clusterPageSize) || 10);
          return Math.max(1, Math.ceil(total / size));
        },

        getSafeClusterPage() {
          const totalPages = this.getClusterTotalPages();
          const current = Math.max(1, Math.floor(Number(this.clusterPage) || 1));
          return Math.min(current, totalPages);
        },

        getPaginatedClusterKeywords() {
          const filtered = this.getFilteredClusterKeywords();
          const size = Math.max(1, Number(this.clusterPageSize) || 10);
          const page = Math.min(Math.max(1, Math.floor(Number(this.clusterPage) || 1)), Math.max(1, Math.ceil(filtered.length / size)));
          const start = (page - 1) * size;
          return filtered.slice(start, start + size);
        },

        getClusterPageRangeText() {
          const total = this.getFilteredClusterKeywords().length;
          if (total === 0) return 'Showing 0 of 0';
          const size = Math.max(1, Number(this.clusterPageSize) || 10);
          const page = this.getSafeClusterPage();
          const start = (page - 1) * size + 1;
          const end = Math.min(total, start + size - 1);
          return 'Showing ' + start + '–' + end + ' of ' + total;
        },

        setClusterPage(nextPage) {
          const totalPages = this.getClusterTotalPages();
          const p = Math.max(1, Math.min(totalPages, Math.floor(Number(nextPage) || 1)));
          this.clusterPage = p;
          this.refreshIcons();
        },

        prevClusterPage() {
          this.setClusterPage(this.getSafeClusterPage() - 1);
        },

        nextClusterPage() {
          this.setClusterPage(this.getSafeClusterPage() + 1);
        },

        setClusterPageSize(nextSize) {
          const n = Number(nextSize);
          this.clusterPageSize = (n === 10 || n === 25 || n === 50 || n === 100) ? n : 10;
          this.clusterPage = 1;
          this.refreshIcons();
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
          const next = Array.from(new Set([...this.selectedClusterKeywords, ...pageKeywords]));
          this.selectedClusterKeywords = next;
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
