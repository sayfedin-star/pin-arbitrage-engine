/**
 * src/ui/dashboard/dashboard-client-boards.mjs
 *
 * Account Studio Tab 3 (Website Links + inline pin preview),
 * Tab 4 (Boards Intelligence + Sections modal + click-to-filter Account Pins),
 * and Dedicated Board Detail Page (`/:username/:board`). Strictly < 450 LOC.
 */

export function getDashboardClientUrlsBoardsMembers() {
  return `        async fetchCreatorTopUrls() {
          if (!this.activeCreator) return;
          const signal = this._nextAbortSignal('creator_urls');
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
            p.set('page', this.creatorTopUrlsPage || 1);
            p.set('limit', 50);

            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/creators/top-urls?' + p.toString()), signal ? { signal } : {});
            if (signal && signal.aborted) return;
            if (res.ok) {
              const data = await res.json();
              if (signal && signal.aborted) return;
              this.activeCreatorTopUrls = data.urls || [];
              this.creatorTopUrlsTotal = Number(data.total || 0);
              this.creatorTopUrlsPage = data.page || 1;
              this.creatorTopUrlsTotalPages = data.total_pages || 1;
            }
          } catch (e) {
            if (this._isAbortError(e, signal)) return;
            console.error('fetchCreatorTopUrls error:', e);
          } finally {
            if (!signal || !signal.aborted) {
              this.isLoadingTopUrls = false;
              this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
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
            p.set('limit', 30);

            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/creators/top-urls/pins?' + p.toString()));
            if (res.ok) {
              const data = await res.json();
              this.expandedUrlPins = Array.isArray(data.pins) ? data.pins : [];
            } else {
              this.showToast('Could not load driving pins for this URL.', 'error');
            }
          } catch (e) {
            this.showToast('Network error loading URL pins: ' + e.message, 'error');
          } finally {
            this.isLoadingUrlPins = false;
            this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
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
          const signal = this._nextAbortSignal('creator_boards');
          this.isLoadingBoards = true;
          try {
            const p = new URLSearchParams();
            if (numericId) p.set('competitor_id', String(numericId));
            if (cleanUser) p.set('username', cleanUser);
            p.set('sort', sort);
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/creators/boards?' + p.toString()), signal ? { signal } : {});
            if (signal && signal.aborted) return;
            if (res.ok) {
              const data = await res.json();
              if (signal && signal.aborted) return;
              const boards = data.boards || [];
              if (this._clientCache?.boards) this._clientCache.boards.set(cacheKey, boards);
              this.activeCreatorBoards = boards;
              if (this.activeCreator && (this.activeCreator.id === creator.id || this.activeCreator.username === creator.username)) {
                this.activeCreator.total_boards = Math.max(Number(this.activeCreator.total_boards || 0), boards.length);
              }
            }
          } catch (e) {
            if (this._isAbortError(e, signal)) return;
            console.error('fetchCreatorBoards error:', e);
          } finally {
            if (!signal || !signal.aborted) {
              this.isLoadingBoards = false;
              this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
            }
          }
        },

        onCreatorBoardSortChange() {
          this.creatorBoardPage = 1;
          this.fetchCreatorBoards(this.activeCreator, true);
        },

        async syncCompetitorBoardsAction(competitor) {
          const target = competitor || this.activeCreator;
          if (!target || this.isSyncingBoards) return;
          const cleanUser = this.cleanHandle(target.username);
          const numericId = this.getNumericCreatorId(target);
          if (!numericId && !cleanUser) return;
          this.isSyncingBoards = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/creators/dispatch-crawl'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                ...(numericId ? { competitor_id: numericId } : {}),
                ...(cleanUser ? { username: cleanUser } : {}),
                crawl_mode: 'full_sweep'
              })
            });
            const data = await res.json().catch(() => ({}));
            const ok = this._handleFleetResponse(res, data, 'Board sync for @' + cleanUser);
            if (ok && res.status === 200) {
              this._clientCache?.boards?.clear();
              await this.fetchCreatorBoards(target, true);
            }
          } catch (e) {
            this.showToast('Board sync error: ' + e.message, 'error');
          } finally {
            this.isSyncingBoards = false;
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
          this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
          try {
            const p = new URLSearchParams();
            if (cleanUser) p.set('username', cleanUser);
            if (slug) p.set('slug', slug);
            const qs = p.toString() ? ('?' + p.toString()) : '';
            const res = await (window.safeApiFetch || fetch)('/api/boards/' + encodeURIComponent(cleanId) + '/sections' + qs);
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success) {
              this.boardSectionsList = data.sections || [];
            } else {
              this.showToast(data.message || data.error || 'Could not load board sections.', 'error');
            }
          } catch (err) {
            this.showToast('Network error loading board sections: ' + err.message, 'error');
          } finally {
            this.isLoadingBoardSections = false;
            this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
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
          this.boardPinsSearch = '';
          this.boardPinsFilter = 'all';
          this.boardPinsSort = 'saves_desc';
          this.boardPinsPage = 1;
          this.isLoadingBoardPins = true;

          if (typeof window !== 'undefined') {
            window.scrollTo({ top: 0, behavior: 'smooth' });
            if (targetCreator && updateHistory) {
              const targetPath = '/@' + encodeURIComponent(cleanUser) + '/' + encodeURIComponent(this.normalizeBoardSlug(boardName));
              if (window.location.pathname !== targetPath) {
                window.history.pushState({ board: boardName, username: cleanUser }, '', targetPath);
              }
            }
          }

          const boardReq = (this._boardGate && typeof this._boardGate.next === 'function')
            ? this._boardGate.next()
            : { signal: undefined, isCurrent: () => true };

          try {
            const numericId = this.getNumericCreatorId(targetCreator);
            const p = new URLSearchParams();
            if (numericId) p.set('id', String(numericId));
            if (cleanUser) p.set('username', cleanUser);
            p.set('board', boardName);
            p.set('limit', 1000);
            const reqOpts = boardReq.signal ? { signal: boardReq.signal } : {};
            const [pinsRes, detailRes] = await Promise.all([
              (window.apiFetch || fetch)(this.getApiUrl('/api/creators/all-pins?' + p.toString()), reqOpts),
              cleanUser ? (window.apiFetch || fetch)(this.getApiUrl('/api/creators/board-detail?username=' + encodeURIComponent(cleanUser) + '&board=' + encodeURIComponent(boardName)), reqOpts) : Promise.resolve(null)
            ]);
            if (!boardReq.isCurrent()) return;

            if (detailRes && detailRes.ok) {
              const dData = await detailRes.json();
              if (dData.board) {
                this.activeBoard = { ...this.activeBoard, ...dData.board };
                if (dData.board.name) this.activeBoardName = dData.board.name;
              }
            }
            if (pinsRes && pinsRes.ok) {
              const data = await pinsRes.json();
              this.boardPins = data.pins || [];
              this.boardPinsTotal = data.total || this.boardPins.length;
            }
          } catch (err) {
            if (err && err.name === 'AbortError') return;
            this.showToast('Error loading board pins.', 'error');
          } finally {
            if (boardReq.isCurrent()) {
              this.isLoadingBoardPins = false;
              this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
            }
          }
        },

        async refreshBoardDetail() {
          if (!this.activeBoardName) return;
          const creator = this.activeBoardCreator || this.activeCreator;
          const handle = creator ? this.cleanHandle(creator.username) : '';
          if (!handle) return;
          try {
            const boardId = this.activeBoard?.board_id ? String(this.activeBoard.board_id).trim() : '';
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/creators/dispatch-crawl'), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                username: handle,
                crawl_mode: 'single_board',
                ...(boardId ? { board_ids: [boardId] } : { target_boards: [String(this.activeBoardName)] }),
                personal_boards_only: false
              })
            });
            const data = await res.json().catch(() => ({}));
            const ok = this._handleFleetResponse(res, data, 'Board sync for ' + this.activeBoardName);
            if (ok && data.board) {
              this.activeBoard = { ...this.activeBoard, ...data.board };
            }
          } catch (e) {
            this.showToast('Error syncing board: ' + e.message, 'error');
          }
        },

        closeBoardPage(updateHistory = true) {
          this.activeBoardName = null;
          this.activeBoard = null;
          this.boardPins = [];
          this.boardPinsSearch = '';
          this.boardPinsPage = 1;
          if (updateHistory && typeof window !== 'undefined') {
            const targetPath = this.activeCreator
              ? ('/@' + encodeURIComponent(this.cleanHandle(this.activeCreator.username).toLowerCase()))
              : '/creators';
            if (window.location.pathname !== targetPath) {
              window.history.pushState({}, '', targetPath);
            }
          }
          this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
        }`;
}
