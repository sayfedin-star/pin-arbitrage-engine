/**
 * src/ui/dashboard/dashboard-client-boards.mjs
 *
 * Account Studio Tab 3 (Website Links + inline pin preview),
 * Tab 4 (Boards Intelligence + Sections modal + click-to-filter Account Pins),
 * and Dedicated Board Detail Page (`/:username/:board`) with true server pagination
 * (`limit`, `offset`, `board_kpis`). Strictly < 418 NL.
 */

export function getDashboardClientUrlsBoardsMembers() {
  return `        async fetchCreatorTopUrls() {
          if (!this.activeCreator) return;
          const req = this._nextGate('creator_urls');
          this.isLoadingTopUrls = true;
          try {
            const handle = this.cleanHandle(this.activeCreator.username);
            const numericId = this.getNumericCreatorId(this.activeCreator);
            if (!numericId && !handle) return;
            const p = new URLSearchParams();
            if (numericId) p.set('id', String(numericId));
            if (handle) p.set('username', handle);
            if (this.creatorTopUrlSearch) p.set('search', this.creatorTopUrlSearch.trim());
            if (this.creatorTopUrlSort) p.set('sort', this.creatorTopUrlSort);
            p.set('include_curators', this.includeCurators ? 'true' : 'false');
            p.set('page', this.creatorTopUrlsPage || 1);
            p.set('limit', String(Math.max(1, Number(this.creatorTopUrlsLimit) || 10)));

            const res = await this.paeApiJson('/api/creators/top-urls?' + p.toString(), req.signal ? { signal: req.signal } : {});
            if (res.aborted || !req.isCurrent()) return;
            if (res.ok) {
              const data = res.data || {};
              this.activeCreatorTopUrls = this.freezeRows(data.urls || []);
              this.creatorTopUrlsTotal = Number(data.total || 0);
              this.creatorTopUrlsPage = data.page || 1;
              this.creatorTopUrlsTotalPages = data.total_pages || 1;
            }
          } finally {
            if (req.isCurrent()) {
              this.isLoadingTopUrls = false;
              this._refreshIcons();
            }
          }
        },

        async toggleUrlPinsPreview(item) {
          if (!item || !item.clean_slug || !this.activeCreator) return;
          if (this.expandedUrlSlug === item.clean_slug) {
            this.expandedUrlSlug = '';
            this.expandedUrlPins = [];
            return;
          }
          this.expandedUrlSlug = item.clean_slug;
          this.expandedUrlPins = [];
          this.isLoadingUrlPins = true;
          try {
            const handle = this.cleanHandle(this.activeCreator.username);
            const numericId = this.getNumericCreatorId(this.activeCreator);
            if (!numericId && !handle) return;
            const p = new URLSearchParams();
            if (numericId) p.set('id', String(numericId));
            if (handle) p.set('username', handle);
            p.set('slug', item.clean_slug);
            if (item.domain) p.set('domain', item.domain);
            p.set('include_curators', this.includeCurators ? 'true' : 'false');
            p.set('limit', 30);

            const res = await this.paeApiJson('/api/creators/top-urls/pins?' + p.toString());
            if (res.ok) {
              this.expandedUrlPins = this.freezeRows(Array.isArray(res.data?.pins) ? res.data.pins : []);
            } else if (!res.aborted) {
              this.showToast(res.error || 'Could not load driving pins for this URL.', 'error');
            }
          } finally {
            this.isLoadingUrlPins = false;
            this._refreshIcons();
          }
        },

        async fetchCreatorBoards(creator = this.activeCreator, force = false) {
          if (!creator) return;
          const cleanUser = this.cleanHandle(creator.username);
          const numericId = this.getNumericCreatorId(creator);
          if (!numericId && !cleanUser) return;
          const sort = this.creatorBoardSort || 'pins_desc';
          const cacheKey = String(numericId || cleanUser.toLowerCase()) + ':' + cleanUser.toLowerCase() + ':' + sort;
          if (!force && this._clientCache?.boards?.has(cacheKey)) {
            this.activeCreatorBoards = this._clientCache.boards.get(cacheKey) || [];
            return;
          }
          const req = this._nextGate('creator_boards');
          this.isLoadingBoards = true;
          try {
            const p = new URLSearchParams();
            if (numericId) p.set('competitor_id', String(numericId));
            if (cleanUser) p.set('username', cleanUser);
            p.set('sort', sort);
            p.set('limit', '100');
            const res = await this.paeApiJson('/api/creators/boards?' + p.toString(), req.signal ? { signal: req.signal } : {});
            if (res.aborted || !req.isCurrent()) return;
            if (res.ok) {
              const data = res.data || {};
              const boards = this.freezeRows(data.boards || []);
              if (this._clientCache?.boards) this._clientCache.boards.set(cacheKey, boards);
              this.activeCreatorBoards = boards;
              if (this.activeCreator && (this.activeCreator.id === creator.id || this.activeCreator.username === creator.username)) {
                if (this.activeCreator.total_boards != null || boards.length > 0 || data.total != null) {
                  this.activeCreator.total_boards = Math.max(Number(this.activeCreator.total_boards || 0), Number(data.total || 0), boards.length);
                }
              }
            }
          } finally {
            if (req.isCurrent()) {
              this.isLoadingBoards = false;
              this._refreshIcons();
            }
          }
        },

        onCreatorBoardSortChange() {
          this.creatorBoardPage = 1;
          this.fetchCreatorBoards(this.activeCreator, true);
        },

        async syncCompetitorBoardsAction(competitor) {
          const target = competitor || this.activeCreator;
          if (!target || this.isSyncingBoards || this.isSyncingActiveCreator) return false;
          const cleanUser = this.cleanHandle(target.username);
          const numericId = this.getNumericCreatorId(target);
          if (!numericId && !cleanUser) return false;
          this.isSyncingBoards = true;
          try {
            const res = await this.paeApiJson('/api/creators/boards/sync-metadata', {
              method: 'POST',
              json: {
                ...(numericId ? { competitor_id: numericId } : {}),
                ...(cleanUser ? { username: cleanUser } : {}),
                sort: this.creatorBoardSort || 'pins_desc'
              }
            });
            const data = res.data || {};
            if (res.ok) {
              this._clientCache?.boards?.clear();
              if (Array.isArray(data.boards)) {
                this.activeCreatorBoards = this.freezeRows(data.boards);
                if (this.activeCreator && (this.activeCreator.id === target.id || this.activeCreator.username === target.username)) {
                  if (this.activeCreator.total_boards != null || data.boards.length > 0) {
                    this.activeCreator.total_boards = Math.max(Number(this.activeCreator.total_boards || 0), data.boards.length);
                  }
                }
              } else {
                await this.fetchCreatorBoards(target, true);
              }
              const count = Number(data.synced_count ?? data.fetched_count ?? this.activeCreatorBoards.length ?? 0);
              this.showToast('Synced ' + this.formatNumberSafe(count) + ' public board(s).', 'success');
              return true;
            }
            this.showToast(data.message || data.error || res.error || 'Could not sync boards.', 'error');
            return false;
          } finally {
            this.isSyncingBoards = false;
            this._refreshIcons();
          }
        },

        filterPinsByBoard(boardName) {
          if (!boardName) return;
          this.activeCreatorTab = 'all_pins';
          this.creatorPinsViewMode = 'all';
          this.creatorAllPinBoard = String(boardName);
          this.activeCreatorAllPinsPage = 1;
          this.clearSelectedCreatorPins();
          this.fetchCreatorAllPins();
          this.showToast('Filtered Account Pins to board: ' + this.decodeText(boardName), 'info');
        },

        async openBoardSectionsModal(boardId, boardTitle) {
          const cleanId = String(boardId || '').trim();
          if (!cleanId) return;
          const cleanUser = this.cleanHandle(this.activeCreator?.username || '');
          const slug = this.normalizeBoardSlug(boardTitle || '');
          this.boardSectionsBoardId = cleanId;
          this.boardSectionsTitle = boardTitle || 'Board Sections';
          this.boardSectionsList = [];
          this.isLoadingBoardSections = true;
          this.isBoardSectionsModalOpen = true;
          this._refreshIcons();
          try {
            const p = new URLSearchParams();
            if (cleanUser) p.set('username', cleanUser);
            if (slug) p.set('slug', slug);
            const qs = p.toString() ? ('?' + p.toString()) : '';
            const res = await this.paeApiJson('/api/boards/' + encodeURIComponent(cleanId) + '/sections' + qs);
            if (res.ok) {
              this.boardSectionsList = res.data?.sections || [];
            } else if (!res.aborted) {
              this.showToast(res.data?.message || res.data?.error || res.error || 'Could not load board sections.', 'error');
            }
          } finally {
            this.isLoadingBoardSections = false;
            this._refreshIcons();
          }
        },

        async fetchBoardPinsPage({ resetPage = false, _steppedBack = false, gateReq = null } = {}) {
          if (!this.activeBoardName) return;
          const targetCreator = this.activeBoardCreator || this.activeCreator;
          const cleanUser = targetCreator ? this.cleanHandle(targetCreator.username).toLowerCase() : '';
          const numericId = this.getNumericCreatorId(targetCreator);
          if (!numericId && !cleanUser) return;
          if (resetPage) this.boardPinsPage = 1;

          const req = gateReq || this._nextGate('board_pins');
          const limit = Math.max(1, Math.min(100, Number(this.boardPinsPageSize) || 10));
          const page = Math.max(1, Number(this.boardPinsPage) || 1);
          const offset = (page - 1) * limit;
          this.isLoadingBoardPins = true;
          let retrying = false;
          try {
            const p = new URLSearchParams();
            if (numericId) p.set('id', String(numericId));
            if (cleanUser) p.set('username', cleanUser);
            p.set('board', this.activeBoardName);
            const rawBid = String(this.activeBoard?.board_id || '').trim();
            if (rawBid && !rawBid.startsWith('cb-')) p.set('board_id', rawBid);
            if (this.boardPinsSearch && this.boardPinsSearch.trim()) p.set('search', this.boardPinsSearch.trim());
            if (this.boardPinsFilter === 'qualified') p.set('qualified_only', 'true');
            else if (this.boardPinsFilter === 'product') p.set('product_only', 'true');
            if (this.boardPinsSort) p.set('sort', this.boardPinsSort);
            p.set('limit', String(limit));
            p.set('page', String(page));
            p.set('offset', String(offset));
            p.set('include_board_kpis', 'true');

            const res = await this.paeApiJson('/api/creators/all-pins?' + p.toString(), req.signal ? { signal: req.signal } : {});
            if (res.aborted || !req.isCurrent()) return;
            if (res.ok) {
              const data = res.data || {};
              const pins = Array.isArray(data.pins) ? data.pins : [];
              const total = Number(data.total ?? pins.length);
              const step = !_steppedBack && typeof this.paeStepBackIfEmptyPage === 'function'
                ? this.paeStepBackIfEmptyPage({ itemsLength: pins.length, total, page, pageSize: limit, offset })
                : null;
              if (step?.shouldRetry) {
                retrying = true;
                this.boardPinsPage = step.nextPage;
                return await this.fetchBoardPinsPage({ _steppedBack: true, gateReq: req });
              }
              this.boardPins = this.freezeRows(pins);
              this.boardPinsTotal = total;
              this.boardPinsTotalPagesServer = Math.max(1, Number(data.total_pages || Math.ceil(total / limit)));
              this._boardPinsServerPaged = true;
              if (data.board_kpis && typeof data.board_kpis === 'object') {
                this.boardPinsKpis = data.board_kpis;
              }
            } else {
              this.showToast(res.error || 'Error loading board pins.', 'error');
            }
          } finally {
            if (!retrying && req.isCurrent()) {
              this.isLoadingBoardPins = false;
              this._refreshIcons();
            }
          }
        },

        async openBoardPage(boardOrName, creator = null, updateHistory = true) {
          if (!boardOrName) return;
          const boardName = typeof boardOrName === 'object' ? (boardOrName.name || '') : String(boardOrName);
          if (!boardName) return;
          const targetCreator = creator || this.activeCreator;
          const cleanUser = targetCreator ? this.cleanHandle(targetCreator.username).toLowerCase() : '';
          this.activeBoardName = boardName;
          this.activeBoardCreator = targetCreator;
          this.activeBoard = typeof boardOrName === 'object' ? { ...boardOrName } : { name: boardName };
          this.boardPins = [];
          this.boardPinsTotal = 0;
          this.boardPinsKpis = null;
          this.boardPinsTotalPagesServer = 1;
          this._boardPinsServerPaged = false;
          this.boardPinsSearch = '';
          this.boardPinsFilter = 'all';
          this.boardPinsSort = 'saves_desc';
          this.boardPinsPage = 1;
          this.isLoadingBoardPins = true;

          if (typeof window !== 'undefined') {
            if (typeof window.scrollTo === 'function') window.scrollTo({ top: 0, behavior: 'smooth' });
            if (targetCreator && updateHistory) {
              const targetPath = this.creatorProfileHref(cleanUser, this.normalizeBoardSlug(boardName));
              if (window.location.pathname !== targetPath) {
                window.history.pushState({ board: boardName, username: cleanUser }, '', targetPath);
              }
            }
          }

          const boardReq = this._nextGate('board');
          const reqOpts = boardReq.signal ? { signal: boardReq.signal } : {};
          const boardPreviewSuffix = !this.hasActiveCreatorFullSweep(targetCreator) ? '&preview=1' : '';
          try {
            const [, detailRes] = await Promise.all([
              this.fetchBoardPinsPage({ gateReq: boardReq }),
              cleanUser
                ? this.paeApiJson('/api/creators/board-detail?username=' + encodeURIComponent(cleanUser) + '&board=' + encodeURIComponent(boardName) + boardPreviewSuffix, reqOpts)
                : Promise.resolve(null)
            ]);
            if (!boardReq.isCurrent()) return;
            if (detailRes && detailRes.ok && detailRes.data?.board) {
              this.activeBoard = { ...this.activeBoard, ...detailRes.data.board };
              if (detailRes.data.board.name) this.activeBoardName = detailRes.data.board.name;
            }
          } finally {
            if (boardReq.isCurrent()) {
              this.isLoadingBoardPins = false;
              this._refreshIcons();
            }
          }
        },

        closeBoardPage(updateHistory = true) {
          this._abortGates('board', 'board_pins');
          this.activeBoardName = null;
          this.activeBoard = null;
          this.boardPins = [];
          this.boardPinsTotal = 0;
          this.boardPinsKpis = null;
          this.boardPinsTotalPagesServer = 1;
          this._boardPinsServerPaged = false;
          this.boardPinsSearch = '';
          this.boardPinsPage = 1;
          if (updateHistory && typeof window !== 'undefined') {
            const targetPath = this.activeCreator
              ? this.creatorProfileHref(this.activeCreator.username)
              : '/creators';
            if (window.location.pathname !== targetPath) {
              window.history.pushState({}, '', targetPath);
            }
          }
          this._refreshIcons();
        }`;
}
