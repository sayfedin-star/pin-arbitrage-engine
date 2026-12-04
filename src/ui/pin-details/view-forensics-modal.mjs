/**
 * Pin Details UI — Tab 3 (Cross-Pillar Intelligence) & Campaign Membership Modal
 * (`src/ui/pin-details/view-forensics-modal.mjs`)
 */

export function getPinDetailsForensicsHtml() {
  return `
        <!-- TAB 3: CROSS-PILLAR INTELLIGENCE -->
        <div x-show="activeTab === 'forensics'" class="space-y-4">
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">

            <!-- Card 1: Creator & Origin Provenance -->
            <div class="p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3.5 shadow-xs">
              <div class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-2 flex items-center justify-between">
                <span>Creator &amp; Origin Provenance</span>
                <span class="text-[11px] font-mono text-slate-500 dark:text-slate-400">Attribution</span>
              </div>
              <div class="space-y-2 text-xs">
                <div class="flex items-center justify-between">
                  <span class="text-slate-500 dark:text-slate-400">Authentic Original</span>
                  <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="(!dossier?.algorithmic_intelligence?.is_repin && dossier?.algorithmic_intelligence?.is_canonical_root !== false) ? 'Yes (Original Creator)' : (!dossier?.algorithmic_intelligence?.is_repin ? 'Canonical Variant' : 'No (Curated Repin)')"></span>
                </div>
                <div class="flex items-center justify-between">
                  <span class="text-slate-500 dark:text-slate-400">Origin Pinner</span>
                  <template x-if="getCreatorUsername()">
                    <a :href="getCreatorProfileUrl()" class="font-mono text-slate-900 dark:text-slate-100 hover:underline font-semibold" x-text="formatOriginPinner()"></a>
                  </template>
                  <template x-if="!getCreatorUsername()">
                    <span class="font-mono text-slate-800 dark:text-slate-200 font-medium" x-text="formatOriginPinner()"></span>
                  </template>
                </div>
                <template x-if="getCreatorDbMetrics().hasMetrics">
                  <div class="pt-2 mt-1 border-t border-slate-100 dark:border-slate-800 space-y-1.5">
                    <div class="flex items-center justify-between">
                      <span class="text-slate-500 dark:text-slate-400">Total audience</span>
                      <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="formatCreatorMetric(getCreatorDbMetrics().totalAudience)"></span>
                    </div>
                    <div class="flex items-center justify-between">
                      <span class="text-slate-500 dark:text-slate-400">Impressions</span>
                      <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="formatCreatorMetric(getCreatorDbMetrics().impressions)"></span>
                    </div>
                    <div class="flex items-center justify-between">
                      <span class="text-slate-500 dark:text-slate-400">Account total pins</span>
                      <span class="font-mono tabular-nums font-medium text-slate-800 dark:text-slate-200" x-text="formatNumber(getCreatorDbMetrics().totalPins || 0)"></span>
                    </div>
                    <template x-if="getCreatorDbMetrics().totalBoards > 0">
                      <div class="flex items-center justify-between">
                        <span class="text-slate-500 dark:text-slate-400">Account boards</span>
                        <span class="font-mono tabular-nums text-slate-800 dark:text-slate-200" x-text="formatNumber(getCreatorDbMetrics().totalBoards)"></span>
                      </div>
                    </template>
                  </div>
                </template>
                <div class="flex items-center justify-between">
                  <span class="text-slate-500 dark:text-slate-400">Verified Merchant</span>
                  <span class="font-semibold text-slate-800 dark:text-slate-200" x-text="dossier?.algorithmic_intelligence?.creator_is_verified_merchant ? 'Verified Merchant' : 'Standard Pinner'"></span>
                </div>
                <template x-if="getCreatorDbMetrics().followers">
                  <div class="flex items-center justify-between">
                    <span class="text-slate-500 dark:text-slate-400">Followers</span>
                    <span class="font-mono tabular-nums text-slate-800 dark:text-slate-200" x-text="formatNumber(getCreatorDbMetrics().followers)"></span>
                  </div>
                </template>
                <div class="flex items-center justify-between">
                  <span class="text-slate-500 dark:text-slate-400">Creation Method</span>
                  <span class="font-mono text-slate-700 dark:text-slate-300" x-text="formatCreationMethodLabel()"></span>
                </div>
              </div>
            </div>

            <!-- Card 2: Google & Search Indexing -->
            <div class="p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3.5 shadow-xs">
              <div class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-2 flex items-center justify-between">
                <span>Google &amp; Search Indexing</span>
                <span class="text-[11px] font-mono text-slate-500 dark:text-slate-400">SEO Health</span>
              </div>
              <div class="space-y-2 text-xs">
                <div class="flex items-center justify-between">
                  <span class="text-slate-500 dark:text-slate-400">Google Web Indexing</span>
                  <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="!dossier?.algorithmic_intelligence?.seo_noindex_reason ? 'Fully Indexed' : ('Excluded: ' + dossier.algorithmic_intelligence.seo_noindex_reason)"></span>
                </div>
                <div class="flex items-center justify-between">
                  <span class="text-slate-500 dark:text-slate-400">Canonical Status</span>
                  <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="isCanonicalRoot() ? 'Canonical Root' : ('Repin (#' + canonicalPinId() + ')')"></span>
                </div>
                <template x-if="!isCanonicalRoot() && canonicalPinId()">
                  <div class="flex items-center justify-between">
                    <span class="text-slate-500 dark:text-slate-400">Canonical Pin ID</span>
                    <a :href="'/pin/' + encodeURIComponent(canonicalPinId())" class="font-mono tabular-nums text-slate-900 dark:text-slate-100 hover:underline font-semibold" x-text="'#' + canonicalPinId()"></a>
                  </div>
                </template>
                <template x-if="dossier?.algorithmic_intelligence?.seo_canonical_url">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-slate-500 dark:text-slate-400 shrink-0">Canonical URL</span>
                    <a :href="safeUrl(dossier.algorithmic_intelligence.seo_canonical_url)" target="_blank" rel="noopener noreferrer" class="font-mono text-slate-700 dark:text-slate-300 hover:underline truncate max-w-[200px]" x-text="dossier.algorithmic_intelligence.seo_canonical_url"></a>
                  </div>
                </template>
                <template x-if="dossier?.algorithmic_intelligence?.seo_title">
                  <div class="space-y-0.5 pt-1.5 border-t border-slate-100 dark:border-slate-800">
                    <span class="text-slate-500 dark:text-slate-400 text-[10px] uppercase font-mono">SEO Title</span>
                    <p class="text-slate-700 dark:text-slate-300 font-medium leading-relaxed truncate" x-text="decodeText(dossier.algorithmic_intelligence.seo_title)"></p>
                  </div>
                </template>
                <template x-if="dossier?.algorithmic_intelligence?.seo_description">
                  <div class="space-y-0.5 pt-1">
                    <span class="text-slate-500 dark:text-slate-400 text-[10px] uppercase font-mono">SEO Description</span>
                    <p class="text-slate-600 dark:text-slate-300 line-clamp-2 text-[11px] leading-relaxed" x-text="decodeText(dossier.algorithmic_intelligence.seo_description)"></p>
                  </div>
                </template>
              </div>
            </div>

            <!-- Card 3: SEO & Related Interests Taxonomy -->
            <div class="p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3.5 shadow-xs">
              <div class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-2 flex items-center justify-between">
                <span>SEO &amp; Related Interests</span>
                <span class="text-[11px] font-mono text-slate-500 dark:text-slate-400">Category Graph</span>
              </div>
              <div class="space-y-2 text-xs">
                <div class="space-y-1">
                  <span class="text-slate-500 dark:text-slate-400">Category Breadcrumbs</span>
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <template x-for="(crumb, cIdx) in (dossier?.algorithmic_intelligence?.category_breadcrumbs || [])" :key="cIdx">
                      <span class="inline-flex items-center gap-1">
                        <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-[11px]" x-text="formatCategoryCrumb(crumb)"></span>
                        <span x-show="cIdx < (dossier?.algorithmic_intelligence?.category_breadcrumbs?.length || 0) - 1" class="text-slate-400 dark:text-slate-600 text-[10px]">/</span>
                      </span>
                    </template>
                    <template x-if="!(dossier?.algorithmic_intelligence?.category_breadcrumbs?.length)">
                      <span class="text-slate-500 font-mono">—</span>
                    </template>
                  </div>
                </div>

                <div class="space-y-1 pt-1.5 border-t border-slate-100 dark:border-slate-800">
                  <span class="text-slate-500 dark:text-slate-400">Related Search Interests</span>
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <template x-for="(interest, iIdx) in (dossier?.algorithmic_intelligence?.seo_related_interests || [])" :key="iIdx">
                      <a
                        :href="'/keywords?q=' + encodeURIComponent(formatInterestName(interest))"
                        class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700 text-[11px] transition font-medium"
                        x-text="formatInterestName(interest)"
                      ></a>
                    </template>
                    <template x-if="!(dossier?.algorithmic_intelligence?.seo_related_interests?.length)">
                      <span class="text-slate-500 font-mono">—</span>
                    </template>
                  </div>
                </div>

                <div class="flex items-center justify-between pt-1.5 border-t border-slate-100 dark:border-slate-800">
                  <span class="text-slate-500 dark:text-slate-400">Board Total Pins</span>
                  <span class="font-mono tabular-nums text-slate-800 dark:text-slate-200" x-text="dossier?.algorithmic_intelligence?.board_pin_count || dossier?.algorithmic_intelligence?.board_metrics?.pin_count || '—'"></span>
                </div>
              </div>
            </div>

            <!-- Card 4: Visual Taxonomy & Entities -->
            <div class="p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3.5 shadow-xs">
              <div class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-2 flex items-center justify-between">
                <span>Visual Taxonomy &amp; Entities</span>
                <span class="text-[11px] font-mono text-slate-500 dark:text-slate-400">Vision</span>
              </div>
              <div class="space-y-2 text-xs">
                <div class="flex items-center justify-between">
                  <span class="text-slate-500 dark:text-slate-400">Dominant Swatch</span>
                  <div class="flex items-center gap-1.5">
                    <span class="w-3.5 h-3.5 rounded-full border border-slate-300 dark:border-slate-600 inline-block" :style="'background-color: ' + safeColor(dossier?.creative?.dominant_color)"></span>
                    <span class="font-mono text-slate-900 dark:text-slate-100" x-text="safeColor(dossier?.creative?.dominant_color)"></span>
                  </div>
                </div>
                <template x-if="dossier?.algorithmic_intelligence?.image_signature">
                  <div class="flex items-center justify-between">
                    <span class="text-slate-500 dark:text-slate-400">Image Signature</span>
                    <div class="flex items-center gap-1">
                      <span class="font-mono text-[10.5px] text-slate-700 dark:text-slate-300 max-w-[140px] truncate" x-text="dossier.algorithmic_intelligence.image_signature"></span>
                      <button
                        type="button"
                        @click="copyText(dossier.algorithmic_intelligence.image_signature, 'Image Signature')"
                        class="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                        aria-label="Copy image signature"
                        title="Copy image signature"
                      >
                        <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
                      </button>
                    </div>
                  </div>
                </template>
                <div class="space-y-1 pt-1.5 border-t border-slate-100 dark:border-slate-800">
                  <span class="text-slate-500 dark:text-slate-400">Identified Objects</span>
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <template x-for="obj in (dossier?.algorithmic_intelligence?.visual_objects || [])" :key="typeof obj === 'string' ? obj : (obj.label || JSON.stringify(obj))">
                      <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-[11px]" x-text="formatVisualObject(obj)"></span>
                    </template>
                    <template x-if="!(dossier?.algorithmic_intelligence?.visual_objects?.length)">
                      <span class="text-slate-500 font-mono">—</span>
                    </template>
                  </div>
                </div>
              </div>
            </div>

            <!-- Card 5: Commercial & Outbound Link -->
            <div class="p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3.5 shadow-xs">
              <div class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-2 flex items-center justify-between">
                <span>Outbound &amp; Monetization</span>
                <span class="text-[11px] font-mono text-slate-500 dark:text-slate-400">Destination</span>
              </div>
              <div class="space-y-2 text-xs">
                <div class="flex items-center justify-between">
                  <span class="text-slate-500 dark:text-slate-400">Linkless Pin</span>
                  <span class="font-semibold text-slate-900 dark:text-slate-100" x-text="dossier?.algorithmic_intelligence?.is_go_linkless ? 'Yes (Organic Linkless)' : 'No (External Outlink)'"></span>
                </div>
                <template x-if="getPinDomain()">
                  <div class="flex items-center justify-between">
                    <span class="text-slate-500 dark:text-slate-400">Target Domain</span>
                    <a :href="getDomainProfileUrl()" class="font-mono text-slate-900 dark:text-slate-100 font-semibold hover:underline" x-text="getPinDomain()"></a>
                  </div>
                </template>
                <template x-if="dossier?.creative?.destination_url">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-slate-500 dark:text-slate-400 shrink-0">Destination URL</span>
                    <div class="flex items-center gap-1 truncate">
                      <a :href="safeUrl(dossier.creative.destination_url)" target="_blank" rel="noopener noreferrer" class="font-mono text-slate-700 dark:text-slate-300 hover:underline truncate max-w-[180px]" x-text="dossier.creative.destination_url"></a>
                      <button type="button" @click="copyUrl(dossier.creative.destination_url)" class="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer" aria-label="Copy destination URL" title="Copy destination URL">
                        <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
                      </button>
                    </div>
                  </div>
                </template>
                <template x-if="dossier?.algorithmic_intelligence?.tracked_link || dossier?.creative?.tracked_link">
                  <div class="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-100 dark:border-slate-800">
                    <span class="text-slate-500 dark:text-slate-400 shrink-0">Tracked Link</span>
                    <div class="flex items-center gap-1 truncate">
                      <span class="font-mono text-[11px] text-slate-700 dark:text-slate-300 truncate max-w-[180px]" x-text="dossier.algorithmic_intelligence.tracked_link || dossier.creative.tracked_link"></span>
                      <button type="button" @click="copyText(dossier.algorithmic_intelligence.tracked_link || dossier.creative.tracked_link, 'Tracked Link')" class="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer" aria-label="Copy tracked link" title="Copy tracked link">
                        <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
                      </button>
                    </div>
                  </div>
                </template>
                <template x-if="dossier?.algorithmic_intelligence?.affiliate_networks?.length">
                  <div class="space-y-1 pt-1.5 border-t border-slate-100 dark:border-slate-800">
                    <span class="text-slate-500 dark:text-slate-400">Affiliate Networks</span>
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <template x-for="net in dossier.algorithmic_intelligence.affiliate_networks" :key="net">
                        <span class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 text-[11px] font-medium" x-text="net"></span>
                      </template>
                    </div>
                  </div>
                </template>
              </div>
            </div>

            <!-- Card 6: Audience Reactions Breakdown (Monochrome Lucide SVG Icons — Zero Raw Emojis) -->
            <div class="p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3.5 shadow-xs">
              <div class="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800 pb-2 flex items-center justify-between">
                <span>Audience Reactions</span>
                <span class="text-[11px] font-mono text-slate-500 dark:text-slate-400">Engagement</span>
              </div>
              <div class="space-y-2 text-xs">
                <div class="flex items-center justify-between">
                  <span class="text-slate-500 dark:text-slate-400">Total Reactions</span>
                  <span class="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100" x-text="formatNumber(dossier?.creative?.reaction_count || latestSnapshot()?.reaction_count || 0)"></span>
                </div>
                <div class="grid grid-cols-5 gap-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-800 text-center">
                  <div class="p-2 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
                    <div class="flex justify-center text-slate-500 dark:text-slate-400"><i data-lucide="heart" class="w-3.5 h-3.5" aria-hidden="true"></i></div>
                    <div class="text-[10.5px] font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1 font-semibold" x-text="getReactionCount('love')"></div>
                    <div class="text-[8.5px] text-slate-500 dark:text-slate-400 uppercase">Love</div>
                  </div>
                  <div class="p-2 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
                    <div class="flex justify-center text-slate-500 dark:text-slate-400"><i data-lucide="lightbulb" class="w-3.5 h-3.5" aria-hidden="true"></i></div>
                    <div class="text-[10.5px] font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1 font-semibold" x-text="getReactionCount('idea')"></div>
                    <div class="text-[8.5px] text-slate-500 dark:text-slate-400 uppercase">Idea</div>
                  </div>
                  <div class="p-2 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
                    <div class="flex justify-center text-slate-500 dark:text-slate-400"><i data-lucide="smile" class="w-3.5 h-3.5" aria-hidden="true"></i></div>
                    <div class="text-[10.5px] font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1 font-semibold" x-text="getReactionCount('haha')"></div>
                    <div class="text-[8.5px] text-slate-500 dark:text-slate-400 uppercase">Haha</div>
                  </div>
                  <div class="p-2 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
                    <div class="flex justify-center text-slate-500 dark:text-slate-400"><i data-lucide="sparkles" class="w-3.5 h-3.5" aria-hidden="true"></i></div>
                    <div class="text-[10.5px] font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1 font-semibold" x-text="getReactionCount('wow')"></div>
                    <div class="text-[8.5px] text-slate-500 dark:text-slate-400 uppercase">Wow</div>
                  </div>
                  <div class="p-2 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
                    <div class="flex justify-center text-slate-500 dark:text-slate-400"><i data-lucide="thumbs-up" class="w-3.5 h-3.5" aria-hidden="true"></i></div>
                    <div class="text-[10.5px] font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1 font-semibold" x-text="getReactionCount('good_try')"></div>
                    <div class="text-[8.5px] text-slate-500 dark:text-slate-400 uppercase">Tried</div>
                  </div>
                </div>
                <div class="flex items-center justify-between pt-1.5 border-t border-slate-100 dark:border-slate-800">
                  <span class="text-slate-500 dark:text-slate-400">Repin Ratio</span>
                  <span class="font-mono tabular-nums text-slate-800 dark:text-slate-200 font-semibold" x-text="formatViralityRatio()"></span>
                </div>
              </div>
            </div>

          </div>

          <!-- Collapsible Raw JSON Inspector -->
          <details class="p-4 sm:p-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs shadow-xs">
            <summary class="font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white cursor-pointer select-none flex items-center gap-2">
              <svg class="w-4 h-4 text-slate-500 dark:text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>
              <span>Raw Telemetry JSON</span>
            </summary>
            <div class="mt-3 pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
              <div class="flex items-center justify-end">
                <button type="button" @click="copyText(JSON.stringify(dossier, null, 2), 'Raw JSON')" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-mono cursor-pointer">
                  Copy JSON
                </button>
              </div>
              <pre class="p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-300 font-mono text-[11px] overflow-x-auto max-h-96" x-text="JSON.stringify(dossier, null, 2)"></pre>
            </div>
          </details>
        </div>
  `;
}

