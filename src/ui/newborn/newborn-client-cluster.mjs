/**
 * src/ui/newborn/newborn-client-cluster.mjs
 *
 * Tab 2 (4-Source Cluster Builder), Smart Compound / Raw Capsule formatting,
 * cluster pagination, bulk selection, and Basket/Campaign integration.
 */

import { getNewbornClientClusterFiltersJs } from './newborn-client-cluster-filters.mjs';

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
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Failed to open cluster: ' + err.message, 'error');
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
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Cluster build failed: ' + err.message, 'error');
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
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Page enrichment failed: ' + err.message, 'error');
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
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Enrichment failed: ' + err.message, 'error');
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
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Volume retry failed: ' + err.message, 'error');
          }
        },

        async retryFailedClusterVolumes() {
          if (!this.activeCluster?.id || this.isEnrichingCluster) return;
          this.isEnrichingCluster = true;
          try {
            await this._postClusterEnrich({ retry_errors: true, batch_limit: 40 });
            this.toast('Retried failed volume lookups', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Retry failed: ' + err.message, 'error');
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
${getNewbornClientClusterFiltersJs()}
  `;
}
