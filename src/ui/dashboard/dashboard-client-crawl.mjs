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
          if (t && String(t.tracking_mode || '').toLowerCase() === 'full_sweep') return true;
          const wl = tHandle && typeof this.getCreatorWatchlistItem === 'function' ? this.getCreatorWatchlistItem(tHandle) : null;
          return Boolean(wl && String(wl.sweep_mode || '').toLowerCase() === 'full_sweep');
        },

        hasDomainInStudio(domOrObj) {
          const isObj = Boolean(domOrObj && typeof domOrObj === 'object');
          const raw = isObj ? (domOrObj.domain || domOrObj.website_domain || domOrObj.website_url || '') : domOrObj;
          const clean = String(raw || '').trim().toLowerCase().replace(/^https?:\\/\\//i, '').split(/[/?#]/)[0].replace(/:\\d+$/, '').replace(/^www\\./, '');
          if (!clean) return false;
          if (isObj && (domOrObj.has_domain_dossier === true || domOrObj.is_watchlisted === true || domOrObj.is_domain_watchlisted === true)) {
            return true;
          }
          if (typeof this.isDomainWatchlisted === 'function' && this.isDomainWatchlisted(clean)) {
            return true;
          }
          return (this.activeCreatorDetail?.domains || []).some(
            d => String(d?.domain || '').trim().toLowerCase().replace(/^www\\./, '') === clean &&
              (d?.has_domain_dossier === true || d?.is_watchlisted === true)
          );
        },

        hasOfficialDomainInStudio() {
          const rawDom = String(this.activeCreatorDetail?.profile?.website_domain || '').trim().toLowerCase().replace(/^www\\./, '');
          if (!rawDom) return false;
          if (this.activeCreatorDetail?.profile?.has_official_domain_dossier === true) return true;
          return this.hasDomainInStudio(rawDom);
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
          const rawMode = String(scope || 'metrics_only').trim().toLowerCase();
          const mode = rawMode === 'pulse_only' ? 'metrics_only' : rawMode;
          const rawFolder = this.scopedFolderId || this.folderFilter;
          const folderNum = rawFolder ? Number(rawFolder) : null;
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
            const res = await (window.safeApiFetch || window.apiFetch || fetch)('/api/creators/dispatch-crawl', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            const label = mode === 'metrics_only' ? ('Metrics pulse for @' + cleanUser)
              : (mode === 'selected_boards' ? ('Selected boards crawl (' + (payload.board_ids?.length || 0) + ') for @' + cleanUser)
                : (mode === 'single_board' ? ('Board crawl for @' + cleanUser) : ('Full sweep for @' + cleanUser)));
            const ok = this._handleFleetResponse(res, data, label);
            if (ok) {
              if (payload.upgrade_to_full_sweep) {
                const key = cleanUser.toLowerCase();
                const isAlreadyWatchlisted = Boolean(key && typeof this.isCreatorWatchlisted === 'function' && this.isCreatorWatchlisted(key));
                const upgradedWatchlist = Boolean(!folderNum && isAlreadyWatchlisted);
                if (this.activeCreatorDetail) {
                  this.activeCreatorDetail = {
                    ...this.activeCreatorDetail,
                    has_full_sweep: true,
                    ...(folderNum || !isAlreadyWatchlisted ? { campaign_full_sweep: true } : {}),
                    ...(upgradedWatchlist ? { watchlist_mode: 'full_sweep' } : {})
                  };
                }
                if (this.activeCreator) {
                  this.activeCreator = { ...this.activeCreator, has_full_sweep: true, tracking_mode: 'full_sweep' };
                }
                if (key) {
                  if (upgradedWatchlist) {
                    this.watchlistedCreators = { ...this.watchlistedCreators, [key]: { ...(this.watchlistedCreators?.[key] || {}), sweep_mode: 'full_sweep', is_paused: false } };
                  }
                  if (typeof this._patchCompetitorWatchlistRow === 'function') {
                    this._patchCompetitorWatchlistRow(key, {
                      has_full_sweep: true,
                      tracking_mode: 'full_sweep',
                      ...(upgradedWatchlist ? { watchlist_sweep_mode: 'full_sweep', watchlist_is_paused: false } : {})
                    });
                  }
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
        }`;
}
