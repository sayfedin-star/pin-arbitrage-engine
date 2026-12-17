/**
 * Domains Client App — Deep Dossier Lifecycle, Navigation & Expand State
 * (`src/ui/domains/domains-client-dossier.mjs`)
 */

export function getDomainsClientDossierMembers() {
  return `        getBaseStudioPath() {
          if (this.scopedFolderId) {
            return '/campaigns/' + encodeURIComponent(this.scopedFolderId) + '/domains';
          }
          return '/domains';
        },

        async openDossier(rawDomain, pushState = true, forceRefresh = false) {
          const domain = typeof this.normalizeInputDomain === 'function' ? this.normalizeInputDomain(rawDomain) : String(rawDomain || '').trim();
          if (!domain) return;
          if (this._dossierAbortController) {
            try { this._dossierAbortController.abort(); } catch (_) {}
          }
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          this._dossierAbortController = controller;
          const signal = controller ? controller.signal : undefined;
          const reqSeq = ++this._dossierReqSeq;
          this.dossierDomain = domain;
          this.isDossierOpen = true;
          this.dossierLoading = true;
          this.dossierData = null;
          this.dossierTab = 'hub';
          this.dossierHubMode = 'articles';
          this.dossierSelectedKeyword = '';
          this.dossierShowAllKeywordsStrip = false;
          this.dossierExpandedArticles = {};
          this.dossierExpandedKeywords = {};
          this.dossierExpandedPinKws = {};
          this.dossierExpandedArtKws = {};
          this.dossierSearch = '';
          this.dossierSort = 'saves';
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
          this.dossierStatusFilter = 'all';

          if (pushState && typeof window !== 'undefined' && window.history && window.history.pushState) {
            const basePath = this.getBaseStudioPath();
            const targetPath = basePath + '/' + encodeURIComponent(domain);
            if (window.location.pathname !== targetPath) {
              window.history.pushState({ domain, folderId: this.scopedFolderId }, '', targetPath);
            }
          }

          try {
            if (forceRefresh) this.invalidateBootstrap();
            const activeFid = this.scopedFolderId || this.selectedFolderId || '';
            const folderParam = activeFid ? '&folder_id=' + encodeURIComponent(activeFid) : '';
            const apiUrl = '/api/domains/dossier?domain=' + encodeURIComponent(domain) + folderParam + (forceRefresh ? '&refresh=true' : '');
            const res = await (window.safeApiFetch || fetch)(apiUrl, {
              timeout: 28000,
              ...(forceRefresh ? { cache: 'no-store' } : {}),
              ...(signal ? { signal } : {})
            });
            if (reqSeq !== this._dossierReqSeq || (signal && signal.aborted)) return;
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            if (reqSeq !== this._dossierReqSeq || (signal && signal.aborted)) return;
            if (data && typeof data === 'object') {
              if (Array.isArray(data.ranked_pins)) data.ranked_pins = this.freezeRows(data.ranked_pins);
              if (Array.isArray(data.accounts)) data.accounts = this.freezeRows(data.accounts);
              if (Array.isArray(data.keyword_monopoly)) data.keyword_monopoly = this.freezeRows(data.keyword_monopoly);
              if (Array.isArray(data.money_urls)) data.money_urls = this.freezeRows(data.money_urls);
            }
            this.dossierData = data;
            if (this.isOrganicDomain(domain) && (!Array.isArray(data && data.money_urls) || data.money_urls.length === 0)) {
              this.dossierHubMode = 'pins';
            }
            this._hydrateDossierGlobalSaves(reqSeq, signal);
          } catch (err) {
            if ((signal && signal.aborted) || (err && err.name === 'AbortError')) return;
            if (reqSeq !== this._dossierReqSeq) return;
            this.showToast('Failed to load dossier: ' + (err && err.message ? err.message : 'Unknown error'), 'error');
          } finally {
            if (reqSeq === this._dossierReqSeq && (!signal || !signal.aborted)) {
              this.dossierLoading = false;
              this._refreshIcons();
            }
          }
        },

        _hydrateDossierGlobalSaves(reqSeq, signal) {
          const isOrganic = Boolean(this.dossierData && this.dossierData.summary && this.dossierData.summary.is_organic_vault);
          const moneyUrls = (!isOrganic && Array.isArray(this.dossierData && this.dossierData.money_urls)) ? this.dossierData.money_urls : [];
          if (!moneyUrls.length) return;
          const uncached = moneyUrls.filter(a => a.sample_url && !(Number(a.url_global_saves || 0) > 0));
          const sampleUrls = uncached.map(a => this.decodeHtmlEntities(a.sample_url).trim()).filter(Boolean).slice(0, 15);
          if (!sampleUrls.length) return;
          (async () => {
            try {
              const batchRes = await (window.safeApiFetch || fetch)('/api/urls/batch-global-saves', {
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
              if (changed) this.dossierData.money_urls = this.freezeRows(nextUrls);
            } catch (_) {}
          })();
        },

        closeDossier(pushState = true) {
          if (this._dossierAbortController) {
            try { this._dossierAbortController.abort(); } catch (_) {}
            this._dossierAbortController = null;
          }
          const domainToSync = this.dossierDomain;
          if (domainToSync && this.dossierData && Array.isArray(this.domains) && this.domains.length > 0) {
            const ai = this.dossierData.age_info;
            const ad = this.dossierData.ad_info;
            if (ai || ad) {
              let updated = false;
              const nextDomains = this.domains.map((d) => {
                if (!d || d.domain !== domainToSync) return d;
                updated = true;
                const patch = { ...d };
                if (ai) {
                  if (ai.age_days != null) patch.age_days = ai.age_days;
                  if (ai.age_years != null) patch.age_years = ai.age_years;
                  if (ai.created_date || ai.registered_at) patch.domain_created_at = ai.created_date || ai.registered_at;
                  const nextAgeStatus = ai.age_status || ai.lookup_status;
                  if (nextAgeStatus && nextAgeStatus !== 'pending' && nextAgeStatus !== 'organic_vault') {
                    patch.age_status = nextAgeStatus;
                  }
                }
                if (ad) {
                  if (ad.current_ad_network || ad.ad_network) patch.ad_network = ad.current_ad_network || ad.ad_network;
                  if (ad.ad_manager_domain) patch.ad_manager_domain = ad.ad_manager_domain;
                  if (ad.previous_ad_network) patch.previous_ad_network = ad.previous_ad_network;
                }
                return patch;
              });
              if (updated) this.domains = this.freezeRows(nextDomains);
            }
          }
          this.isDossierOpen = false;
          this.dossierData = null;
          this.dossierDomain = '';
          this.dossierSearch = '';
          this.dossierSelectedKeyword = '';
          if (pushState && typeof window !== 'undefined' && window.history && window.history.pushState) {
            const basePath = this.getBaseStudioPath();
            if (window.location.pathname !== basePath) {
              window.history.pushState({ folderId: this.scopedFolderId }, '', basePath);
            }
          }
        },

        navigateDossierView(tab = 'hub', hubMode = null, sortBy = null) {
          let resolvedTab = tab;
          let resolvedHubMode = hubMode;
          if (tab === 'urls') {
            resolvedTab = 'hub';
            resolvedHubMode = resolvedHubMode || 'articles';
          } else if (tab === 'pins') {
            resolvedTab = 'hub';
            resolvedHubMode = resolvedHubMode || 'pins';
          } else if (tab === 'keywords' || tab === 'monopoly') {
            resolvedTab = 'hub';
            resolvedHubMode = resolvedHubMode || 'keywords';
          }
          this.dossierTab = resolvedTab;
          if (resolvedHubMode) {
            this.dossierHubMode = resolvedHubMode;
          }
          if (sortBy) this.dossierSort = sortBy;
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
          this._refreshIcons();
        },

        toggleKeywordFilter(kwName) {
          const clean = String(kwName || '').trim();
          if (!clean) return;
          this.dossierSelectedKeyword = (this.dossierSelectedKeyword && this.dossierSelectedKeyword.toLowerCase() === clean.toLowerCase()) ? '' : clean;
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
        },

        clearDossierFilters() {
          this.dossierSearch = '';
          this.dossierSelectedKeyword = '';
          this.dossierStatusFilter = 'all';
          this.dossierPinsPage = 1;
          this.dossierArticlesPage = 1;
        },

        topKeywordsStripList() {
          const list = Array.isArray(this.dossierData && this.dossierData.keyword_monopoly) ? [...this.dossierData.keyword_monopoly] : [];
          list.sort((a, b) => (Number(b.active_slots) || 0) - (Number(a.active_slots) || 0) || (Number(b.total_saves) || 0) - (Number(a.total_saves) || 0));
          return this.dossierShowAllKeywordsStrip ? list : list.slice(0, 12);
        },

        toggleArticleExpand(slug) {
          if (!slug) return;
          this.dossierExpandedArticles = { ...this.dossierExpandedArticles, [slug]: !this.dossierExpandedArticles[slug] };
          this._refreshIcons();
        },

        areAllArticlesExpanded() {
          const visible = this.paginatedDossierArticles();
          return visible.length > 0 && visible.every(a => Boolean(this.dossierExpandedArticles[a.clean_slug]));
        },

        toggleAllArticlesExpand() {
          const visible = this.paginatedDossierArticles();
          const expandAll = !this.areAllArticlesExpanded();
          const nextMap = { ...this.dossierExpandedArticles };
          for (const a of visible) {
            if (a.clean_slug) nextMap[a.clean_slug] = expandAll;
          }
          this.dossierExpandedArticles = nextMap;
          this._refreshIcons();
        },

        toggleKeywordExpand(kwId) {
          if (kwId == null) return;
          this.dossierExpandedKeywords = { ...this.dossierExpandedKeywords, [kwId]: !this.dossierExpandedKeywords[kwId] };
          this._refreshIcons();
        },

        areAllKeywordsExpanded() {
          const visible = this.filteredDossierKeywords();
          return visible.length > 0 && visible.every(k => Boolean(this.dossierExpandedKeywords[k.keyword_id]));
        },

        toggleAllKeywordsExpand() {
          const visible = this.filteredDossierKeywords();
          const expandAll = !this.areAllKeywordsExpanded();
          const nextMap = { ...this.dossierExpandedKeywords };
          for (const k of visible) {
            if (k.keyword_id != null) nextMap[k.keyword_id] = expandAll;
          }
          this.dossierExpandedKeywords = nextMap;
          this._refreshIcons();
        },

        togglePinKeywordsExpand(pinId) {
          if (!pinId) return;
          this.dossierExpandedPinKws = { ...this.dossierExpandedPinKws, [pinId]: !this.dossierExpandedPinKws[pinId] };
        },

        toggleArticleKeywordsExpand(slug) {
          if (!slug) return;
          this.dossierExpandedArtKws = { ...this.dossierExpandedArtKws, [slug]: !this.dossierExpandedArtKws[slug] };
        },

        onCloseDossierLinkClick(ev) {
          if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (ev.button !== undefined && ev.button !== 0))) return;
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          this.closeDossier();
        },

        getKeywordHref(slugOrTerm) {
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.keywordHref === 'function') {
            return window.PAE.nav.keywordHref(slugOrTerm, { folder_id: this.scopedFolderId || this.selectedFolderId || '' });
          }
          return this.keywordHref(slugOrTerm);
        },

        getCreatorHref(username) {
          const clean = this.cleanHandle(username);
          if (!clean) return '/creators';
          const isPers = typeof this.isCreatorPersonal === 'function' ? this.isCreatorPersonal(clean) : false;
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.creatorHref === 'function') {
            return window.PAE.nav.creatorHref(clean, {
              tracked: !isPers,
              has_creator_studio: !isPers,
              is_personal_account: isPers,
              profile_status: isPers ? 'personal' : 'active',
              folder_id: this.scopedFolderId || ''
            });
          }
          return this.creatorProfileHref(clean);
        },

        getPinInspectUrl(pinId) {
          const dom = encodeURIComponent(this.dossierDomain || '');
          const fid = this.scopedFolderId ? String(this.scopedFolderId) : '';
          const ret = encodeURIComponent(fid ? ('/campaigns/' + encodeURIComponent(fid) + '/domains/' + dom) : ('/domains/' + dom));
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function') {
            return this.safeUrl(window.PAE.nav.pinHref(pinId, { folder_id: fid, query: { domain: this.dossierDomain || '', return_url: decodeURIComponent(ret) } }));
          }
          return this.safeUrl('/pin/' + encodeURIComponent(String(pinId || '')) + '?domain=' + dom + (fid ? '&folder_id=' + encodeURIComponent(fid) : '') + '&return_url=' + ret);
        },

        getPinExternalUrl(pinId) {
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function') {
            return this.safeUrl(window.PAE.nav.pinHref(pinId, { external: true }));
          }
          const clean = String(pinId || '').trim();
          return clean ? ('https://www.pinterest.com/pin/' + encodeURIComponent(clean) + '/') : '#';
        },

        filterToArticle(urlOrSlug) {
          if (!urlOrSlug || String(urlOrSlug).trim() === '/') return;
          this.dossierTab = 'hub';
          this.dossierHubMode = 'articles';
          if (this.dossierStatusFilter === 'catalog') this.dossierStatusFilter = 'all';
          this.dossierSelectedKeyword = '';
          this.dossierSearch = urlOrSlug;
          this.dossierArticlesPage = 1;
          if (String(urlOrSlug).startsWith('/')) {
            this.dossierExpandedArticles = { ...this.dossierExpandedArticles, [urlOrSlug]: true };
          }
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
            const fetchFn = window.safeApiFetch || fetch;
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
