#!/usr/bin/env bash
# make env: create .env from .env.example if it is missing, and generate an
# access key if it has none. Never replaces a key that is there.
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

ensure_api_key
log "DEMO_API_KEY $KEY_STATE, in .env (mode 600, gitignored)"

# make up passes --require and stops when a setting the demo needs is
# missing. Plain make env only says which.
if [ "${1:-}" = --require ]; then
	require_settings
else
	missing="$(missing_settings)"
	[ -z "$missing" ] || note "next: set $missing in .env. make up and make deploy stop without it."
fi
