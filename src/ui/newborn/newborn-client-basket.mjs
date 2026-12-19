/**
 * src/ui/newborn/newborn-client-basket.mjs
 *
 * Hunt Basket management, compact dock truncation, and Basket -> Campaign save modal
 * helpers for Discovery Studio (`newbornStudioApp`).
 */

export function getNewbornClientBasketJs() {
  return `
        getVisibleBasketKeywords() {
          const list = Array.isArray(this.clusterBasket) ? this.clusterBasket : [];
          return this.basketExpanded ? list : list.slice(0, 10);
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
        },

        removeFromBasket(term) {
          const norm = String(term || '').trim().toLowerCase();
          this.clusterBasket = this.clusterBasket.filter((k) => String(k).trim().toLowerCase() !== norm);
          this.selectedClusterKeywords = this.selectedClusterKeywords.filter((k) => String(k).trim().toLowerCase() !== norm);
          if (this.clusterBasket.length <= 10) this.basketExpanded = false;
          if (this.clusterBasket.length <= 3) this.basketTrayOpen = false;
        },

        clearBasket() {
          this.clusterBasket = [];
          this.selectedClusterKeywords = [];
          this.basketExpanded = false;
          this.basketTrayOpen = false;
        },

        _areKeywordsFromActiveCluster(terms) {
          const list = Array.isArray(terms) ? terms : [];
          if (list.length === 0) return false;
          const clusterRows = Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : [];
          if (clusterRows.length === 0) return false;
          const clusterSet = new Set(clusterRows.map((k) => String(k?.keyword || '').trim().toLowerCase()).filter(Boolean));
          if (clusterSet.size === 0) return false;
          return list.every((t) => clusterSet.has(String(t || '').trim().toLowerCase()));
        },

        syncBasketCampaignDefaults() {
          const ws = this.workspaceSettings || {};
          const et = ws.extraction_targets || {};
          const rawTopN = Number(ws.default_serp_top_n ?? 25);
          this.basketCampaignForm.serpTopN = Number.isFinite(rawTopN) ? Math.min(50, Math.max(5, Math.round(rawTopN))) : 25;
          this.basketCampaignForm.trackTopNDaily = true;
          this.basketCampaignForm.extractNewbornPins = true;
          this.basketCampaignForm.surfaces = {
            search: et.search?.enabled !== false,
            idea_page: et.idea_page?.enabled !== false,
            boards: et.boards?.enabled !== false,
            related_pins: Boolean(ws.pin_graph_rules?.auto_trigger_enabled),
            home_feed: Boolean(et.home_feed?.enabled)
          };
        },

        toggleBasketSurface(key) {
          if (!this.basketCampaignForm.surfaces) {
            this.syncBasketCampaignDefaults();
          }
          this.basketCampaignForm.surfaces[key] = !this.basketCampaignForm.surfaces[key];
        },

        _openCampaignModalForKeywords(terms, { fromBasket = true } = {}) {
          const clean = Array.from(new Set((Array.isArray(terms) ? terms : []).map((k) => this.decodeText(k || '').trim()).filter(Boolean)));
          if (clean.length === 0) return;
          if (clean.length > 500) {
            this.toast('Maximum 500 keywords allowed per campaign intake batch (selected ' + clean.length + ').', 'warning');
            return;
          }
          this.syncBasketCampaignDefaults();
          this.campaignModalKeywords = clean;
          this.campaignModalFromBasket = Boolean(fromBasket);
          this.campaignModalFromCluster = this._areKeywordsFromActiveCluster(clean);
          const defaultSeedName = this.decodeText(this.activeCluster?.seed_keyword || this.huntInput || clean[0] || 'New Campaign').trim();
          this.basketCampaignForm.newName = defaultSeedName.slice(0, 60);
          const folders = Array.isArray(this.foldersList) ? this.foldersList : [];
          if (this.scopedFolderId) {
            this.basketCampaignForm.mode = 'existing';
            this.basketCampaignForm.existingFolderId = String(this.scopedFolderId);
          } else if (folders.length > 0) {
            this.basketCampaignForm.mode = 'existing';
            const cur = String(this.basketCampaignForm.existingFolderId || '').trim();
            const exists = cur && folders.some((f) => String(f.id) === cur);
            this.basketCampaignForm.existingFolderId = exists ? cur : String(folders[0].id);
          } else {
            this.basketCampaignForm.mode = 'new';
            this.basketCampaignForm.existingFolderId = '';
          }
          this.basketCampaignModalOpen = true;
        },

        isBasketCampaignFormValid() {
          if (this.basketCampaignForm.mode === 'new') {
            return Boolean(String(this.basketCampaignForm.newName || '').trim());
          }
          const fid = Number(this.basketCampaignForm.existingFolderId);
          return Number.isInteger(fid) && fid > 0;
        },

        openBasketCampaignModal() {
          if (this.clusterBasket.length === 0) return;
          this._openCampaignModalForKeywords(this.clusterBasket, { fromBasket: true });
        },

        openSingleKeywordCampaignModal(rawTerm) {
          const clean = this.decodeText(rawTerm || '').trim();
          if (!clean) return;
          this._openCampaignModalForKeywords([clean], { fromBasket: false });
        },

        async submitBasketToCampaign() {
          const sourceList = (Array.isArray(this.campaignModalKeywords) && this.campaignModalKeywords.length > 0)
            ? this.campaignModalKeywords
            : this.clusterBasket;
          const keywords = Array.from(new Set(sourceList.map((k) => String(k || '').trim()).filter(Boolean)));
          if (keywords.length === 0 || this.isSubmittingBasketCampaign) return;
          if (keywords.length > 500) {
            this.toast('Maximum 500 keywords allowed per campaign intake batch (received ' + keywords.length + ').', 'warning');
            return;
          }
          this.isSubmittingBasketCampaign = true;
          try {
            const rawTopN = Number(this.basketCampaignForm.serpTopN || this.workspaceSettings?.default_serp_top_n || 25);
            const topN = Number.isFinite(rawTopN) ? Math.min(50, Math.max(5, Math.round(rawTopN))) : 25;
            let folderId = null;
            if (this.basketCampaignForm.mode === 'new') {
              const name = String(this.basketCampaignForm.newName || '').trim();
              if (!name) throw new Error('Campaign name is required.');
              const { data } = await this.apiJson('/api/folders', {
                method: 'POST',
                body: JSON.stringify({ name })
              });
              const createdId = Number(data?.folder?.id || data?.id || 0);
              if (!createdId) throw new Error('Failed to create target campaign.');
              folderId = createdId;
              await this.loadFoldersList();
            } else {
              const rawExisting = String(this.basketCampaignForm.existingFolderId || '').trim();
              const parsedId = rawExisting ? Number(rawExisting) : 0;
              if (!Number.isInteger(parsedId) || parsedId <= 0) {
                throw new Error('Select a target campaign before saving.');
              }
              folderId = parsedId;
            }
            const extractNewborn = Boolean(this.basketCampaignForm.extractNewbornPins !== false);
            const alreadyExpandedInCluster = this._areKeywordsFromActiveCluster(keywords);
            const rawSurfaces = this.basketCampaignForm.surfaces || {};
            const surfaces = {
              search: rawSurfaces.search !== false,
              idea_page: rawSurfaces.idea_page !== false,
              boards: rawSurfaces.boards !== false,
              related_pins: Boolean(rawSurfaces.related_pins === true),
              home_feed: Boolean(rawSurfaces.home_feed === true)
            };
            await this.apiJson('/api/keywords/intake', {
              method: 'POST',
              body: JSON.stringify({
                keywords,
                folder_id: folderId,
                country: this.selectedCountry || 'US',
                serp_top_n: topN,
                capsule_mode: this.capsuleMode || 'smart_compound',
                execution_mode: this.workspaceSettings?.execution_mode || 'fleet',
                run_expansion: !alreadyExpandedInCluster,
                ...(alreadyExpandedInCluster && this.activeCluster?.id ? { source_cluster_id: Number(this.activeCluster.id) } : {}),
                run_serp: Boolean(this.basketCampaignForm.trackTopNDaily),
                extract_newborn_pins: extractNewborn,
                run_newborn: extractNewborn,
                enable_related_pins: Boolean(this.relatedAutoTriggerEnabled),
                surfaces
              })
            });
            this.basketCampaignModalOpen = false;
            const shouldClearBasket = this.campaignModalFromBasket === true;
            this.campaignModalKeywords = [];
            if (shouldClearBasket) this.clearBasket();
            if (folderId > 0 && typeof window !== 'undefined') window.PAE?.emitCampaignCountsUpdated?.({ folder_id: folderId });
            this.toast('Queued intake for ' + keywords.length + ' keyword(s) in Campaign', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Campaign save failed: ' + err.message, 'error');
          } finally {
            this.isSubmittingBasketCampaign = false;
          }
        },
  `;
}
