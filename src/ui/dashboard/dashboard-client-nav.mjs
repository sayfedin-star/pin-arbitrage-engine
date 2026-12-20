/**
 * src/ui/dashboard/dashboard-client-nav.mjs
 *
 * Account Studio tab switching, close/back navigation, and Zero-404 Pin navigation
 * helpers for `dashboardApp`. Composed into `dashboard-client-router.mjs`.
 */

export function getDashboardClientNavMembers() {
  return `        async openCreatorDossier(creator, tab = 'overview') {
          return this.openCreatorPage(creator, tab, true);
        },

        async openCreatorByHandle(handle, tab = 'overview', updateHistory = true) {
          const clean = this.cleanHandle(handle);
          if (!clean) return;
          const existing = (this.competitors || []).find(c => this.cleanHandle(c.username).toLowerCase() === clean.toLowerCase());
          await this.openCreatorPage(existing || { username: clean, display_name: clean }, tab, updateHistory);
        },

        switchCreatorTab(tab) {
          this._abortGates('creator_pins', 'creator_urls', 'creator_boards');
          const nextTab = tab || 'overview';
          this.activeCreatorTab = nextTab;

          if (this.activeCreator) {
            const cleanU = this.cleanHandle(this.activeCreator.username).toLowerCase();
            const subSeg = nextTab === 'top_urls' ? 'links' : (nextTab === 'all_pins' ? 'all-pins' : (nextTab === 'boards' ? 'boards' : ''));
            const targetPath = (window.PAE?.nav?.creatorHref)
              ? window.PAE.nav.creatorHref(cleanU, { tracked: true, has_creator_studio: true, subPath: subSeg })
              : this.creatorProfileHref(cleanU, subSeg);
            if (typeof window !== 'undefined' && window.location.pathname !== targetPath) {
              window.history.pushState({ creator: cleanU, tab: nextTab }, '', targetPath);
            }

            if (nextTab === 'top_urls') this.fetchCreatorTopUrls();
            else if (nextTab === 'all_pins') {
              if (this.creatorPinsViewMode === 'tracked') this.fetchCreatorTrackedPins();
              else this.fetchCreatorAllPins();
            } else if (nextTab === 'boards') {
              this.fetchCreatorBoards(this.activeCreator, false);
            }
          }
          this._refreshIcons();
        },

        closeCreatorProfile(updateHistory = true) {
          this.activeCreator = null;
          this.creatorPreviewState = null;
          this.isEnrollingPreviewCreator = false;
          this.includeCurators = false;
          this.activeCreatorDetail = null;
          this.activeCreatorAllPins = [];
          this.activeCreatorTrackedPins = [];
          this.activeCreatorTrackedPinsTotal = 0;
          this.activeCreatorTrackedPinsPage = 1;
          this.activeCreatorTrackedPinsTotalPages = 1;
          this.selectedTrackedPinIds = [];
          this.activeCreatorBoards = [];
          this.activeCreatorSnapshots = [];
          this.activeCreatorTopUrls = [];
          this.selectedCreatorPinIds = [];
          this.selectAllFilteredMode = false;
          this.selectedBoardIds = [];
          this.crawlMenuOpen = false;
          this.expandedUrlSlug = '';
          this.expandedUrlPins = [];
          if (updateHistory && typeof window !== 'undefined') {
            const target = this.scopedFolderId
              ? ('/campaigns/' + encodeURIComponent(this.scopedFolderId) + '/creators')
              : '/creators';
            if (window.location.pathname !== target) {
              window.history.pushState({}, '', target);
            }
          }
          if (!this._competitorsLoaded && (!this.competitors || this.competitors.length === 0) && typeof this.refreshAll === 'function') {
            this.refreshAll(false).catch(() => {});
          }
          this._refreshIcons();
        },

        hasPinDossier(pin) {
          if (!pin || typeof pin !== 'object') return true;
          if (pin.has_dossier === false || pin.in_workspace_db === false) return false;
          return true;
        },

        getPinActionHref(pin) {
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function') {
            return window.PAE.nav.pinHref(pin, {
              folderId: this.scopedFolderId || this.folderFilter || null,
              hasDossier: this.hasPinDossier(pin)
            });
          }
          const pinId = typeof pin === 'object' && pin !== null ? String(pin.pin_id || pin.id || '') : String(pin || '');
          if (!pinId) return '#';
          return this.hasPinDossier(pin)
            ? ('/pin/' + encodeURIComponent(pinId))
            : ('https://www.pinterest.com/pin/' + encodeURIComponent(pinId) + '/');
        },

        async openPinPage(pinOrId) {
          if (!pinOrId) return;
          const pinId = typeof pinOrId === 'object' ? String(pinOrId.pin_id || pinOrId.id || '') : String(pinOrId);
          if (!pinId) return;
          if (typeof pinOrId === 'object' && !this.hasPinDossier(pinOrId)) {
            if (typeof window !== 'undefined' && typeof window.open === 'function') {
              window.open('https://www.pinterest.com/pin/' + encodeURIComponent(pinId) + '/', '_blank', 'noopener,noreferrer');
            }
            return;
          }
          const cleanUser = this.cleanHandle(
            this.activeCreator?.username ||
            (typeof pinOrId === 'object' && (pinOrId.creator_username || pinOrId.username)) ||
            ''
          ).toLowerCase();
          if (typeof window !== 'undefined' && typeof sessionStorage !== 'undefined' && sessionStorage) {
            try {
              sessionStorage.setItem('pae_pin_breadcrumb_ctx', JSON.stringify({
                workspaceId: Number(window.__PAE_ACTIVE_WORKSPACE_ID__ || 1),
                pinId,
                source: cleanUser ? 'creator' : 'direct',
                creator: cleanUser,
                board: this.activeBoardName || (typeof pinOrId === 'object' ? (pinOrId.board_name || '') : ''),
                tab: this.activeCreatorTab || 'all_pins',
                returnUrl: window.location.pathname + window.location.search,
                ts: Date.now()
              }));
            } catch (_) {}
          }
          if (typeof window !== 'undefined') {
            window.location.href = this.getPinActionHref(pinOrId);
          }
        },

        openPinDossier(pin) {
          return this.openPinPage(pin);
        }`;
}
