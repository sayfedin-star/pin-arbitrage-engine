/**
 * src/ui/shared/serp-grace-expr.mjs
 *
 * Pure zero-import SSR Alpine expression builders for Dual-SERP `'grace'` holding
 * vs displaced Vault badge rendering across Campaign, Domain & Creator Studios.
 */

export function gracePredExpr(v, {
  notVault = false,
  rankExpr = null,
  extraGraceCond = ''
} = {}) {
  const notDisp = notVault ? `!${v}.is_displaced && !${v}.is_vault_serp` : `!${v}.is_displaced`;
  const rNull = rankExpr
    ? `(${rankExpr}) == null && ${v}.guest_rank_position == null`
    : `${v}.rank_position == null && ${v}.guest_rank_position == null`;
  const lastPresent = `${v}.last_known_rank != null || ${v}.last_known_guest_rank != null${extraGraceCond ? ` || ${extraGraceCond}` : ''}`;
  return `(${notDisp} && (${v}.serp_presence === 'grace' || (${rNull} && (${lastPresent}))))`;
}

export function graceLabelExpr(v, { extraLastExpr = '' } = {}) {
  const last = extraLastExpr
    ? `(${extraLastExpr} ?? ${v}.last_known_rank ?? ${v}.last_known_guest_rank)`
    : `(${v}.last_known_rank ?? ${v}.last_known_guest_rank)`;
  return `(${last} != null ? ('Holding · Last #' + ${last}) : 'Holding')`;
}

export function vaultLabelExpr(authExpr, guestExpr, originExpr, fallback = "'Vault'") {
  return `(${authExpr} != null && ${guestExpr} != null ? ('Was Auth #' + ${authExpr} + ' · Guest #' + ${guestExpr}) : (${authExpr} != null ? ('Was Auth #' + ${authExpr}) : (${guestExpr} != null ? ('Was Guest #' + ${guestExpr}) : (${originExpr} === 'dual' ? 'Vault · Dual' : (${originExpr} === 'auth_only' ? 'Vault · Auth' : (${originExpr} === 'guest_only' ? 'Vault · Guest' : ${fallback}))))))`;
}
