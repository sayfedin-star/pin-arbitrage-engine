/**
 * src/ui/newborn/newborn-client-basket.mjs
 *
 * Hunt Basket management, compact dock truncation, and Basket -> Campaign save modal
 * helpers for Discovery Studio (`newbornStudioApp`).
 */

export function getNewbornClientBasketJs() {
  return `
        _syncBasketSet() {
          this._basketSet = new Set((this.clusterBasket || []).map((k) => String(k || '').trim().toLowerCase()).filter(Boolean));
        },

        getVisibleBasketKeywords() {
          const list = Array.isArray(this.clusterBasket) ? this.clusterBasket : [];
          const cap = this.basketExpanded ? Math.max(60, Number(this.basketVisibleCount || 60)) : Math.min(10, Math.max(10, Number(this.basketVisibleCount || 10)));
          return list.slice(0, cap);
        },

        getRemainingBasketChipsCount() {
          return Math.max(0, (Array.isArray(this.clusterBasket) ? this.clusterBasket.length : 0) - this.getVisibleBasketKeywords().length);
        },

        revealMoreBasketChips(step = 50) {
          const total = Array.isArray(this.clusterBasket) ? this.clusterBasket.length : 0;
          this.basketVisibleCount = Math.min(total, Math.max(10, Number(this.basketVisibleCount || 10)) + Math.max(1, Number(step) || 50));
          this.basketExpanded = this.basketVisibleCount > 10;
        },

        collapseBasketChips() { this.basketVisibleCount = 10; this.basketExpanded = false; },

        isInBasket(term) {
          const norm = String(term || '').trim().toLowerCase();
          if (!norm) return false;
          if (!this._basketSet || this._basketSet.size !== (this.clusterBasket || []).length) {
            this._syncBasketSet();
          }
          return this._basketSet.has(norm);
        },

        toggleBasketKeyword(term) {
          const clean = this.decodeText(term || '').trim();
          if (!clean) return;
          if (this.isInBasket(clean)) this.removeFromBasket(clean);
          else this.addKeywordsToBasket([clean]);
        },

        addKeywordsToBasket(terms, { clusterId = null } = {}) {
          const list = Array.isArray(terms) ? terms : [terms];
          const seen = new Set((this.clusterBasket || []).map((k) => String(k || '').trim().toLowerCase()));
          const next = [...(this.clusterBasket || [])];
          const cid = Number(clusterId);
          const validCid = Number.isInteger(cid) && cid > 0 ? cid : null;
          const nextProv = { ...(this.basketClusterProvenance || {}) };
          for (const raw of list) {
            const clean = this.decodeText(raw || '').trim();
            if (!clean) continue;
            const lower = clean.toLowerCase();
            if (!seen.has(lower)) {
              seen.add(lower);
              next.push(clean);
            }
            if (validCid) nextProv[lower] = validCid;
          }
          this.clusterBasket = next;
          this.basketClusterProvenance = nextProv;
          this._syncBasketSet();
        },

        removeKeywordsFromBasket(terms) {
          const dropSet = new Set((Array.isArray(terms) ? terms : [terms]).map((k) => String(k || '').trim().toLowerCase()).filter(Boolean));
          if (dropSet.size === 0) return;
          this.clusterBasket = (this.clusterBasket || []).filter((k) => !dropSet.has(String(k || '').trim().toLowerCase()));
          const nextProv = { ...(this.basketClusterProvenance || {}) };
          for (const k of dropSet) delete nextProv[k];
          this.basketClusterProvenance = nextProv;
          this._syncBasketSet();
          if (this.clusterBasket.length <= 10) this.collapseBasketChips();
          if (this.clusterBasket.length <= 3) this.basketTrayOpen = false;
        },

        removeFromBasket(term) {
          const norm = String(term || '').trim().toLowerCase();
          this.removeKeywordsFromBasket([term]);
          this.selectedClusterKeywords = (this.selectedClusterKeywords || []).filter((k) => String(k || '').trim().toLowerCase() !== norm);
          if (typeof this._syncSelectedClusterSet === 'function') this._syncSelectedClusterSet();
        },

        clearBasket() {
          this.clusterBasket = [];
          this.selectedClusterKeywords = [];
          this.basketClusterProvenance = {};
          this._syncBasketSet();
          if (typeof this._syncSelectedClusterSet === 'function') this._syncSelectedClusterSet();
          this.collapseBasketChips();
          this.basketTrayOpen = false;
        },

        _resolveBasketClusterProvenance(terms) {
          const list = Array.isArray(terms) ? terms : [];
          if (list.length === 0) return { allFromSameCluster: false, sourceClusterId: null };
          const prov = this.basketClusterProvenance || {};
          const activeCid = Number(this.activeCluster?.id) > 0 ? Number(this.activeCluster.id) : null;
          const loadedSet = new Set((Array.isArray(this.activeCluster?.keywords) ? this.activeCluster.keywords : []).map((k) => String(k?.keyword || '').trim().toLowerCase()).filter(Boolean));
          let missingCount = 0;
          const clusterCounts = new Map();
          for (const t of list) {
            const norm = String(t || '').trim().toLowerCase();
            if (!norm) continue;
            const cid = Number(prov[norm]) > 0 ? Number(prov[norm]) : (activeCid && loadedSet.has(norm) ? activeCid : null);
            if (cid) clusterCounts.set(cid, (clusterCounts.get(cid) || 0) + 1);
            else missingCount++;
          }
          if (clusterCounts.size === 0) return { allFromSameCluster: false, sourceClusterId: null };
          let topCid = null;
          let topCount = 0;
          for (const [cid, cnt] of clusterCounts.entries()) {
            if (cnt > topCount) { topCid = cid; topCount = cnt; }
          }
          return {
            allFromSameCluster: missingCount === 0 && clusterCounts.size === 1,
            sourceClusterId: topCid
          };
        },

        _areKeywordsFromActiveCluster(terms) {
          return this._resolveBasketClusterProvenance(terms).allFromSameCluster;
        },

        findExistingFolderByName(rawName, conflictObj = null) {
          const norm = String(rawName || '').trim().toLowerCase();
          if (!norm) return null;
          const hit = (this.foldersList || []).find((f) => String(f?.name || '').trim().toLowerCase() === norm);
          if (hit) return hit;
          if (conflictObj && String(conflictObj.name || '').trim().toLowerCase() === norm) return conflictObj;
          return null;
        },

        _ensureFolderInList(folder) {
          if (!folder || !Number(folder.id)) return;
          const fid = String(folder.id);
          if (!(this.foldersList || []).some((f) => String(f?.id) === fid)) {
            this.foldersList = [...(this.foldersList || []), { id: Number(folder.id), name: String(folder.name || ('Campaign #' + fid)) }];
          }
        },

        extractFolderConflictFromError(err, fallbackName = '') {
          const d = err?.data && typeof err.data === 'object' ? err.data : {};
          const code = String(err?.code || d.code || d.error || '').toUpperCase();
          if (Number(err?.status) !== 409 && code !== 'FOLDER_NAME_EXISTS') return null;
          const ef = d.existing_folder || (d.existing_folder_id ? { id: d.existing_folder_id, name: fallbackName } : null);
          if (ef && Number(ef.id) > 0) return { id: Number(ef.id), name: String(ef.name || fallbackName).trim() };
          return { id: null, name: String(fallbackName || '').trim() };
        },

        getBasketDuplicateFolder() {
          if (this.basketCampaignForm.mode !== 'new') return null;
          return this.findExistingFolderByName(this.basketCampaignForm.newName, this.basketCampaignConflict);
        },

        switchBasketToExistingFolder(folder) {
          if (!folder?.id) return;
          this._ensureFolderInList(folder);
          this.basketCampaignForm.mode = 'existing';
          this.basketCampaignForm.existingFolderId = String(folder.id);
          this.basketCampaignConflict = null;
          this.onBasketExistingFolderChange();
        },

        getPromoteDuplicateFolder() {
          if (this.promoteForm.folderId !== '__create_new__') return null;
          return this.findExistingFolderByName(this.promoteForm.newFolderName, this.promoteCampaignConflict);
        },

        switchPromoteToExistingFolder(folder) {
          if (!folder?.id) return;
          this._ensureFolderInList(folder);
          this.promoteForm.folderId = String(folder.id);
          this.promoteForm.newFolderName = '';
          this.promoteCampaignConflict = null;
        },

        getQuickCampaignDuplicateFolder() {
          return this.findExistingFolderByName(this.quickCampaignName, this.quickCampaignConflict);
        },

        switchQuickCampaignToExisting(folder) {
          if (!folder?.id) return;
          this._ensureFolderInList(folder);
          const idStr = String(folder.id);
          if (this.quickCampaignTarget === 'promote') this.promoteForm.folderId = idStr;
          else this.targetCampaignFolderId = idStr;
          this.quickCampaignConflict = null;
          this.quickCampaignModalOpen = false;
        },

        getBasketActiveSurfacesCount() {
          const s = this.basketCampaignForm?.surfaces || {};
          return ['search', 'idea_page', 'boards', 'home_feed'].filter((k) => Boolean(s[k])).length;
        },

        _wsDefaultSerpTopN() {
          const raw = Number(this.workspaceSettings?.default_serp_top_n ?? 25);
          return Number.isFinite(raw) ? Math.min(50, Math.max(5, Math.round(raw))) : 25;
        },

        setBasketCampaignMode(mode) {
          this.basketCampaignForm.mode = mode === 'new' ? 'new' : 'existing';
          this.basketCampaignConflict = null;
          this.onBasketExistingFolderChange();
        },

        onBasketExistingFolderChange() {
          const wsDef = this._wsDefaultSerpTopN();
          if (this.basketCampaignForm.mode === 'new') { this.basketCampaignForm.serpTopN = wsDef; return; }
          const fid = String(this.basketCampaignForm.existingFolderId || '').trim();
          const fTop = Number(((this.foldersList || []).find((f) => String(f?.id) === fid) || null)?.serp_top_n);
          this.basketCampaignForm.serpTopN = (Number.isFinite(fTop) && fTop >= 5 && fTop <= 50) ? Math.round(fTop) : wsDef;
        },

        syncBasketCampaignDefaults() {
          const et = this.workspaceSettings?.extraction_targets || {};
          const hp = this.huntPaths || {};
          this.basketCampaignForm.serpTopN = this._wsDefaultSerpTopN();
          this.basketCampaignForm.trackTopNDaily = true;
          this.basketCampaignForm.extractNewbornPins = true;
          this.basketCampaignForm.guestOnlyDiscovery = Boolean(this.guestOnlyDiscovery);
          this.basketCampaignConflict = null;
          this.basketCampaignForm.surfaces = {
            search: hp.search ? Boolean(hp.search.enabled) : (et.search?.enabled !== false),
            idea_page: hp.idea_page ? Boolean(hp.idea_page.enabled) : (et.idea_page?.enabled !== false),
            boards: hp.boards ? Boolean(hp.boards.enabled) : (et.boards?.enabled !== false),
            home_feed: hp.home_feed ? Boolean(hp.home_feed.enabled) : Boolean(et.home_feed?.enabled)
          };
        },

        toggleBasketSurface(key) {
          if (!this.basketCampaignForm.surfaces) this.syncBasketCampaignDefaults();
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
          this._basketIntakeIdem = null;
          this.campaignModalKeywords = clean;
          this.campaignModalFromBasket = Boolean(fromBasket);
          this.campaignModalFromCluster = this._areKeywordsFromActiveCluster(clean);
          const defaultSeedName = this.decodeText(this.activeCluster?.seed_keyword || this.huntInput || clean[0] || 'New Campaign').trim();
          this.basketCampaignForm.newName = defaultSeedName.slice(0, 60);
          const folders = Array.isArray(this.foldersList) ? this.foldersList : [];
          if (this.scopedFolderId) {
            this.basketCampaignForm.mode = 'existing';
            this.basketCampaignForm.existingFolderId = String(this.scopedFolderId);
            this.onBasketExistingFolderChange();
          } else if (folders.length > 0) {
            this.basketCampaignForm.mode = 'existing';
            const cur = String(this.basketCampaignForm.existingFolderId || '').trim();
            const exists = cur && folders.some((f) => String(f.id) === cur);
            this.basketCampaignForm.existingFolderId = exists ? cur : String(folders[0].id);
            this.onBasketExistingFolderChange();
          } else {
            this.basketCampaignForm.mode = 'new';
            this.basketCampaignForm.existingFolderId = '';
          }
          this.basketCampaignModalOpen = true;
        },

        isBasketCampaignFormValid() {
          if (this.basketCampaignForm.extractNewbornPins && this.getBasketActiveSurfacesCount() === 0) return false;
          if (this.basketCampaignForm.mode === 'new') {
            return Boolean(String(this.basketCampaignForm.newName || '').trim()) && !this.getBasketDuplicateFolder();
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

        _formatBasketIntakeOutcomeToast(intakeData, count, { runSerp, extractNewborn }) {
          const notes = [];
          const serpArr = Array.isArray(intakeData?.serp_results) ? intakeData.serp_results : [];
          for (const sr of serpArr) {
            if (sr?.skipped) notes.push('SERP skipped (' + (sr.reason || 'paused') + ')');
            else if (sr?.error) notes.push('SERP error (' + sr.error + ')');
          }
          if (intakeData?.newborn_run?.skipped) notes.push('Newborn skipped (' + (intakeData.newborn_run.reason || 'paused') + ')');
          else if (intakeData?.newborn_run?.error) notes.push('Newborn error (' + intakeData.newborn_run.error + ')');
          if (Array.isArray(intakeData?.preflight_warnings)) {
            for (const w of intakeData.preflight_warnings) { if (w) notes.push(String(w)); }
          }
          if (Array.isArray(intakeData?.expansions_summary?.errors) && intakeData.expansions_summary.errors.length > 0) {
            notes.push('Expansion note (' + intakeData.expansions_summary.errors[0] + ')');
          }
          if (notes.length > 0) {
            return { message: 'Saved ' + count + ' keyword(s) with notes: ' + notes.join('; '), type: 'warning' };
          }
          if (!runSerp && !extractNewborn) {
            return { message: 'Saved ' + count + ' keyword(s) to Campaign (no crawls queued).', type: 'info' };
          }
          const mode = String(intakeData?.execution_mode || this.workspaceSettings?.execution_mode || 'fleet').toLowerCase();
          const anyQueued = Boolean(intakeData?.newborn_run?.queued || intakeData?.newborn_run?.run?.id || serpArr.some((s) => s?.dispatched || s?.queued));
          if (mode === 'direct' && !anyQueued) {
            return { message: 'Completed direct intake for ' + count + ' keyword(s) in Campaign.', type: 'success' };
          }
          return { message: 'Queued intake for ' + count + ' keyword(s) in Campaign.', type: 'success' };
        },

        async submitBasketToCampaign() {
          const sourceList = (Array.isArray(this.campaignModalKeywords) && this.campaignModalKeywords.length > 0)
            ? this.campaignModalKeywords
            : this.clusterBasket;
          const keywords = Array.from(new Set(sourceList.map((k) => String(k || '').trim()).filter(Boolean)));
          if (keywords.length === 0 || this.isSubmittingBasketCampaign || !this.isBasketCampaignFormValid()) return;
          if (keywords.length > 500) {
            this.toast('Maximum 500 keywords allowed per campaign intake batch (received ' + keywords.length + ').', 'warning');
            return;
          }
          const isNewFolderMode = this.basketCampaignForm.mode === 'new';
          const newName = isNewFolderMode ? String(this.basketCampaignForm.newName || '').trim() : '';
          this.isSubmittingBasketCampaign = true;
          this.basketCampaignConflict = null;
          try {
            let inheritedTopN = this._wsDefaultSerpTopN();
            let folderId = null;
            let createFolderPayload = null;
            if (!isNewFolderMode) {
              const rawExisting = String(this.basketCampaignForm.existingFolderId || '').trim();
              const parsedId = rawExisting ? Number(rawExisting) : 0;
              if (!Number.isInteger(parsedId) || parsedId <= 0) throw new Error('Select a target campaign before saving.');
              folderId = parsedId;
              const fTop = Number(((this.foldersList || []).find((f) => String(f?.id) === rawExisting) || null)?.serp_top_n);
              if (Number.isFinite(fTop) && fTop >= 5 && fTop <= 50) inheritedTopN = Math.round(fTop);
            }
            const rawTopN = Number(this.basketCampaignForm.serpTopN);
            const clampedTopN = (this.basketCampaignForm.serpTopN != null && this.basketCampaignForm.serpTopN !== '' && Number.isFinite(rawTopN))
              ? Math.min(50, Math.max(5, Math.round(rawTopN)))
              : inheritedTopN;
            const hasTopNOverride = clampedTopN !== inheritedTopN;
            if (isNewFolderMode) {
              if (!newName) throw new Error('Campaign name is required.');
              createFolderPayload = { name: newName, serp_top_n: hasTopNOverride ? clampedTopN : null };
            }
            const extractNewborn = Boolean(this.basketCampaignForm.extractNewbornPins !== false);
            const runSerp = Boolean(this.basketCampaignForm.trackTopNDaily);
            const prov = this._resolveBasketClusterProvenance(keywords);
            const rawSurfaces = this.basketCampaignForm.surfaces || {};
            const surfaces = { search: Boolean(rawSurfaces.search), idea_page: Boolean(rawSurfaces.idea_page), boards: Boolean(rawSurfaces.boards), home_feed: Boolean(rawSurfaces.home_feed) };
            const bodyJson = JSON.stringify({
              keywords,
              ...(createFolderPayload ? { create_folder: createFolderPayload, strict_create: true } : { folder_id: folderId }),
              country: this.selectedCountry || 'US',
              ...(hasTopNOverride ? { serp_top_n: clampedTopN } : {}),
              capsule_mode: this.capsuleMode || 'smart_compound',
              execution_mode: this.workspaceSettings?.execution_mode || 'fleet',
              guest_only_discovery: Boolean(this.basketCampaignForm.guestOnlyDiscovery),
              run_expansion: !prov.allFromSameCluster,
              ...(prov.sourceClusterId ? { source_cluster_id: prov.sourceClusterId } : {}),
              run_serp: runSerp,
              extract_newborn_pins: extractNewborn,
              run_newborn: extractNewborn,
              surfaces
            });
            const idemKey = (this._basketIntakeIdem && this._basketIntakeIdem.sig === bodyJson)
              ? this._basketIntakeIdem.key
              : (window.PAE?.generateIdempotencyKey ? window.PAE.generateIdempotencyKey('basket') : ('basket_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)));
            this._basketIntakeIdem = { sig: bodyJson, key: idemKey };
            const { data: intakeData } = await this.apiJson('/api/keywords/intake', {
              method: 'POST', timeout: 45000, headers: { 'Idempotency-Key': idemKey }, body: bodyJson
            });
            this._basketIntakeIdem = null;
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
            const outcome = this._formatBasketIntakeOutcomeToast(intakeData, keywords.length, { runSerp, extractNewborn });
            this.toast(outcome.message, outcome.type);
          } catch (err) {
            const conflict = isNewFolderMode ? this.extractFolderConflictFromError(err, newName) : null;
            if (conflict) {
              this.basketCampaignConflict = conflict;
              this._ensureFolderInList(conflict);
              this.toast(err.message || ('Campaign "' + newName + '" already exists.'), 'warning');
              return;
            }
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Campaign save failed: ' + err.message, 'error');
          } finally {
            this.isSubmittingBasketCampaign = false;
          }
        },
  `;
}
