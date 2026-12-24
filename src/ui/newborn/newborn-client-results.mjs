/**
 * src/ui/newborn/newborn-client-results.mjs
 *
 * Tab 3 (Golden Pins Results) data loading, filtering, sorting, CSV export,
 * Pin Preview Dossier, Promotions (`POST /api/newborn/promote`), and Campaign Folders.
 */

export function getNewbornClientResultsJs() {
  return `
        _buildCandidatesQuery(limitOverride = null, offsetOverride = null) {
          const params = new URLSearchParams({
            limit: String(limitOverride != null ? limitOverride : this.candidatesPageSize),
            offset: String(offsetOverride != null ? offsetOverride : this.candidatesOffset),
            sort: this.filters.sort || 'repins'
          });
          if (this.scopedFolderId) params.set('folder_id', this.scopedFolderId);
          if (this.activeRunId) params.set('run_id', String(this.activeRunId));
          if (this.filters.ageScope !== 'all' && typeof this.getActiveMaxPinAgeDays === 'function') {
            params.set('max_age_days', String(this.getActiveMaxPinAgeDays()));
          }
          if (this.filters.linkFilter && this.filters.linkFilter !== 'all') params.set('link_filter', this.filters.linkFilter);
          if (this.filters.surface) params.set('surface', this.filters.surface);
          if (this.filters.repinFilter) params.set('repin_filter', this.filters.repinFilter);
          if (this.filters.annotation) params.set('annotation', this.filters.annotation);
          if (this.filters.search && this.filters.search.trim()) params.set('search', this.filters.search.trim());
          return params;
        },

        async loadCandidates(resetPage = false, _steppedBack = false) {
          if (resetPage === true) this.candidatesOffset = 0;
          this.isLoading = true;
          const signal = this._nextAbortSignal('candidates');
          try {
            const url = '/api/newborn/candidates?' + this._buildCandidatesQuery().toString();
            const pre = (typeof window !== 'undefined' && typeof window.__PAE_CONSUME_PRELOAD__ === 'function') ? await (window.__PAE_CONSUME_PRELOAD__(url) || Promise.resolve(null)).catch(() => null) : null;
            const { data } = (pre && pre.ok && pre.data) ? pre : await this.apiJson(url, { signal });
            const rawCandidates = Array.isArray(data?.candidates) ? data.candidates : [];
            const total = Number(data?.total ?? rawCandidates.length);
            const step = !_steppedBack && typeof this.paeStepBackIfEmptyPage === 'function'
              ? this.paeStepBackIfEmptyPage({ itemsLength: rawCandidates.length, total, pageSize: this.candidatesPageSize, offset: this.candidatesOffset })
              : null;
            if (step?.shouldRetry) { this.candidatesOffset = step.nextOffset; return await this.loadCandidates(false, true); }
            this.candidates = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function')
              ? window.PAE.freezeRows(rawCandidates)
              : rawCandidates;
            this.candidatesTotal = total;
            this.candidatesLoaded = true;
          } catch (err) {
            if (err && err.name !== 'AbortError' && !err.aborted) {
              this.toast('Failed to load Golden Pins: ' + err.message, 'error');
            }
          } finally {
            if (!signal || !signal.aborted) {
              this.isLoading = false;
            }
          }
        },

        onCandidateFilterChange() {
          this.selectedPinIds = [];
          this.loadCandidates(true);
        },

        setLinkFilter(mode) {
          const clean = (mode === 'linkless' || mode === 'linked') ? mode : 'all';
          if (this.filters.linkFilter === clean) return;
          this.filters.linkFilter = clean;
          this.onCandidateFilterChange();
        },

        setAgeScope(mode) {
          const clean = mode === 'all' ? 'all' : 'fresh';
          if (this.filters.ageScope === clean) return;
          this.filters.ageScope = clean;
          this.onCandidateFilterChange();
        },

        toggleColumnSort(col) {
          if (col === 'age') {
            this.filters.sort = this.filters.sort === 'fresh' ? 'age_desc' : 'fresh';
          } else if (col === 'repins') {
            this.filters.sort = this.filters.sort === 'repins' ? 'repins_asc' : 'repins';
          }
          this.loadCandidates(true);
        },

        selectAnnotationFilter(tag) {
          const clean = String(tag || '').trim();
          this.filters.annotation = (this.filters.annotation && this.filters.annotation.toLowerCase() === clean.toLowerCase()) ? '' : clean;
          this.onCandidateFilterChange();
        },

        candidatesRangeStart() {
          return this.candidatesTotal === 0 ? 0 : (this.candidatesOffset + 1);
        },

        candidatesRangeEnd() {
          return Math.min(this.candidatesTotal, this.candidatesOffset + this.candidates.length);
        },

        hasPrevCandidatesPage() {
          return this.candidatesOffset > 0;
        },

        hasNextCandidatesPage() {
          return (this.candidatesOffset + this.candidatesPageSize) < this.candidatesTotal;
        },

        prevCandidatesPage() {
          if (!this.hasPrevCandidatesPage()) return;
          this.candidatesOffset = Math.max(0, this.candidatesOffset - this.candidatesPageSize);
          this.loadCandidates(false);
        },

        nextCandidatesPage() {
          if (!this.hasNextCandidatesPage()) return;
          this.candidatesOffset += this.candidatesPageSize;
          this.loadCandidates(false);
        },

        changeCandidatesPageSize() {
          const n = Number(this.candidatesPageSize);
          this.candidatesPageSize = (n === 10 || n === 25 || n === 50) ? n : 10;
          this.loadCandidates(true);
        },

        getCandidatesCurrentPage() {
          const size = Math.max(1, Number(this.candidatesPageSize) || 10);
          return Math.floor(Math.max(0, Number(this.candidatesOffset) || 0) / size) + 1;
        },

        getCandidatesTotalPages() {
          const size = Math.max(1, Number(this.candidatesPageSize) || 10);
          return Math.max(1, Math.ceil((Number(this.candidatesTotal) || 0) / size));
        },

        setCandidatesPage(nextPage) {
          const size = Math.max(1, Number(this.candidatesPageSize) || 10);
          const totalPages = this.getCandidatesTotalPages();
          const safe = Math.max(1, Math.min(totalPages, Math.floor(Number(nextPage) || 1)));
          this.candidatesOffset = (safe - 1) * size;
          this.loadCandidates(false);
        },

        togglePinSelection(pinId) {
          this.selectedPinIds = typeof this.paeToggleSelectId === 'function'
            ? this.paeToggleSelectId(this.selectedPinIds, pinId)
            : (this.selectedPinIds.includes(pinId)
              ? this.selectedPinIds.filter((id) => id !== pinId)
              : [...this.selectedPinIds, pinId]);
        },

        toggleSelectAllPins(checked) {
          this.selectedPinIds = checked ? this.candidates.map((p) => p.pin_id) : [];
        },

        togglePinAnnotations(pinId) {
          this.expandedPinAnnotations = {
            ...this.expandedPinAnnotations,
            [pinId]: !this.expandedPinAnnotations[pinId]
          };
        },

        isPinAnnotationsExpanded(pinId) {
          return Boolean(this.expandedPinAnnotations[pinId]);
        },

        getVisiblePinAnnotationNames(pin, max = 3) {
          const all = this.extractPinAnnotationNames(pin);
          return this.isPinAnnotationsExpanded(pin.pin_id) ? all : all.slice(0, max);
        },

        getHiddenPinAnnotationCount(pin, max = 3) {
          return Math.max(0, this.extractPinAnnotationNames(pin).length - max);
        },

        async openDossier(pinId) {
          if (!pinId) return;
          this.dossierOpen = true;
          this.isLoadingDossier = true;
          this.dossierData = null;
          try {
            const { data } = await this.apiJson('/api/pins/' + encodeURIComponent(pinId));
            this.dossierData = (data && data.success !== false) ? data : null;
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Failed to load pin preview: ' + err.message, 'error');
          } finally {
            this.isLoadingDossier = false;
          }
        },

        async pullAccountReach(pinIds = [], refreshDossier = false) {
          const ids = Array.from(new Set((Array.isArray(pinIds) ? pinIds : [pinIds]).filter(Boolean)));
          if (ids.length === 0) return;
          if (ids.length > 1) this.isPullingBulkAccounts = true;
          ids.forEach((id) => { this.pullingAccountPins[id] = true; });
          try {
            await this.apiJson('/api/newborn/candidates/fetch-accounts', {
              method: 'POST',
              body: JSON.stringify({ pin_ids: ids })
            });
            await this.loadCandidates(false);
            if (refreshDossier && ids.length === 1) await this.openDossier(ids[0]);
            this.toast('Pulled creator account telemetry', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Account pull failed: ' + err.message, 'error');
          } finally {
            ids.forEach((id) => { delete this.pullingAccountPins[id]; });
            this.isPullingBulkAccounts = false;
          }
        },

        openPromoteModal(pinIds) {
          const ids = Array.from(new Set((Array.isArray(pinIds) ? pinIds : [pinIds]).filter(Boolean)));
          if (ids.length === 0) return;
          if (this._foldersListPartial && typeof this.ensureFoldersListLoaded === 'function') this.ensureFoldersListLoaded();
          this.promotePinIds = ids;
          this.promoteForm.newFolderName = '';
          this.promoteCampaignConflict = null;
          this.promoteForm.folderId = this.scopedFolderId || this.targetCampaignFolderId || (this.foldersList[0]?.id ? String(this.foldersList[0].id) : '');
          if (this.promoteForm.promoteKeyword && !this.promoteForm.folderId) this.promoteForm.folderId = '__create_new__';
          this.promoteModalOpen = true;
        },

        onPromoteKeywordToggle() {
          if (this.promoteForm.promoteKeyword && !this.promoteForm.folderId) {
            this.promoteForm.folderId = this.scopedFolderId || this.targetCampaignFolderId || (this.foldersList[0]?.id ? String(this.foldersList[0].id) : '__create_new__');
          }
        },

        isPromoteFormValid() {
          if (this.promoteForm.folderId === '__create_new__') {
            return Boolean(String(this.promoteForm.newFolderName || '').trim()) && !this.getPromoteDuplicateFolder();
          }
          if (this.promoteForm.promoteKeyword) {
            const fid = Number(this.promoteForm.folderId);
            return Number.isInteger(fid) && fid > 0;
          }
          return true;
        },

        async submitPromotePins() {
          if (this.promotePinIds.length === 0 || this.isPromoting || !this.isPromoteFormValid()) return;
          this.isPromoting = true;
          this.promoteCampaignConflict = null;
          const isCreateNew = this.promoteForm.folderId === '__create_new__';
          const newFolderName = isCreateNew ? String(this.promoteForm.newFolderName || '').trim() : '';
          try {
            const folderId = (!isCreateNew && this.promoteForm.folderId) ? Number(this.promoteForm.folderId) : null;
            const { data } = await this.apiJson('/api/newborn/promote', {
              method: 'POST',
              body: JSON.stringify({
                pin_ids: this.promotePinIds,
                ...(folderId ? { folder_id: folderId } : {}),
                ...(newFolderName ? { new_folder_name: newFolderName, strict_create: true } : {}),
                promote_to_daily_ssot: Boolean(this.promoteForm.promoteToDailySsot),
                promote_top_annotation_as_keyword: Boolean(this.promoteForm.promoteKeyword)
              })
            });
            this.promoteModalOpen = false;
            this.promoteForm.newFolderName = '';
            this.selectedPinIds = [];
            if (newFolderName) {
              window.PAE?.invalidateBootstrap?.('folders');
              await this.loadFoldersList();
            }
            const resolvedFolderId = Number(folderId || data?.pins?.folder_id || data?.folder_id || data?.folder?.id || 0);
            if (resolvedFolderId > 0 && typeof window !== 'undefined') window.PAE?.emitCampaignCountsUpdated?.({ folder_id: resolvedFolderId });
            await this.loadCandidates(false);
            this.toast('Enrolled ' + this.promotePinIds.length + ' pin(s) in daily tracking', 'success');
          } catch (err) {
            const conflict = newFolderName ? this.extractFolderConflictFromError(err, newFolderName) : null;
            if (conflict) { this.promoteCampaignConflict = conflict; this._ensureFolderInList(conflict); this.toast(err.message || ('Campaign "' + newFolderName + '" already exists.'), 'warning'); return; }
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Promote failed: ' + err.message, 'error');
          } finally {
            this.isPromoting = false;
          }
        },

        async stagePins(pinIds, nextStage) {
          const ids = Array.from(new Set((Array.isArray(pinIds) ? pinIds : [pinIds]).filter(Boolean)));
          if (ids.length === 0) return;
          try {
            await this.apiJson('/api/newborn/candidates/stage', {
              method: 'POST',
              body: JSON.stringify({ pin_ids: ids, stage: nextStage })
            });
            this.selectedPinIds = [];
            await this.loadCandidates(false);
            this.toast('Updated ' + ids.length + ' pin(s)', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Update failed: ' + err.message, 'error');
          }
        },

        async loadFoldersList() {
          const applyFolders = (list, isPartial = false) => {
            this.foldersList = Array.isArray(list) ? list : [];
            this._foldersListPartial = Boolean(isPartial);
            if (this.scopedFolderId) {
              const matched = this.foldersList.find((f) => String(f.id) === String(this.scopedFolderId)) || null;
              if (matched) this.activeFolder = this.activeFolder ? { ...matched, ...this.activeFolder } : matched;
            }
            if (!this.targetCampaignFolderId && this.foldersList.length > 0) this.targetCampaignFolderId = String(this.foldersList[0].id);
          };
          const boot = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function') ? window.PAE.getBootstrapSlice('folders') : null;
          const bootFolders = Array.isArray(boot?.folders) ? boot.folders : (Array.isArray(boot) ? boot : null);
          if (bootFolders !== null) {
            applyFolders(bootFolders, Boolean(boot?.partial));
            if (!boot?.partial) return;
          }
          try {
            const { data } = await this.apiJson('/api/folders?lite=true');
            applyFolders(Array.isArray(data?.folders) ? data.folders : [], false);
          } catch (_) {}
        },

        handleCampaignDropdownChange(target, value) {
          if (value !== '__create_new__') return;
          if (target === 'promote') { this.promoteForm.newFolderName = ''; this.promoteCampaignConflict = null; return; }
          this.quickCampaignTarget = target;
          this.quickCampaignName = '';
          this.quickCampaignConflict = null;
          this.quickCampaignModalOpen = true;
        },

        closeQuickCampaignModal() {
          this.quickCampaignModalOpen = false;
          this.quickCampaignConflict = null;
          if (this.targetCampaignFolderId === '__create_new__') this.targetCampaignFolderId = '';
          if (this.promoteForm.folderId === '__create_new__') this.promoteForm.folderId = '';
        },

        async submitQuickCreateCampaign() {
          const name = String(this.quickCampaignName || '').trim();
          if (!name || this.isCreatingQuickCampaign || this.getQuickCampaignDuplicateFolder()) return;
          this.isCreatingQuickCampaign = true;
          this.quickCampaignConflict = null;
          try {
            const { data } = await this.apiJson('/api/folders', { method: 'POST', body: JSON.stringify({ name }) });
            const newId = String(data?.folder?.id || data?.id || '');
            window.PAE?.invalidateBootstrap?.('folders');
            await this.loadFoldersList();
            if (newId) {
              if (this.quickCampaignTarget === 'promote') this.promoteForm.folderId = newId;
              else this.targetCampaignFolderId = newId;
            }
            this.quickCampaignModalOpen = false;
            this.toast('Campaign "' + name + '" created', 'success');
          } catch (err) {
            const conflict = this.extractFolderConflictFromError(err, name);
            if (conflict) { this.quickCampaignConflict = conflict; this._ensureFolderInList(conflict); this.toast(err.message || ('Campaign "' + name + '" already exists.'), 'warning'); return; }
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Create campaign failed: ' + err.message, 'error');
          } finally {
            this.isCreatingQuickCampaign = false;
          }
        },

        async sendSelectedNewbornPinsToCampaign() {
          const folderId = Number(this.targetCampaignFolderId);
          if (!Number.isInteger(folderId) || folderId <= 0 || this.selectedPinIds.length === 0) return;
          this.isSendingToCampaign = true;
          try {
            await this.apiJson('/api/newborn/promote', {
              method: 'POST',
              body: JSON.stringify({
                pin_ids: this.selectedPinIds,
                folder_id: folderId,
                promote_to_daily_ssot: true
              })
            });
            this.selectedPinIds = [];
            if (folderId > 0 && typeof window !== 'undefined') window.PAE?.emitCampaignCountsUpdated?.({ folder_id: folderId });
            await this.loadCandidates(false);
            this.toast('Sent selected pins to Campaign', 'success');
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.toast('Failed to send pins: ' + err.message, 'error');
          } finally {
            this.isSendingToCampaign = false;
          }
        },

        async exportAllCsv() {
          if (this.candidates.length === 0 || this.isExportingCsv) return;
          this.isExportingCsv = true;
          try {
            const rows = this.candidates.map((p) => ({
              pin_id: p.pin_id,
              title: this.decodeText(p.title || ''),
              domain: p.is_linkless ? 'No Link' : (p.clean_domain || ''),
              age_days: p.age_days ?? '',
              repin_count: p.repin_count ?? '',
              repin_per_day: p.repin_per_day ?? '',
              save_count: p.save_count ?? '',
              pin_url: 'https://www.pinterest.com/pin/' + p.pin_id + '/'
            }));
            if (typeof this.paeExportCsv === 'function') {
              this.paeExportCsv('discovery-golden-pins.csv', rows);
              this.toast('Exported ' + rows.length + ' pins to CSV', 'success');
            } else if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.downloadCsv === 'function') {
              window.PAE.downloadCsv('discovery-golden-pins.csv', rows);
              this.toast('Exported ' + rows.length + ' pins to CSV', 'success');
            }
          } finally {
            this.isExportingCsv = false;
          }
        },
  `;
}
