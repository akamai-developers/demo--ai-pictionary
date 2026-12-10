#!/usr/bin/env bash
# Where the node is, what it costs, and how to reach it. Read-only.
#
#   make status
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

load_env
require_cmd terraform

if ! has_state; then
	log "no node. make deploy creates one. make up runs the stack on this machine."
	exit 0
fi

IP="$(node_ip)"
TYPE="$(tf_output instance_type)"
REGION="$(tf_output region)"
MODE="$(deploy_mode)"
price=""
if [ -n "${LINODE_TOKEN:-}" ] && command -v jq >/dev/null 2>&1; then
	price="$(plan_price "$TYPE" "$REGION")"
fi

log "node $(tf_output label) at $IP"
note "$TYPE in $REGION, ${price:-?} USD an hour, billed until make destroy"
note "tagged $TAG, $MODE mode"
if [ "$MODE" = public ]; then
	note "the demo: https://$(public_host)"
else
	note "the demo: make tunnel, then http://localhost:${GATEWAY_PORT:-8443}"
fi
note "the key: make key"
