/**
 * Pin Details UI — Right Column Overview: Provenance Badges, Annotations Inspector,
 * 5-Cell Integrated Telemetry Ribbon & Slate Monochrome Trajectory Chart
 * (`src/ui/pin-details/view-overview.mjs`, <= 340 LOC)
 */

export function getPinDetailsOverviewHtml() {
  const okChip = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900 font-semibold';
  const warnChip = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg chip-rose text-rose-600 dark:text-rose-400 border font-semibold';
  const metaChip = 'inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-mono text-[11px]';
  const tfOn = 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs';
  const tfOff = 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white';
  return `
      <!-- Executive Status & Creative Card -->
      <div class="p-5 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-4 shadow-xs">

        <!-- Semantic Green/Red Status Chips (Icon + Short Label, Zero-404 Canonical Link) -->
        <div class="flex items-center gap-2 flex-wrap text-xs">
          <template x-if="!dossier?.creative?.is_repin && dossier?.creative?.is_canonical_root !== false">
            <span class="${okChip}">
              <svg class="w-3.5 h-3.5 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-shield"/></svg>
              <span>Original</span>
            </span>
          </template>
          <template x-if="(dossier?.creative?.is_repin || dossier?.creative?.is_canonical_root === false) && !isCanonicalRoot() && canonicalPinId()">
            <a
              :href="getCanonicalPinHref()"
              :target="canonicalHasDossier() ? null : '_blank'"
              :rel="canonicalHasDossier() ? null : 'noopener noreferrer'"
              class="${warnChip} chip-rose-link transition pd-f"
              :title="canonicalHasDossier() ? ('Open canonical pin #' + canonicalPinId()) : ('Open canonical pin #' + canonicalPinId() + ' on Pinterest')"
            >
              <svg class="w-3.5 h-3.5 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-repeat"/></svg>
              <span class="font-mono tabular-nums" x-text="'Repin · #' + canonicalPinId()"></span>
            </a>
          </template>
          <template x-if="(dossier?.creative?.is_repin || dossier?.creative?.is_canonical_root === false) && (isCanonicalRoot() || !canonicalPinId())">
            <span class="${warnChip}">
              <svg class="w-3.5 h-3.5 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-repeat"/></svg>
              <span>Repin</span>
            </span>
          </template>

          <template x-if="!dossier?.creative?.is_linkless && dossier?.creative?.destination_url">
            <span class="${okChip}">
              <svg class="w-3.5 h-3.5 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-link"/></svg>
              <span>Direct Link</span>
            </span>
          </template>
          <template x-if="dossier?.creative?.is_linkless || !dossier?.creative?.destination_url">
            <span class="${warnChip}">
              <svg class="w-3.5 h-3.5 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-unlink"/></svg>
              <span>Linkless</span>
            </span>
          </template>

          <template x-if="dossier?.seo?.is_indexed_google">
            <span class="${okChip}">
              <svg class="w-3.5 h-3.5 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-globe"/></svg>
              <span>Google Indexed</span>
            </span>
          </template>
          <template x-if="dossier?.seo && !dossier.seo.is_indexed_google">
            <span class="${warnChip}">
              <svg class="w-3.5 h-3.5 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-ban"/></svg>
              <span x-text="dossier?.seo?.noindex_reason ? ('Noindex · ' + dossier.seo.noindex_reason) : 'Not Indexed'"></span>
            </span>
          </template>
          <template x-if="dossier?.creative?.is_deleted"><span class="${warnChip}"><svg class="w-3.5 h-3.5 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-ban"/></svg><span>Removed · 404</span></span></template>

          <template x-if="dossier?.creative?.has_ai_disclosure"><span class="${metaChip}"><span>AI Disclosure</span></span></template>
          <template x-if="dossier?.creative?.is_carousel"><span class="${metaChip}"><span>Carousel</span></span></template>
          <template x-if="dossier?.creative?.root_age_verified"><span class="${metaChip}"><span>Root Age Verified</span></span></template>
        </div>

        <!-- Creative Title & Description -->
        <div class="space-y-2">
          <h1 class="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 leading-tight" x-text="decodeText(dossier?.creative?.title || ('Pin #' + pinId))"></h1>
          <template x-if="dossier?.creative?.description">
            <p class="text-sm text-slate-600 dark:text-slate-300 leading-relaxed font-sans font-normal" x-text="decodeText(dossier.creative.description)"></p>
          </template>
        </div>

        <!-- SEO Alt-Text Row -->
        <template x-if="dossier?.creative?.alt_text">
          <div class="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 flex items-start justify-between gap-3 text-xs">
            <div class="space-y-1 min-w-0">
              <div class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Image Alt-Text</div>
              <p class="text-slate-700 dark:text-slate-200 font-sans leading-relaxed text-xs select-all" x-text="decodeText(dossier.creative.alt_text)"></p>
            </div>
            <button type="button" @click="copyAltText()" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-medium shrink-0 inline-flex items-center gap-1 cursor-pointer transition-colors pd-f">
              <svg class="w-3 h-3 pd-ic" aria-hidden="true"><use href="#pd-copy"/></svg>
              <span>Copy</span>
            </button>
          </div>
        </template>

        <!-- Interactive Single-Pin Category Bubbles & Progressive Breadcrumbs -->
        <template x-if="pinTaxHasHierarchy">
          <div class="space-y-2 pt-1" data-testid="dominant-category-tree">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <nav aria-label="Pin category hierarchy breadcrumb" class="flex items-center gap-1 flex-wrap text-[11px]">
                <span class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mr-1">Categories</span>
                <button type="button" @click="pinTaxResetFilter()" :aria-current="!pinTaxTreeFilter ? 'page' : null" :class="!pinTaxTreeFilter ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800'" class="px-2 py-0.5 rounded-md transition cursor-pointer pd-f">All Categories</button>
                <template x-for="crumb in pinTaxBreadcrumbs" :key="crumb.path">
                  <span class="inline-flex items-center gap-1">
                    <svg class="w-3 h-3 text-slate-400 dark:text-slate-600 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-chev-r"/></svg>
                    <button type="button" @click="pinTaxJumpToBreadcrumb(crumb.path)" :aria-current="crumb.isCurrent ? 'page' : null" :class="crumb.isCurrent ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold' : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'" class="px-2 py-0.5 rounded-md transition max-w-[180px] truncate cursor-pointer pd-f" x-text="crumb.name"></button>
                  </span>
                </template>
              </nav>
              <button type="button" x-show="pinTaxTreeFilter" x-cloak @click="pinTaxResetFilter()" class="text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white underline cursor-pointer pd-f rounded px-1">Reset</button>
            </div>

            <div x-show="pinTaxBubbles.length > 0" class="flex items-center gap-2 flex-wrap" role="group" aria-label="Pin category bubbles">
              <template x-for="cap in pinTaxBubbles" :key="cap.path">
                <button type="button" @click="pinTaxClickBubble(cap)" :aria-pressed="pinTaxTreeFilter === cap.path ? 'true' : 'false'" :title="cap.path" :class="pinTaxTreeFilter === cap.path ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-50 dark:bg-slate-950/70 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:border-slate-400 dark:hover:border-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'" class="px-3 py-1.5 rounded-full text-xs border transition inline-flex items-center gap-1.5 cursor-pointer pd-f">
                  <span class="font-semibold truncate max-w-[190px]" x-text="cap.name"></span>
                  <span class="text-[10.5px] font-mono tabular-nums opacity-75" x-text="formatPinTaxTagCount(cap.tag_count)"></span>
                  <span class="text-[10.5px] font-mono tabular-nums opacity-75" aria-hidden="true">&middot;</span>
                  <span class="text-[10.5px] font-mono tabular-nums opacity-85" x-text="formatPinTaxBubbleVol(cap)"></span>
                  <template x-if="(cap.child_count || 0) > 0">
                    <svg class="w-3 h-3 opacity-60 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-chev-r"/></svg>
                  </template>
                </button>
              </template>
            </div>
            <p x-show="pinTaxTreeFilter && pinTaxBubbles.length === 0" class="text-[11px] text-slate-500 dark:text-slate-400">
              Leaf category &mdash; filtering Vision Tags and Volume inspection below.
            </p>
          </div>
        </template>

        <!-- Vision Tags & On-Demand Volume / Taxonomy Table (Always Rendered, Including 0-Tag State) -->
        <div class="space-y-2 pt-1" data-testid="pin-vision-tags-section">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Vision Tags</span>
              <span class="inline-flex items-center px-1.5 py-0.5 rounded-md text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300" x-text="pinTaxTreeFilter ? (visibleLiveTags().length + ' / ' + activeLiveTags().length) : activeLiveTags().length"></span>
              <span class="text-[10.5px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="dossier?.creative?.deep_dna_checked_at ? ('Stage-1 checked ' + formatShortDate(dossier.creative.deep_dna_checked_at)) : 'Stage-1 not checked yet'"></span>
            </div>
            <div class="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                @click="recheckPinAnnotations()"
                :disabled="isRecheckingAnnotations"
                data-testid="pin-recheck-annotations-btn"
                class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 pd-f"
                title="Fetch live Pinterest PinResource visual annotations without altering daily save snapshots"
              >
                <svg class="w-3 h-3 shrink-0 pd-ic" :class="isRecheckingAnnotations ? 'animate-spin' : ''" aria-hidden="true"><use href="#pd-refresh"/></svg>
                <span x-text="isRecheckingAnnotations ? 'Checking...' : (activeLiveTags().length > 0 ? 'Re-check Annotations' : 'Fetch Annotations')"></span>
              </button>
              <template x-if="activeLiveTags().length > 0">
                <button
                  type="button"
                  @click="toggleAnnotationsIntel()"
                  :aria-expanded="annotationsIntelOpen ? 'true' : 'false'"
                  aria-controls="annotations-intel-panel"
                  class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer pd-f"
                  :class="annotationsIntelOpen ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700 dark:hover:bg-slate-700'"
                  title="Inspect search volume and taxonomy tree"
                >
                  <span x-text="'Inspect Volume & Taxonomy (' + visibleLiveTags().length + ')'"></span>
                  <svg class="w-3.5 h-3.5 transition-transform duration-150 pd-ic" :class="annotationsIntelOpen ? 'rotate-180' : ''" aria-hidden="true"><use href="#pd-chev-d"/></svg>
                </button>
              </template>
            </div>
          </div>

          <template x-if="activeLiveTags().length > 0">
            <div class="flex items-center gap-1.5 flex-wrap">
              <template x-for="tag in visibleLiveTags()" :key="tag.name">
                <span class="px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300" x-text="decodeText(tag.name)"></span>
              </template>
              <template x-if="pinTaxTreeFilter && visibleLiveTags().length === 0">
                <span class="text-[11px] text-slate-500 dark:text-slate-400">No vision tags matched this category branch.</span>
              </template>
            </div>
          </template>
          <template x-if="activeLiveTags().length === 0">
            <div class="p-3 rounded-xl border border-dashed border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 text-[11px] text-slate-500 dark:text-slate-400 flex items-center justify-between gap-2 flex-wrap">
              <span>No Vision Tags recorded yet for this pin. Use Fetch Annotations to run a zero-cookie PinResource check without altering daily save history.</span>
            </div>
          </template>

          <div id="annotations-intel-panel" x-show="annotationsIntelOpen && activeLiveTags().length > 0" class="mt-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 overflow-hidden" x-cloak>
            <div x-show="annotationsIntelLoading" class="p-3.5 space-y-2.5 animate-pulse" aria-busy="true" aria-label="Loading annotations intelligence">
              <div class="h-4 w-48 rounded bg-slate-200 dark:bg-slate-800"></div>
              <div class="h-8 w-full rounded bg-slate-200/70 dark:bg-slate-800/70"></div>
              <div class="h-8 w-full rounded bg-slate-200/70 dark:bg-slate-800/70"></div>
            </div>

            <div x-show="!annotationsIntelLoading && annotationsIntelError" class="p-4 flex items-center justify-between gap-3 text-xs">
              <span class="text-slate-700 dark:text-slate-300 truncate" x-text="annotationsIntelError"></span>
              <button type="button" @click="loadAnnotationsIntel(true)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-semibold cursor-pointer">Retry</button>
            </div>

            <div x-show="!annotationsIntelLoading && !annotationsIntelError && annotationsIntelData">
              <div class="px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900">
                <div class="flex items-center gap-2 text-xs flex-wrap">
                  <span class="text-[11px] font-medium text-slate-500 dark:text-slate-400">Total Search Volume</span>
                  <span class="font-mono tabular-nums font-bold text-sm text-slate-900 dark:text-slate-100" x-text="formatNumber(pinTaxFilteredIntelVolume())"></span>
                  <span class="text-slate-400 dark:text-slate-600" aria-hidden="true">·</span>
                  <span class="font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400" x-text="pinTaxTreeFilter ? (filteredAnnotationsIntelRows().length + ' in branch') : ((annotationsIntelData?.checked_count || 0) + ' checked' + (annotationsIntelData?.capped ? ' (top 15)' : ''))"></span>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" @click="copyAllAnnotations()" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[11px] font-medium cursor-pointer">Copy All</button>
                  <button type="button" @click="loadAnnotationsIntel(true)" :disabled="annotationsIntelLoading" class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 text-[11px] font-medium cursor-pointer disabled:opacity-50">Refresh</button>
                </div>
              </div>

              <div class="overflow-x-auto">
                <table class="w-full text-left text-[11.5px] border-collapse">
                  <thead class="bg-slate-100/70 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <tr>
                      <th class="px-3 py-2 font-semibold whitespace-nowrap">Annotation</th>
                      <th class="px-3 py-2 font-semibold text-right whitespace-nowrap">Search Volume</th>
                      <th class="px-3 py-2 font-semibold whitespace-nowrap w-full">Category Tree</th>
                      <th class="px-3 py-2 font-semibold text-right whitespace-nowrap">Link</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-slate-200/70 dark:divide-slate-800 bg-white dark:bg-slate-900">
                    <template x-for="row in filteredAnnotationsIntelRows()" :key="row.annotation + '_' + (row.annotation_id || '')">
                      <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors">
                        <td class="px-3 py-2 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap max-w-[240px] truncate" x-text="decodeText(row.annotation)"></td>
                        <td class="px-3 py-2 text-right font-mono tabular-nums font-semibold whitespace-nowrap">
                          <span :class="(row.search_volume !== null && row.search_volume !== undefined) ? 'text-slate-900 dark:text-slate-100' : 'text-slate-500 dark:text-slate-400'" x-text="(row.search_volume !== null && row.search_volume !== undefined) ? formatNumber(row.search_volume) : formatPinTaxVolume(row.search_volume, row.taxonomy_status, Boolean(row.is_standalone || row.category_tree_text || (Array.isArray(row.category_tree) && row.category_tree.length) || row.mapped))"></span>
                        </td>
                        <td class="px-3 py-2 text-[11px] text-slate-600 dark:text-slate-300 leading-snug break-words">
                          <template x-if="row.category_tree_text || (Array.isArray(row.category_tree) && row.category_tree.length)">
                            <span x-text="row.category_tree_text || row.category_tree.join(' > ')"></span>
                          </template>
                          <template x-if="!(row.category_tree_text || (Array.isArray(row.category_tree) && row.category_tree.length)) && row.is_standalone">
                            <a :href="safeUrl(row.standalone_url || row.link)" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors pd-f" title="Standalone Pinterest Interest">Standalone</a>
                          </template>
                          <template x-if="!(row.category_tree_text || (Array.isArray(row.category_tree) && row.category_tree.length)) && !row.is_standalone">
                            <span class="text-slate-500 dark:text-slate-400">&mdash;</span>
                          </template>
                        </td>
                        <td class="px-3 py-2 text-right whitespace-nowrap">
                          <a :href="safeUrl(row.link)" target="_blank" rel="noopener noreferrer" class="inline-flex items-center justify-center w-6 h-6 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors" :aria-label="'Open ' + row.annotation + ' on Pinterest Ideas'">
                            <svg class="w-3.5 h-3.5 shrink-0 pd-ic" aria-hidden="true"><use href="#pd-ext"/></svg>
                          </a>
                        </td>
                      </tr>
                    </template>
                    <template x-if="filteredAnnotationsIntelRows().length === 0">
                      <tr>
                        <td colspan="4" class="px-3 py-4 text-center text-xs text-slate-500 dark:text-slate-400" x-text="pinTaxTreeFilter ? 'No inspected annotations match the selected category branch.' : 'No stored annotations available to inspect for this pin.'"></td>
                      </tr>
                    </template>
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 5-Cell Integrated Telemetry Ribbon -->
      <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xs overflow-hidden">
        <div class="grid grid-cols-2 lg:grid-cols-5 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
          <div class="p-4 flex flex-col justify-between min-w-0 overflow-hidden">
            <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Saves</div>
            <div class="mt-2 min-w-0">
              <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 truncate" x-text="formatNumber(dossier?.creative?.save_count)"></div>
              <div class="mt-1">
                <span class="inline-flex items-center px-1.5 py-0.5 rounded text-[10.5px] font-mono tabular-nums font-semibold" :class="isPositive24hGain() ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400 px-0'" x-text="format24hSaveDelta()"></span>
              </div>
            </div>
          </div>
          <div class="p-4 flex flex-col justify-between min-w-0 overflow-hidden">
            <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Daily Velocity</div>
            <div class="mt-2 min-w-0">
              <div class="flex flex-wrap items-baseline gap-1.5 min-w-0">
                <span class="font-bold font-mono tabular-nums leading-tight max-w-full truncate" :class="(getLive24hVelocityNum() !== null && getLive24hVelocityNum() > 0) ? 'px-1.5 py-0.5 rounded-md bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 text-lg xl:text-xl' : 'text-2xl text-slate-900 dark:text-slate-100'" x-text="formatLive24hVelocity()"></span>
                <span class="text-[10px] text-slate-500 dark:text-slate-400 font-mono shrink-0" x-text="isSingleDayBaseline() ? 'Day 1' : '24h'"></span>
              </div>
              <div class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 truncate" x-text="formatLifetimeVelocityCaption()"></div>
            </div>
          </div>
          <div class="p-4 flex flex-col justify-between min-w-0 overflow-hidden">
            <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Repins</div>
            <div class="mt-2 min-w-0">
              <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 truncate" x-text="formatNumber(dossier?.creative?.repin_count)"></div>
              <div class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 truncate" x-text="formatViralityRatio()"></div>
            </div>
          </div>
          <div class="p-4 flex flex-col justify-between min-w-0 overflow-hidden">
            <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Best SERP Rank</div>
            <div class="mt-2 min-w-0">
              <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 truncate" x-text="getBestRankDisplay()"></div>
              <div class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 truncate" x-text="getSerpFootprintSummary()"></div>
            </div>
          </div>
          <div class="col-span-2 lg:col-span-1 p-4 flex flex-col justify-between min-w-0 overflow-hidden">
            <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Engagement</div>
            <div class="mt-2 min-w-0">
              <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 truncate" x-text="formatNumber(totalEngagementScore())"></div>
              <div class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 leading-snug">
                <span x-text="formatNumber(totalReactions())"></span> reactions ·
                <span x-text="formatNumber(totalComments())"></span> comments ·
                <span x-text="formatNumber(totalShares())"></span> shares
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Slate Monochrome Performance Trajectory -->
      <div class="p-5 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-4 shadow-xs">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div class="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-300">Performance Trajectory</div>
            <div class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Historical daily save progression and velocity across tracked snapshots.</div>
          </div>
          <div class="flex items-center gap-2 flex-wrap">
            <div class="flex items-center p-0.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 text-[11px] font-mono">
              <button type="button" @click="chartMetric = 'saves'" class="px-2.5 py-1 rounded-lg transition cursor-pointer pd-f" :class="chartMetric === 'saves' ? '${tfOn}' : '${tfOff}'">Saves</button>
              <button type="button" @click="chartMetric = 'velocity'" class="px-2.5 py-1 rounded-lg transition cursor-pointer pd-f" :class="chartMetric === 'velocity' ? '${tfOn}' : '${tfOff}'">Velocity</button>
            </div>
            <div class="flex items-center p-0.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 text-[11px] font-mono">
              <template x-for="tf in [['7d','7D'],['15d','15D'],['30d','30D'],['all','ALL']]" :key="tf[0]">
                <button type="button" @click="chartTimeframe = tf[0]" class="px-2.5 py-1 rounded-lg transition cursor-pointer pd-f" :class="chartTimeframe === tf[0] ? '${tfOn}' : '${tfOff}'" x-text="tf[1]"></button>
              </template>
            </div>
          </div>
        </div>

        <div class="relative w-full h-44 bg-slate-50/70 dark:bg-slate-950/60 rounded-xl border border-slate-200/80 dark:border-slate-800 p-2 flex items-center justify-center overflow-hidden">
          <template x-if="computeChartPoints().length >= 2">
            <div class="relative w-full h-full">
              <svg class="w-full h-full" viewBox="0 0 800 180" preserveAspectRatio="none" aria-label="Pin performance trajectory chart">
                <defs>
                  <linearGradient id="chart-area-grad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="#64748b" stop-opacity="0.22" />
                    <stop offset="100%" stop-color="#64748b" stop-opacity="0.0" />
                  </linearGradient>
                </defs>
                <line x1="40" y1="30" x2="760" y2="30" stroke="currentColor" class="text-slate-200 dark:text-slate-800" stroke-dasharray="4 4" stroke-width="1" />
                <line x1="40" y1="90" x2="760" y2="90" stroke="currentColor" class="text-slate-200 dark:text-slate-800" stroke-dasharray="4 4" stroke-width="1" />
                <line x1="40" y1="150" x2="760" y2="150" stroke="currentColor" class="text-slate-200 dark:text-slate-800" stroke-dasharray="4 4" stroke-width="1" />
                <path :d="buildSvgAreaPath()" fill="url(#chart-area-grad)" />
                <path :d="buildSvgLinePath()" fill="none" :stroke="isDark ? '#e2e8f0' : '#0f172a'" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
              <div class="absolute inset-0 pointer-events-none">
                <template x-for="(pt, idx) in computeChartPoints()" :key="idx">
                  <div role="button" tabindex="0" :aria-label="(pt.snapshot?.snapshot_date || '') + ': ' + formatNumber(pt.snapshot?.save_count) + ' saves, velocity ' + formatRowVelocity(pt.snapshot)" class="absolute pointer-events-auto cursor-pointer rounded-full transition-transform hover:scale-150 focus:scale-150 -translate-x-1/2 -translate-y-1/2 pd-f" :style="'left: ' + ((pt.x / 800) * 100) + '%; top: ' + ((pt.y / 180) * 100) + '%; width: 9px; height: 9px; background-color: ' + (isDark ? '#f8fafc' : '#0f172a') + '; border: 1.5px solid ' + (isDark ? '#0f172a' : '#ffffff') + ';'" @mouseenter="hoveredChartPoint = pt" @mouseleave="hoveredChartPoint = null" @focus="hoveredChartPoint = pt" @blur="hoveredChartPoint = null"></div>
                </template>
              </div>
            </div>
          </template>
          <template x-if="computeChartPoints().length < 2">
            <div class="text-xs text-slate-500 dark:text-slate-400 font-mono text-center space-y-1.5 py-6">
              <div class="flex items-center justify-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300">
                <svg class="w-4 h-4 text-slate-500 dark:text-slate-400 pd-ic" aria-hidden="true"><use href="#pd-chart"/></svg>
                <span>Single Snapshot Registered</span>
              </div>
              <div class="text-[11px] text-slate-500 dark:text-slate-400">Trajectory curve activates as subsequent daily snapshots record progression.</div>
            </div>
          </template>
          <template x-if="hoveredChartPoint">
            <div class="absolute z-20 pointer-events-none min-w-[140px] px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-lg text-xs font-mono tabular-nums space-y-0.5" :style="'left: ' + Math.min(72, Math.max(4, (hoveredChartPoint.x / 800) * 100)) + '%; top: 12px;'">
              <div class="text-slate-500 dark:text-slate-400 font-semibold" x-text="hoveredChartPoint.snapshot?.snapshot_date"></div>
              <div class="text-slate-900 dark:text-slate-100 font-bold" x-text="formatNumber(hoveredChartPoint.snapshot?.save_count) + ' saves'"></div>
              <div class="text-slate-600 dark:text-slate-300 text-[10.5px]" x-text="'Velocity: ' + formatRowVelocity(hoveredChartPoint.snapshot)"></div>
            </div>
          </template>
        </div>
      </div>
  `;
}
