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
          this.refreshIcons();
        },

        removeFromBasket(term) {
          const norm = String(term || '').trim().toLowerCase();
          this.clusterBasket = this.clusterBasket.filter((k) => String(k).trim().toLowerCase() !== norm);
          this.selectedClusterKeywords = this.selectedClusterKeywords.filter((k) => String(k).trim().toLowerCase() !== norm);
          if (this.clusterBasket.length <= 10) this.basketExpanded = false;
          if (this.clusterBasket.length <= 3) this.basketTrayOpen = false;
          if (this.clusterBasket.length === 0 && this.selectedPinIds.length === 0) this.dockModesOpen = false;
        },

        clearBasket() {
          this.clusterBasket = [];
          this.selectedClusterKeywords = [];
          this.basketExpanded = false;
          this.basketTrayOpen = false;
          this.dockModesOpen = false;
        },

        syncBasketCampaignDefaults() {
          const ws = this.workspaceSettings || {};
          const et = ws.extraction_targets || {};
          this.basketCampaignForm.serpTopN = Number(ws.default_serp_top_n ?? 25);
          this.basketCampaignForm.extractNewbornPins = true;
          this.basketCampaignForm.surfaces = {
            search: et.search?.enabled !== false,
            idea_page: et.idea_page?.enabled !== false,
            boards: et.boards?.enabled !== false,
            related_pins: Boolean(et.related_pins?.enabled),
            home_feed: Boolean(et.home_feed?.enabled)
          };
        },

        toggleBasketSurface(key) {
          if (!this.basketCampaignForm.surfaces) {
            this.syncBasketCampaignDefaults();
          }
          this.basketCampaignForm.surfaces[key] = !this.basketCampaignForm.surfaces[key];
        },

        openBasketCampaignModal() {
          if (this.clusterBasket.length === 0) return;
          this.syncBasketCampaignDefaults();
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
            const topN = Math.min(100, Math.max(5, Number(this.basketCampaignForm.serpTopN || this.workspaceSettings?.default_serp_top_n || 25)));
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
            const extractNewborn = Boolean(this.basketCampaignForm.extractNewbornPins !== false);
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
                folder_id: Number(folderId),
                country: this.selectedCountry || 'US',
                serp_top_n: topN,
                capsule_mode: this.capsuleMode || 'smart_compound',
                execution_mode: this.workspaceSettings?.execution_mode || 'fleet',
                run_expansion: true,
                run_serp: Boolean(this.basketCampaignForm.trackTopNDaily),
                extract_newborn_pins: extractNewborn,
                run_newborn: extractNewborn,
                enable_related_pins: Boolean(this.relatedAutoTriggerEnabled),
                surfaces
              })
            });
            this.basketCampaignModalOpen = false;
            this.clearBasket();
            this.toast('Queued intake for ' + keywords.length + ' keyword(s) in Campaign', 'success');
          } catch (err) {
            this.toast('Campaign save failed: ' + err.message, 'error');
          } finally {
            this.isSubmittingBasketCampaign = false;
          }
        },
  `;
}
