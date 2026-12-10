#!/usr/bin/env bash
# Print the access key, on purpose, for pasting into the key page.
#
#   make key
#
# This is the only script that prints the key. Everything else keeps it out of
# the terminal, the process list and the logs. It never prints an address with
# the key in it: the gateway takes the key from the key page or a header only.
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

load_env
key_is_valid "${DEMO_API_KEY:-}" || die "no valid DEMO_API_KEY in .env. Run make env."

note "the access key, from .env:"
printf '%s\n' "$DEMO_API_KEY"
