#!/usr/bin/env bash
# A shell on the node, or one command there, with this repo's own key.
#
#   make ssh          an interactive shell in the repo's directory
#   make logs-node    follow the stack's logs
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

load_env
require_cmd terraform ssh
has_state || die "no terraform state, so there is no node. Run make deploy first."

IP="$(node_ip)"
USER_NAME="$(tf_output deploy_user)"
set_ssh_opts

status=0
case "${1:-shell}" in
shell)
	ssh -t "${SSH_OPTS[@]}" "$USER_NAME@$IP" "cd $NODE_DIR && exec bash -l" || status=$?
	;;
logs)
	ssh -t "${SSH_OPTS[@]}" "$USER_NAME@$IP" "cd $NODE_DIR && docker compose logs -f --tail=100" || status=$?
	;;
*)
	die "usage: node.sh [shell|logs]"
	;;
esac
[ "$status" != 255 ] || ssh_blocked_hint "$IP"
exit "$status"
