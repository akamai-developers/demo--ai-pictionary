#!/usr/bin/env bash
# make key: print the access key, to paste into the key page. The only script
# that prints it.
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

load_env
key_is_valid "${DEMO_API_KEY:-}" || die "no valid DEMO_API_KEY in .env. Run make env."

note "the access key, from .env:"
printf '%s\n' "$DEMO_API_KEY"
