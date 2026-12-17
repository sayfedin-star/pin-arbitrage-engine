/**
 * src/ui/newborn/newborn-client-formatters.mjs
 *
 * Pure formatting, URL/color sanitization, and entity decoding helpers for Discovery Studio.
 * Preserves `getAuthHeaders()`, `formatBoardUrl()`, and `safeColor()` contracts verified by `tests/09`.
 */

export function getNewbornClientFormattersJs() {
  return `
        getAuthHeaders(extra = {}) {
          const out = { ...(extra || {}) };
          if (out['x-api-key'] !== undefined) delete out['x-api-key'];
          return out;
        },

        isRunActiveStatus(status) {
          const s = String(status || '').toLowerCase();
          return s === 'queued' || s === 'running' || s === 'in_progress' || s === 'cancelling';
        },

        getRunFunnel(run) {
          if (!run || typeof run !== 'object') return { scrolled: null, matchedRepins: null, verifiedWinners: null };
          const t = run.telemetry || {};
          const f = (t.funnel && typeof t.funnel === 'object') ? t.funnel : {};
          return {
            scrolled: f.scrolled_pins ?? t.total_scanned_count ?? t.pins_scanned ?? run.candidates_discovered ?? run.pins_scanned ?? run.raw_pins_found ?? null,
            matchedRepins: f.matched_repins ?? t.repin_matched ?? run.repin_matched ?? run.candidates_ingested ?? null,
            verifiedWinners: f.verified_winners ?? t.winners_verified ?? run.golden_pins_count ?? run.candidates_qualified ?? null
          };
        },

        extractPinAnnotationNames(pin) {
          const raw = pin?.visual_annotations || pin?.annotations || [];
          if (!Array.isArray(raw)) return [];
          const out = [];
          const seen = new Set();
          for (const item of raw) {
            const label = typeof item === 'string' ? item : (item?.name || item?.label || item?.text || '');
            const clean = String(label || '').trim();
            if (!clean) continue;
            const key = clean.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              out.push(clean);
            }
          }
          return out;
        },

        getPinDisplaySurfaces(pin) {
          const arr = Array.isArray(pin?.discovered_surfaces) && pin.discovered_surfaces.length > 0
            ? pin.discovered_surfaces
            : (Array.isArray(pin?.run_surfaces) && pin.run_surfaces.length > 0
              ? pin.run_surfaces
              : (Array.isArray(pin?.discovery_surfaces) && pin.discovery_surfaces.length > 0
                ? pin.discovery_surfaces
                : []));
          const fallback = pin?.first_surface || pin?.effective_surface || pin?.discovery_surface || null;
          const raw = arr.length > 0 ? arr : (fallback ? [fallback] : []);
          return Array.from(new Set(raw.filter(Boolean)));
        },

        formatSurfaceLabel(surface) {
          const map = {
            serp_dual_capture: 'SERP Dual Capture',
            growing_trends: 'Growing Trends',
            zero_query_popular: 'Popular Pins',
            pin_serp_capsules: 'Search',
            boards: 'Boards',
            board_more_ideas: 'Boards',
            fresh_boards: 'Boards',
            board_feed: 'Board',
            ideas_feeds: 'Idea Page',
            home_feed: 'Home Feed',
            related_pin_snowball: 'Related Pins'
          };
          return map[String(surface || '').toLowerCase()] || String(surface || 'Discovery');
        },

        formatCandidateAgeDisplay(pin) {
          const base = this.formatRootAge(pin?.age_days);
          if (!pin || pin.age_days == null || !Number.isFinite(Number(pin.age_days))) return base;
          const maxAge = typeof this.getActiveMaxPinAgeDays === 'function' ? this.getActiveMaxPinAgeDays() : 30;
          const ageDays = Number(pin.age_days);
          const caughtDays = pin.caught_age_days != null && Number.isFinite(Number(pin.caught_age_days))
            ? Math.max(0, Math.round(Number(pin.caught_age_days)))
            : null;
          if (ageDays > maxAge && caughtDays !== null) {
            return Math.round(ageDays) + 'd (Caught at ' + caughtDays + 'd)';
          }
          return base;
        },

        formatCreationMethodLabel(method, pin = null) {
          const pinObj = (pin && typeof pin === 'object') ? pin : (method && typeof method === 'object' ? method : null);
          const raw = typeof method === 'string' ? method : (pinObj?.creation_method || pinObj?.raw_creation_method || '');
          const m = String(raw || '').trim().toLowerCase();
          if (!m) return '';
          if (m.includes('schedule')) return 'Scheduled';
          if (m.includes('ios')) return 'iOS Share';
          if (m.includes('android')) return 'Android Share';
          if (m.includes('carousel')) return 'Carousel';
          if (m.includes('idea') || m.includes('story')) {
            if (pinObj && typeof window !== 'undefined' && window.PAE && typeof window.PAE.isTrueIdeaPin === 'function' && !window.PAE.isTrueIdeaPin(pinObj)) {
              return pinObj.is_video ? 'Video' : 'Pinterest Platform';
            }
            return 'Idea Pin';
          }
          if (m.includes('upload')) return 'Uploaded';
          return m.replace(/_/g, ' ');
        },

        getPinCanonicalFormat(pin, style = 'title') {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.resolvePinFormat === 'function') {
            return window.PAE.resolvePinFormat(pin, { style });
          }
          return style === 'title' ? 'Standard Image' : 'STANDARD IMAGE';
        },

        formatRunSeedLabel(run) {
          if (!run) return '';
          if (Array.isArray(run.seed_queries) && run.seed_queries.length > 0) {
            return run.seed_queries.length === 1
              ? String(run.seed_queries[0])
              : (String(run.seed_queries[0]) + ' +' + (run.seed_queries.length - 1));
          }
          return String(run.seed_query || run.query || '');
        },

        getRunStatusLabel(status) {
          const s = String(status || '').toLowerCase();
          const map = {
            queued: 'Queued',
            running: 'Running',
            completed: 'Completed',
            partial: 'Partial',
            partial_rate_limited: 'Partial (Rate Limit)',
            cancelled: 'Cancelled',
            failed: 'Failed'
          };
          return map[s] || (s || 'Unknown');
        },

        getRunStatusBadgeClass(status) {
          const s = String(status || '').toLowerCase();
          if (s === 'running' || s === 'queued') {
            return 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900';
          }
          return 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700';
        },

        getHumanProgressStep(stage) {
          const s = String(stage || '').toLowerCase();
          if (s.includes('queue')) return 'Queued for worker execution...';
          if (s.includes('pidget') || s.includes('hydrat')) return 'Refreshing pin metrics...';
          if (s.includes('done') || s.includes('complet')) return 'Hunt complete.';
          return 'Scanning selected Pinterest surfaces...';
        },

        formatBoardUrl(rawUrl) {
          const str = String(rawUrl || '').replace(/[\\u0000-\\u001F\\u007F]/g, '').trim().replace(/'/g, '%27');
          if (!str || /["<>]/.test(str)) return '';
          if (str.startsWith('//') || str.startsWith('/\\\\')) return '';
          if (/^[a-zA-Z][a-zA-Z0-9+-]*:/.test(str) && !/^https?:\\/\\//i.test(str)) return '';
          if (/^https?:\\/\\//i.test(str)) {
            if (typeof URL === 'function') {
              try {
                const parsed = new URL(str);
                if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return str;
              } catch (_) {
                return '';
              }
              return '';
            }
            return /^https?:\\/\\/[^/\\s"<>]+/i.test(str) ? str : '';
          }
          const cleanPath = str.startsWith('/') ? str : ('/' + str);
          if (cleanPath.startsWith('//') || cleanPath.startsWith('/\\\\')) return '';
          return 'https://www.pinterest.com' + cleanPath;
        },

        parseFilterTerms(raw) {
          return String(raw || '')
            .split(',')
            .map((t) => String(t || '').trim().toLowerCase())
            .filter(Boolean);
        },

        buildKeywordHref(rawTerm) {
          return window.PAE.keywordHref(this.decodeText(rawTerm || '').trim());
        },

        buildPinNavHref(pin, opts = {}) {
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function') {
            return window.PAE.nav.pinHref(pin, {
              ...(this.scopedFolderId ? { folder_id: this.scopedFolderId } : {}),
              ...(opts || {})
            });
          }
          const pid = typeof pin === 'object' ? (pin?.pin_id || '') : pin;
          return opts?.external ? ('https://www.pinterest.com/pin/' + encodeURIComponent(pid) + '/') : this.buildPinDetailsHref(pid);
        },

        buildDomainNavHref(pin) {
          const target = (pin && typeof pin === 'object')
            ? (pin.is_linkless && !pin.clean_domain ? 'uploaded by user' : (pin.clean_domain || pin.domain || pin.destination_url || ''))
            : pin;
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.domainHref === 'function') {
            return window.PAE.nav.domainHref(target, {
              campaignScoped: Boolean(this.scopedFolderId),
              ...(this.scopedFolderId ? { folder_id: this.scopedFolderId } : {})
            });
          }
          const dom = String(target || '').trim();
          return dom ? ('/domains/' + encodeURIComponent(dom)) : '/domains';
        },

        buildCreatorNavMeta(pin) {
          const username = pin?.effective_creator_username || pin?.origin_creator_username || pin?.pinner_username || pin?.creator_username || '';
          if (!username) return { href: '#', isExternal: false, target: null, rel: null };
          const hasStudio = Boolean(pin?.creator_has_studio);
          const navOpts = {
            tracked: hasStudio,
            has_creator_studio: hasStudio,
            profile_status: pin?.creator_profile_status || null,
            ...(this.scopedFolderId ? { folder_id: this.scopedFolderId } : {})
          };
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.creatorLinkMeta === 'function') {
            return window.PAE.nav.creatorLinkMeta(username, navOpts);
          }
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.creatorHref === 'function') {
            const href = window.PAE.nav.creatorHref(username, navOpts);
            const ext = /^https?:\/\//i.test(href);
            return { href, isExternal: ext, target: ext ? '_blank' : null, rel: ext ? 'noopener noreferrer' : null };
          }
          const clean = String(username).replace(/^@+/, '').trim();
          return {
            href: 'https://www.pinterest.com/' + encodeURIComponent(clean) + '/',
            isExternal: true,
            target: '_blank',
            rel: 'noopener noreferrer'
          };
        },

        buildPinDetailsHref(pinId) {
          const returnUrl = this.scopedFolderId
            ? ('/campaigns/' + encodeURIComponent(this.scopedFolderId) + '/discover')
            : '/discover';
          const params = new URLSearchParams({ source: 'discover', return_url: returnUrl });
          if (this.scopedFolderId) params.set('folder_id', this.scopedFolderId);
          return '/pin/' + encodeURIComponent(pinId) + '?' + params.toString();
        }
  `;
}
