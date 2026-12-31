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

        _isClusterServerMode() {
          const c = this.activeCluster;
          if (!c || !c.id) return false;
          if (this.clusterServerMode) return true;
          const loaded = Array.isArray(c.keywords) ? c.keywords.length : 0;
          const total = Number(c.keyword_count ?? c.pagination?.total ?? loaded);
          return Boolean(c.pagination || total > loaded);
        },

        _setActiveCluster(cluster, { serverMode = null } = {}) {
          if (cluster && typeof cluster === 'object' && Array.isArray(cluster.keywords) && typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') {
            cluster = { ...cluster, keywords: window.PAE.freezeRows(cluster.keywords) };
          }
          this.activeCluster = cluster;
          const loaded = Array.isArray(cluster?.keywords) ? cluster.keywords.length : 0;
          const total = Number(cluster?.pagination?.total ?? cluster?.keyword_count ?? loaded);
          const nextServerMode = serverMode !== null
            ? Boolean(serverMode)
            : Boolean(cluster?.pagination || Number(cluster?.keyword_count || 0) > loaded);
          this.clusterServerMode = nextServerMode;
          this.clusterFilteredTotal = Number.isFinite(total) ? Math.max(0, total) : loaded;
          const size = Math.max(1, Number(this.clusterPageSize) || 10);
          this.clusterTotalPagesServer = Math.max(1, Math.ceil(this.clusterFilteredTotal / size));
          const sc = cluster?.source_counts || cluster?.counts?.source_counts || cluster?.metadata?.source_counts || null;
          if (sc && typeof sc === 'object') this.clusterSourceCounts = sc;
          else if (!cluster) this.clusterSourceCounts = null;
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
          const merged = prevRows.map((row) => {
            const key = String(row?.keyword || '').toLowerCase();
            return (key && incomingByKey.has(key)) ? incomingByKey.get(key) : row;
          });
          const total = Number(incomingCluster.keyword_count ?? prev.keyword_count ?? merged.length);
          this._setActiveCluster({
            ...prev,
            ...incomingCluster,
            keywords: merged,
            keyword_count: total,
            source_counts: incomingCluster.source_counts || incomingCluster.counts?.source_counts || prev.source_counts || this.clusterSourceCounts,
            pagination: prev.pagination || incomingCluster.pagination || undefined
          }, { serverMode: this.clusterServerMode });
        },

        async _postClusterEnrich(payload, { refreshPage = false } = {}) {
          if (this._clusterEnrichAbort && typeof this._clusterEnrichAbort.abort === 'function') {
            try { this._clusterEnrichAbort.abort(); } catch (_) {}
          }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._clusterEnrichAbort = controller;
          try {
            const idemKey = window.PAE?.generateIdempotencyKey ? window.PAE.generateIdempotencyKey('cenrich') : ('cenrich_' + Date.now());
            const reqOpts = {
              method: 'POST', timeout: 45000, headers: { 'Idempotency-Key': idemKey },
              body: JSON.stringify({ cluster_id: this.activeCluster.id, ...payload }),
              ...(controller ? { signal: controller.signal } : {})
            };
            const { data } = await this.apiJson('/api/newborn/cluster/enrich', reqOpts);
            if (this.enrichStopRequested) return null;
            if (data?.cluster) {
              this._mergeClusterEnrichResponse(data.cluster);
              this.clusterEnrichQueuedMessage = '';
              const returnedSet = new Set((Array.isArray(data.cluster.keywords) ? data.cluster.keywords : []).map((r) => String(r?.keyword || '').trim().toLowerCase()).filter(Boolean));
              const targets = Array.isArray(payload?.retry_keywords) ? payload.retry_keywords : [];
              const missingTarget = targets.some((t) => !returnedSet.has(String(t || '').trim().toLowerCase()));
              if (this._isClusterServerMode() && (refreshPage || missingTarget)) {
                await this.fetchClusterKeywordsPage(this.clusterPage);
              }
            } else if (data?.queued) {
              const ignored = Array.isArray(data.ignored_fleet_filters) && data.ignored_fleet_filters.length > 0 ? ' (full cluster_sync; bypassed: ' + data.ignored_fleet_filters.join(', ') + ')' : '';
              this.clusterEnrichQueuedMessage = 'Queued on GitHub Fleet (cluster_sync) at ' + this.formatUtcDateTime(new Date().toISOString()) + ' — ' + Number(data.targeted_count || 0) + ' keyword(s)' + ignored + '.';
            }
            return data;
          } finally {
            if (this._clusterEnrichAbort === controller) this._clusterEnrichAbort = null;
          }
        },

        _buildClusterKeywordsQueryParams({ page = null, limit = null, fields = '' } = {}) {
          const f = this.clusterFilters || {};
          const params = new URLSearchParams({
            page: String(page != null ? page : Math.max(1, Number(this.clusterPage) || 1)),
            limit: String(limit != null ? limit : Math.max(1, Number(this.clusterPageSize) || 10)),
            sort: String(f.sort || 'score'),
            sort_dir: f.sortDir === 'asc' ? 'asc' : 'desc'
          });
          const qVal = String(f.q || '').trim();
          if (qVal) {
            params.set('search', qVal);
            params.set('q', qVal);
          }
          const incCsv = (this.clusterIncludeTerms || []).map((t) => String(t || '').trim()).filter(Boolean).join(',');
          if (incCsv) params.set('include_terms', incCsv);
          const excCsv = (this.clusterExcludeTerms || []).map((t) => String(t || '').trim()).filter(Boolean).join(',');
          if (excCsv) params.set('exclude_terms', excCsv);
          if (f.source && f.source !== 'all') params.set('source', String(f.source));
          if (f.taxonomyOnly) params.set('taxonomy_only', 'true');
          if (Number(f.minVolume || 0) > 0) params.set('min_volume', String(Math.floor(Number(f.minVolume))));
          if (fields) params.set('fields', String(fields));
          return params;
        },

        async fetchClusterKeywordsPage(targetPage = null) {
          if (!this.activeCluster?.id) return;
          const nextPage = Math.max(1, Math.floor(Number(targetPage != null ? targetPage : this.clusterPage) || 1));
          this.clusterPage = nextPage;
          this.clusterKeywordsLoading = true;
          const signal = this._nextAbortSignal('clusterKeywords');
          try {
            const params = this._buildClusterKeywordsQueryParams({ page: nextPage, limit: this.clusterPageSize || 10 });
            const { data } = await this.apiJson('/api/newborn/clusters/' + encodeURIComponent(this.activeCluster.id) + '/keywords?' + params.toString(), { signal });
            const incoming = Array.isArray(data?.keywords) ? data.keywords : [];
            const pag = data?.pagination || {};
            const filteredTotal = Number(pag.total ?? data?.total ?? incoming.length);
            const size = Math.max(1, Number(this.clusterPageSize) || 10);
            const serverTotalPages = Number(pag.total_pages ?? data?.total_pages ?? 0);
            const totalPages = Math.max(1, Number.isFinite(serverTotalPages) && serverTotalPages > 0 ? serverTotalPages : Math.ceil(filteredTotal / size));
            const resolvedPage = Math.min(nextPage, totalPages);
            this.clusterPage = resolvedPage;
            const sc = data?.counts?.source_counts || data?.source_counts || this.clusterSourceCounts;
            this._setActiveCluster({
              ...this.activeCluster,
              keywords: incoming,
              keyword_count: Number(data?.counts?.total ?? this.activeCluster.keyword_count ?? filteredTotal),
              enriched_count: Number(data?.counts?.enriched ?? this.activeCluster.enriched_count ?? 0),
              failed_volume_count: Number(data?.counts?.failed ?? this.activeCluster.failed_volume_count ?? 0),
              remaining_unenriched_count: Number(data?.counts?.remaining ?? this.activeCluster.remaining_unenriched_count ?? 0),
              ...(data?.counts?.last_enriched_at ? { last_enriched_at: data.counts.last_enriched_at } : {}),
              ...(sc ? { source_counts: sc } : {}),
              pagination: { page: resolvedPage, limit: size, total: filteredTotal, total_pages: totalPages, has_more: resolvedPage < totalPages }
            }, { serverMode: true });
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Failed to load cluster page: ' + err.message, 'error');
          } finally {
            if (!signal || !signal.aborted) this.clusterKeywordsLoading = false;
          }
        },

        async openSavedCluster(clusterId) {
          if (!clusterId) return;
          try {
            const lim = Math.max(10, Number(this.clusterPageSize) || 10);
            const { data } = await this.apiJson('/api/newborn/clusters/' + encodeURIComponent(clusterId) + '?page=1&limit=' + lim);
            if (data?.cluster) {
              this.clusterEnrichQueuedMessage = '';
              Object.assign(this.clusterFilters, { q: '', source: 'all', taxonomyOnly: false, minVolume: 0, sort: 'score', sortDir: 'desc' });
              this.clusterIncludeTerms = [];
              this.clusterExcludeTerms = [];
              this.clusterSourceCounts = null;
              this._setActiveCluster(data.cluster);
              this.selectedClusterKeywords = [];
              if (typeof this._syncSelectedClusterSet === 'function') this._syncSelectedClusterSet();
              this.clusterPage = 1;
              this.clusterForm.seed_keyword = data.cluster.seed_keyword || this.clusterForm.seed_keyword;
            }
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Failed to open cluster: ' + err.message, 'error');
          }
        },

        async buildClusterNow() {
          if (this.isBuildingCluster) return;
          const seed = String(this.clusterForm.seed_keyword || '').trim();
          if (seed.length < 2) { this.toast('Enter a seed keyword (min 2 chars).', 'warning'); return; }
          this.isBuildingCluster = true;
          try {
            const idemKey = window.PAE?.generateIdempotencyKey ? window.PAE.generateIdempotencyKey('cbuild') : ('cbuild_' + Date.now());
            const { data } = await this.apiJson('/api/newborn/cluster/build', {
              method: 'POST', timeout: 45000, headers: { 'Idempotency-Key': idemKey },
              body: JSON.stringify({
                seed_keyword: seed, country: this.selectedCountry || 'US', l1_interest: this.clusterForm.l1_interest || 'all',
                include_terms: this.clusterForm.include_terms || '', exclude_terms: this.clusterForm.exclude_terms || '',
                capsule_mode: this.capsuleMode || 'smart_compound', folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined
              })
            });
            if (data?.cluster) {
              this.clusterEnrichQueuedMessage = '';
              Object.assign(this.clusterFilters, { q: '', source: 'all', taxonomyOnly: false, minVolume: 0, sort: 'score', sortDir: 'desc' });
              this.clusterIncludeTerms = [];
              this.clusterExcludeTerms = [];
              this.clusterSourceCounts = null;
              this._setActiveCluster(data.cluster);
              this.selectedClusterKeywords = [];
              if (typeof this._syncSelectedClusterSet === 'function') this._syncSelectedClusterSet();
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
            .filter((k) => !k.volume_enriched && !k.volume_error && !(k.volume != null && Number(k.volume) > 0))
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
          const isDirect = execMode === 'direct';
          const batch = isDirect ? pending.slice(0, 10) : pending;
          const mode = isDirect ? 'direct' : 'fleet';
          this.isEnrichingClusterPage = true;
          try {
            const data = await this._postClusterEnrich({
              retry_keywords: batch, execution_mode: mode, ...(isDirect ? { batch_limit: batch.length } : {})
            }, { refreshPage: isDirect });
            const broadened = Array.isArray(data?.ignored_fleet_filters) && data.ignored_fleet_filters.length > 0;
            this.toast(data?.queued ? (broadened ? 'Queued full cluster_sync on Fleet (' + Number(data.targeted_count || batch.length) + ' keyword(s))' : ('Queued ' + batch.length + ' keyword(s) on Fleet (Background)')) : ('Enriched volume for ' + batch.length + ' page keyword(s)'), 'success');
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
          const mode = (execMode === 'direct' && pendingCount <= 10) ? 'direct' : 'fleet';
          this.isEnrichingCluster = true;
          this.enrichStopRequested = false;
          this.enrichProgressDone = Number(this.activeCluster.enriched_count || 0);
          this.enrichProgressTotal = Number(this.activeCluster.keyword_count || (this.activeCluster.keywords || []).length);
          try {
            const data = await this._postClusterEnrich({ execution_mode: mode, ...(mode === 'direct' ? { batch_limit: Math.min(pendingCount, 10) } : {}) }, { refreshPage: mode === 'direct' });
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
            const data = await this._postClusterEnrich({ retry_keywords: [keyword], execution_mode: 'direct', batch_limit: 1 });
            if (data?.queued) this.toast('Direct unavailable; queued full cluster_sync on Fleet.', 'info');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Volume retry failed: ' + err.message, 'error');
          }
        },

        async retryFailedClusterVolumes(execMode = 'fleet') {
          if (!this.activeCluster?.id || this.isEnrichingCluster) return;
          const failedCount = this.getClusterFailedVolumeCount();
          const mode = (execMode === 'direct' && failedCount > 0 && failedCount <= 10) ? 'direct' : 'fleet';
          this.isEnrichingCluster = true;
          try {
            const data = await this._postClusterEnrich({ retry_errors: true, execution_mode: mode, ...(mode === 'direct' ? { batch_limit: Math.min(failedCount, 10) } : {}) }, { refreshPage: mode === 'direct' });
            this.toast(data?.queued ? (data.fleet_scope === 'full_cluster' ? 'Retry queued as full cluster_sync on Fleet (Background)' : 'Failed volume retry queued on Fleet (Background)') : 'Retried failed volume lookups', 'success');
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
          const sc = this.clusterSourceCounts || this.activeCluster?.source_counts || this.activeCluster?.counts?.source_counts || this.activeCluster?.metadata?.source_counts || null;
          if (sc && sc[group] != null && Number.isFinite(Number(sc[group]))) {
            return Math.max(0, Number(sc[group]));
          }
          const list = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
          if (group === 'verified_taxonomy') {
            return list.filter((k) => Boolean(k?.has_taxonomy)).length;
          }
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
