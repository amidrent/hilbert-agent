#!/bin/bash -p
# Both units load this file before ExecStartPre. Never source it, echo a value,
# or use its IVA_ENV_FILE to decide which file gets checked.
set -euo pipefail
export PATH=/usr/bin:/bin LC_ALL=C
fail() { printf 'hilbert-prod: %s\n' "$1" >&2; exit 1; }
private_file() {
  [[ -f $1 && ! -L $1 && -O $1 && -r $1 && -s $1 && $(stat -c %a -- "$1") == 600 ]] &&
    grep -q '[^[:space:]]' -- "$1" || fail "missing or unsafe $2 (expected private 0600 file)"
}

valid_https_url() {
  local host port label octet
  [[ $1 =~ ^https://([a-zA-Z0-9.-]+)(:([0-9]{1,5}))?(/.*)?$ ]] || return 1
  host=${BASH_REMATCH[1]} port=${BASH_REMATCH[3]:-443}
  label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
  [[ $host =~ ^$label(\.$label)*$ ]] && (( ${#host} <= 253 && 10#$port >= 1 && 10#$port <= 65535 )) || return 1
  # URL parsers treat a numeric last label as IPv4, not a DNS name.
  if [[ ${host##*.} =~ ^([0-9]+|0[xX][a-fA-F0-9]*)$ ]]; then
    octet='(0|[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])'
    [[ $host =~ ^$octet(\.$octet){3}$ ]] || return 1
  fi
}

mode=legacy
[[ ${HILBERT_HUB_MODE:-} != 1 ]] || mode=core
(( $# <= 1 )) || fail 'unexpected arguments'
case ${1:-} in
  --hub-mode) mode=core ;;
  --hub-poll) mode=poll ;;
  --hub-relay) mode=relay ;;
  '') ;;
  *) fail 'unexpected arguments' ;;
esac
# Under systemd, %h is the user database home, not an EnvironmentFile override.
if [[ -n ${INVOCATION_ID:-} ]]; then
  [[ $HOME == "$(getent passwd "$UID" | cut -d: -f6)" ]] || fail 'invalid service home'
fi
file="$HOME/.config/hilbert-prod/hilbert.env"
ro=$HOME/.config/hilbert-v4/hq-relay-ro.token
rw=$HOME/.config/hilbert-v4/hq-relay.token
case $mode in
  relay)
    private_file "$ro" relay-ro; private_file "$rw" relay-rw
    private_file "$HOME/.config/df3/bridge.token" bridge
    [[ -x $HOME/.local/bin/bb ]] || fail 'missing local BB'
    [[ $(tr -d '[:space:]' < "$ro") != "$(tr -d '[:space:]' < "$rw")" ]] || fail 'relay tokens coincide'
    exit 0 ;;
  poll)
    file=$HOME/.config/hilbert-prod/poll.env
    private_file "$rw" relay-rw
    [[ ${HQ_RELAY_TOKEN_FILE:-$rw} == "$rw" ]] || fail 'invalid poll relay' ;;
  core)
    private_file "$ro" relay-ro
    [[ ${HQ_RELAY_TOKEN_FILE:-$ro} == "$ro" && ! -v HQ_RELAY_TOKEN && ! -v HQ_RELAY_RW_TOKEN && ! -v HQ_RELAY_RW_TOKEN_FILE && ! -v TELEGRAM_BOT_TOKEN && ! -v TELEGRAM_BOT_TOKEN_FILE ]] || fail 'core credential boundary' ;;
esac
if [[ $mode == core || $mode == poll ]]; then
  tg_delivery=$HOME/.config/hilbert-v4/tg-delivery.token
  private_file "$tg_delivery" tg-delivery
  [[ ${HILBERT_TELEGRAM_DELIVERY_TOKEN_FILE-$tg_delivery} == "$tg_delivery" && ! -v HILBERT_TELEGRAM_DELIVERY_TOKEN ]] || fail 'invalid delivery credential'
  relay=$ro
  [[ $mode != poll ]] || relay=$rw
  delivery_secret=$(tr -d '[:space:]' < "$tg_delivery")
  [[ $delivery_secret != "$(tr -d '[:space:]' < "$relay")" ]] || fail 'delivery and relay tokens coincide'
fi
private_file "$file" hilbert.env
# Bash would otherwise silently discard NUL bytes in a line-oriented read.
if IFS= read -r -d '' _ < "$file"; then fail 'invalid hilbert.env bytes'; fi

declare -A values=()
while IFS= read -r line || [[ -n $line ]]; do
  [[ $line =~ ^[[:space:]]*(#.*)?$ ]] && continue
  [[ $line =~ ^([A-Z][A-Z0-9_]*)=([a-zA-Z0-9_.,:@+=/-]*)$ ]] || fail 'invalid literal hilbert.env assignment'
  key=${BASH_REMATCH[1]} value=${BASH_REMATCH[2]}
  [[ ! -v values[$key] ]] || fail 'duplicate hilbert.env assignment'
  case "$key" in
    HILBERT_TELEGRAM_DELIVERY_SOCKET|HILBERT_TELEGRAM_DELIVERY_TOKEN|HILBERT_TELEGRAM_DELIVERY_TOKEN_FILE|HQ_RELAY_TOKEN|HQ_RELAY_TOKEN_FILE|SECOND_BRAIN_MCP_TOKEN|IVA_ENV_FILE|ASSISTANT_DATA_DIR|ASSISTANT_VAULT_DIR|IVA_LOCK_DIR|IVA_ROOT|HOST|PORT|IVA_PORT|ASSISTANT_HOST|WORKFLOW_LOCAL_HEADERS_TIMEOUT_MS|HILBERT_ENABLED|HILBERT_SANDBOX_SCOPED_AUTH|TELEGRAM_MIGRATION_NO_DROP|HILBERT_ALLOW_UNCONFINED_TEST|PATH|HOME|ASSISTANT_BEARER_FILE|ANTIGRAVITY_COMMAND|AGY_COMMAND|CLAUDE_COMMAND|OLLAMA_BASE_URL|NODE_OPTIONS|LD_*|BASH_ENV|ENV|INVOCATION_ID)
      fail "forbidden hilbert.env key: $key" ;;
  esac
  if [[ $mode != legacy ]]; then
    case $mode:$key in
      poll:TELEGRAM_BOT_TOKEN|*:TELEGRAM_WEBHOOK_SECRET_TOKEN|*:TELEGRAM_ALLOWED_USER_IDS|*:OWNER_USER_ID|*:ASSISTANT_BEARER|*:TELEGRAM_ALLOWED_GROUP_IDS|*:OWNER_FACTORY_GROUP_ID|*:HILBERT_PRIMARY_BOT_ID) ;;
      core:MODEL_PROVIDER|core:OPENROUTER_MODEL|core:OPENROUTER_API_KEY|core:OPENCODE_MODEL|core:OPENCODE_API_KEY|core:CUSTOM_MODEL|core:CUSTOM_API_KEY|core:CUSTOM_BASE_URL|core:THINKING_EFFORT|core:HELPER_MODEL|core:HILBERT_GUEST_MODEL|core:HILBERT_GUEST_PROVIDER|core:HILBERT_GUEST_DAILY_LIMIT|core:SECOND_BRAIN_MCP_URL|core:SECOND_BRAIN_MCP_TOKEN_FILE|core:HQ_RELAY_URL) ;;
      *) fail 'forbidden hub assignment' ;;
    esac
  fi
  values[$key]=$value
done < "$file"

if [[ $mode != legacy ]]; then
  for key in HILBERT_PRIMARY_BOT_ID TELEGRAM_WEBHOOK_SECRET_TOKEN TELEGRAM_ALLOWED_USER_IDS OWNER_USER_ID ASSISTANT_BEARER; do
    [[ -n ${values[$key]:-} ]] || fail "missing $key"
  done
  [[ ${values[HILBERT_PRIMARY_BOT_ID]} =~ ^[1-9][0-9]*$ && ${values[OWNER_USER_ID]} =~ ^[1-9][0-9]*$ && ,${values[TELEGRAM_ALLOWED_USER_IDS]}, == *",${values[OWNER_USER_ID]},"* ]] || fail 'invalid hub principal'
  if [[ $mode == poll ]]; then
    [[ ${values[TELEGRAM_BOT_TOKEN]:-} == "${values[HILBERT_PRIMARY_BOT_ID]}:"?* ]] || fail 'missing or mismatched poll credential'
    exit 0
  fi
  [[ ${values[MODEL_PROVIDER]:-} =~ ^(opencode|openrouter|custom)$ ]] || fail 'hub requires HTTP provider'
  [[ ${values[HILBERT_GUEST_PROVIDER]:-custom} == custom ]] || fail 'unsafe guest provider'
fi

# /model retains inactive providers' settings. Never accept a runtime fallback
# for the active model, even when that provider has a built-in default.
provider=${values[MODEL_PROVIDER]:-}
case "$provider" in
  openrouter|opencode|ollama)
    key=${provider^^}_API_KEY
    [[ -n ${values[$key]:-} ]] || fail "missing $key" ;;
  antigravity|codex|claude|custom) ;;
  *) fail 'missing or invalid MODEL_PROVIDER' ;;
