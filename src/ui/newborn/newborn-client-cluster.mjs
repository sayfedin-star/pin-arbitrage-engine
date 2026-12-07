/**
 * src/ui/newborn/newborn-client-cluster.mjs
 *
 * Tab 2 (4-Source Cluster Builder) + Smart Compound / Raw Capsule formatting + Basket & Campaign Save.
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
          this.refreshIcons();
        },

        async openSavedCluster(clusterId) {
          if (!clusterId) return;
          try {
            const { data } = await this.apiJson('/api/newborn/clusters/' + encodeURIComponent(clusterId));
            if (data?.cluster) {
              this.activeCluster = data.cluster;
              this.selectedClusterKeywords = [];
              this.clusterPage = 1;
              this.clusterForm.seed_keyword = data.cluster.seed_keyword || this.clusterForm.seed_keyword;
            }
          } catch (err) {
            this.toast('Failed to open cluster: ' + err.message, 'error');
          }
          this.refreshIcons();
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
              this.activeCluster = data.cluster;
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
            this.refreshIcons();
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
            const { data } = await this.apiJson('/api/newborn/cluster/enrich', {
              method: 'POST',
              body: JSON.stringify({
                cluster_id: this.activeCluster.id,
                retry_keywords: pending,
                batch_limit: Math.max(10, pending.length)
              })
            });
            if (data?.cluster) this.activeCluster = data.cluster;
            this.toast('Enriched volume for ' + pending.length + ' page keyword(s)', 'success');
          } catch (err) {
            this.toast('Page enrichment failed: ' + err.message, 'error');
          } finally {
            this.isEnrichingClusterPage = false;
            this.refreshIcons();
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
              const { data } = await this.apiJson('/api/newborn/cluster/enrich', {
                method: 'POST',
                body: JSON.stringify({ cluster_id: this.activeCluster.id, batch_limit: 40 })
              });
              if (data?.cluster) {
                this.activeCluster = data.cluster;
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
            this.refreshIcons();
          }
        },

        async retryClusterVolume(keyword) {
          if (!this.activeCluster?.id || !keyword) return;
          try {
            const { data } = await this.apiJson('/api/newborn/cluster/enrich', {
              method: 'POST',
              body: JSON.stringify({ cluster_id: this.activeCluster.id, retry_keywords: [keyword], batch_limit: 5 })
            });
            if (data?.cluster) this.activeCluster = data.cluster;
          } catch (err) {
            this.toast('Volume retry failed: ' + err.message, 'error');
          }
        },

        async retryFailedClusterVolumes() {
          if (!this.activeCluster?.id || this.isEnrichingCluster) return;
          this.isEnrichingCluster = true;
          try {
            const { data } = await this.apiJson('/api/newborn/cluster/enrich', {
              method: 'POST',
              body: JSON.stringify({ cluster_id: this.activeCluster.id, retry_errors: true, batch_limit: 40 })
            });
            if (data?.cluster) this.activeCluster = data.cluster;
            this.toast('Retried failed volume lookups', 'success');
          } catch (err) {
            this.toast('Retry failed: ' + err.message, 'error');
          } finally {
            this.isEnrichingCluster = false;
            this.refreshIcons();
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

        countClusterBySource(group) {
          const list = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
          if (group === 'search_bubbles') {
            if (list.length === 0) return Math.max(0, Number(this.activeCluster?.metadata?.search_bubbles_found || 0));
            return list.filter((k) => this.isSearchBubbleKeyword(k)).length;
          }
          return list.filter((k) => {
            const srcs = Array.isArray(k.sources) ? k.sources : (k.source ? [k.source] : []);
            if (group === 'trends') return srcs.some((s) => String(s).includes('trend'));
            if (group === 'typeahead') return srcs.some((s) => String(s).includes('typeahead'));
            if (group === 'idea_page') return srcs.some((s) => String(s).includes('idea') || String(s).includes('related'));
            return true;
          }).length;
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
          const lower = decoded.toLowerCase();
          if (lower.startsWith(seed) && decoded.length > seed.length && decoded.charAt(seed.length).trim() === '') {
            const stripped = decoded.slice(seed.length).trim();
            return stripped || decoded;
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
          this.refreshIcons();
        },

        addClusterIncludeTerms() {
          const parsed = this.parseFilterTerms(this.clusterIncludeDraft);
          this.clusterIncludeDraft = '';
          this.clusterFilterPopover = '';
          if (parsed.length === 0) return;
          this.clusterIncludeTerms = Array.from(new Set([...this.clusterIncludeTerms, ...parsed]));
          this.clusterPage = 1;
          this.refreshIcons();
        },

        removeClusterIncludeTerm(term) {
          const target = String(term || '').trim().toLowerCase();
          this.clusterIncludeTerms = this.clusterIncludeTerms.filter((t) => t !== target);
          this.clusterPage = 1;
        },

        addClusterExcludeTerms() {
          const parsed = this.parseFilterTerms(this.clusterExcludeDraft);
          this.clusterExcludeDraft = '';
          this.clusterFilterPopover = '';
          if (parsed.length === 0) return;
          this.clusterExcludeTerms = Array.from(new Set([...this.clusterExcludeTerms, ...parsed]));
          this.clusterPage = 1;
          this.refreshIcons();
        },

        removeClusterExcludeTerm(term) {
          const target = String(term || '').trim().toLowerCase();
          this.clusterExcludeTerms = this.clusterExcludeTerms.filter((t) => t !== target);
          this.clusterPage = 1;
        },

        resetClusterFilters() {
          this.clusterFilters.q = '';
          this.clusterFilters.source = 'all';
          this.clusterFilters.taxonomyOnly = false;
          this.clusterFilters.minVolume = 0;
          this.clusterFilters.sort = 'score';
          this.clusterFilters.sortDir = 'desc';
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
            if (this.clusterFilters.source !== 'all') {
              const srcs = Array.isArray(kw.sources) ? kw.sources : (kw.source ? [kw.source] : []);
              if (this.clusterFilters.source === 'trends' && !srcs.some((s) => String(s).includes('trend'))) return false;
              if (this.clusterFilters.source === 'typeahead' && !srcs.some((s) => String(s).includes('typeahead'))) return false;
              if (this.clusterFilters.source === 'idea_page' && !srcs.some((s) => String(s).includes('idea') || String(s).includes('related'))) return false;
              if (this.clusterFilters.source === 'search_bubbles' && !this.isSearchBubbleKeyword(kw)) return false;
            }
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
              const ta = a.has_taxonomy ? 1 : 0;
              const tb = b.has_taxonomy ? 1 : 0;
              if (ta !== tb) return (ta - tb) * mult;
              return (Number(b.volume || 0) - Number(a.volume || 0));
            }
            let va = null;
            let vb = null;
            if (sort === 'volume') { va = numOrNull(a.volume); vb = numOrNull(b.volume); }
            else if (sort === 'weekly') { va = numOrNull(a.weekly_change); vb = numOrNull(b.weekly_change); }
            else if (sort === 'monthly') { va = numOrNull(a.monthly_change); vb = numOrNull(b.monthly_change); }
            else if (sort === 'yearly') { va = numOrNull(a.yearly_change); vb = numOrNull(b.yearly_change); }
            else { va = Number(a.cluster_score || a.score || 0); vb = Number(b.cluster_score || b.score || 0); }
            if (va === null && vb === null) return 0;
            if (va === null) return 1;
            if (vb === null) return -1;
            return (va - vb) * mult;
          });
        },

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
