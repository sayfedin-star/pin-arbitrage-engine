/**
 * Campaign Hub Sort, Search & Server Pagination Controls (`src/ui/folders/folders-hub-controls.mjs`)
 *
 * Extracted from `folders-client-core.mjs` & `index.mjs` to keep every UI module strictly <= 418 NL.
 * Zero `x-html` / `innerHTML` / `outerHTML` / `insertAdjacentHTML`; uses only existing Tailwind utilities.
 */

import { renderIcon } from '../shared/pae-icon.mjs';

export function getFoldersHubControlMembers() {
  return `        folderHubSort: 'updated_at',
        folderHubSortDir: 'desc',
        folderHubPage: 1,
        folderHubLimit: 50,
        folderHubTotal: 0,
        folderHubTotalPages: 1,
        folderHubTotalKeywords: null,
        folderHubStatsRefreshing: false,
        _folderHubServerBacked: false,
        _folderHubSearchTimer: null,
        _folderHubRefreshTimer: null,

        _initHubQueryFromUrl() {
          if (this.activeFolderId || typeof window === 'undefined' || !window.location?.search) return;
          try {
            const sp = new URLSearchParams(window.location.search || '');
            const hubQ = (sp.get('search') || sp.get('q') || '').trim();
            if (hubQ) this.folderHubSearch = hubQ;
            const sort = String(sp.get('sort') || '').trim().toLowerCase();
            if (['updated_at', 'unique_pins_count', 'domain_count', 'taxonomy_terms_count', 'keyword_count', 'name'].includes(sort)) {
              this.folderHubSort = sort;
            }
            const dir = String(sp.get('sort_dir') || sp.get('dir') || '').trim().toLowerCase();
            if (dir === 'asc' || dir === 'desc') this.folderHubSortDir = dir;
            const lim = Number.parseInt(String(sp.get('limit') || ''), 10);
            if ([10, 25, 50].includes(lim)) this.folderHubLimit = lim;
            const pg = Number.parseInt(String(sp.get('page') || ''), 10);
            if (Number.isInteger(pg) && pg >= 1) this.folderHubPage = pg;
          } catch (_) {}
        },

        buildHubFoldersUrl(forceRefresh = false) {
          const params = {
            sort: this.folderHubSort || 'updated_at',
            sort_dir: this.folderHubSortDir || 'desc',
            limit: this.folderHubLimit || 50,
            page: Math.max(1, Number(this.folderHubPage) || 1)
          };
          const cleanQ = String(this.folderHubSearch || '').trim();
          if (cleanQ) params.q = cleanQ;
          if (forceRefresh === true) params.refresh = 'true';
          return this._buildUrl('/api/folders', params);
        },

        applyHubFoldersResponse(data) {
          const list = Array.isArray(data?.folders) ? data.folders : [];
          this.foldersList = list;
          this._foldersListPartial = false;
          this._folderHubServerBacked = true;
          const total = data?.total != null ? Number(data.total) : list.length;
          const lim = data?.limit != null ? Number(data.limit) : (Number(this.folderHubLimit) || 50);
          this.folderHubTotal = Number.isFinite(total) ? Math.max(0, total) : list.length;
          this.folderHubLimit = [10, 25, 50].includes(lim) ? lim : (Number(this.folderHubLimit) || 50);
          this.folderHubTotalPages = Math.max(1, Number(data?.total_pages || Math.ceil(this.folderHubTotal / this.folderHubLimit) || 1));
          if (data?.page != null && Number.isInteger(Number(data.page)) && Number(data.page) >= 1) {
            this.folderHubPage = Math.min(this.folderHubTotalPages, Number(data.page));
          }
          this.folderHubTotalKeywords = data?.total_keywords_count != null ? Number(data.total_keywords_count) : null;
          this.folderHubStatsRefreshing = Boolean(data?.stats_refreshing);
          if (this._folderHubRefreshTimer) {
            clearTimeout(this._folderHubRefreshTimer);
            this._folderHubRefreshTimer = null;
          }
          if (this.folderHubStatsRefreshing && !this.activeFolderId) {
            this._folderHubRefreshTimer = setTimeout(() => {
              this._folderHubRefreshTimer = null;
              if (!this.activeFolderId && !this.foldersLoading) this.loadFolders(false).catch(() => {});
            }, 3000);
          }
        },

        setFolderHubSort(nextSort) {
          const clean = String(nextSort || 'updated_at').trim().toLowerCase();
          this.folderHubSort = clean || 'updated_at';
          this.folderHubSortDir = this.folderHubSort === 'name' ? 'asc' : 'desc';
          this.folderHubPage = 1;
          this.loadFolders(false).catch(() => {});
        },

        toggleFolderHubSortDir() {
          this.folderHubSortDir = this.folderHubSortDir === 'asc' ? 'desc' : 'asc';
          this.folderHubPage = 1;
          this.loadFolders(false).catch(() => {});
        },

        setFolderHubLimit(nextLimit) {
          const lim = Number.parseInt(String(nextLimit || 50), 10);
          this.folderHubLimit = [10, 25, 50].includes(lim) ? lim : 50;
          this.folderHubPage = 1;
          this.loadFolders(false).catch(() => {});
        },

        goToFolderHubPage(nextPage) {
          const maxPg = Math.max(1, Number(this.folderHubTotalPages || 1));
          const target = Math.max(1, Math.min(maxPg, Number.parseInt(String(nextPage || 1), 10) || 1));
          if (target === this.folderHubPage) return;
          this.folderHubPage = target;
          this.loadFolders(false).catch(() => {});
        },

        onFolderHubSearchInput() {
          if (this._folderHubSearchTimer) clearTimeout(this._folderHubSearchTimer);
          this._folderHubSearchTimer = setTimeout(() => {
            this._folderHubSearchTimer = null;
            this.folderHubPage = 1;
            this.loadFolders(false).catch(() => {});
          }, 220);
        },

        clearFolderHubSearch() {
          if (this._folderHubSearchTimer) {
            clearTimeout(this._folderHubSearchTimer);
            this._folderHubSearchTimer = null;
          }
          this.folderHubSearch = '';
          this.folderHubPage = 1;
          this.loadFolders(false).catch(() => {});
        },

        getFolderHubRangeText() {
          const total = Number(this.folderHubTotal || this.foldersList.length || 0);
          if (total <= 0) return '0 campaigns';
          const start = ((Math.max(1, Number(this.folderHubPage) || 1) - 1) * (Number(this.folderHubLimit) || 50)) + 1;
          const end = Math.min(total, start + Math.max(0, (this.foldersList || []).length - 1));
          return 'Showing ' + start + '–' + end + ' of ' + this.formatNumber(total);
        }`;
}

