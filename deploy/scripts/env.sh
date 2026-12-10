#!/usr/bin/env bash
# Create .env from .env.example when it is missing, and put a new access key
# in it when it has none. Never replaces a key that is already there.
#
#   make env
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

ensure_api_key
log "DEMO_API_KEY $KEY_STATE, in .env (mode 600, gitignored)"
