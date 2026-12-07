/**
 * src/ui/dashboard/dashboard-client-crawl.mjs
 *
 * View B client mixin: unified 4-scope `[Crawl]` dispatch, multi-board selection,
 * board `Peek 50` visual feed, domain->pins bridge, official Domain Studio guard, & tablist keyboard nav.
 */

export function getDashboardClientCrawlMembers() {
  return `        crawlMenuOpen: false,
        selectedBoardIds: [],
        boardFeedModalTitle: '',

        hasActiveCreatorFullSweep(target = null) {
          const t = target || this.activeCreator;
          const tHandle = t ? this.cleanHandle(t.username).toLowerCase() : '';
          const activeHandle = this.activeCreator ? this.cleanHandle(this.activeCreator.username).toLowerCase() : '';
          if ((!tHandle || tHandle === activeHandle) && this.activeCreatorDetail && typeof this.activeCreatorDetail.has_full_sweep === 'boolean') {
            return this.activeCreatorDetail.has_full_sweep;
          }
          if (t && typeof t.has_full_sweep === 'boolean') return t.has_full_sweep;
          const wl = tHandle && typeof this.getCreatorWatchlistItem === 'function' ? this.getCreatorWatchlistItem(tHandle) : null;
          return Boolean(wl && String(wl.sweep_mode || '').toLowerCase() === 'full_sweep' && !wl.is_paused);
        },

        hasOfficialDomainInStudio() {
          const rawDom = String(this.activeCreatorDetail?.profile?.website_domain || '').trim().toLowerCase().replace(/^www\\./, '');
          if (!rawDom) return false;
          return (this.activeCreatorDetail?.domains || []).some(
            d => String(d?.domain || '').trim().toLowerCase().replace(/^www\\./, '') === rawDom && Number(d?.pin_count || 0) > 0
          );
        },

        isBoardSelected(boardId) {
          const id = String(boardId || '').trim();
          return Boolean(id && Array.isArray(this.selectedBoardIds) && this.selectedBoardIds.includes(id));
        },
        toggleBoardSelection(boardId) {
          const id = String(boardId || '').trim();
          if (!id) return;
          const next = Array.isArray(this.selectedBoardIds) ? [...this.selectedBoardIds] : [];
          const idx = next.indexOf(id);
          if (idx >= 0) next.splice(idx, 1);
          else next.push(id);
          this.selectedBoardIds = next;
        },
        areAllPageBoardsSelected() {
          const ids = (this.paginatedCreatorBoards || []).map(b => String(b?.board_id || b?.id || '').trim()).filter(Boolean);
          return ids.length > 0 && ids.every(id => this.isBoardSelected(id));
        },
        toggleSelectAllPageBoards(forceChecked) {
          const pageIds = (this.paginatedCreatorBoards || []).map(b => String(b?.board_id || b?.id || '').trim()).filter(Boolean);
          if (!pageIds.length) return;
          const shouldSelect = typeof forceChecked === 'boolean' ? forceChecked : !this.areAllPageBoardsSelected();
          const cur = new Set(Array.isArray(this.selectedBoardIds) ? this.selectedBoardIds : []);
          for (const id of pageIds) { if (shouldSelect) cur.add(id); else cur.delete(id); }
          this.selectedBoardIds = Array.from(cur);
        },
        clearSelectedBoards() { this.selectedBoardIds = []; },

        onCreatorTabKeydown(event, currentTab) {
          if (!event) return;
          const tabs = this.externalUrlsCount > 0 ? ['overview', 'all_pins', 'top_urls', 'boards'] : ['overview', 'all_pins', 'boards'];
          const idx = tabs.indexOf(currentTab);
          if (idx < 0) return;
          const k = event.key;
          const nextIdx = k === 'ArrowRight' ? (idx + 1) % tabs.length
            : (k === 'ArrowLeft' ? (idx - 1 + tabs.length) % tabs.length : (k === 'Home' ? 0 : (k === 'End' ? tabs.length - 1 : null)));
          if (nextIdx === null) return;
          event.preventDefault();
          const nextTab = tabs[nextIdx];
          this.switchCreatorTab(nextTab);
          const btn = typeof document !== 'undefined' ? document.getElementById('creator-tab-' + nextTab) : null;
          if (btn && typeof btn.focus === 'function') btn.focus();
        },

        filterCreatorPinsByDomain(domain) {
          const clean = String(domain || '').trim().toLowerCase().replace(/^www\\./, '');
          if (!clean) return;
          this.activeCreatorTab = 'all_pins';
          this.creatorPinsViewMode = 'all';
          this.creatorAllPinSearch = clean;
          this.creatorAllPinBoard = '';
          this.pinFilterLinkState = 'all';
          this.activeCreatorAllPinsPage = 1;
          this.clearSelectedCreatorPins();
          this.fetchCreatorAllPins();
          if (this.activeCreator && typeof window !== 'undefined') {
            const cleanU = this.cleanHandle(this.activeCreator.username).toLowerCase();
            const targetPath = '/@' + encodeURIComponent(cleanU) + '/all-pins';
            if (window.location.pathname !== targetPath) window.history.pushState({ creator: cleanU, tab: 'all_pins' }, '', targetPath);
          }
          this.showToast('Filtered Account Pins to domain: ' + clean, 'info');
        },

        async dispatchCreatorCrawlScope(scope, opts = {}) {
          const target = opts.creator || this.activeBoardCreator || this.activeCreator;
          if (!target || this.isSyncingActiveCreator) return false;
          const cleanUser = this.cleanHandle(target.username);
          const numericId = this.getNumericCreatorId(target);
          if (!cleanUser && !numericId) return false;

          this.crawlMenuOpen = false;
          const mode = String(scope || 'metrics_only').trim().toLowerCase();
          const folderNum = this.scopedFolderId ? Number(this.scopedFolderId) : null;
          const payload = {
            ...(numericId ? { competitor_id: numericId } : {}),
            ...(cleanUser ? { username: cleanUser } : {}),
            ...(folderNum && Number.isInteger(folderNum) && folderNum > 0 ? { folder_id: folderNum } : {})
          };
          if (mode === 'metrics_only') {
            payload.crawl_mode = 'metrics_only';
          } else if (mode === 'single_board') {
            const ids = (Array.isArray(opts.boardIds) ? opts.boardIds : (opts.boardId ? [opts.boardId] : [])).map(v => String(v || '').trim()).filter(Boolean);
            const names = (Array.isArray(opts.targetBoards) ? opts.targetBoards : (opts.boardName ? [opts.boardName] : [])).map(v => String(v || '').trim()).filter(Boolean);
            if (!ids.length && !names.length) {
              this.switchCreatorTab('boards');
              this.showToast('Pick a board in Boards Intelligence and click Crawl Board.', 'info');
              return false;
            }
            payload.crawl_mode = 'single_board';
            if (ids.length) payload.board_ids = ids;
            else payload.target_boards = names;
            payload.personal_boards_only = false;
          } else if (mode === 'selected_boards') {
            const ids = (Array.isArray(opts.boardIds) && opts.boardIds.length ? opts.boardIds : (this.selectedBoardIds || [])).map(v => String(v || '').trim()).filter(Boolean);
            if (!ids.length) {
              this.switchCreatorTab('boards');
              this.showToast('Select one or more boards in Boards Intelligence first.', 'info');
              return false;
            }
            payload.crawl_mode = 'selected_boards';
            payload.board_ids = ids;
            payload.personal_boards_only = false;
          } else {
            payload.crawl_mode = 'full_sweep';
          }
          const needsUpgrade = mode !== 'metrics_only' && !this.hasActiveCreatorFullSweep(target);
          if (needsUpgrade) {
            if (opts.upgrade_to_full_sweep !== true) {
              const okConfirm = await this.confirmAction(
                'Upgrade @' + cleanUser + ' from Metrics Only to Full Sweep in this workspace and dispatch this crawl?',
                { title: 'Upgrade to Full Sweep', confirmLabel: 'Upgrade & Crawl' }
              );
              if (!okConfirm) return false;
            }
            payload.upgrade_to_full_sweep = true;
          } else if (opts.upgrade_to_full_sweep === true) {
            payload.upgrade_to_full_sweep = true;
          }
          this.isSyncingActiveCreator = true;
          try {
            const res = await (window.safeApiFetch || window.apiFetch || fetch)(this.getApiUrl('/api/creators/dispatch-crawl'), {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            const label = mode === 'metrics_only' ? ('Metrics pulse for @' + cleanUser)
              : (mode === 'selected_boards' ? ('Selected boards crawl (' + (payload.board_ids?.length || 0) + ') for @' + cleanUser)
                : (mode === 'single_board' ? ('Board crawl for @' + cleanUser) : ('Full sweep for @' + cleanUser)));
            const ok = this._handleFleetResponse(res, data, label);
            if (ok) {
              if (payload.upgrade_to_full_sweep) {
                if (this.activeCreatorDetail) this.activeCreatorDetail = { ...this.activeCreatorDetail, has_full_sweep: true, watchlist_mode: 'full_sweep' };
                const key = cleanUser.toLowerCase();
                if (key) {
                  this.watchlistedCreators = { ...this.watchlistedCreators, [key]: { ...(this.watchlistedCreators?.[key] || {}), sweep_mode: 'full_sweep', is_paused: false } };
                  this._clientCache?.creators?.delete(key);
                }
                this._clientCache?.boards?.clear();
                this._clientCache?.topUrls?.clear?.();
              }
              if (mode === 'selected_boards') this.clearSelectedBoards();
              if (res.status === 200) {
                this._clientCache?.creators?.delete(cleanUser.toLowerCase());
                this._clientCache?.boards?.clear();
                this._clientCache?.topUrls?.clear?.();
                if (this.activeCreator) await this.openCreatorPage(this.activeCreator, this.activeCreatorTab, false);
              }
            }
            return ok;
          } catch (e) {
            this.showToast('Crawl dispatch error: ' + (e.message || 'Network error'), 'error');
            return false;
          } finally {
            this.isSyncingActiveCreator = false;
          }
        },

        async openBoardVisualFeed(board) {
          const targetBoard = board || this.activeBoard;
          const boardId = String(targetBoard?.board_id || targetBoard?.id || '').trim();
          const creator = this.activeBoardCreator || this.activeCreator;
          const cleanUser = this.cleanHandle(creator?.username || '');
          if (!cleanUser || !boardId) return;
          if (!this.hasActiveCreatorFullSweep()) {
            this.showToast('Board visual preview requires Full Sweep mode.', 'warning');
            return;
          }
          this.visualFeedUsername = cleanUser;
          this.visualFeedUser = { username: cleanUser, full_name: creator?.display_name || ('@' + cleanUser), image_medium_url: creator?.avatar_url || '' };
          this.boardFeedModalTitle = this.decodeText(targetBoard?.name || this.activeBoardName || 'Board');
          this.visualFeedPins = [];
          this.isVisualFeedLoading = true;
          this.isVisualFeedModalOpen = true;
          this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
          try {
            const slug = this.normalizeBoardSlug(targetBoard?.name || '');
            const qs = slug ? ('?slug=' + encodeURIComponent(slug)) : '';
            const res = await (window.apiFetch || fetch)('/api/creators/' + encodeURIComponent(cleanUser) + '/boards/' + encodeURIComponent(boardId) + '/latest-pins' + qs);
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success) {
              this.visualFeedPins = Array.isArray(data.pins) ? data.pins : [];
              if (data.board?.name) this.boardFeedModalTitle = this.decodeText(data.board.name);
            } else {
              this.showToast(data.message || data.error || 'Could not load board visual feed.', 'error');
            }
          } catch (err) {
            this.showToast('Network error loading board visual feed: ' + err.message, 'error');
          } finally {
            this.isVisualFeedLoading = false;
            this.$nextTick(() => { if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons(); });
          }
        }`;
}
