/**
 * src/ui/newborn/newborn-client-cluster.mjs
 *
 * Tab 2 (4-Source Cluster Builder), Smart Compound / Raw Capsule formatting,
 * cluster pagination, bulk selection, and Basket/Campaign integration.
 */

export function getNewbornClientClusterJs() {
  return `
        async buildClusterFromOmnibar() {
          const seed = String(this.huntInput || '').trim();
          if (!seed) return;
          this.clusterForm.seed_keyword = seed;
          this.activeView = 'cluster';
          await this.buildClusterNow();
        },

        async loadRecentClusters() {
          try {
            const params = new URLSearchParams({ limit: '15' });
            if (this.scopedFolderId) params.set('folder_id', this.scopedFolderId);
            const { data } = await this.apiJson('/api/newborn/clusters?' + params.toString());
            this.recentClusters = Array.isArray(data?.clusters) ? data.clusters : [];
            if (!this.activeCluster && this.recentClusters.length > 0) {
              await this.openSavedCluster(this.recentClusters[0].id);
            }
          } catch (_) {}
        },

        _setActiveCluster(cluster) {
          if (cluster && typeof cluster === 'object' && Array.isArray(cluster.keywords) && typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') {
            cluster = { ...cluster, keywords: window.PAE.freezeRows(cluster.keywords) };
          }
          this.activeCluster = cluster;
        },

        async _postClusterEnrich(payload) {
          const { data } = await this.apiJson('/api/newborn/cluster/enrich', {
            method: 'POST',
            body: JSON.stringify({ cluster_id: this.activeCluster.id, ...payload })
          });
          if (data?.cluster) this._setActiveCluster(data.cluster);
          return data;
        },

        async openSavedCluster(clusterId) {
          if (!clusterId) return;
          try {
            const { data } = await this.apiJson('/api/newborn/clusters/' + encodeURIComponent(clusterId));
            if (data?.cluster) {
              this._setActiveCluster(data.cluster);
              this.selectedClusterKeywords = [];
              this.clusterPage = 1;
              this.clusterForm.seed_keyword = data.cluster.seed_keyword || this.clusterForm.seed_keyword;
            }
          } catch (err) {
            this.toast('Failed to open cluster: ' + err.message, 'error');
          }
        },

        async buildClusterNow() {
          const seed = String(this.clusterForm.seed_keyword || '').trim();
          if (seed.length < 2) {
            this.toast('Enter a seed keyword (min 2 chars).', 'warning');
            return;
          }
          this.isBuildingCluster = true;
          try {
            const { data } = await this.apiJson('/api/newborn/cluster/build', {
              method: 'POST',
              body: JSON.stringify({
                seed_keyword: seed,
                country: this.selectedCountry || 'US',
                l1_interest: this.clusterForm.l1_interest || 'all',
                include_terms: this.clusterForm.include_terms || '',
                exclude_terms: this.clusterForm.exclude_terms || '',
                folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined
              })
            });
            if (data?.cluster) {
              this._setActiveCluster(data.cluster);
              this.selectedClusterKeywords = [];
              this.clusterPage = 1;
              if (data.cluster.idea_page?.found) this.ideaPageInfo = data.cluster.idea_page;
              await this.loadRecentClusters();
              this.toast('Built cluster with ' + (data.cluster.keyword_count || 0) + ' keywords', 'success');
            }
          } catch (err) {
            this.toast('Cluster build failed: ' + err.message, 'error');
          } finally {
            this.isBuildingCluster = false;
          }
        },

        getClusterPendingVolumeCount() {
          const list = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
          return list.filter((k) => !k.volume_enriched && !k.volume_error).length;
        },

        getClusterFailedVolumeCount() {
          const list = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
          return list.filter((k) => k.volume_error && !k.volume_enriched).length;
        },

        getClusterCurrentPagePendingKeywords() {
          return this.getPaginatedClusterKeywords()
            .filter((k) => !k.volume_enriched && !(k.volume != null && Number(k.volume) > 0))
            .map((k) => k.keyword)
            .filter(Boolean);
        },

        async enrichCurrentClusterPageVolumes() {
          if (!this.activeCluster?.id || this.isEnrichingCluster || this.isEnrichingClusterPage) return;
          const pending = this.getClusterCurrentPagePendingKeywords();
          if (pending.length === 0) {
            this.toast('All keywords on this page already have volume data.', 'info');
            return;
          }
          this.isEnrichingClusterPage = true;
          try {
            await this._postClusterEnrich({ retry_keywords: pending, batch_limit: Math.max(10, pending.length) });
            this.toast('Enriched volume for ' + pending.length + ' page keyword(s)', 'success');
          } catch (err) {
            this.toast('Page enrichment failed: ' + err.message, 'error');
          } finally {
            this.isEnrichingClusterPage = false;
          }
        },

        stopEnrichingCluster() {
          this.enrichStopRequested = true;
        },

        async enrichClusterVolumesNow() {
          if (!this.activeCluster?.id || this.isEnrichingCluster) return;
          this.isEnrichingCluster = true;
          this.enrichStopRequested = false;
          this.enrichProgressDone = Number(this.activeCluster.enriched_count || 0);
          this.enrichProgressTotal = Number(this.activeCluster.keyword_count || (this.activeCluster.keywords || []).length);
          try {
            while (!this.enrichStopRequested) {
              const pendingBefore = this.getClusterPendingVolumeCount();
              if (pendingBefore <= 0) break;
              const data = await this._postClusterEnrich({ batch_limit: 40 });
              if (data?.cluster) {
                this.enrichProgressDone = Number(data.cluster.enriched_count || this.enrichProgressDone);
              }
              if (data?.cluster?.rate_limited || this.getClusterPendingVolumeCount() >= pendingBefore) break;
            }
            this.toast('Cluster volume enrichment updated', 'success');
          } catch (err) {
            this.toast('Enrichment failed: ' + err.message, 'error');
          } finally {
            this.isEnrichingCluster = false;
            this.enrichStopRequested = false;
          }
        },

        async retryClusterVolume(keyword) {
          if (!this.activeCluster?.id || !keyword) return;
          try {
            await this._postClusterEnrich({ retry_keywords: [keyword], batch_limit: 5 });
          } catch (err) {
            this.toast('Volume retry failed: ' + err.message, 'error');
          }
        },

        async retryFailedClusterVolumes() {
          if (!this.activeCluster?.id || this.isEnrichingCluster) return;
          this.isEnrichingCluster = true;
          try {
            await this._postClusterEnrich({ retry_errors: true, batch_limit: 40 });
            this.toast('Retried failed volume lookups', 'success');
          } catch (err) {
            this.toast('Retry failed: ' + err.message, 'error');
          } finally {
            this.isEnrichingCluster = false;
          }
        },

        isSearchBubbleKeyword(kw) {
          if (!kw || typeof kw !== 'object') return false;
          if (kw.is_search_bubble === true) return true;
          const srcs = Array.isArray(kw.sources) ? kw.sources : (kw.source ? [kw.source] : []);
          return srcs.some((s) => {
            const v = String(s || '').toLowerCase();
            return v === 'search_bubble' || v === 'search_bubbles' || v === 'serp_capsule' || v === 'pin_graph_capsule' || v.includes('bubble') || v.includes('capsule');
          });
        },

        _matchesClusterSource(kw, group) {
          if (group === 'search_bubbles') return this.isSearchBubbleKeyword(kw);
          const srcs = Array.isArray(kw?.sources) ? kw.sources : (kw?.source ? [kw.source] : []);
          if (group === 'trends') return srcs.some((s) => String(s).includes('trend'));
          if (group === 'typeahead') return srcs.some((s) => String(s).includes('typeahead'));
          if (group === 'idea_page') return srcs.some((s) => String(s).includes('idea') || String(s).includes('related'));
          return true;
        },

        countClusterBySource(group) {
          const list = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
          if (group === 'search_bubbles' && list.length === 0) {
            return Math.max(0, Number(this.activeCluster?.metadata?.search_bubbles_found || 0));
          }
          return list.filter((k) => this._matchesClusterSource(k, group)).length;
        },

        getClusterRowSourceBadges(kw) {
          const srcs = Array.isArray(kw?.sources) ? kw.sources : (kw?.source ? [kw.source] : []);
          const labels = [];
          if (srcs.some((s) => String(s).includes('trend'))) labels.push('Trends');
          if (srcs.some((s) => String(s).includes('typeahead'))) labels.push('Typeahead');
          if (srcs.some((s) => String(s).includes('idea') || String(s).includes('pivot'))) labels.push('Idea Page');
          if (srcs.some((s) => String(s).includes('related'))) labels.push('Related');
          if (this.isSearchBubbleKeyword(kw)) labels.push('Search Bubbles');
          if (srcs.includes('seed')) labels.push('Seed');
          return labels.length > 0 ? labels : ['Cluster'];
        },

        formatCapsuleTerm(raw) {
          const decoded = this.decodeText(raw || '').trim();
          if (!decoded || this.capsuleMode !== 'raw_capsule') return decoded;
          const seed = this.decodeText(this.activeCluster?.seed_keyword || '').trim().toLowerCase();
          if (!seed || decoded.toLowerCase() === seed) return decoded;
          if (decoded.toLowerCase().startsWith(seed) && decoded.length > seed.length && decoded.charAt(seed.length).trim() === '') {
            return decoded.slice(seed.length).trim() || decoded;
          }
          return decoded;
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
          this.clusterPageSize = (n === 10 || n === 25 || n === 50 || n === 100) ? n : 10;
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
