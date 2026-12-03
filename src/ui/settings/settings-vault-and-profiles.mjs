/**
 * src/ui/settings/settings-vault-and-profiles.mjs
 *
 * Calm Slate Monochrome SSR fragments for Settings Cards 4–6:
 * 4. Write-Only Session Cookie Vault (Honest 5-state health + live Test Cookie)
 * 5. Named Rule Profiles CRUD (/api/newborn/rules)
 * 6. Workspace Switcher & CRUD (/api/workspaces)
 */

export function getSettingsVaultAndProfilesHtml() {
  return `
      <!-- Card 4: Write-Only Session Cookie Vault (#cookie) -->
      <section id="cookie" aria-labelledby="settings-card-cookie-title" class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xs space-y-4">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
          <div class="flex items-center gap-2.5">
            <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
              <i data-lucide="key-round" class="w-4 h-4" aria-hidden="true"></i>
            </div>
            <div>
              <h2 id="settings-card-cookie-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Session Cookie Vault (Write-Only)</h2>
              <p class="text-xs text-slate-500 dark:text-slate-400">Encrypted at rest and never echoed back. Enables authenticated deep-scroll surfaces when valid.</p>
            </div>
          </div>

          <span
            class="self-start sm:self-auto px-2.5 py-1 rounded-lg border text-[11px] font-mono font-semibold"
            :class="cookieHealth === 'valid'
              ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400'
              : (cookieHealth === 'untested'
                ? 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                : ((cookieHealth === 'expired' || cookieHealth === 'decrypt_failed')
                  ? 'bg-slate-900 dark:bg-slate-100 border-slate-900 dark:border-slate-100 text-white dark:text-slate-900'
                  : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400'))"
            x-text="cookieHealth === 'valid'
              ? 'Valid (Verified Active)'
              : (cookieHealth === 'untested'
                ? 'Saved — Untested'
                : (cookieHealth === 'expired'
                  ? 'Expired / Rejected'
                  : (cookieHealth === 'decrypt_failed'
                    ? 'Decrypt Failed'
                    : 'Missing (Guest Mode)')))"></span>
        </div>

        <template x-if="cookieLastError || cookieCheckedAt">
          <div class="space-y-2">
            <template x-if="cookieLastError">
              <div class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-xs text-slate-800 dark:text-slate-200 font-mono break-words" x-text="'Status detail: ' + cookieLastError"></div>
            </template>
            <template x-if="cookieCheckedAt">
              <div class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="'Last checked: ' + formatCookieCheckedAt(cookieCheckedAt)"></div>
            </template>
          </div>
        </template>

        <div class="space-y-3">
          <label for="zone-a-cookie-input" class="block text-xs font-semibold text-slate-700 dark:text-slate-200">
            Paste Pinterest Session Cookie (_pinterest_sess or full Cookie header)
          </label>
          <textarea
            id="zone-a-cookie-input"
            rows="3"
            x-model="cookieInput"
            autocomplete="off"
            spellcheck="false"
            placeholder="Paste raw Pinterest session cookie to store or rotate. Stored values are never displayed..."
            class="w-full px-3 py-2 text-xs font-mono rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500"></textarea>

          <div class="flex flex-wrap items-center gap-2">
            <button
              type="button"
              @click="saveZoneACookie()"
              :disabled="isSavingCookie || isTestingCookie"
              class="px-4 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              x-text="isSavingCookie ? 'Saving...' : 'Save Cookie'"></button>
            <button
              type="button"
              @click="testZoneACookie()"
              :disabled="isTestingCookie || isSavingCookie || cookieHealth === 'missing'"
              class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold transition cursor-pointer disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500"
              x-text="isTestingCookie ? 'Testing...' : 'Test Cookie'">Test Cookie</button>
            <button
              type="button"
              @click="clearZoneACookie()"
              :disabled="isSavingCookie || isTestingCookie || cookieHealth === 'missing'"
              class="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold transition cursor-pointer disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-500">
              Clear Cookie
            </button>
          </div>
        </div>
      </section>

      <!-- Card 5 & Card 6 Grid -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-5">

        <!-- Card 5: Named Rule Profiles CRUD (/api/newborn/rules) -->
        <section aria-labelledby="settings-card-rules-title" class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xs space-y-4">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
            <div class="flex items-center gap-2.5">
              <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
                <i data-lucide="file-sliders" class="w-4 h-4" aria-hidden="true"></i>
              </div>
              <div>
                <h2 id="settings-card-rules-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Named Rule Profiles</h2>
                <p class="text-xs text-slate-500 dark:text-slate-400">Reusable qualification presets selectable in Discovery Studio.</p>
              </div>
            </div>

            <button
              type="button"
              @click="openNewRuleForm()"
              class="self-start sm:self-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition cursor-pointer">
              <i data-lucide="plus" class="w-3.5 h-3.5" aria-hidden="true"></i>
              <span>New Profile</span>
            </button>
          </div>

          <template x-if="showRuleForm">
            <form @submit.prevent="submitRuleProfile()" class="p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-3">
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label for="rule-name" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Profile Name</label>
                  <input id="rule-name" type="text" required x-model="ruleForm.name" placeholder="e.g. Fast 14d Breakout" class="w-full px-3 py-2 text-xs rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
                </div>
                <div>
                  <label for="rule-desc" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Description</label>
                  <input id="rule-desc" type="text" x-model="ruleForm.description" placeholder="Short preset summary..." class="w-full px-3 py-2 text-xs rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
                </div>
              </div>
              <div class="grid grid-cols-3 gap-3">
                <div>
                  <label for="rule-age" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Max Age (d)</label>
                  <input id="rule-age" type="number" min="1" x-model.number="ruleForm.max_age_days" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
                </div>
                <div>
                  <label for="rule-repins" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Min Re-pins</label>
                  <input id="rule-repins" type="number" min="0" x-model.number="ruleForm.min_repins" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
                </div>
                <div>
                  <label for="rule-saves" class="block text-[11px] font-mono uppercase text-slate-500 dark:text-slate-400 mb-1">Min Saves</label>
                  <input id="rule-saves" type="number" min="0" x-model.number="ruleForm.min_saves" class="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100" />
                </div>
              </div>
              <div class="flex items-center justify-between pt-1">
                <label class="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">
                  <input type="checkbox" x-model="ruleForm.is_default" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-500" />
                  <span>Set as default profile</span>
                </label>
                <div class="flex items-center gap-2">
                  <button type="button" @click="showRuleForm = false" class="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-600 dark:text-slate-300 cursor-pointer">Cancel</button>
                  <button type="submit" :disabled="isSavingRule" class="px-3.5 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold cursor-pointer disabled:opacity-50" x-text="isSavingRule ? 'Saving...' : 'Save Profile'"></button>
                </div>
              </div>
            </form>
          </template>

          <div class="divide-y divide-slate-100 dark:divide-slate-800">
            <template x-for="prof in ruleProfiles" :key="prof.id">
              <div class="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div class="min-w-0">
                  <div class="flex items-center gap-2">
                    <span class="font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(prof.name)"></span>
                    <template x-if="prof.is_default">
                      <span class="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700 text-[10px] font-mono font-semibold uppercase">Default</span>
                    </template>
                  </div>
                  <div class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate" x-text="decodeText(prof.description || 'Custom qualification rule profile')"></div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" @click="editRuleProfile(prof)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">Edit</button>
                  <button
                    type="button"
                    @click="deleteRuleProfile(prof)"
                    :disabled="Boolean(prof.is_default)"
                    class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-300 cursor-pointer disabled:opacity-40">
                    Delete
                  </button>
                </div>
              </div>
            </template>
            <template x-if="!isLoading && ruleProfiles.length === 0">
              <div class="py-6 text-center text-xs text-slate-500 dark:text-slate-400">No custom rule profiles saved yet.</div>
            </template>
          </div>
        </section>

        <!-- Card 6: Workspace Switcher & CRUD (/api/workspaces) -->
        <section aria-labelledby="settings-card-workspaces-title" class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 shadow-2xs space-y-4">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
            <div class="flex items-center gap-2.5">
              <div class="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
                <i data-lucide="layers" class="w-4 h-4" aria-hidden="true"></i>
              </div>
              <div>
                <h2 id="settings-card-workspaces-title" class="text-sm font-semibold text-slate-900 dark:text-slate-100">Workspaces</h2>
                <p class="text-xs text-slate-500 dark:text-slate-400">Switch active tenant workspace, create new isolated workspaces, or rename existing ones.</p>
              </div>
            </div>
            <span class="font-mono tabular-nums text-[11px] px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300" x-text="workspaces.length + ' total'"></span>
          </div>

          <form @submit.prevent="createWorkspace()" class="flex items-center gap-2">
            <label for="new-workspace-name" class="sr-only">New workspace name</label>
            <input
              id="new-workspace-name"
              type="text"
              required
              x-model="newWorkspaceName"
              placeholder="Create new workspace (e.g. Home Decor Brand)..."
              class="flex-1 px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-500" />
            <button
              type="submit"
              :disabled="isSavingWorkspace || !newWorkspaceName.trim()"
              class="px-3.5 py-2 rounded-xl bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-xs font-semibold transition cursor-pointer disabled:opacity-50"
              x-text="isSavingWorkspace ? 'Creating...' : 'Create'"></button>
          </form>

          <div class="divide-y divide-slate-100 dark:divide-slate-800">
            <template x-for="ws in workspaces" :key="ws.id">
              <div class="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div class="min-w-0 flex-1">
                  <template x-if="editingWorkspaceId === ws.id">
                    <form @submit.prevent="saveWorkspaceRename(ws.id)" class="flex items-center gap-1.5">
                      <input type="text" required x-model="editingWorkspaceName" aria-label="Rename workspace" class="flex-1 px-2.5 py-1 text-xs rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100" />
                      <button type="submit" :disabled="isSavingWorkspace" class="px-2.5 py-1 rounded-lg bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 text-[11px] font-semibold cursor-pointer">Save</button>
                      <button type="button" @click="editingWorkspaceId = null" class="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer">Cancel</button>
                    </form>
                  </template>
                  <template x-if="editingWorkspaceId !== ws.id">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-semibold text-slate-900 dark:text-slate-100 truncate" x-text="decodeText(ws.name)"></span>
                      <span class="font-mono tabular-nums text-[10px] text-slate-500 dark:text-slate-400" x-text="'#' + ws.id"></span>
                      <template x-if="Number(ws.id) === Number(workspaceId)">
                        <span class="px-2 py-0.5 rounded bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-[10px] font-mono font-semibold uppercase">Active</span>
                      </template>
                      <template x-if="ws.is_default">
                        <span class="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-mono">Default</span>
                      </template>
                      <span class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="(ws.campaign_count || 0) + ' campaigns'"></span>
                    </div>
                  </template>
                </div>

                <div class="flex items-center gap-1.5 shrink-0">
                  <template x-if="Number(ws.id) !== Number(workspaceId)">
                    <button
                      type="button"
                      @click="switchActiveWorkspace(ws.id)"
                      :disabled="isSwitchingWorkspace"
                      class="px-2.5 py-1 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold cursor-pointer disabled:opacity-50">
                      Switch
                    </button>
                  </template>
                  <button type="button" @click="startRenameWorkspace(ws)" class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer">Rename</button>
                  <button
                    type="button"
                    @click="deleteWorkspaceItem(ws)"
                    :disabled="Boolean(ws.is_default) || Number(ws.id) === 1 || workspaces.length <= 1"
                    class="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-300 cursor-pointer disabled:opacity-40">
                    Delete
                  </button>
                </div>
              </div>
            </template>
            <template x-if="!isLoading && workspaces.length === 0">
              <div class="py-6 text-center text-xs text-slate-500 dark:text-slate-400">No workspaces loaded.</div>
            </template>
          </div>
        </section>

      </div>
  `;
}
