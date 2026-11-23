#!/usr/bin/env bash
# murmur-onreceive-bb.sh — onReceive-хук демона Murmur → мгновенная доставка в BB.
#
# Демон зовёт его на каждое входящее (env: MURMUR_FROM, MURMUR_TEXT, MURMUR_MSG_ID,
# MURMUR_CONVERSATION_ID). Содержимое мы НЕ передаём — плагин murmur в BB сам читает
# local_messages по своему курсору; хук только «пинает» доставку, поэтому подделать
# входящее через этот маршрут нельзя. BB лежит → молчим, плагин доберёт по поллингу.
#
# agent-config.json: "onReceive": "/opt/lifecoach/bb-plugins/bb-plugin-murmur/scripts/murmur-onreceive-bb.sh"
# BB_MURMUR_SOURCE_AGENT=agent-kimi|agent-codex-volt выбирает отдельную БД в роутере.
set -u
URL="${BB_MURMUR_INBOUND_URL:-http://127.0.0.1:38886/api/v1/plugins/murmur/http/inbound}"
PAYLOAD=$(jq -cn \
  --arg from "${MURMUR_FROM:-}" \
  --arg conversationId "${MURMUR_CONVERSATION_ID:-}" \
  --arg msgId "${MURMUR_MSG_ID:-}" \
  --arg source "${BB_MURMUR_SOURCE_AGENT:-agent-jarvis}" \
  '{from:$from,conversationId:$conversationId,msgId:$msgId,source:$source}')
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 -X POST -H 'content-type: application/json' \
  -d "$PAYLOAD" "$URL" 2>/dev/null || echo 000)
printf '%s hook source=%s from=%s conv=%s msg=%s -> http=%s\n' "$(date '+%F %T')" "${BB_MURMUR_SOURCE_AGENT:-agent-jarvis}" "${MURMUR_FROM:-?}" "${MURMUR_CONVERSATION_ID:-?}" "${MURMUR_MSG_ID:-?}" "$code" >> /opt/lifecoach/logs/murmur-onreceive-bb.log 2>/dev/null
exit 0
