/**
 * Campaign Folders Client App — CRUD, Pin Graph Seeds, Shortlink & Visual Feed Mixin (< 320 LOC)
 * Inherits `formatNumber`, `formatUniversalAge`, and visual feed handlers from `window.PAE`.
 */
export function getFoldersClientHelperMembers() {
  return `        ...window.PAE.createVisualFeedMixin(),
        newFolderConflict: null,

        getDuplicateNewFolderMatch() {
          const norm = String(this.newFolderName || '').trim().toLowerCase();
          if (!norm) return null;
          const hit = (this.foldersList || []).find((f) => String(f?.name || '').trim().toLowerCase() === norm);
          if (hit) return hit;
          const c = this.newFolderConflict;
          return (c && String(c.name || '').trim().toLowerCase() === norm) ? c : null;
        },

        switchToExistingFolderMatch(folder) {
          if (!folder?.id) return;
          this.openNewFolderModal = false;
          this.newFolderConflict = null;
          this.newFolderName = '';
          this.newFolderDesc = '';
          window.location.href = '/campaigns/' + encodeURIComponent(folder.id);
        },

        async createFolder() {
          const cleanName = String(this.newFolderName || '').trim();
          if (!cleanName || this.getDuplicateNewFolderMatch()) return;
          this.newFolderConflict = null;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)('/api/folders', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: cleanName,
                description: this.newFolderDesc.trim(),
                color: this.newFolderColor,
                icon: 'folder'
              })
            });
            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              this.invalidateBootstrap();
              this.openNewFolderModal = false;
              this.newFolderConflict = null;
              this.newFolderName = '';
              this.newFolderDesc = '';
              this.showToast('Campaign created', 'success');
              if (data.folder?.id) {
                window.location.href = '/campaigns/' + data.folder.id;
              } else {
                await this.loadFolders();
              }
            } else {
              const errData = await res.json().catch(() => ({}));
              if (res.status === 409 || errData.error === 'FOLDER_NAME_EXISTS' || errData.code === 'FOLDER_NAME_EXISTS') {
                const ef = errData.existing_folder || (errData.existing_folder_id ? { id: errData.existing_folder_id, name: cleanName } : null);
                this.newFolderConflict = ef ? { id: Number(ef.id) || null, name: String(ef.name || cleanName).trim() } : { id: null, name: cleanName };
                this.showToast(errData.message || ('Campaign "' + cleanName + '" already exists.'), 'warning');
                return;
              }
              this.showToast(errData.message || errData.error || 'Failed to create campaign', 'error');
            }
          } catch (e) {
            this.showToast('Network error creating campaign: ' + e.message, 'error');
          }
        },

        confirmDeleteFolder(id) {
          this.deleteModalFolderId = id;
        },

        async executeDeleteFolder() {
          const id = this.deleteModalFolderId;
          if (!id) return;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)('/api/folders/' + id, { method: 'DELETE' });
            if (res.ok) {
              this.invalidateBootstrap();
              if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.clearPrefetchState === 'function') {
                window.PAE.clearPrefetchState();
              }
              this.foldersList = this.foldersList.filter((f) => String(f.id) !== String(id));
              if (!this.activeFolderId) {
                this.folderHubTotal = Math.max(0, Number(this.folderHubTotal || 0) - 1);
                if (!this.foldersList.length && this.folderHubPage > 1) {
                  this.folderHubPage = Math.max(1, this.folderHubPage - 1);
                }
                this.loadFolders(true).catch(() => {});
              }
              this.deleteModalFolderId = null;
              this.showToast('Campaign deleted', 'success');
              if (String(this.activeFolderId) === String(id)) {
                window.location.href = '/campaigns';
              }
            } else {
              const errData = await res.json().catch(() => ({}));
              this.showToast(errData.message || errData.error || 'Failed to delete campaign', 'error');
            }
          } catch (e) {
            this.showToast('Network error deleting campaign: ' + e.message, 'error');
          }
        },

        async resolveShortlinkSearch(url) {
          if (!url) return null;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)('/api/pins/resolve-shortlink?url=' + encodeURIComponent(url), { timeout: 8000 });
            if (!res.ok) return null;
            const data = await res.json().catch(() => ({}));
            if (data?.success && data.pin_id) {
              this.searchQuery = String(data.pin_id);
              this.showToast('Resolved pin.it shortlink to Pin #' + data.pin_id, 'success');
              return String(data.pin_id);
            }
          } catch (_) {}
          return null;
        },

        getPinGraphSeedsBadgeCount() {
          if (this.pinGraphSeedsLoaded) return (this.pinGraphSeeds || []).length;
          if (this.pinGraphSeedsCount !== null && this.pinGraphSeedsCount !== undefined) return Number(this.pinGraphSeedsCount);
          if (this.crossoverData?.summary?.pin_graph_seeds_count != null) return Number(this.crossoverData.summary.pin_graph_seeds_count);
          if (this.activeFolder?.pin_graph_seeds_count != null) return Number(this.activeFolder.pin_graph_seeds_count);
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.resolveBootstrapFolder === 'function')
            ? window.PAE.resolveBootstrapFolder(this.activeFolderId)
            : null;
          if (boot && boot.pin_graph_seeds_count != null) return Number(boot.pin_graph_seeds_count);
          return (this.pinGraphSeeds || []).length;
        },

        togglePinGraphSeedsDrawer() {
          this.pinGraphExpanded = !this.pinGraphExpanded;
          if (this.pinGraphExpanded) this.loadPinGraphSeeds();
          this._refreshIcons();
        },

        _syncPinGraphSeedsCount(nextCount) {
          const clean = Math.max(0, Number(nextCount || 0));
          this.pinGraphSeedsCount = clean;
          if (this.activeFolder && typeof this.activeFolder === 'object') {
            this.activeFolder = { ...this.activeFolder, pin_graph_seeds_count: clean };
          }
          if (this.crossoverData?.summary && typeof this.crossoverData.summary === 'object') {
            this.crossoverData = {
              ...this.crossoverData,
              summary: { ...this.crossoverData.summary, pin_graph_seeds_count: clean }
            };
          }
        },

        async loadPinGraphSeeds() {
          if (!this.activeFolderId) return;
          this.pinGraphSeedsLoading = true;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)('/api/folders/' + this.activeFolderId + '/pin-graph-seeds');
            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              const list = Array.isArray(data.seeds) ? data.seeds : [];
              this.pinGraphSeeds = list;
              this.pinGraphSeedsLoaded = true;
              this._syncPinGraphSeedsCount(data.pin_graph_seeds_count ?? data.total ?? list.length);
            }
          } catch (_) {} finally {
            this.pinGraphSeedsLoading = false;
            this._refreshIcons();
          }
        },

        async queueSelectedForRelatedPins(pinIdsOverride = null) {
          if (!this.activeFolderId || this.queueingPinGraphSeeds) return;
          const pinIds = Array.isArray(pinIdsOverride) && pinIdsOverride.length ? pinIdsOverride : this.selectedStudioPinIds;
          if (!pinIds.length) {
            this.showToast('Select at least one pin first', 'warning');
            return;
          }
          this.queueingPinGraphSeeds = true;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)('/api/folders/' + this.activeFolderId + '/pin-graph-seeds', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ pin_ids: pinIds, depth: 1, dispatch_now: true })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success) {
              const count = data.added || pinIds.length;
              const skipped = Number(data.dispatch?.skipped_fresh_count || 0);
              const dispatched = Number(data.dispatch?.dispatched_count ?? (data.dispatch?.dispatched ? count : 0));
              const msg = skipped > 0 && dispatched === 0
                ? (data.dispatch?.message || ('All ' + skipped + ' seed pin(s) were already crawled within 14 days'))
                : (data.dispatch?.dispatched
                  ? ('Dispatched Related Pins crawl for ' + dispatched + ' seed pin(s)' + (skipped > 0 ? (' (' + skipped + ' fresh skipped)') : ''))
                  : ('Queued ' + count + ' seed pin(s) for Related Pins'));
              this.showToast(msg, skipped > 0 && dispatched === 0 ? 'info' : 'success');
              this.selectedStudioPinIds = [];
              this.invalidateBootstrap('folders');
              await this.loadPinGraphSeeds();
            } else {
              this.showToast(data.message || data.error || 'Failed to launch Related Pins crawl', 'error');
            }
          } catch (err) {
            this.showToast('Network error: ' + err.message, 'error');
          } finally {
            this.queueingPinGraphSeeds = false;
          }
        },

        async queueManualPinGraphSeeds() {
          const raw = String(this.manualPinGraphSeedInput || '').trim();
          if (!raw) {
            this.showToast('Paste at least one Pin ID or URL', 'warning');
            return;
          }
          const ids = Array.from(new Set(raw.split(/[\\s,]+/).map((p) => (String(p).match(/\\d{10,30}/) || [''])[0]).filter(Boolean)));
          if (!ids.length) {
            this.showToast('No valid Pin IDs found', 'warning');
            return;
          }
          await this.queueSelectedForRelatedPins(ids);
          this.manualPinGraphSeedInput = '';
        },

        async removePinGraphSeed(pinId) {
          if (!this.activeFolderId || !pinId) return;
          try {
            const res = await (window.PAE?.apiFetch || window.apiFetch)('/api/folders/' + this.activeFolderId + '/pin-graph-seeds/' + encodeURIComponent(pinId), { method: 'DELETE' });
            if (res.ok) {
              this.showToast('Removed seed Pin #' + pinId, 'info');
              this.invalidateBootstrap('folders');
              await this.loadPinGraphSeeds();
            }
          } catch (err) {
            this.showToast('Network error: ' + err.message, 'error');
          }
        },

        scrollToSection(id) {
          if (typeof this.$nextTick === 'function') {
            this.$nextTick(() => {
              const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
              if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth' });
            });
          }
        },

        campTaxVelCls(v) { return (v !== null && v !== undefined && v !== '' && Number(v) > 0) ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'; },
        campTaxPillCls(active) { return active ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800'; },
        radioBtnCls(active) { return active ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold shadow-xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'; },
        windowDeltaCls(val, allowAll = true) { if (val === null || val === undefined) return 'text-slate-500 dark:text-slate-400'; return ((!allowAll || this.selectedTimeWindow !== 'all') && Number(val) > 0) ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-slate-100'; },
        _emitCampaignPinMutationCounts(source = 'mutation') {
          const fid = this.activeFolder?.id || this.activeFolderId || '';
          if (!fid || typeof window === 'undefined' || !window.PAE || typeof window.PAE.emitCampaignCountsUpdated !== 'function') return;
          const totalUnique = this.crossoverData?.summary?.total_unique_pins ?? this.activeFolder?.header_counts?.unique_pins_count ?? this.activeFolder?.unique_pins_count;
          window.PAE.emitCampaignCountsUpdated({
            folder_id: fid,
            ...(this.activeFolder ? { folder: this.activeFolder } : {}),
            ...(totalUnique != null ? { header_counts: { unique_pins_count: Number(totalUnique) } } : {}),
            source
          });
        },
        isExternalHref(href) {
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.isExternal === 'function') {
            return window.PAE.nav.isExternal(href);
          }
          return /^https?:\\/\\//i.test(String(href || ''));
        },
        pinHref(pinIdOrObj, opts) {
          const fid = this.activeFolder?.id || this.activeFolderId || '';
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function') {
            return window.PAE.nav.pinHref(pinIdOrObj, { folder_id: fid || undefined, ...(opts && typeof opts === 'object' ? opts : {}) });
          }
          const rawId = (pinIdOrObj && typeof pinIdOrObj === 'object') ? (pinIdOrObj.pin_id || pinIdOrObj.seed_pin_id || pinIdOrObj.id || '') : pinIdOrObj;
          return '/pin/' + encodeURIComponent(String(rawId || '')) + (fid ? ('?folder_id=' + encodeURIComponent(String(fid))) : '');
        },
        creatorHref(handleOrObj, opts) {
          const fid = this.activeFolder?.id || this.activeFolderId || '';
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.creatorHref === 'function') {
            return window.PAE.nav.creatorHref(handleOrObj, { folder_id: fid || undefined, ...(opts && typeof opts === 'object' ? opts : {}) });
          }
          const h = typeof handleOrObj === 'object' && handleOrObj !== null ? (handleOrObj.creator_username || handleOrObj.username || '') : String(handleOrObj || '');
          const clean = String(h || '').replace(/^@+/, '').trim();
          return clean ? ('https://www.pinterest.com/' + encodeURIComponent(clean) + '/') : '/creators';
        },
        domainHref(domainOrObj, opts) {
          const fid = this.activeFolder?.id || this.activeFolderId || '';
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.domainHref === 'function') {
            return window.PAE.nav.domainHref(domainOrObj, { folder_id: fid || undefined, campaignScoped: Boolean(fid), ...(opts && typeof opts === 'object' ? opts : {}) });
          }
          const d = typeof domainOrObj === 'object' && domainOrObj !== null ? (domainOrObj.clean_domain || domainOrObj.domain || '') : String(domainOrObj || '');
          const isLinkless = (typeof domainOrObj === 'object' && domainOrObj?.is_linkless === true) || this.isOrganicDomain(d);
          if (isLinkless) return fid ? ('/campaigns/' + encodeURIComponent(fid) + '/domains?domain_type=linkless') : '/domains?domain_type=linkless';
          return d ? ('/domains/' + encodeURIComponent(String(d).trim().toLowerCase())) : '/domains';
        },
        keywordHref(kwOrObj, opts) {
          const fid = this.activeFolder?.id || this.activeFolderId || '';
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.keywordHref === 'function') {
            return window.PAE.nav.keywordHref(kwOrObj, { folder_id: fid || undefined, ...(opts && typeof opts === 'object' ? opts : {}) });
          }
          const raw = typeof kwOrObj === 'object' && kwOrObj !== null ? (kwOrObj.canonical_keyword || kwOrObj.slug || kwOrObj.keyword || '') : String(kwOrObj || '');
          const slug = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
          return slug ? ('/keywords/' + encodeURIComponent(slug)) : '/keywords';
        },
        vaLabel(va) { return (typeof va === 'object' && va !== null) ? String(va.name || va.tag || va.label || va.term || '') : String(va || ''); },

        scopePinCount(key) {
          const s = this.crossoverData?.summary || {};
          const sc = s.scope_counts || {};
          if (sc[key] !== undefined && sc[key] !== null) return this.formatNumber(sc[key]);
          const pins = this.crossoverData?.all_pins || [];
          const pick = (sv, fn) => this.formatNumber(sv ?? pins.filter(fn).length);
          if (key === 'all') return this.formatNumber(s.total_unique_pins ?? pins.length);
          if (key === 'active_only') return pick(s.active_pins_count, (p) => p.has_active_rank);
          if (key === 'vault_only') return pick(s.vault_pins_count, (p) => !p.has_active_rank && p.has_vault_rank);
          if (key === 'tracked_only') return this.formatNumber(pins.filter((p) => !p.has_active_rank && !p.has_vault_rank && p.is_tracked_pin).length);
          if (key === 'super_only') return pick(s.super_pins_count, (p) => p.is_super_pin || (p.overlap_count || 0) >= 2);
          if (key === 'newborn_only') return pick(s.newborn_pins_count, (p) => p.is_newborn_tracked);
          if (key === 'related_only') return pick(s.related_pins_count, (p) => (p.tracked_sources || []).includes('related'));
          return '0';
        },

        applyMatrixFilter(item, tabOverride = 'anchors') {
          if (!item) return;
          const tab = String(tabOverride || 'anchors');
          const tagText = String(item.label || item.tag || item.raw_tag || item.term || '').trim();
          const pairTags = (item.tag_a && item.tag_b) ? [item.tag_a, item.tag_b] : [];
          const tags = Array.isArray(item.tags) && item.tags.length ? item.tags : (pairTags.length ? pairTags : (tagText ? [tagText] : []));
          const badgeMap = { pairs: '2-Tag Pair', triplets: '3-Tag Triplet', bridges: 'Visual Bridge', modifiers: 'Intent Modifier' };
          this.activeMatrixFilter = { type: tab, badge: badgeMap[tab] || 'Visual Tag', label: tagText || tags.join(' + '), item: { ...item, tags, tag: tags[0] || tagText, term: tagText } };
          this.currentPage = 1;
          this._pinsCacheKey = '';
          this.scrollToSection('pins-table-section');
          if (this.activeFolderId && this.currentRoom === 'crossover' && this._crossoverBooted) {
            this.fetchCrossoverPage({ resetPage: true }).catch(() => {});
          }
        },

        clearMatrixFilter() {
          this.activeMatrixFilter = null;
          this.currentPage = 1;
          this._pinsCacheKey = '';
          if (this.activeFolderId && this.currentRoom === 'crossover' && this._crossoverBooted) {
            this.fetchCrossoverPage({ resetPage: true }).catch(() => {});
          }
        },

        pinMatchesMatrixItem(pin, item, tabOverride = 'anchors') {
          if (!pin || !item) return false;
          const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/  +/g, ' ').trim();
          const sw = new Set('the and for with from that this your you are was were have has had not but what all can her his one our out day get make made how who why when where which their there been will would could should about into over after under between through during before some such than too very just more most other new best easy quick simple great good free pinterest pin pins board boards image images photo photos picture pictures'.split(' '));
          const lemWord = (w) => {
            if (!w || w.length <= 2) return w;
            if (/^(?:cookies|brownies|smoothies|pies|shoes|canoes|toes)$/.test(w)) return w.slice(0, -1);
            if (/^(?:clothes|pants|jeans|shorts|tights|leggings|scissors|sunglasses|stairs|outdoors|indoors|news|series|species|means|lens|canvas|christmas|xmas|texas|vegas|grits|tapas)$/.test(w)) return w;
            if (w === 'children') return 'child'; if (w === 'women') return 'woman'; if (w === 'men') return 'man';
            if (w === 'teeth') return 'tooth'; if (w === 'feet') return 'foot'; if (w === 'mice') return 'mouse'; if (w === 'geese') return 'goose';
            if (w === 'fries') return 'fry';
            if (w.endsWith('ies') && w.length > 3) return w.slice(0, -3) + 'y';
            if (w.endsWith('ves') && w.length > 3) {
              if (/^(?:kni|wi|li)ves$/.test(w)) return w.slice(0, -3) + 'fe';
              if (/(?:loa|lea|hal|shel|wol|cal|scar|thie|el|shea|hoo|sel|roo)ves$/.test(w)) return w.slice(0, -3) + 'f';
              return w.slice(0, -1);
            }
            if (w.endsWith('oes') && w.length > 4) return w.slice(0, -2);
            if (/(?:ches|shes|xes|zes|sses)$/.test(w) && w.length > 4) return w.slice(0, -2);
            if (w.endsWith('ses') && w.length > 4 && !/(?:roses|houses|blouses|vases|cheeses|courses|horses|nurses|purses|phrases|cases|bases|uses|noises|pauses)$/.test(w)) return w.slice(0, -2);
            if (w.endsWith('s') && !/(?:ss|us|is)$/.test(w) && w.length > 3) return w.slice(0, -1);
            return w;
          };
          const lemFull = (s) => s ? s.split(' ').map(lemWord).filter(Boolean).join(' ') : '';
          const lemClean = (s) => s ? s.split(' ').map(lemWord).filter((w) => w.length >= 2 && !sw.has(w)).join(' ') : '';
          const pinTags = new Set();
          for (const va of (Array.isArray(pin.visual_annotations) ? pin.visual_annotations : [])) {
            const s = norm(this.vaLabel(va));
            if (!s) continue;
            pinTags.add(s);
            const lf = lemFull(s); if (lf) pinTags.add(lf);
            const lc = lemClean(s); if (lc) pinTags.add(lc);
          }
          const tab = String(tabOverride || 'anchors');
          if (tab === 'modifiers' || tab === 'guided') {
            const blob = ' ' + Array.from(pinTags).join('  ') + '  ' + norm(pin.title) + '  ' + norm(pin.seo_title) + ' ';
            const term = norm(item.term || item.label || item.tag);
            const termLem = lemFull(term);
            return Boolean(term && (blob.includes(' ' + term + ' ') || (termLem && blob.includes(' ' + termLem + ' '))));
          }
          const rawReq = Array.isArray(item.raw_tags) && item.raw_tags.length ? item.raw_tags
            : (Array.isArray(item.tags) && item.tags.length ? item.tags
              : ((item.raw_tag_a && item.raw_tag_b) ? [item.raw_tag_a, item.raw_tag_b]
                : ((item.tag_a && item.tag_b) ? [item.tag_a, item.tag_b]
                  : [item.raw_tag || item.tag || item.label])));
          const req = rawReq.map((t) => norm(t)).filter(Boolean);
          return req.length > 0 && req.every((t) => pinTags.has(t) || pinTags.has(lemFull(t)) || pinTags.has(lemClean(t)));
        }`;
}
