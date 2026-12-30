#!/usr/bin/env bash
# Shared GitHub Actions input masking library (LF-only, <= 110 NL, zero GHA template expressions).
# Strips CR/LF before masking values and exports event inputs strictly in-memory.

_mask() {
  local _m
  _m="$(printf '%s' "${1:-}" | tr -d '\r\n')"
  if [ -n "$_m" ]; then printf '::add-mask::%s\n' "$_m"; fi
}

_pae_read_event_key() {
  local _k="${1:-}"
  if [ -n "${GITHUB_EVENT_PATH:-}" ] && [ -r "${GITHUB_EVENT_PATH}" ]; then
    jq -r --arg k "$_k" '(.inputs[$k] // "") | tostring' "$GITHUB_EVENT_PATH" 2>/dev/null | tr -d '\r\n' || true
  fi
}

pae_mask_tokens() {
  local _raw="${1:-}"
  local _mode="${2:-csv}"
  local _clean _part _trim _bare
  _clean="$(printf '%s' "$_raw" | tr -d '\r\n')"
  if [ -z "$_clean" ]; then return 0; fi
  _mask "$_clean"
  if [ "$_mode" = "raw" ]; then return 0; fi
  if [ "$_mode" = "json_or_csv" ] && [[ "$_clean" == \[* ]]; then
    while IFS= read -r _part; do
      if [ -n "$_part" ]; then _mask "$_part"; fi
    done < <(printf '%s' "$_clean" | jq -r 'if type=="array" then .[] | tostring else empty end' 2>/dev/null || true)
    return 0
  fi
  local -a _parts=()
  IFS=',' read -ra _parts <<< "$_clean" || true
  for _part in "${_parts[@]}"; do
    if [ "$_mode" = "csv_compact" ]; then
      _trim="${_part//[[:space:]]/}"
    else
      _trim="${_part#"${_part%%[![:space:]]*}"}"
      _trim="${_trim%"${_trim##*[![:space:]]}"}"
    fi
    if [ -n "$_trim" ]; then
      _mask "$_trim"
      if [ "$_mode" = "handles" ]; then
        _bare="${_trim#@}"
        if [ -n "$_bare" ] && [ "$_bare" != "$_trim" ]; then _mask "$_bare"; fi
      fi
    fi
  done
}

pae_mask_csv_var() {
  local _var_name="${1:-}"
  local _mode="${2:-csv}"
  if ! [[ "$_var_name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then return 1; fi
  local _val="${!_var_name-}"
  _val="$(printf '%s' "$_val" | tr -d '\r\n')"
  printf -v "$_var_name" '%s' "$_val"
  export "$_var_name"
  pae_mask_tokens "$_val" "$_mode"
}

pae_read_and_mask_event_input() {
  local _input_key="${1:-}"
  local _var_name="${2:-}"
  local _mode="${3:-csv}"
  if ! [[ "$_input_key" =~ ^[A-Za-z0-9_]+$ ]] || ! [[ "$_var_name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
    return 1
  fi
  local _val
  _val="$(_pae_read_event_key "$_input_key")"
  printf -v "$_var_name" '%s' "$_val"
  export "$_var_name"
  pae_mask_tokens "$_val" "$_mode"
}

pae_mask_action_main() {
  local _spec _key _mode _ev _line
  if [ -n "${PAE_MASK_EVENT_INPUTS:-}" ]; then
    local -a _specs=()
    IFS=',' read -ra _specs <<< "${PAE_MASK_EVENT_INPUTS}" || true
    for _spec in "${_specs[@]}"; do
      _spec="${_spec#"${_spec%%[![:space:]]*}"}"
      _spec="${_spec%"${_spec##*[![:space:]]}"}"
      if [ -z "$_spec" ]; then continue; fi
      _key="${_spec%%:*}"
      _mode="csv"
      if [[ "$_spec" == *:* ]]; then _mode="${_spec#*:}"; fi
      if [[ "$_key" =~ ^[A-Za-z0-9_]+$ ]]; then
        _ev="$(_pae_read_event_key "$_key")"
        pae_mask_tokens "$_ev" "$_mode"
      fi
    done
  fi
  if [ -n "${PAE_MASK_CSV_VALUES:-}" ]; then pae_mask_tokens "${PAE_MASK_CSV_VALUES}" csv; fi
  if [ -n "${PAE_MASK_HANDLE_VALUES:-}" ]; then pae_mask_tokens "${PAE_MASK_HANDLE_VALUES}" handles; fi
  if [ -n "${PAE_MASK_JSON_OR_CSV_VALUES:-}" ]; then pae_mask_tokens "${PAE_MASK_JSON_OR_CSV_VALUES}" json_or_csv; fi
  if [ -n "${PAE_MASK_RAW_VALUES:-}" ]; then
    while IFS= read -r _line; do
      if [ -n "$_line" ]; then _mask "$_line"; fi
    done <<< "${PAE_MASK_RAW_VALUES}"
  fi
}

if [ "${BASH_SOURCE[0]:-}" = "$0" ]; then
  set -euo pipefail
  pae_mask_action_main
fi
