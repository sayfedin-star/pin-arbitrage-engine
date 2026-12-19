/**
 * Pin Details Client App — Breadcrumb Resolution, Hydration, Persistence & Back-Link Navigation
 * (`src/ui/pin-details/client-breadcrumbs.mjs`)
 */

export function getPinDetailsClientBreadcrumbMembers() {
  return `        sanitizeReturnUrl(raw) {
          if (!raw || typeof raw !== 'string') return '';
          const trimmed = raw.trim();
          if (!trimmed) return '';
          for (let i = 0; i < trimmed.length; i++) {
            const code = trimmed.charCodeAt(i);
            if (code <= 0x1f || code === 0x7f || code === 92) return '';
          }
          if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
          if (typeof window !== 'undefined' && window.location && window.location.origin) {
            try {
              const parsed = new URL(trimmed, window.location.origin);
              if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === window.location.origin) {
                return (parsed.pathname || '/') + (parsed.search || '') + (parsed.hash || '');
              }
            } catch (_) {}
          }
          return '';
        },

        _canOpenOriginCreatorStudio(handle) {
          const clean = this.cleanHandle(handle || '').toLowerCase();
          if (!clean || !this.canOpenCreatorStudioFor(clean)) return false;
          if (this.getSavedByUsername().toLowerCase() === clean && this.isSavedByRemoved404()) return false;
          const orig = this.getDistinctOriginCreator();
          if (orig && this.cleanHandle(orig.username || '').toLowerCase() === clean && orig.is_removed_404) return false;
          const owner = this.getOfficialDomainOwner();
          if (owner && this.cleanHandle(owner.username || '').toLowerCase() === clean && this.isOfficialDomainOwnerRemoved404()) return false;
          return true;
        },

        getBackUrl() {
          const safeReturn = this.sanitizeReturnUrl(this.originReturnUrl);
          if (safeReturn) return safeReturn;
          if (this.originSource === 'discover') return this.originFolderId ? ('/campaigns/' + encodeURIComponent(this.originFolderId) + '/discover') : '/discover';
          if (this.originSource === 'radar') return this.originFolderId ? ('/radar?folder_id=' + encodeURIComponent(this.originFolderId)) : '/radar';
          if (this.originSource === 'folder' && this.originFolderId) return '/campaigns/' + encodeURIComponent(this.originFolderId);
          if (this.originSource === 'domain' && this.originDomain) {
            if (this.isOrganicDomain(this.originDomain)) return '/domains?domain_type=linkless';
            return this.hasDomainDossierFor(this.originDomain) ? ('/domains/' + encodeURIComponent(this.originDomain)) : '/domains';
          }
          if (this.originSource === 'creator' && this.originCreator) {
            return this._canOpenOriginCreatorStudio(this.originCreator) ? this.creatorProfileHref(this.originCreator) : '/creators';
          }
          if (this.originKeyword) return this.buildKeywordHref(this.originKeyword);
          return '/keywords';
        },

        getBackButtonLabel() {
          if (this.originSource === 'discover') return 'Discovery';
          if (this.originSource === 'radar') return 'Radar';
          if (this.originSource === 'folder') {
            return this.originFolderName || (this.originFolderId ? ('Campaign #' + this.originFolderId) : 'Campaigns');
          }
          if (this.originSource === 'domain' && this.originDomain) return this.originDomain;
          if (this.isCreatorContext() && this.originCreator) return '@' + this.originCreator;
          if (this.originKeyword) return this.originKeyword;
          return 'Keywords';
        },

        getBackButtonTitle() {
          return 'Back to ' + this.getBackButtonLabel();
        },

        _resolveBreadcrumbFromUrl() {
          if (typeof window === 'undefined' || !window.location || !window.location.search) return null;
          const params = new URLSearchParams(window.location.search);
          const creatorParam = params.get('creator') || params.get('account') || '';
          const boardParam = params.get('board') || '';
          const kwParam = params.get('keyword') || params.get('q') || '';
          const kidParam = params.get('keyword_id') || '';
          const fidParam = params.get('folder_id') || '';
          const fNameParam = params.get('folder') || '';
          const domainParam = params.get('domain') || '';
          const sourceParam = (params.get('source') || '').trim().toLowerCase();
          const safeReturnParam = this.sanitizeReturnUrl(params.get('return_url') || '');

          const ctx = {
            source: (sourceParam === 'discover' || sourceParam === 'radar') ? sourceParam : '',
            creator: '', board: '', keyword: '', keywordId: null,
            folderId: null, folderName: '', domain: '', returnUrl: safeReturnParam, fromUrl: true
          };
          if (creatorParam) {
            ctx.creator = creatorParam.replace(/^@+/, '').trim();
            ctx.board = boardParam.trim();
            if (!ctx.source) ctx.source = 'creator';
          }
          if (kwParam) {
            ctx.keyword = kwParam.trim();
            ctx.keywordId = kidParam.trim() || null;
            if (!ctx.source) ctx.source = 'keyword';
          }
          if (fidParam) {
            ctx.folderId = fidParam.trim();
            ctx.folderName = fNameParam.trim();
            if (!ctx.source || ctx.source === 'keyword') ctx.source = 'folder';
          }
          if (domainParam) {
            ctx.domain = domainParam.trim();
            if (!ctx.source) ctx.source = 'domain';
          }
          const hasAny = Boolean(ctx.source || ctx.creator || ctx.keyword || ctx.folderId || ctx.domain || ctx.returnUrl);
          return hasAny ? ctx : null;
        },

        _resolveBreadcrumbFromSession() {
          if (typeof window === 'undefined' || typeof sessionStorage === 'undefined' || !sessionStorage) return null;
          try {
            const rawCtx = sessionStorage.getItem('pae_pin_breadcrumb_ctx');
            if (!rawCtx) return null;
            const saved = JSON.parse(rawCtx);
            const currentWid = Number(window.__PAE_ACTIVE_WORKSPACE_ID__ || 1);
            const matchesWorkspace = saved?.workspaceId == null || Number(saved.workspaceId) === currentWid;
            if (!matchesWorkspace) {
              sessionStorage.removeItem('pae_pin_breadcrumb_ctx');
              return null;
            }
            const isFresh = Boolean(saved?.ts && (Date.now() - saved.ts < 3600000));
            const matchesPin = !saved.pinId || saved.pinId === this.pinId;
            if (!isFresh || !matchesPin) return null;
            const safeSavedReturn = this.sanitizeReturnUrl(saved.returnUrl);
            const creator = (saved.creator || '').replace(/^@+/, '').trim();
            const hasCtx = Boolean(creator || saved.keyword || saved.folderId || saved.domain || safeSavedReturn);
            if (!hasCtx) return null;
            const source = saved.source || (creator ? 'creator' : (saved.folderId ? 'folder' : (saved.domain ? 'domain' : (saved.keyword ? 'keyword' : ''))));
            return {
              source,
              creator,
              board: saved.board || '',
              keyword: saved.keyword || '',
              keywordId: saved.keywordId || null,
              folderId: saved.folderId || null,
              folderName: saved.folderName || '',
              domain: saved.domain || '',
              returnUrl: safeSavedReturn || ''
            };
          } catch (_) {
            return null;
          }
        },

        _resolveBreadcrumbFromReferrer() {
          if (typeof document === 'undefined' || !document.referrer || typeof window === 'undefined') return null;
          try {
            const refUrl = new URL(document.referrer);
            if (refUrl.origin !== window.location.origin) return null;
            const p = refUrl.pathname;
            const segs = p.split('/').filter(Boolean);
            const reserved = new Set(['keywords', 'discover', 'campaigns', 'domains', 'api', 'pin', 'radar', 'creators', 'watchlist', 'settings']);
            const ctx = {
              source: '', creator: '', board: '', keyword: '', keywordId: null,
              folderId: null, folderName: '', domain: '', returnUrl: p + refUrl.search
            };
            if (p.startsWith('/discover')) {
              ctx.source = 'discover';
              ctx.folderId = refUrl.searchParams.get('id') || refUrl.searchParams.get('folder_id') || null;
            } else if (p.startsWith('/radar')) {
              ctx.source = 'radar';
              ctx.folderId = refUrl.searchParams.get('id') || refUrl.searchParams.get('folder_id') || null;
            } else if (p.startsWith('/campaigns')) {
              ctx.source = segs[2] === 'discover' ? 'discover' : 'folder';
              ctx.folderId = segs[1] || refUrl.searchParams.get('folder_id') || null;
            } else if (p.startsWith('/domains')) {
              ctx.source = 'domain';
              ctx.domain = segs[1] ? decodeURIComponent(segs[1]).trim() : (refUrl.searchParams.get('domain') || '').trim();
            } else if (p.startsWith('/keywords')) {
              ctx.source = 'keyword';
              const kwFromQuery = (refUrl.searchParams.get('q') || refUrl.searchParams.get('keyword') || '').trim();
              const kwFromSlug = segs[1] ? decodeURIComponent(segs[1]).replace(/-/g, ' ').trim() : '';
              ctx.keyword = kwFromQuery || kwFromSlug;
              ctx.keywordId = (refUrl.searchParams.get('keyword_id') || '').trim() || null;
            } else if (p.startsWith('/creators/') && segs[1]) {
              ctx.source = 'creator';
              ctx.creator = decodeURIComponent(segs[1]).replace(/^@+/, '').trim();
            } else if (segs.length >= 1 && !reserved.has(segs[0].toLowerCase())) {
              ctx.source = 'creator';
              ctx.creator = decodeURIComponent(segs[0]).replace(/^@+/, '').trim();
            }
            return ctx;
          } catch (_) {
            return null;
          }
        },

        _hydrateBreadcrumbContext() {
          if (typeof window !== 'undefined' && window.location && window.location.search) {
            try {
              const sp = new URLSearchParams(window.location.search);
              const mappedTab = this._resolveTabAlias(sp.get('tab'));
              if (mappedTab) this.activeTab = mappedTab;
              const qpParam = this.cleanHandle(sp.get('quick_peek') || '');
              if (qpParam) this._pendingQuickPeekHandle = qpParam;
            } catch (_) {}
          }
          const ctx = this._resolveBreadcrumbFromUrl()
            || this._resolveBreadcrumbFromSession()
            || this._resolveBreadcrumbFromReferrer();
          if (!ctx) return;
          this.originSource = ctx.source || '';
          this.originCreator = ctx.creator || '';
          this.originBoard = ctx.board || '';
          this.originKeyword = ctx.keyword || '';
          this.originKeywordId = ctx.keywordId || null;
          this.originFolderId = ctx.folderId || null;
          this.originFolderName = ctx.folderName || '';
          this.originDomain = ctx.domain || '';
          this.originReturnUrl = this.originReturnUrl || ctx.returnUrl || '';
          if (!ctx.fromUrl) return;
          this._persistBreadcrumbContext();
          if (typeof window !== 'undefined' && window.history && typeof window.history.replaceState === 'function') {
            try {
              const curParams = new URLSearchParams(window.location.search || '');
              const hasTab = Boolean(String(curParams.get('tab') || '').trim());
              const nextUrl = '/pin/' + encodeURIComponent(this.pinId)
                + (hasTab && this.tabOrder.includes(this.activeTab) ? ('?tab=' + encodeURIComponent(this.activeTab)) : '');
              window.history.replaceState(null, '', nextUrl);
            } catch (_) {}
          }
        },

        _hasOriginContext() {
          return Boolean(this.originCreator || this.originKeyword || this.originFolderId || this.originDomain || this.originReturnUrl);
        },

        _persistBreadcrumbContext() {
          if (typeof window === 'undefined' || typeof sessionStorage === 'undefined' || !sessionStorage) return;
          try {
            sessionStorage.setItem('pae_pin_breadcrumb_ctx', JSON.stringify({
              workspaceId: Number(window.__PAE_ACTIVE_WORKSPACE_ID__ || 1),
              source: this.originSource,
              pinId: this.pinId,
              creator: this.originCreator,
              board: this.originBoard,
              keyword: this.originKeyword,
              keywordId: this.originKeywordId,
              folderId: this.originFolderId,
              folderName: this.originFolderName,
              domain: this.originDomain,
              returnUrl: this.originReturnUrl,
              ts: Date.now()
            }));
          } catch (_) {}
        },

        _finalizeBreadcrumbContext() {
          if (!this._hasOriginContext()) {
            const saver = this.getSavedByUsername();
            if (saver && this.isSavedByTracked() && !this.isSavedByPersonalAccount() && !this.isSavedByRemoved404()) {
              this.originCreator = saver;
              this.originBoard = this.originBoard || this.dossier?.creative?.board_name || '';
              this.originSource = 'creator';
            }
          }
          if (this.dossier?.creative?.board_name) {
            this.originBoard = this.originBoard || this.dossier.creative.board_name;
          }
          if (this._hasOriginContext()) this._persistBreadcrumbContext();
        }`;
}
