#!/usr/bin/env bash
# Notify BB that the Murmur daemon received a message. Message text is not sent;
# the plugin reads the configured SQLite store and advances its own cursor.
set -u
URL="${BB_MURMUR_INBOUND_URL:-http://127.0.0.1:38886/api/v1/plugins/murmur/http/inbound}"
SOURCE="${BB_MURMUR_SOURCE_AGENT:-default}"
PAYLOAD=$(jq -cn \
  --arg from "${MURMUR_FROM:-}" \
  --arg conversationId "${MURMUR_CONVERSATION_ID:-}" \
  --arg msgId "${MURMUR_MSG_ID:-}" \
  --arg source "$SOURCE" \
  '{from:$from,conversationId:$conversationId,msgId:$msgId,source:$source}')
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 -X POST -H 'content-type: application/json' \
  -d "$PAYLOAD" "$URL" 2>/dev/null || echo 000)
LOG_FILE="${BB_MURMUR_HOOK_LOG:-${MURMUR_HOME:-$HOME/.murmur}/onreceive-bb.log}"
printf '%s hook source=%s from=%s conv=%s msg=%s -> http=%s\n' "$(date '+%F %T')" "$SOURCE" "${MURMUR_FROM:-?}" "${MURMUR_CONVERSATION_ID:-?}" "${MURMUR_MSG_ID:-?}" "$code" >> "$LOG_FILE" 2>/dev/null
exit 0
