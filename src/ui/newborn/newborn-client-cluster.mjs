/**
 * src/ui/newborn/newborn-client-cluster.mjs
 *
 * Tab 2 (4-Source Cluster Builder), Hybrid Fleet/Direct Enrichment (`cluster_sync`),
 * Relational `/clusters/:id/keywords` Server Pagination, Smart Compound / Raw Capsule formatting,
 * UTC Peak & Last Enriched formatters, bulk selection, and Basket/Campaign integration (`<= 320 NL`).
 */

import { getNewbornClientClusterFiltersJs } from './newborn-client-cluster-filters.mjs';

export function getNewbornClientClusterJs() {
  return `
        clusterEnrichQueuedMessage: '',
        isLoadingMoreClusterKeywords: false,
        clusterServerPage: 1,
        _clusterEnrichAbort: null,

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
          this.clusterServerPage = Number(cluster?.pagination?.page || 1);
          if (cluster?.idea_page?.found) this.ideaPageInfo = cluster.idea_page;
        },

        _mergeClusterEnrichResponse(incomingCluster) {
          if (!incomingCluster || typeof incomingCluster !== 'object') return;
          const prev = this.activeCluster;
          const prevRows = Array.isArray(prev?.keywords) ? prev.keywords : [];
          const nextRows = Array.isArray(incomingCluster.keywords) ? incomingCluster.keywords : [];
          if (!prev || String(prev.id) !== String(incomingCluster.id) || prevRows.length === 0) {
            this._setActiveCluster(incomingCluster);
            return;
          }
          const incomingByKey = new Map();
          for (const row of nextRows) {
            const key = String(row?.keyword || '').toLowerCase();
            if (key) incomingByKey.set(key, row);
          }
          const seen = new Set();
          const merged = prevRows.map((row) => {
            const key = String(row?.keyword || '').toLowerCase();
            if (key) seen.add(key);
            return (key && incomingByKey.has(key)) ? incomingByKey.get(key) : row;
          });
          for (const row of nextRows) {
            const key = String(row?.keyword || '').toLowerCase();
            if (key && !seen.has(key)) { seen.add(key); merged.push(row); }
          }
          const total = Number(incomingCluster.keyword_count ?? incomingCluster.pagination?.total ?? prev.keyword_count ?? merged.length);
          const preservedPage = Math.max(Number(this.clusterServerPage || 1), Number(incomingCluster.pagination?.page || 1));
          const limit = Number(incomingCluster.pagination?.limit || prev.pagination?.limit || 50);
          this._setActiveCluster({
            ...prev,
            ...incomingCluster,
            keywords: merged,
            keyword_count: total,
            pagination: {
              ...(prev.pagination || {}),
              ...(incomingCluster.pagination || {}),
              page: preservedPage,
              limit,
              total,
              total_pages: Math.max(preservedPage, Number(incomingCluster.pagination?.total_pages || Math.ceil(total / Math.max(1, limit)))),
              has_more: merged.length < total
            }
          });
        },

        async _postClusterEnrich(payload) {
          if (this._clusterEnrichAbort && typeof this._clusterEnrichAbort.abort === 'function') {
            try { this._clusterEnrichAbort.abort(); } catch (_) {}
          }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._clusterEnrichAbort = controller;
          try {
            const reqOpts = {
              method: 'POST',
              body: JSON.stringify({ cluster_id: this.activeCluster.id, ...payload }),
              ...(controller ? { signal: controller.signal } : {})
            };
            const { data } = await this.apiJson('/api/newborn/cluster/enrich', reqOpts);
            if (this.enrichStopRequested) return null;
            if (data?.cluster) {
              this._mergeClusterEnrichResponse(data.cluster);
              this.clusterEnrichQueuedMessage = '';
            } else if (data?.queued) {
              this.clusterEnrichQueuedMessage = 'Queued on GitHub Fleet (cluster_sync) at ' + this.formatUtcDateTime(new Date().toISOString()) + ' — ' + Number(data.targeted_count || 0) + ' keyword(s).';
            }
            return data;
          } finally {
            if (this._clusterEnrichAbort === controller) this._clusterEnrichAbort = null;
          }
        },

        async openSavedCluster(clusterId) {
          if (!clusterId) return;
          try {
            const { data } = await this.apiJson('/api/newborn/clusters/' + encodeURIComponent(clusterId) + '?page=1&limit=50');
            if (data?.cluster) {
              this.clusterEnrichQueuedMessage = '';
              this._setActiveCluster(data.cluster);
              this.selectedClusterKeywords = [];
              this.clusterPage = 1;
              this.clusterForm.seed_keyword = data.cluster.seed_keyword || this.clusterForm.seed_keyword;
            }
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Failed to open cluster: ' + err.message, 'error');
          }
        },

        hasMoreClusterServerPages() {
          if (!this.activeCluster?.id) return false;
          const loaded = Array.isArray(this.activeCluster.keywords) ? this.activeCluster.keywords.length : 0;
          const total = Number(this.activeCluster.keyword_count || loaded);
          return Boolean(this.activeCluster.pagination?.has_more && loaded < total);
        },

        async loadMoreClusterKeywords() {
          if (!this.activeCluster?.id || this.isLoadingMoreClusterKeywords || !this.hasMoreClusterServerPages()) return;
          this.isLoadingMoreClusterKeywords = true;
          try {
            const nextPage = Math.max(2, Number(this.clusterServerPage || 1) + 1);
            const f = this.clusterFilters || {};
            const params = new URLSearchParams({
              page: String(nextPage),
              limit: '50',
              sort: String(f.sort || 'score'),
              sort_dir: f.sortDir === 'asc' ? 'asc' : 'desc'
            });
            if (String(f.q || '').trim()) params.set('q', String(f.q).trim());
            if (f.source && f.source !== 'all') params.set('source', String(f.source));
            if (f.taxonomyOnly) params.set('taxonomy_only', 'true');
            if (Number(f.minVolume || 0) > 0) params.set('min_volume', String(Math.floor(Number(f.minVolume))));
            const { data } = await this.apiJson('/api/newborn/clusters/' + encodeURIComponent(this.activeCluster.id) + '/keywords?' + params.toString());
            const incoming = Array.isArray(data?.keywords) ? data.keywords : [];
            const existing = Array.isArray(this.activeCluster.keywords) ? this.activeCluster.keywords : [];
            const seen = new Set(existing.map((k) => String(k.keyword || '').toLowerCase()));
            const merged = [...existing];
            for (const row of incoming) {
              const key = String(row?.keyword || '').toLowerCase();
              if (key && !seen.has(key)) { seen.add(key); merged.push(row); }
            }
            this._setActiveCluster({
              ...this.activeCluster,
              keywords: merged,
              keyword_count: Number(data?.counts?.total || data?.total || this.activeCluster.keyword_count || merged.length),
              enriched_count: Number(data?.counts?.enriched ?? this.activeCluster.enriched_count ?? 0),
              failed_volume_count: Number(data?.counts?.failed ?? this.activeCluster.failed_volume_count ?? 0),
              remaining_unenriched_count: Number(data?.counts?.remaining ?? this.activeCluster.remaining_unenriched_count ?? 0),
              pagination: { page: Number(data?.page || nextPage), limit: Number(data?.limit || 50), total: Number(data?.total || merged.length), total_pages: Number(data?.total_pages || nextPage), has_more: Boolean(data?.has_more) }
            });
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Failed to load more cluster keywords: ' + err.message, 'error');
          } finally {
            this.isLoadingMoreClusterKeywords = false;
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
              this.clusterEnrichQueuedMessage = '';
              this._setActiveCluster(data.cluster);
              this.selectedClusterKeywords = [];
              this.clusterPage = 1;
              await this.loadRecentClusters();
              this.toast('Built cluster with ' + (data.cluster.keyword_count || 0) + ' keywords', 'success');
            }
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Cluster build failed: ' + err.message, 'error');
          } finally {
            this.isBuildingCluster = false;
          }
        },

        getClusterPendingVolumeCount() {
          if (this.activeCluster && this.activeCluster.remaining_unenriched_count != null && Number.isFinite(Number(this.activeCluster.remaining_unenriched_count))) {
            return Math.max(0, Number(this.activeCluster.remaining_unenriched_count));
          }
          const list = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
          return list.filter((k) => !k.volume_enriched && !k.volume_error).length;
        },

        getClusterFailedVolumeCount() {
          if (this.activeCluster && this.activeCluster.failed_volume_count != null && Number.isFinite(Number(this.activeCluster.failed_volume_count))) {
            return Math.max(0, Number(this.activeCluster.failed_volume_count));
          }
          const list = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
          return list.filter((k) => k.volume_error && !k.volume_enriched).length;
        },

        getClusterCurrentPagePendingKeywords() {
          return this.getPaginatedClusterKeywords()
            .filter((k) => !k.volume_enriched && !(k.volume != null && Number(k.volume) > 0))
            .map((k) => k.keyword)
            .filter(Boolean);
        },

        async enrichCurrentClusterPageVolumes(execMode = 'fleet') {
          if (!this.activeCluster?.id || this.isEnrichingCluster || this.isEnrichingClusterPage) return;
          const pending = this.getClusterCurrentPagePendingKeywords();
          if (pending.length === 0) {
            this.toast('All keywords on this page already have volume data.', 'info');
            return;
          }
          const mode = (execMode === 'direct' && pending.length <= 9) ? 'direct' : 'fleet';
          this.isEnrichingClusterPage = true;
          try {
            const data = await this._postClusterEnrich({ retry_keywords: pending, execution_mode: mode });
            this.toast(data?.queued ? ('Queued ' + pending.length + ' keyword(s) on Fleet (Background)') : ('Enriched volume for ' + pending.length + ' page keyword(s)'), 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Page enrichment failed: ' + err.message, 'error');
          } finally {
            this.isEnrichingClusterPage = false;
          }
        },

        stopEnrichingCluster() {
          this.enrichStopRequested = true;
          if (this._clusterEnrichAbort && typeof this._clusterEnrichAbort.abort === 'function') {
            try { this._clusterEnrichAbort.abort(); } catch (_) {}
            this._clusterEnrichAbort = null;
          }
        },

        async enrichClusterVolumesNow(execMode = 'fleet') {
          if (!this.activeCluster?.id || this.isEnrichingCluster) return;
          const pendingCount = this.getClusterPendingVolumeCount();
          if (pendingCount <= 0) return;
          const mode = (execMode === 'direct' && pendingCount <= 9) ? 'direct' : 'fleet';
          this.isEnrichingCluster = true;
          this.enrichStopRequested = false;
          this.enrichProgressDone = Number(this.activeCluster.enriched_count || 0);
          this.enrichProgressTotal = Number(this.activeCluster.keyword_count || (this.activeCluster.keywords || []).length);
          try {
            const data = await this._postClusterEnrich({ execution_mode: mode });
            if (data?.queued) {
              this.toast('Cluster enrichment queued on GitHub Fleet (Background)', 'success');
            } else if (data?.cluster) {
              this.enrichProgressDone = Number(data.cluster.enriched_count || this.enrichProgressDone);
              this.toast('Cluster volume enrichment updated via VPS Direct', 'success');
            }
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Enrichment failed: ' + err.message, 'error');
          } finally {
            this.isEnrichingCluster = false;
            this.enrichStopRequested = false;
          }
        },

        async retryClusterVolume(keyword) {
          if (!this.activeCluster?.id || !keyword) return;
          try {
            await this._postClusterEnrich({ retry_keywords: [keyword], execution_mode: 'direct' });
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Volume retry failed: ' + err.message, 'error');
          }
        },

        async retryFailedClusterVolumes(execMode = 'fleet') {
          if (!this.activeCluster?.id || this.isEnrichingCluster) return;
          const failedCount = this.getClusterFailedVolumeCount();
          const mode = (execMode === 'direct' && failedCount > 0 && failedCount <= 9) ? 'direct' : 'fleet';
          this.isEnrichingCluster = true;
          try {
            const data = await this._postClusterEnrich({ retry_errors: true, execution_mode: mode });
            this.toast(data?.queued ? 'Failed volume retry queued on Fleet (Background)' : 'Retried failed volume lookups', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Retry failed: ' + err.message, 'error');
          } finally {
            this.isEnrichingCluster = false;
          }
        },

        formatClusterPeakDateUtc(rawDate) {
          if (!rawDate) return '';
          return this.formatUtcDateOnly(rawDate) || String(rawDate).slice(0, 10);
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
${getNewbornClientClusterFiltersJs()}
  `;
}