export function getFoldersHubSortBarHtml() {
  return `          <div class="flex items-center gap-2 flex-wrap">
            <select x-model="folderHubSort" @change="setFolderHubSort($event.target.value)" aria-label="Sort campaigns" class="pae-input rounded-lg py-1.5 px-2.5 pae-num cursor-pointer">
              <option value="updated_at">Sort: Recently Updated</option>
              <option value="unique_pins_count">Sort: Unique Pins</option>
              <option value="domain_count">Sort: Domains</option>
              <option value="taxonomy_terms_count">Sort: Taxonomy Terms</option>
              <option value="keyword_count">Sort: Keywords</option>
              <option value="name">Sort: Name</option>
            </select>
            <button type="button" @click="toggleFolderHubSortDir()" :aria-label="folderHubSortDir === 'asc' ? 'Sort descending' : 'Sort ascending'" class="pae-btn px-2.5 py-1.5 rounded-lg pae-num text-xs" x-text="folderHubSortDir === 'asc' ? 'Asc ↑' : 'Desc ↓'"></button>
            <select x-model.number="folderHubLimit" @change="setFolderHubLimit($event.target.value)" aria-label="Campaigns per page" class="pae-input rounded-lg py-1.5 px-2 pae-num cursor-pointer">
              <option :value="10">10 / page</option>
              <option :value="25">25 / page</option>
              <option :value="50">50 / page</option>
            </select>
          </div>`;
}

export function getFoldersHubPaginationHtml() {
  return `      <!-- Hub Pagination Bar -->
      <div x-show="folderHubTotal > 0" x-cloak class="pae-card px-4 py-3 flex items-center justify-between flex-wrap gap-2.5 text-xs pae-num">
        <div class="flex items-center gap-2.5">
          <span class="pae-muted" x-text="getFolderHubRangeText()"></span>
          <span x-show="folderHubStatsRefreshing" class="pae-badge text-[10px] inline-flex items-center gap-1" x-cloak>
            ${renderIcon('loader-2', 'w-3 h-3 animate-spin')}
            <span>Syncing campaign stats…</span>
          </span>
        </div>
        <div class="flex items-center gap-1.5">
          <button type="button" :disabled="folderHubPage <= 1 || foldersLoading" @click="goToFolderHubPage(folderHubPage - 1)" class="pae-btn px-2.5 py-1 rounded-lg disabled:opacity-40">Prev</button>
          <span class="pae-muted px-1" x-text="folderHubPage + ' / ' + folderHubTotalPages"></span>
          <button type="button" :disabled="folderHubPage >= folderHubTotalPages || foldersLoading" @click="goToFolderHubPage(folderHubPage + 1)" class="pae-btn px-2.5 py-1 rounded-lg disabled:opacity-40">Next</button>
        </div>
      </div>`;
}
