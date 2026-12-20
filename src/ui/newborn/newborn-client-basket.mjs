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
            related_pins: false,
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
            const wsRawDefault = Number(this.workspaceSettings?.default_serp_top_n ?? 25);
            const wsDefaultTopN = Number.isFinite(wsRawDefault) ? Math.min(50, Math.max(5, Math.round(wsRawDefault))) : 25;
            const rawTopN = Number(this.basketCampaignForm.serpTopN || wsDefaultTopN);
            const topN = Number.isFinite(rawTopN) ? Math.min(50, Math.max(5, Math.round(rawTopN))) : wsDefaultTopN;
            const isExplicitTopN = this.basketCampaignForm.serpTopN != null && Number.isFinite(Number(this.basketCampaignForm.serpTopN)) && topN !== wsDefaultTopN;
            const isNewFolderMode = this.basketCampaignForm.mode === 'new';
            let folderId = null;
            let createFolderPayload = null;
            if (isNewFolderMode) {
              const name = String(this.basketCampaignForm.newName || '').trim();
              if (!name) throw new Error('Campaign name is required.');
              createFolderPayload = { name, serp_top_n: isExplicitTopN ? topN : null };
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
            const sourceClusterId = alreadyExpandedInCluster && Number(this.activeCluster?.id) > 0
              ? Number(this.activeCluster.id)
              : null;
            const rawSurfaces = this.basketCampaignForm.surfaces || {};
            const surfaces = {
              search: rawSurfaces.search !== false,
              idea_page: rawSurfaces.idea_page !== false,
              boards: rawSurfaces.boards !== false,
              related_pins: Boolean(rawSurfaces.related_pins === true),
              home_feed: Boolean(rawSurfaces.home_feed === true)
            };
            const { data: intakeData } = await this.apiJson('/api/keywords/intake', {
              method: 'POST',
              body: JSON.stringify({
                keywords,
                ...(createFolderPayload ? { create_folder: createFolderPayload } : { folder_id: folderId }),
                country: this.selectedCountry || 'US',
                serp_top_n: topN,
                capsule_mode: this.capsuleMode || 'smart_compound',
                execution_mode: this.workspaceSettings?.execution_mode || 'fleet',
                run_expansion: !alreadyExpandedInCluster,
                ...(sourceClusterId ? { source_cluster_id: sourceClusterId } : {}),
                run_serp: Boolean(this.basketCampaignForm.trackTopNDaily),
                extract_newborn_pins: extractNewborn,
                run_newborn: extractNewborn,
                enable_related_pins: Boolean(surfaces.related_pins),
                surfaces
              })
            });
            const resolvedFolderId = Number(intakeData?.folder_id || folderId || 0);
            if (isNewFolderMode || intakeData?.folder_created) {
              window.PAE?.invalidateBootstrap?.('folders');
              await this.loadFoldersList();
            }
            this.basketCampaignModalOpen = false;
            const shouldClearBasket = this.campaignModalFromBasket === true;
            this.campaignModalKeywords = [];
            if (shouldClearBasket) this.clearBasket();
            if (resolvedFolderId > 0 && typeof window !== 'undefined') window.PAE?.emitCampaignCountsUpdated?.({ folder_id: resolvedFolderId });
            this.toast('Queued intake for ' + keywords.length + ' keyword(s) in Campaign', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Campaign save failed: ' + err.message, 'error');
          } finally {
            this.isSubmittingBasketCampaign = false;
          }
        },
  `;
}
