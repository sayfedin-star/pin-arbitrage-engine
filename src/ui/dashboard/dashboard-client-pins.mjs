/**
 * src/ui/dashboard/dashboard-client-pins.mjs
 *
 * Account Studio Tab 2: Account Pins (`All Account Pins` <-> `Tracked Daily`),
 * Power Filter Bar helpers, Gmail-style `Select All Filtered (N pins)` enrollment
 * (with `include_curators` / `scope: 'ecosystem'` parity) via `POST /api/creators/tracked-pins/bulk`,
 * and tracked pin unenrollment. Strictly < 418 NL.
 */

export function getDashboardClientPinsMembers() {
  return `        switchAccountPinsMode(mode) {
          this.creatorPinsViewMode = mode === 'tracked' ? 'tracked' : 'all';
          this.clearSelectedCreatorPins();
          if (this.creatorPinsViewMode === 'tracked') {
            this.activeCreatorTrackedPinsPage = 1;
            this.fetchCreatorTrackedPins();
          } else {
            this.fetchCreatorAllPins();
          }
        },

        applyPinAgePreset(maxDays) {
          this.pinFilterMinAge = '';
          this.pinFilterMaxAge = String(maxDays);
          this.activeCreatorAllPinsPage = 1;
          this.selectAllFilteredMode = false;
          this.fetchCreatorAllPins();
        },

        resetAccountPinFilters() {
          this.creatorAllPinSearch = '';
          this.creatorAllPinBoard = '';
          this.creatorAllPinMinSaves = 0;
          this.creatorAllPinSort = 'saves_desc';
          this.pinFilterMinAge = '';
          this.pinFilterMaxAge = '';
          this.pinFilterMinSaves = '';
          this.pinFilterMinRepins = '';
          this.pinFilterMinVelocity = '';
          this.pinFilterLinkState = 'all';
          this.activeCreatorAllPinsPage = 1;
          this.clearSelectedCreatorPins();
          this.fetchCreatorAllPins();
        },

        _parsePinFilterNum(val) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.parseOptionalFiniteNumber === 'function') {
            return window.PAE.parseOptionalFiniteNumber(val);
          }
          if (typeof this._optFiniteNum === 'function') return this._optFiniteNum(val);
          if (val === null || val === undefined || typeof val === 'boolean' || (typeof val === 'string' && val.trim() === '')) return null;
          const n = Number(val);
          return Number.isFinite(n) ? n : null;
        },

        _resolvePinFilterMinSaves() {
          const explicit = this._parsePinFilterNum(this.pinFilterMinSaves);
          if (explicit !== null) return explicit >= 0 ? explicit : null;
          const preset = this._parsePinFilterNum(this.creatorAllPinMinSaves);
          return preset !== null && preset > 0 ? preset : null;
        },

        buildPinFilterPayload() {
          const filters = {};
          const minAge = this._parsePinFilterNum(this.pinFilterMinAge);
          const maxAge = this._parsePinFilterNum(this.pinFilterMaxAge);
          const minSaves = this._resolvePinFilterMinSaves();
          const minRepins = this._parsePinFilterNum(this.pinFilterMinRepins);
          const minVel = this._parsePinFilterNum(this.pinFilterMinVelocity);
          if (minAge !== null && minAge >= 0) filters.min_age_days = minAge;
          if (maxAge !== null && maxAge >= 0) filters.max_age_days = maxAge;
          if (minSaves !== null) filters.min_saves = minSaves;
          if (minRepins !== null && minRepins >= 0) filters.min_repins = minRepins;
          if (minVel !== null) filters.min_velocity_24h = minVel;
          if (this.pinFilterLinkState && this.pinFilterLinkState !== 'all') {
            filters.link_state = this.pinFilterLinkState;
          }
          if (this.creatorAllPinSearch && this.creatorAllPinSearch.trim()) {
            filters.q = this.creatorAllPinSearch.trim();
          }
          if (this.creatorAllPinBoard && this.creatorAllPinBoard.trim()) {
            const trimmedBoard = this.creatorAllPinBoard.trim();
            filters.board = trimmedBoard;
            const matchedBoard = (this.activeCreatorBoards || []).find(
              b => (b.name || '').toLowerCase() === trimmedBoard.toLowerCase()
            );
            if (matchedBoard && matchedBoard.board_id) {
              filters.board_id = String(matchedBoard.board_id);
            }
          }
          if (this.includeCurators) {
            filters.include_curators = true;
            filters.scope = 'ecosystem';
          }
          return filters;
        },

        isPinSelected(pinId) {
          if (!pinId) return false;
          return this.selectedCreatorPinIds.includes(String(pinId));
        },

        togglePinSelection(pinId) {
          if (!pinId) return;
          this.selectAllFilteredMode = false;
          const s = String(pinId);
          const idx = this.selectedCreatorPinIds.indexOf(s);
          if (idx >= 0) this.selectedCreatorPinIds.splice(idx, 1);
          else this.selectedCreatorPinIds.push(s);
        },

        toggleSelectAllVisiblePins(checked) {
          this.selectAllFilteredMode = false;
          if (!checked) {
            this.selectedCreatorPinIds = [];
            return;
          }
          const ids = (this.filteredAccountPins || []).map(p => String(p.pin_id || '')).filter(Boolean);
          this.selectedCreatorPinIds = Array.from(new Set(ids));
        },

        selectAllFilteredPins() {
          if (typeof this.hasActiveCreatorFullSweep === 'function' && !this.hasActiveCreatorFullSweep()) {
            this.selectAllFilteredMode = false;
            this.showToast('Upgrade to Full Sweep to enroll all filtered catalog pins.', 'warning');
            return;
          }
          this.selectAllFilteredMode = true;
          const ids = (this.filteredAccountPins || []).map(p => String(p.pin_id || '')).filter(Boolean);
          this.selectedCreatorPinIds = Array.from(new Set(ids));
        },

        clearSelectedCreatorPins() {
          this.selectedCreatorPinIds = [];
          this.selectAllFilteredMode = false;
        },

        async fetchCreatorAllPins(_steppedBack = false) {
          if (!this.activeCreator) return;
          const req = this._nextGate('creator_pins');
          this.isLoadingAllPins = true;
          try {
            const handle = this.cleanHandle(this.activeCreator.username);
            const numericId = this.getNumericCreatorId(this.activeCreator);
            if (!numericId && !handle) return;
            const limit = Math.max(1, Number(this.activeCreatorAllPinsLimit) || 10);
            const page = Math.max(1, Number(this.activeCreatorAllPinsPage) || 1);
            const p = new URLSearchParams();
            if (numericId) p.set('id', String(numericId));
            if (handle) p.set('username', handle);
            if (this.creatorAllPinSearch && this.creatorAllPinSearch.trim()) p.set('search', this.creatorAllPinSearch.trim());
            if (this.creatorAllPinBoard && this.creatorAllPinBoard.trim()) {
              const trimmedBoard = this.creatorAllPinBoard.trim();
              p.set('board', trimmedBoard);
              const matchedBoard = (this.activeCreatorBoards || []).find(b => (b.name || '').toLowerCase() === trimmedBoard.toLowerCase());
              if (matchedBoard && matchedBoard.board_id) p.set('board_id', String(matchedBoard.board_id));
            }
            const minAge = this._parsePinFilterNum(this.pinFilterMinAge);
            const maxAge = this._parsePinFilterNum(this.pinFilterMaxAge);
            const minSaves = this._resolvePinFilterMinSaves();
            const minRepins = this._parsePinFilterNum(this.pinFilterMinRepins);
            const minVel = this._parsePinFilterNum(this.pinFilterMinVelocity);
            if (minAge !== null && minAge >= 0) p.set('min_age_days', String(minAge));
            if (maxAge !== null && maxAge >= 0) p.set('max_age_days', String(maxAge));
            if (minSaves !== null) p.set('min_saves', String(minSaves));
            if (minRepins !== null && minRepins >= 0) p.set('min_repins', String(minRepins));
            if (minVel !== null) p.set('min_velocity', String(minVel));
            if (this.pinFilterLinkState && this.pinFilterLinkState !== 'all') p.set('link_filter', this.pinFilterLinkState);
            if (this.creatorAllPinSort) p.set('sort', this.creatorAllPinSort);
            p.set('scope', this.includeCurators ? 'ecosystem' : 'official');
            p.set('include_curators', this.includeCurators ? 'true' : 'false');
            p.set('page', page);
            p.set('limit', String(limit));
            const res = await this.paeApiJson('/api/creators/all-pins?' + p.toString(), req.signal ? { signal: req.signal } : {});
            if (res.aborted || !req.isCurrent()) return;
            if (res.ok) {
              const data = res.data || {};
              const pins = Array.isArray(data.pins) ? data.pins : [];
              const total = Number(data.total || 0);
              const step = !_steppedBack && typeof this.paeStepBackIfEmptyPage === 'function' ? this.paeStepBackIfEmptyPage({ itemsLength: pins.length, total, page, pageSize: limit }) : null;
              if (step?.shouldRetry) { this.activeCreatorAllPinsPage = step.nextPage; return await this.fetchCreatorAllPins(true); }
              this.activeCreatorAllPins = this.freezeRows(pins);
              this.activeCreatorAllPinsTotal = total;
              this.activeCreatorCatalogTotal = data.catalog_total ?? data.total ?? 0;
              this.activeCreatorAllPinsPage = data.page || 1;
              this.activeCreatorAllPinsTotalPages = data.total_pages || 1;
              if (data.boards) this.activeCreatorAllPinsBoards = data.boards;
            }
          } finally {
            if (req.isCurrent()) { this.isLoadingAllPins = false; this._refreshIcons(); }
          }
        },

        isTrackedPinSelected(pinId) {
          if (!pinId) return false;
          return Array.isArray(this.selectedTrackedPinIds) && this.selectedTrackedPinIds.includes(String(pinId));
        },

        toggleTrackedPinSelection(pinId) {
          if (!pinId) return;
          const s = String(pinId);
          const next = Array.isArray(this.selectedTrackedPinIds) ? [...this.selectedTrackedPinIds] : [];
          const idx = next.indexOf(s);
          if (idx >= 0) next.splice(idx, 1);
          else next.push(s);
          this.selectedTrackedPinIds = next;
        },

        toggleSelectAllTrackedPins(checked) {
          if (!checked) { this.selectedTrackedPinIds = []; return; }
          this.selectedTrackedPinIds = Array.from(new Set((this.activeCreatorTrackedPins || []).map(p => String(p.pin_id || '')).filter(Boolean)));
        },

        clearSelectedTrackedPins() { this.selectedTrackedPinIds = []; },

        async bulkRemoveSelectedTrackedPins() {
          if (!Array.isArray(this.selectedTrackedPinIds) || this.selectedTrackedPinIds.length === 0) return;
          const ids = [...this.selectedTrackedPinIds];
          await this.removeTrackedPins(ids);
          this.selectedTrackedPinIds = [];
        },

        async fetchCreatorTrackedPins(_steppedBack = false) {
          if (!this.activeCreator) return;
          const handle = this.cleanHandle(this.activeCreator.username);
          const numericId = this.getNumericCreatorId(this.activeCreator);
          if (!numericId && !handle) return;
          const limit = Math.max(1, Number(this.activeCreatorTrackedPinsLimit) || 10);
          const page = Math.max(1, Number(this.activeCreatorTrackedPinsPage) || 1);
          const offset = (page - 1) * limit;
          this.isLoadingTrackedPins = true;
          let retrying = false;
          try {
            const p = new URLSearchParams();
            if (numericId) p.set('competitor_id', String(numericId));
            if (handle) p.set('username', handle);
            p.set('limit', String(limit));
            p.set('offset', String(offset));
            if (this.trackedPinsEnrollmentFilter && this.trackedPinsEnrollmentFilter !== 'all') p.set('enrollment_filter', this.trackedPinsEnrollmentFilter);
            if (this.trackedPinsSearch && this.trackedPinsSearch.trim()) p.set('q', this.trackedPinsSearch.trim());
            if (this.trackedPinsSort) p.set('sort', this.trackedPinsSort);
            const res = await this.paeApiJson('/api/creators/tracked-pins?' + p.toString());
            if (res.ok) {
              const data = res.data || {};
              const items = Array.isArray(data.items) ? data.items : [];
              const total = Number(data.total ?? items.length);
              const step = !_steppedBack && typeof this.paeStepBackIfEmptyPage === 'function' ? this.paeStepBackIfEmptyPage({ itemsLength: items.length, total, page, pageSize: limit, offset }) : null;
              if (step?.shouldRetry) { retrying = true; this.activeCreatorTrackedPinsPage = step.nextPage; return await this.fetchCreatorTrackedPins(true); }
              this.activeCreatorTrackedPins = this.freezeRows(items);
              this.activeCreatorTrackedPinsTotal = total;
              this.activeCreatorTrackedPinsTotalPages = Math.max(1, Number(data.total_pages || Math.ceil(total / limit)));
              this.selectedTrackedPinIds = [];
            }
          } finally {
            if (!retrying) { this.isLoadingTrackedPins = false; this._refreshIcons(); }
          }
        },

        async bulkTrackCreatorPins() {
          if (!this.activeCreator || this.isBulkTrackingPins) return;
          const handle = this.cleanHandle(this.activeCreator.username);
          const compId = this.getNumericCreatorId(this.activeCreator);
          const isFilterMode = Boolean(this.selectAllFilteredMode);
          if (isFilterMode && typeof this.hasActiveCreatorFullSweep === 'function' && !this.hasActiveCreatorFullSweep()) {
            this.selectAllFilteredMode = false;
            this.showToast('Upgrade to Full Sweep to enroll filtered catalog pins.', 'warning');
            return;
          }
          if (!isFilterMode && this.selectedCreatorPinIds.length === 0) return;

          this.isBulkTrackingPins = true;
          try {
            const body = isFilterMode
              ? {
                  ...(compId ? { competitor_id: compId } : {}),
                  username: handle,
                  mode: 'filter',
                  include_curators: Boolean(this.includeCurators),
                  scope: this.includeCurators ? 'ecosystem' : 'official',
                  filters: this.buildPinFilterPayload()
                }
              : {
                  ...(compId ? { competitor_id: compId } : {}),
                  username: handle,
                  mode: 'ids',
                  pin_ids: [...this.selectedCreatorPinIds]
                };

            const res = await this.paeApiJson('/api/creators/tracked-pins/bulk', { method: 'POST', json: body });
            if (res.ok) {
              this.showToast('Enrolled ' + this.formatNumberSafe(res.data?.enrolled_count) + ' pin(s) for daily tracking.', 'success');
              this.clearSelectedCreatorPins();
              await Promise.all([this.fetchCreatorAllPins(), this.fetchCreatorTrackedPins()]);
            } else if (!res.aborted) {
              this.showToast(res.data?.error || res.data?.message || res.error || 'Could not enroll pins for daily tracking.', 'error');
            }
          } finally {
            this.isBulkTrackingPins = false;
          }
        },

        async toggleSingleTrackedPin(pin) {
          if (!pin || !pin.pin_id || !this.activeCreator) return;
          const pinId = String(pin.pin_id);
          if (pin.is_tracked) {
            await this.removeTrackedPins([pinId]);
            return;
          }
          const handle = this.cleanHandle(this.activeCreator.username);
          const compId = this.getNumericCreatorId(this.activeCreator);
          const res = await this.paeApiJson('/api/creators/tracked-pins/bulk', {
            method: 'POST',
            json: { ...(compId ? { competitor_id: compId } : {}), username: handle, mode: 'ids', pin_ids: [pinId] }
          });
          if (res.ok) {
            if (!Object.isFrozen(pin)) pin.is_tracked = true;
            this.activeCreatorAllPins = this.freezeRows(
              (this.activeCreatorAllPins || []).map(p => (String(p.pin_id) === pinId ? { ...p, is_tracked: true } : p))
            );
            this.activeCreatorTrackedPinsTotal = Number(this.activeCreatorTrackedPinsTotal || 0) + (res.data?.enrolled_count > 0 ? 1 : 0);
            this.showToast('Pin enrolled for daily tracking.', 'success');
            this.fetchCreatorTrackedPins();
          } else if (!res.aborted) {
            this.showToast(res.data?.error || res.error || 'Could not track pin.', 'error');
          }
        },

        async removeTrackedPins(pinIds) {
          if (!this.activeCreator || !Array.isArray(pinIds) || pinIds.length === 0) return;
          const handle = this.cleanHandle(this.activeCreator.username);
          const compId = this.getNumericCreatorId(this.activeCreator);
          const res = await this.paeApiJson('/api/creators/tracked-pins', {
            method: 'DELETE',
            json: { ...(compId ? { competitor_id: compId } : {}), username: handle, pin_ids: pinIds }
          });
          if (res.ok) {
            const drop = new Set(pinIds.map(String));
            this.activeCreatorTrackedPins = this.freezeRows(this.activeCreatorTrackedPins.filter(tp => !drop.has(String(tp.pin_id))));
            this.selectedTrackedPinIds = (this.selectedTrackedPinIds || []).filter(id => !drop.has(String(id)));
            this.activeCreatorAllPins = this.freezeRows(this.activeCreatorAllPins.map(p => (drop.has(String(p.pin_id)) ? { ...p, is_tracked: false } : p)));
            this.activeCreatorTrackedPinsTotal = Math.max(0, Number(this.activeCreatorTrackedPinsTotal || 0) - Number(res.data?.removed_count || pinIds.length));
            const lim = Math.max(1, Number(this.activeCreatorTrackedPinsLimit) || 10);
            this.activeCreatorTrackedPinsTotalPages = Math.max(1, Math.ceil(this.activeCreatorTrackedPinsTotal / lim));
            if (this.activeCreatorTrackedPins.length === 0 && this.activeCreatorTrackedPinsTotal > 0 && this.activeCreatorTrackedPinsPage > 1) {
              this.activeCreatorTrackedPinsPage = Math.max(1, this.activeCreatorTrackedPinsPage - 1);
              this.fetchCreatorTrackedPins();
            }
            this.showToast('Stopped daily tracking for ' + (res.data?.removed_count || pinIds.length) + ' pin(s).', 'info');
          } else if (!res.aborted) {
            this.showToast(res.data?.error || res.error || 'Could not remove tracked pin.', 'error');
          }
        },

        async clearAllTrackedPins() {
          if (!this.activeCreator) return;
          const confirmed = await this.confirmAction('Stop daily tracking for all enrolled pins of @' + this.cleanHandle(this.activeCreator.username) + '?', {
            title: 'Clear Tracked Daily Pins',
            confirmLabel: 'Clear All',
            danger: true
          });
          if (!confirmed) return;
          const handle = this.cleanHandle(this.activeCreator.username);
          const compId = this.getNumericCreatorId(this.activeCreator);
          const res = await this.paeApiJson('/api/creators/tracked-pins', {
            method: 'DELETE',
            json: { ...(compId ? { competitor_id: compId } : {}), username: handle, all_for_competitor: true }
          });
          if (res.ok) {
            this.activeCreatorTrackedPins = [];
            this.activeCreatorTrackedPinsTotal = 0;
            this.activeCreatorTrackedPinsPage = 1;
            this.activeCreatorTrackedPinsTotalPages = 1;
            this.activeCreatorAllPins = this.freezeRows(this.activeCreatorAllPins.map(p => ({ ...p, is_tracked: false })));
            this.showToast('Cleared all tracked daily pins.', 'info');
          } else if (!res.aborted) {
            this.showToast(res.data?.error || res.error || 'Could not clear tracked pins.', 'error');
          }
        }`;
}
