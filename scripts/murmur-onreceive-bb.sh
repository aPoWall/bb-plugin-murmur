#!/usr/bin/env bash
# murmur-onreceive-bb.sh — onReceive-хук демона Murmur → мгновенная доставка в BB.
#
# Демон зовёт его на каждое входящее (env: MURMUR_FROM, MURMUR_TEXT, MURMUR_MSG_ID,
# MURMUR_CONVERSATION_ID). Содержимое мы НЕ передаём — плагин murmur в BB сам читает
# local_messages по своему курсору; хук только «пинает» доставку, поэтому подделать
# входящее через этот маршрут нельзя. BB лежит → молчим, плагин доберёт по поллингу.
#
# agent-config.json: "onReceive": "/opt/lifecoach/bb-plugins/bb-plugin-murmur/scripts/murmur-onreceive-bb.sh"
set -u
URL="${BB_MURMUR_INBOUND_URL:-http://127.0.0.1:38886/api/v1/plugins/murmur/http/inbound}"
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 -X POST -H 'content-type: application/json' \
  -d "{\"from\":\"${MURMUR_FROM:-}\",\"conversationId\":\"${MURMUR_CONVERSATION_ID:-}\",\"msgId\":\"${MURMUR_MSG_ID:-}\"}" "$URL" 2>/dev/null || echo 000)
printf '%s hook from=%s conv=%s msg=%s -> http=%s\n' "$(date '+%F %T')" "${MURMUR_FROM:-?}" "${MURMUR_CONVERSATION_ID:-?}" "${MURMUR_MSG_ID:-?}" "$code" >> /opt/lifecoach/logs/murmur-onreceive-bb.log 2>/dev/null
exit 0
