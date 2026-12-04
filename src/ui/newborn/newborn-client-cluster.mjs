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
                exclude_terms: this.clusterForm.exclude_terms || '',
                folder_id: this.scopedFolderId ? Number(this.scopedFolderId) : undefined
              })
            });
            if (data?.cluster) {
              this.activeCluster = data.cluster;
              this.selectedClusterKeywords = [];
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

        countClusterBySource(group) {
          const list = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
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

        getFilteredClusterKeywords() {
          const list = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
          const q = String(this.clusterFilters.q || '').trim().toLowerCase();
          const minVol = Number(this.clusterFilters.minVolume || 0);
          const filtered = list.filter((kw) => {
            if (q && !String(kw.keyword || '').toLowerCase().includes(q)) return false;
            if (this.clusterFilters.taxonomyOnly && !kw.has_taxonomy) return false;
            if (minVol > 0 && Number(kw.volume || 0) < minVol) return false;
            if (this.clusterFilters.source !== 'all') {
              const srcs = Array.isArray(kw.sources) ? kw.sources : (kw.source ? [kw.source] : []);
              if (this.clusterFilters.source === 'trends' && !srcs.some((s) => String(s).includes('trend'))) return false;
              if (this.clusterFilters.source === 'typeahead' && !srcs.some((s) => String(s).includes('typeahead'))) return false;
              if (this.clusterFilters.source === 'idea_page' && !srcs.some((s) => String(s).includes('idea') || String(s).includes('related'))) return false;
            }
            return true;
          });
          const sort = this.clusterFilters.sort || 'score';
          return filtered.slice().sort((a, b) => {
            if (sort === 'volume') return Number(b.volume || 0) - Number(a.volume || 0);
            if (sort === 'monthly') return Number(b.monthly_change ?? -9999) - Number(a.monthly_change ?? -9999);
            if (sort === 'weekly') return Number(b.weekly_change ?? -9999) - Number(a.weekly_change ?? -9999);
            return Number(b.cluster_score || b.score || 0) - Number(a.cluster_score || a.score || 0);
          });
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

        isInBasket(term) {
          const norm = String(term || '').trim().toLowerCase();
          return Boolean(norm) && this.clusterBasket.some((k) => String(k).trim().toLowerCase() === norm);
        },

        toggleBasketKeyword(term) {
          const clean = this.decodeText(term || '').trim();
          if (!clean) return;
          if (this.isInBasket(clean)) this.removeFromBasket(clean);
          else this.addKeywordsToBasket([clean]);
        },

        addKeywordsToBasket(terms) {
          const list = Array.isArray(terms) ? terms : [terms];
          const seen = new Set(this.clusterBasket.map((k) => String(k).trim().toLowerCase()));
          const next = [...this.clusterBasket];
          for (const raw of list) {
            const clean = this.decodeText(raw || '').trim();
            if (!clean) continue;
            const lower = clean.toLowerCase();
            if (!seen.has(lower)) {
              seen.add(lower);
              next.push(clean);
            }
          }
          this.clusterBasket = next;
          this.refreshIcons();
        },

        removeFromBasket(term) {
          const norm = String(term || '').trim().toLowerCase();
          this.clusterBasket = this.clusterBasket.filter((k) => String(k).trim().toLowerCase() !== norm);
          this.selectedClusterKeywords = this.selectedClusterKeywords.filter((k) => String(k).trim().toLowerCase() !== norm);
        },

        clearBasket() {
          this.clusterBasket = [];
          this.selectedClusterKeywords = [];
        },

        openBasketCampaignModal() {
          if (this.clusterBasket.length === 0) return;
          if (!this.basketCampaignForm.newName) {
            this.basketCampaignForm.newName = String(this.huntInput || this.clusterBasket[0] || 'New Campaign').slice(0, 60);
          }
          if (!this.basketCampaignForm.existingFolderId && this.foldersList.length > 0) {
            this.basketCampaignForm.existingFolderId = String(this.foldersList[0].id);
          }
          this.basketCampaignModalOpen = true;
          this.refreshIcons();
        },

        openSingleKeywordCampaignModal(rawTerm) {
          this.addKeywordsToBasket([rawTerm]);
          this.openBasketCampaignModal();
        },

        async submitBasketToCampaign() {
          const keywords = Array.from(new Set(this.clusterBasket.map((k) => String(k || '').trim()).filter(Boolean)));
          if (keywords.length === 0 || this.isSubmittingBasketCampaign) return;
          this.isSubmittingBasketCampaign = true;
          try {
            const topN = Number(this.workspaceSettings?.default_serp_top_n ?? 20);
            let folderId = this.basketCampaignForm.existingFolderId;
            if (this.basketCampaignForm.mode === 'new') {
              const name = String(this.basketCampaignForm.newName || '').trim();
              if (!name) throw new Error('Campaign name is required.');
              const { data } = await this.apiJson('/api/folders', {
                method: 'POST',
                body: JSON.stringify({ name })
              });
              folderId = data?.folder?.id || data?.id;
              await this.loadFoldersList();
            }
            if (!folderId) throw new Error('Select a target campaign.');
            await this.apiJson('/api/folders/' + encodeURIComponent(folderId) + '/items', {
              method: 'POST',
              body: JSON.stringify({ keywords })
            });
            if (this.basketCampaignForm.trackTopNDaily) {
              await this.apiJson('/api/folders/' + encodeURIComponent(folderId) + '/tracked-pins/sync-top-n', {
                method: 'POST',
                body: JSON.stringify({ top_n: topN })
              }).catch(() => {});
            }
            this.basketCampaignModalOpen = false;
            this.clearBasket();
            this.toast('Saved ' + keywords.length + ' keywords to Campaign', 'success');
          } catch (err) {
            this.toast('Campaign save failed: ' + err.message, 'error');
          } finally {
            this.isSubmittingBasketCampaign = false;
          }
        },

        async huntSingleClusterKeyword(term) {
          const clean = this.decodeText(term || '').trim();
          if (!clean) return;
          this.huntInput = clean;
          await this.runFocusedHunt(clean);
        },
  `;
}