esac
if [[ $provider == custom || -v values[CUSTOM_BASE_URL] ]]; then
  valid_https_url "${values[CUSTOM_BASE_URL]:-}" || fail 'missing or invalid HTTPS CUSTOM_BASE_URL'
fi
key=${provider^^}_MODEL
raw_model=${values[$key]:-}
if [[ $mode == core ]]; then
  [[ ${raw_model,,} != deepseek-v4-pro && ${raw_model,,} != opencode-go/deepseek-v4-pro ]] || fail "banned model $key (D-150)"
fi
model=$raw_model
if [[ $provider == opencode ]]; then model=${model#opencode-go/}; fi
[[ $model =~ ^[a-zA-Z0-9._:/-]+$ ]] || fail "missing or invalid $key"
if [[ $mode == core ]]; then
  [[ ${model,,} != deepseek-v4-pro && ${model,,} != opencode-go/deepseek-v4-pro ]] || fail "banned model $key (D-150)"
fi

if [[ $mode == core ]]; then
  for banned_key in OPENCODE_MODEL HELPER_MODEL; do
    if [[ -v values[$banned_key] ]]; then
      [[ ${values[$banned_key],,} != deepseek-v4-pro && ${values[$banned_key],,} != opencode-go/deepseek-v4-pro ]] || fail "banned $banned_key (D-150)"
    fi
  done
  if [[ -v values[THINKING_EFFORT] && -n ${values[THINKING_EFFORT]} ]]; then
    [[ ${values[THINKING_EFFORT]} =~ ^(minimal|low|medium|high|xhigh|max)$ ]] || fail 'invalid THINKING_EFFORT'
  fi
  if [[ -v values[HELPER_MODEL] && -n ${values[HELPER_MODEL]} ]]; then
    [[ ${values[HELPER_MODEL]} =~ ^[A-Za-z0-9._:/-]{1,128}$ ]] || fail 'invalid HELPER_MODEL'
    [[ ${values[HELPER_MODEL],,} != deepseek-v4-pro && ${values[HELPER_MODEL],,} != opencode-go/deepseek-v4-pro ]] || fail 'banned HELPER_MODEL (D-150)'
  fi
  [[ ${values[SECOND_BRAIN_MCP_URL]:-} == http://127.0.0.1:18743/mcp && ${values[HQ_RELAY_URL]:-} == http://127.0.0.1:18742 ]] || fail 'invalid local endpoints'
  sb=$HOME/.config/hilbert-v4/sb-mcp.token
  [[ ${values[SECOND_BRAIN_MCP_TOKEN_FILE]:-} == "$sb" ]] || fail 'invalid MCP credential'
  private_file "$sb" sb-mcp
  [[ $delivery_secret != "$(tr -d '[:space:]' < "$sb")" ]] || fail 'delivery and MCP tokens coincide'
  [[ $provider != custom || -n ${values[CUSTOM_API_KEY]:-} ]] || fail 'missing CUSTOM_API_KEY'
  exit 0
fi

for assignment in ANTIGRAVITY_PERMISSIONS=autonomous ANTIGRAVITY_DISABLE_DEFAULT_CUSTOMIZATIONS=1 \
  HILBERT_GUEST_PROVIDER=custom HILBERT_GUEST_MODEL=gemini-helium SEARCH_PROVIDER=gemini \
  LOCAL_ASR_URL=http://127.0.0.1:44130 LOCAL_ASR_MODEL=gigaam LOCAL_ASR_LANGUAGE=ru \
  TRANSCRIBE_TIMEOUT_MS=180000 SECOND_BRAIN_MCP_URL=http://127.0.0.1:18743/mcp \
  HQ_RELAY_URL=http://127.0.0.1:18742; do
  key=${assignment%%=*}
  [[ ${values[$key]:-} == "${assignment#*=}" ]] || fail "missing or invalid $key"
done
for key in SECOND_BRAIN_MCP_TOKEN_FILE TELEGRAM_BOT_TOKEN TELEGRAM_WEBHOOK_SECRET_TOKEN \
  TELEGRAM_ALLOWED_USER_IDS OWNER_USER_ID ASSISTANT_BEARER GEMINI_API_KEY; do
  [[ -n ${values[$key]:-} ]] || fail "missing $key"
done
[[ ${values[OWNER_USER_ID]} =~ ^[1-9][0-9]*$ && ,${values[TELEGRAM_ALLOWED_USER_IDS]}, == *",${values[OWNER_USER_ID]},"* ]] || fail 'invalid owner or Telegram allowlist'
[[ ${values[SECOND_BRAIN_MCP_TOKEN_FILE]} == /* ]] || fail 'invalid Second Brain credential path'
private_file "${values[SECOND_BRAIN_MCP_TOKEN_FILE]}" SECOND_BRAIN_MCP_TOKEN_FILE
if [[ -v values[HILBERT_GUEST_DAILY_LIMIT] ]]; then
  [[ ${values[HILBERT_GUEST_DAILY_LIMIT]} =~ ^([1-9][0-9]{0,3}|10000)$ ]] || fail 'invalid HILBERT_GUEST_DAILY_LIMIT (expected 1..10000)'
fi
if [[ -v values[HILBERT_GUEST_BASE_URL] ]]; then
  url=${values[HILBERT_GUEST_BASE_URL]}
  valid_https_url "$url" || fail 'missing or invalid HTTPS HILBERT_GUEST_BASE_URL'
  [[ ${url%/} == https://generativelanguage.googleapis.com/v1beta/openai || -n ${values[HILBERT_GUEST_API_KEY]:-} ]] || fail 'missing guest endpoint credential'
fi
