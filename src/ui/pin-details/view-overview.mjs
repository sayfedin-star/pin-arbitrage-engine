/**
 * Pin Details UI — Right Column Overview: Provenance Badges, Annotations Inspector,
 * 5-Cell Integrated Telemetry Ribbon & Slate Monochrome Trajectory Chart
 * (`src/ui/pin-details/view-overview.mjs`, <= 340 LOC)
 */

export function getPinDetailsOverviewHtml() {
  return `
      <!-- Executive Status & Creative Card -->
      <div class="p-5 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-4 shadow-xs">

        <!-- Semantic Green/Red Status Chips (Icon + Short Label, Zero-404 Canonical Link) -->
        <div class="flex items-center gap-2 flex-wrap text-xs">
          <template x-if="!dossier?.creative?.is_repin && dossier?.creative?.is_canonical_root !== false">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900 font-semibold">
              <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
              <span>Original</span>
            </span>
          </template>
          <template x-if="(dossier?.creative?.is_repin || dossier?.creative?.is_canonical_root === false) && !isCanonicalRoot() && canonicalPinId()">
            <a
              :href="getCanonicalPinHref()"
              :target="canonicalHasDossier() ? null : '_blank'"
              :rel="canonicalHasDossier() ? null : 'noopener noreferrer'"
              class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg chip-rose chip-rose-link text-rose-600 dark:text-rose-400 border font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              :title="canonicalHasDossier() ? ('Open canonical pin #' + canonicalPinId()) : ('Open canonical pin #' + canonicalPinId() + ' on Pinterest')"
            >
              <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>
              <span class="font-mono tabular-nums" x-text="'Repin · #' + canonicalPinId()"></span>
            </a>
          </template>
          <template x-if="(dossier?.creative?.is_repin || dossier?.creative?.is_canonical_root === false) && (isCanonicalRoot() || !canonicalPinId())">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg chip-rose text-rose-600 dark:text-rose-400 border font-semibold">
              <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>
              <span>Repin</span>
            </span>
          </template>

          <template x-if="!dossier?.creative?.is_linkless && dossier?.creative?.destination_url">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900 font-semibold">
              <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
              <span>Direct Link</span>
            </span>
          </template>
          <template x-if="dossier?.creative?.is_linkless || !dossier?.creative?.destination_url">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg chip-rose text-rose-600 dark:text-rose-400 border font-semibold">
              <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18.84 12.25 20.56 10.53a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M5.17 11.75 3.45 13.47a5 5 0 0 0 7.07 7.07l1.71-1.71"/><line x1="2" y1="2" x2="22" y2="22"/></svg>
              <span>Linkless</span>
            </span>
          </template>

          <template x-if="dossier?.seo?.is_indexed_google">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-900 font-semibold">
              <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>
              <span>Google Indexed</span>
            </span>
          </template>
          <template x-if="dossier?.seo && !dossier.seo.is_indexed_google">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg chip-rose text-rose-600 dark:text-rose-400 border font-semibold">
              <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>
              <span x-text="dossier?.seo?.noindex_reason ? ('Noindex · ' + dossier.seo.noindex_reason) : 'Not Indexed'"></span>
            </span>
          </template>

          <template x-if="dossier?.creative?.has_ai_disclosure">
            <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-mono text-[11px]">
              <span>AI Disclosure</span>
            </span>
          </template>
          <template x-if="dossier?.creative?.is_carousel">
            <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-mono text-[11px]">
              <span>Carousel</span>
            </span>
          </template>
          <template x-if="dossier?.creative?.root_age_verified">
            <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700 font-mono text-[11px]">
              <span>Root Age Verified</span>
            </span>
          </template>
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
            <button
              type="button"
              @click="copyAltText()"
              class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-medium shrink-0 inline-flex items-center gap-1 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
            >
              <i data-lucide="copy" class="w-3 h-3" aria-hidden="true"></i>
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
                <button
                  type="button"
                  @click="pinTaxResetFilter()"
                  :aria-current="!pinTaxTreeFilter ? 'page' : null"
                  :class="!pinTaxTreeFilter
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800'"
                  class="px-2 py-0.5 rounded-md transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                >All Categories</button>
                <template x-for="crumb in pinTaxBreadcrumbs" :key="crumb.path">
                  <span class="inline-flex items-center gap-1">
                    <svg class="w-3 h-3 text-slate-400 dark:text-slate-600 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
                    <button
                      type="button"
                      @click="pinTaxJumpToBreadcrumb(crumb.path)"
                      :aria-current="crumb.isCurrent ? 'page' : null"
                      :class="crumb.isCurrent
                        ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold'
                        : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'"
                      class="px-2 py-0.5 rounded-md transition max-w-[180px] truncate cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                      x-text="crumb.name"
                    ></button>
                  </span>
                </template>
              </nav>
              <button
                type="button"
                x-show="pinTaxTreeFilter"
                x-cloak
                @click="pinTaxResetFilter()"
                class="text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white underline cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 rounded px-1"
              >Reset</button>
            </div>

            <div x-show="pinTaxBubbles.length > 0" class="flex items-center gap-2 flex-wrap" role="group" aria-label="Pin category bubbles">
              <template x-for="cap in pinTaxBubbles" :key="cap.path">
                <button
                  type="button"
                  @click="pinTaxClickBubble(cap)"
                  :aria-pressed="pinTaxTreeFilter === cap.path ? 'true' : 'false'"
                  :title="cap.path"
                  :class="pinTaxTreeFilter === cap.path
                    ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                    : 'bg-slate-50 dark:bg-slate-950/70 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:border-slate-400 dark:hover:border-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'"
                  class="px-3 py-1.5 rounded-full text-xs border transition inline-flex items-center gap-1.5 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                >
                  <span class="font-semibold truncate max-w-[190px]" x-text="cap.name"></span>
                  <span class="text-[10.5px] font-mono tabular-nums opacity-75" x-text="formatPinTaxTagCount(cap.tag_count)"></span>
                  <span class="text-[10.5px] font-mono tabular-nums opacity-75" aria-hidden="true">&middot;</span>
                  <span class="text-[10.5px] font-mono tabular-nums opacity-85" x-text="formatPinTaxBubbleVol(cap)"></span>
                  <template x-if="(cap.child_count || 0) > 0">
                    <svg class="w-3 h-3 opacity-60 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
                  </template>
                </button>
              </template>
            </div>
            <p x-show="pinTaxTreeFilter && pinTaxBubbles.length === 0" class="text-[11px] text-slate-500 dark:text-slate-400">
              Leaf category &mdash; filtering Vision Tags and Volume inspection below.
            </p>
          </div>
        </template>

        <!-- Vision Tags & On-Demand Volume / Taxonomy Table -->
        <template x-if="activeLiveTags().length > 0">
          <div class="space-y-2 pt-1">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Vision Tags</span>
                <template x-if="pinTaxTreeFilter">
                  <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-mono tabular-nums bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300" x-text="visibleLiveTags().length + ' / ' + activeLiveTags().length"></span>
                </template>
              </div>
              <button
                type="button"
                @click="toggleAnnotationsIntel()"
                :aria-expanded="annotationsIntelOpen ? 'true' : 'false'"
                aria-controls="annotations-intel-panel"
                class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                :class="annotationsIntelOpen
                  ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100'
                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700 dark:hover:bg-slate-700'"
                title="Inspect search volume and taxonomy tree"
              >
                <span x-text="'Inspect Volume & Taxonomy (' + visibleLiveTags().length + ')'"></span>
                <svg class="w-3.5 h-3.5 transition-transform duration-150" :class="annotationsIntelOpen ? 'rotate-180' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
              </button>
            </div>
            <div class="flex items-center gap-1.5 flex-wrap">
              <template x-for="tag in visibleLiveTags()" :key="tag.name">
                <span class="px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300" x-text="decodeText(tag.name)"></span>
              </template>
              <template x-if="pinTaxTreeFilter && visibleLiveTags().length === 0">
                <span class="text-[11px] text-slate-500 dark:text-slate-400">No vision tags matched this category branch.</span>
              </template>
            </div>

            <div
              id="annotations-intel-panel"
              x-show="annotationsIntelOpen"
              class="mt-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 overflow-hidden"
              x-cloak
            >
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
                              <a :href="safeUrl(row.standalone_url || row.link)" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" title="Standalone Pinterest Interest">Standalone</a>
                            </template>
                            <template x-if="!(row.category_tree_text || (Array.isArray(row.category_tree) && row.category_tree.length)) && !row.is_standalone">
                              <span class="text-slate-500 dark:text-slate-400">&mdash;</span>
                            </template>
                          </td>
                          <td class="px-3 py-2 text-right whitespace-nowrap">
                            <a :href="safeUrl(row.link)" target="_blank" rel="noopener noreferrer" class="inline-flex items-center justify-center w-6 h-6 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors" :aria-label="'Open ' + row.annotation + ' on Pinterest Ideas'">
                              <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M7 7h10v10"/></svg>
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
        </template>
      </div>

      <!-- 5-Cell Integrated Telemetry Ribbon (DESIGN.md) -->
      <div class="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xs overflow-hidden">
        <div class="grid grid-cols-2 lg:grid-cols-5 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800">
          <!-- Cell 1: Total Saves -->
          <div class="p-4 flex flex-col justify-between">
            <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Saves</div>
            <div class="mt-2">
              <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatNumber(dossier?.creative?.save_count)"></div>
              <div class="mt-1">
                <span
                  class="inline-flex items-center px-1.5 py-0.5 rounded text-[10.5px] font-mono tabular-nums font-semibold"
                  :class="isPositive24hGain() ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400 px-0'"
                  x-text="format24hSaveDelta()"
                ></span>
              </div>
            </div>
          </div>

          <!-- Cell 2: Daily Velocity -->
          <div class="p-4 flex flex-col justify-between">
            <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Daily Velocity</div>
            <div class="mt-2">
              <div class="flex items-baseline gap-1.5">
                <span
                  class="text-2xl font-bold font-mono tabular-nums"
                  :class="(getLive24hVelocityNum() !== null && getLive24hVelocityNum() > 0) ? 'px-1.5 py-0.5 rounded-md bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400 text-xl' : 'text-slate-900 dark:text-slate-100'"
                  x-text="formatLive24hVelocity()"
                ></span>
                <span class="text-[10px] text-slate-500 dark:text-slate-400 font-mono" x-text="isSingleDayBaseline() ? 'baseline' : '24h'"></span>
              </div>
              <div class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 truncate" x-text="formatLifetimeVelocityCaption()"></div>
            </div>
          </div>

          <!-- Cell 3: Total Repins -->
          <div class="p-4 flex flex-col justify-between">
            <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Repins</div>
            <div class="mt-2">
              <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatNumber(dossier?.creative?.repin_count)"></div>
              <div class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1" x-text="formatViralityRatio()"></div>
            </div>
          </div>

          <!-- Cell 4: Best SERP Rank -->
          <div class="p-4 flex flex-col justify-between">
            <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Best SERP Rank</div>
            <div class="mt-2">
              <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="getBestRankDisplay()"></div>
              <div class="text-[10.5px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-1 truncate" x-text="getSerpFootprintSummary()"></div>
            </div>
          </div>

          <!-- Cell 5: Total Engagement -->
          <div class="col-span-2 lg:col-span-1 p-4 flex flex-col justify-between">
            <div class="text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Engagement</div>
            <div class="mt-2">
              <div class="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100" x-text="formatNumber(totalEngagementScore())"></div>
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
              <button type="button" @click="chartMetric = 'saves'" class="px-2.5 py-1 rounded-lg transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="chartMetric === 'saves' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">Saves</button>
              <button type="button" @click="chartMetric = 'velocity'" class="px-2.5 py-1 rounded-lg transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="chartMetric === 'velocity' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">Velocity</button>
            </div>
            <div class="flex items-center p-0.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 text-[11px] font-mono">
              <button type="button" @click="chartTimeframe = '7d'" class="px-2.5 py-1 rounded-lg transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="chartTimeframe === '7d' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">7D</button>
              <button type="button" @click="chartTimeframe = '15d'" class="px-2.5 py-1 rounded-lg transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="chartTimeframe === '15d' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">15D</button>
              <button type="button" @click="chartTimeframe = '30d'" class="px-2.5 py-1 rounded-lg transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="chartTimeframe === '30d' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">30D</button>
              <button type="button" @click="chartTimeframe = 'all'" class="px-2.5 py-1 rounded-lg transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500" :class="chartTimeframe === 'all' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 font-semibold shadow-2xs' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'">ALL</button>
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
                  <div
                    role="button"
                    tabindex="0"
                    :aria-label="(pt.snapshot?.snapshot_date || '') + ': ' + formatNumber(pt.snapshot?.save_count) + ' saves, velocity ' + formatRowVelocity(pt.snapshot)"
                    class="absolute pointer-events-auto cursor-pointer rounded-full transition-transform hover:scale-150 focus:scale-150 -translate-x-1/2 -translate-y-1/2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
                    :style="'left: ' + ((pt.x / 800) * 100) + '%; top: ' + ((pt.y / 180) * 100) + '%; width: 9px; height: 9px; background-color: ' + (isDark ? '#f8fafc' : '#0f172a') + '; border: 1.5px solid ' + (isDark ? '#0f172a' : '#ffffff') + ';'"
                    @mouseenter="hoveredChartPoint = pt"
                    @mouseleave="hoveredChartPoint = null"
                    @focus="hoveredChartPoint = pt"
                    @blur="hoveredChartPoint = null"
                  ></div>
                </template>
              </div>
            </div>
          </template>

          <template x-if="computeChartPoints().length < 2">
            <div class="text-xs text-slate-500 dark:text-slate-400 font-mono text-center space-y-1.5 py-6">
              <div class="flex items-center justify-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300">
                <svg class="w-4 h-4 text-slate-500 dark:text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>
                <span>Single Snapshot Registered</span>
              </div>
              <div class="text-[11px] text-slate-500 dark:text-slate-400">Trajectory curve activates as subsequent daily snapshots record progression.</div>
            </div>
          </template>

          <template x-if="hoveredChartPoint">
            <div
              class="absolute z-20 pointer-events-none min-w-[140px] px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-lg text-xs font-mono tabular-nums space-y-0.5"
              :style="'left: ' + Math.min(72, Math.max(4, (hoveredChartPoint.x / 800) * 100)) + '%; top: 12px;'"
            >
              <div class="text-slate-500 dark:text-slate-400 font-semibold" x-text="hoveredChartPoint.snapshot?.snapshot_date"></div>
              <div class="text-slate-900 dark:text-slate-100 font-bold" x-text="formatNumber(hoveredChartPoint.snapshot?.save_count) + ' saves'"></div>
              <div class="text-slate-600 dark:text-slate-300 text-[10.5px]" x-text="'Velocity: ' + formatRowVelocity(hoveredChartPoint.snapshot)"></div>
            </div>
          </template>
        </div>
      </div>
  `;
}
