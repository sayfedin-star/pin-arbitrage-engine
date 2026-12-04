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
  `;
}
