#!/usr/bin/env bash
# Optional convenience wrapper for a distinct source identity.
set -u
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
BB_MURMUR_SOURCE_AGENT="${BB_MURMUR_SOURCE_AGENT:-default}" exec "$SCRIPT_DIR/murmur-onreceive-bb.sh"
