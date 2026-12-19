/**
 * Domains Client App — Dossier Global-Saves Hydration & Campaign Domain Pinning
 * (`src/ui/domains/domains-client-dossier-pinning.mjs`)
 */

export function getDomainsClientDossierPinningMembers() {
  return `        _hydrateDossierGlobalSaves(reqSeq, signal) {
          const isOrganic = Boolean(this.dossierData && this.dossierData.summary && this.dossierData.summary.is_organic_vault);
          const moneyUrls = (!isOrganic && Array.isArray(this.dossierData && this.dossierData.money_urls)) ? this.dossierData.money_urls : [];
          if (!moneyUrls.length) return;
          const uncached = moneyUrls.filter(a => a.sample_url && !(Number(a.url_global_saves || 0) > 0));
          const sampleUrls = uncached.map(a => this.decodeHtmlEntities(a.sample_url).trim()).filter(Boolean).slice(0, 15);
          if (!sampleUrls.length) return;
          (async () => {
            try {
              const batchRes = await (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch)('/api/urls/batch-global-saves', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                body: JSON.stringify({ urls: sampleUrls }),
                ...(signal ? { signal } : {})
              });
              if (reqSeq !== this._dossierReqSeq || (signal && signal.aborted) || !batchRes.ok) return;
              const batchData = await batchRes.json();
              const rawResults = batchData && (batchData.results ?? batchData.counts ?? batchData.data);
              const results = Array.isArray(rawResults)
                ? rawResults
                : (rawResults && typeof rawResults === 'object' ? Object.entries(rawResults).map(([url, count]) => ({ url, count })) : []);
              const countMap = new Map();
              for (const r of results) {
                if (r && r.url) {
                  const raw = this.decodeHtmlEntities(r.url).trim();
                  const noSlash = raw.replace(/\\/+$/, '');
                  const noQuery = raw.replace(/[?#].*$/, '').replace(/\\/+$/, '');
                  const cnt = Number(r.count || r.global_saves || 0);
                  for (const key of [raw, noSlash, noQuery]) {
                    if (key && !countMap.has(key)) countMap.set(key, cnt);
                  }
                }
              }
              if (reqSeq !== this._dossierReqSeq || !this.dossierData || !Array.isArray(this.dossierData.money_urls)) return;
              let changed = false;
              const nextUrls = this.dossierData.money_urls.map((art) => {
                const rawSample = art && art.sample_url ? this.decodeHtmlEntities(art.sample_url).trim() : '';
                if (!rawSample) return art;
                const normSample = rawSample.replace(/\\/+$/, '');
                const normSampleNoQuery = rawSample.replace(/[?#].*$/, '').replace(/\\/+$/, '');
                const matchedSaves = countMap.has(rawSample)
                  ? countMap.get(rawSample)
                  : (countMap.has(normSample) ? countMap.get(normSample) : countMap.get(normSampleNoQuery));
                if (matchedSaves === undefined || art.url_global_saves === matchedSaves) return art;
                changed = true;
                return { ...art, url_global_saves: matchedSaves };
              });
              if (changed) this.dossierData = { ...this.dossierData, money_urls: this.freezeRows(nextUrls) };
            } catch (_) {}
          })();
        },

        hasCampaignsForPinning() {
          if (this.scopedFolderId || this.selectedFolderId) return true;
          return this.getTrackCreatorFolders().length > 0;
        },

        isDossierDomainPinned() {
          const clean = this.normalizeInputDomain(this.dossierDomain || '');
          if (!clean || this.isOrganicDomain(clean)) return false;
          return Boolean((this.scopedFolderId || this.selectedFolderId) && this.pinnedDomains && this.pinnedDomains.has(clean));
        },

        async handlePinDossierDomainClick() {
          const clean = this.normalizeInputDomain(this.dossierDomain || '');
          if (!clean || this.isOrganicDomain(clean)) return false;
          const activeFid = this.scopedFolderId || this.selectedFolderId;
          if (activeFid) {
            await this.togglePinDomain(clean);
            return true;
          }
          let avail = this.getTrackCreatorFolders();
          if (!avail.length && !this._foldersLoadedOnce && typeof this.fetchFolders === 'function') {
            await this.fetchFolders();
            avail = this.getTrackCreatorFolders();
          }
          if (!avail.length) {
            this.showToast('Create a campaign first to pin domains.', 'warning');
            return false;
          }
          this.pinDomainPickerDomain = clean;
          this.pinDomainPickerFolderId = String(avail[0].id);
          this.pinDomainPickerOpen = true;
          this._refreshIcons();
          return true;
        },

        closePinDomainPicker() {
          this.pinDomainPickerOpen = false;
          this.pinDomainPickerDomain = '';
          this.pinDomainPickerFolderId = '';
        },

        async confirmPinDomainPicker() {
          const clean = this.normalizeInputDomain(this.pinDomainPickerDomain || this.dossierDomain || '');
          const fid = Number(this.pinDomainPickerFolderId || 0);
          if (!clean || this.isOrganicDomain(clean) || !Number.isInteger(fid) || fid <= 0) {
            this.showToast('Select a campaign to pin this domain.', 'warning');
            return false;
          }
          if (this.pinDomainSubmitting) return false;
          this.pinDomainSubmitting = true;
          try {
            const fetchFn = (window.safeApiFetch || window.apiFetch || window.PAE?.apiFetch);
            const res = await fetchFn('/api/folders/' + encodeURIComponent(String(fid)) + '/domains', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
              body: JSON.stringify({ domain: clean })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || (data && data.success === false)) {
              throw new Error((data && (data.message || data.error)) || ('HTTP ' + res.status));
            }
            if (String(this.scopedFolderId || this.selectedFolderId || '') === String(fid)) {
              const next = new Set(this.pinnedDomains);
              next.add(clean);
              this.pinnedDomains = next;
            }
            if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.emitCampaignCountsUpdated === 'function') {
              window.PAE.emitCampaignCountsUpdated({
                folder_id: fid,
                pinned_domain_count: String(this.scopedFolderId || this.selectedFolderId || '') === String(fid) ? this.pinnedDomains.size : undefined,
                action: 'domain_pinned',
                domain: clean
              });
            }
            this.showToast('Pinned ' + clean + ' to campaign', 'success');
            this.closePinDomainPicker();
            return true;
          } catch (err) {
            this.showToast('Failed to pin domain: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
            return false;
          } finally {
            this.pinDomainSubmitting = false;
            this._refreshIcons();
          }
        }`;
}
