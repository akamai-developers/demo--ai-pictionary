#!/usr/bin/env bash
# make tunnel: forward localhost:GATEWAY_PORT to the node's gateway over SSH.
# Runs in the foreground until ctrl-c. The node's gateway binds 127.0.0.1
# only, so this forward is the only way to it.
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

load_env
validate_gateway_settings
require_cmd terraform ssh
LOCAL_PORT="${GATEWAY_PORT:-8443}"

has_state || die "no terraform state, so there is no node. Run make deploy first."

if [ "$(deploy_mode)" = public ]; then
	die "DOMAIN is set, so the node is in public mode: https://$(public_host) is the gateway, and nothing on the node listens where a tunnel would go."
fi

IP="$(node_ip)"
USER_NAME="$(tf_output deploy_user)"
set_ssh_opts
cd -- "$REPO_ROOT"

# Stop if the port is taken. Without ss, as on macOS, ExitOnForwardFailure
# catches it.
if command -v ss >/dev/null 2>&1 && ss -ltn "sport = :$LOCAL_PORT" 2>/dev/null | grep -q ":$LOCAL_PORT"; then
	die "something is already listening on localhost:$LOCAL_PORT. If it is the local stack, run make down. Or set GATEWAY_PORT in .env to a free port."
fi

log "forwarding localhost:$LOCAL_PORT to the node's gateway on $IP"
note "the demo is http://localhost:$LOCAL_PORT while this runs. make key prints the key"
note "ctrl-c closes it, and then nothing can reach the node but ssh"

# ctrl-c is how the tunnel closes, and ssh then exits 255 like a failed
# connection. The trap tells the two apart.
closed=""
trap 'closed=1' INT
status=0
# -N: a forward and no remote command. ExitOnForwardFailure: fail if the
# forward cannot be set up. The forward listens on 127.0.0.1 with GatewayPorts
# off, so an ssh config cannot open it to the local network.
ssh -N \
	-o ExitOnForwardFailure=yes \
	-o ServerAliveInterval=30 \
	-o GatewayPorts=no \
	-o StreamLocalBindMask=0177 -o StreamLocalBindUnlink=yes \
	"${SSH_OPTS[@]}" \
	-L "127.0.0.1:$LOCAL_PORT:127.0.0.1:8443" \
	-L "$(tunnel_socket "$IP"):127.0.0.1:8443" \
	"$USER_NAME@$IP" || status=$?

trap - INT
if [ -n "$closed" ]; then
	note "the tunnel is closed"
	exit 0
fi
if [ "$status" = 255 ]; then
	ssh_blocked_hint "$IP"
	note "a machine that is not this one cannot use the tunnel at all."
	note "for that, or where a network blocks port 22 on the way out, set DOMAIN=auto in .env and run make deploy: the demo then answers on HTTPS, behind the key."
fi
exit "$status"
