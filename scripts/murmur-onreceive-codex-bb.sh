#!/usr/bin/env bash
# Preserve the existing Codex → ACP producer and additionally kick BB's shared router.
set -u
scripts/murmur-to-acp-producer.sh || true
BB_MURMUR_SOURCE_AGENT=agent-codex-volt /opt/lifecoach/bb-plugins/bb-plugin-murmur/scripts/murmur-onreceive-bb.sh
exit 0