export function getPinDetailsCampaignModalHtml() {
  return `
  <!-- Campaign Membership & Related Pin Graph Seed Modal -->
  <div
    x-show="v4CampaignModalOpen"
    @keydown.escape.window="v4CampaignModalOpen = false"
    class="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
    x-cloak
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="pin-campaign-modal-title"
      @click.away="v4CampaignModalOpen = false"
      class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4"
    >
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          <i data-lucide="folder-kanban" class="w-4 h-4 text-slate-600 dark:text-slate-300" aria-hidden="true"></i>
          <h3 id="pin-campaign-modal-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Campaign Membership</h3>
        </div>
        <button
          type="button"
          @click="v4CampaignModalOpen = false"
          class="p-1 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
          aria-label="Close Campaign Modal"
        >
          <i data-lucide="x" class="w-4 h-4" aria-hidden="true"></i>
        </button>
      </div>

      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <span class="text-[10px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Workspace Campaigns</span>
          <span class="text-[10px] font-mono text-slate-600 dark:text-slate-300" x-text="uniqueTrackedCampaigns.length + ' assigned'"></span>
        </div>
        <template x-if="v4CampaignFolders.length > 0">
          <div class="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
            <template x-for="f in v4CampaignFolders" :key="f.id">
              <div
                class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border transition"
                :class="isFolderAssigned(f.id)
                  ? 'border-slate-400 dark:border-slate-600 bg-slate-100/80 dark:bg-slate-800'
                  : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60'"
              >
                <div class="flex items-center gap-2 min-w-0">
                  <span
                    class="w-4 h-4 rounded flex items-center justify-center border shrink-0"
                    :class="isFolderAssigned(f.id)
                      ? 'bg-slate-900 border-slate-900 text-white dark:bg-slate-100 dark:border-slate-100 dark:text-slate-900'
                      : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'"
                  >
                    <svg x-show="isFolderAssigned(f.id)" class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
                  </span>
                  <a :href="'/campaigns/' + f.id" class="text-xs font-semibold text-slate-900 dark:text-slate-100 hover:underline truncate" x-text="decodeText(f.name || ('Campaign #' + f.id))"></a>
                  <template x-if="getFolderMembership(f.id)">
                    <span class="px-1.5 py-0.5 rounded text-[9px] font-mono uppercase border shrink-0 bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
                          x-text="formatCampaignSourceBadge(getFolderMembership(f.id))"></span>
                  </template>
                </div>
                <div class="shrink-0 flex items-center gap-1.5">
                  <template x-if="isFolderAssigned(f.id) && getFolderMembership(f.id)?.can_remove !== false">
                    <button
                      type="button"
                      @click="removePinFromCampaign(f.id, getFolderMembership(f.id)?.source_type || null)"
                      :disabled="v4CampaignActionBusy"
                      class="px-2 py-1 rounded-lg text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 transition cursor-pointer disabled:opacity-40"
                    >
                      Remove
                    </button>
                  </template>
                  <template x-if="isFolderAssigned(f.id) && getFolderMembership(f.id)?.can_remove === false">
                    <a
                      :href="'/campaigns/' + f.id"
                      class="px-2 py-1 rounded-lg text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700 transition"
                    >
                      Open
                    </a>
                  </template>
                  <template x-if="!isFolderAssigned(f.id)">
                    <button
                      type="button"
                      @click="addPinToSpecificCampaign(f.id)"
                      :disabled="v4CampaignActionBusy"
                      class="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-900 hover:bg-slate-800 text-white dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white transition cursor-pointer disabled:opacity-40"
                    >
                      + Add
                    </button>
                  </template>
                </div>
              </div>
            </template>
          </div>
        </template>
        <template x-if="v4CampaignFolders.length === 0">
          <div class="text-xs text-slate-500 dark:text-slate-400 py-3 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-xl">
            No workspace campaigns found yet.
          </div>
        </template>
      </div>

      <div class="space-y-1.5">
        <label for="pin-seed-target-campaign" class="text-[10px] font-mono uppercase tracking-wider text-slate-500 dark:text-slate-400">Seed Target Campaign</label>
        <select
          id="pin-seed-target-campaign"
          x-model="v4SelectedFolderId"
          class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-slate-100"
        >
          <option value="">Select a campaign...</option>
          <template x-for="f in v4CampaignFolders" :key="f.id">
            <option :value="String(f.id)" x-text="formatCampaignSelectOption(f)"></option>
          </template>
        </select>
      </div>

      <div class="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
        <div class="text-[11px] text-slate-500 dark:text-slate-400 leading-tight">
          Queue this pin as a related graph crawl seed in the selected campaign.
        </div>
        <button
          type="button"
          @click="queuePinAsGraphSeed()"
          :disabled="!v4SelectedFolderId || v4CampaignActionBusy"
          class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-[11px] font-semibold cursor-pointer disabled:opacity-40 inline-flex items-center gap-1.5 shrink-0 transition"
        >
          <i data-lucide="git-branch" class="w-3 h-3" aria-hidden="true"></i>
          <span>Queue Graph Seed</span>
        </button>
      </div>
    </div>
  </div>
  `;
}
