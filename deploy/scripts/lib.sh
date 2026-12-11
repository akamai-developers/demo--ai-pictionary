#!/usr/bin/env bash
# Shared helpers for the deploy scripts. Sourced, never run.
# The access key and the Linode token are never printed, logged, or passed as
# a command argument. They reach curl and ssh on stdin.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
TF_DIR="$REPO_ROOT/deploy/terraform"

# Deploy files on this machine go under .local/, which is gitignored.
SSH_DIR="$REPO_ROOT/.local/ssh"
SSH_KEY="$SSH_DIR/id_ed25519"
KNOWN_HOSTS="$SSH_DIR/known_hosts"
# The DNS record make deploy wrote: "zone-id record-id hostname". make destroy
# deletes only that record.
# shellcheck disable=SC2034
DNS_NOTE="$REPO_ROOT/.local/dns-record"

# The demo's name, from deploy/demo.name. It is the tag on every cloud
# resource, the instance label, and the directory on the node. Terraform reads
# the same file.
DEMO_NAME="$(tr -d '[:space:]' <"$REPO_ROOT/deploy/demo.name")"
[[ "$DEMO_NAME" =~ ^[a-z][a-z0-9-]{2,30}$ ]] || {
	printf 'error: deploy/demo.name must be 3 to 31 lower-case letters, digits or dashes, starting with a letter.\n' >&2
	exit 1
}
# Read by the scripts that source this file.
# shellcheck disable=SC2034
TAG="$DEMO_NAME"
# shellcheck disable=SC2034
NODE_DIR="/opt/$DEMO_NAME"
# Written on the node by cloud-init: "installed" before the reboot, "ready"
# after it.
# shellcheck disable=SC2034
READY_MARKER="/var/lib/$DEMO_NAME/ready"
# shellcheck disable=SC2034
BOOTSTRAP_LOG="/var/log/$DEMO_NAME-bootstrap.log"

# Settings the node's .env gets from this machine's .env, separated by spaces.
# Add the demo's own here. Not DEMO_API_KEY, DOMAIN or HF_TOKEN: node_env
# handles those.
NODE_SETTINGS="AKAMAI_API_KEY AKAMAI_BASE_URL VISION_MODEL_ID DEMO_MODE EVENT_NAME ADMIN_TOKEN BOOTH_AUTOPLAY"

# Settings the demo cannot run without, separated by spaces. For a demo of a
# hosted product, that is the product's key. make up and make deploy stop when
# one is empty or still its .env.example placeholder. List each one in
# NODE_SETTINGS too, except HF_TOKEN.
REQUIRED_SETTINGS="AKAMAI_API_KEY"
# Optional. One NAME=value, in .env or the environment, that turns that check
# off, for a demo with a stand-in mode. Example: DEMO_MODE=replay. List NAME
# in NODE_SETTINGS too.
REQUIRED_UNLESS="DEMO_MODE=replay"

# ---- output -----------------------------------------------------------------
# All to stderr, so stdout stays free for return values.

log() { printf '\033[1m==>\033[0m %s\n' "$*" >&2; }
note() { printf '    %s\n' "$*" >&2; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
die() {
	printf '\033[31merror:\033[0m %s\n' "$*" >&2
	exit 1
}

require_cmd() {
	local cmd
	for cmd in "$@"; do
		command -v "$cmd" >/dev/null 2>&1 || die "$cmd is not installed, and this script needs it."
	done
}

# Values that go into the node's .env or terraform's variables. Compose, bash
# and HCL all parse them, so only characters all three read alike pass.
is_plain() {
	[[ "$1" =~ ^[A-Za-z0-9._:/@+-]*$ ]]
}
require_plain() {
	local name="$1" value="$2"
	is_plain "$value" \
		|| die "$name has a character this script cannot pass on safely. Letters, digits and . _ : / @ + - only."
}

# ---- .env -------------------------------------------------------------------

# One deploy or destroy per checkout at a time. The lock is released when the
# shell exits.
lock_lifecycle() {
	local directory="$REPO_ROOT/.local"
	[ ! -L "$directory" ] || die ".local must be a directory in this checkout."
	(umask 077 && mkdir -p "$directory")
	chmod 700 "$directory"
	exec 9<"$directory"
	python3 -I -c 'import fcntl
try:
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    raise SystemExit("another deploy or destroy holds the checkout lock")' \
		|| die "could not lock this checkout for deploy or destroy."
}

# Load the demo's settings from .env. A value already in the environment wins.
# For a name on two lines the last counts, as it does for compose. Only the
# names below and NODE_SETTINGS are loaded. LINODE_TOKEN and tool options come
# from the caller's shell, never from .env.
load_env() {
	local file="$REPO_ROOT/.env"
	[ -f "$file" ] || return 0
	local line name value loaded=""
	while IFS= read -r line || [ -n "$line" ]; do
		case "$line" in '' | '#'*) continue ;; esac
		[[ "$line" == *=* ]] || continue
		name="${line%%=*}"
		value="${line#*=}"
		# Skip anything that is not a plain variable name.
		[[ "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
		case "$name" in
		DEMO_API_KEY | GATEWAY_PORT | LINODE_REGION | LINODE_TYPE | GPU_DRIVER_BRANCH | ADMIN_CIDR | DOMAIN | READY_PATH | READY_WAIT_S | APP_WAIT_S | PROBE_PORTS | DNS_WAIT_S) ;;
		*) case " $NODE_SETTINGS " in *" $name "*) ;; *) continue ;; esac ;;
		esac
		case " $loaded " in
		*" $name "*) ;;
		*)
			[ -n "${!name:-}" ] && continue
			loaded="$loaded $name"
			;;
		esac
		export "$name=$value"
	done <"$file"
}

# One value from .env itself, ignoring the environment. A second argument
# names another file to read.
env_file_value() {
	local name="$1" file="${2:-$REPO_ROOT/.env}" line value=""
	[ -f "$file" ] || return 0
	while IFS= read -r line || [ -n "$line" ]; do
		case "$line" in "$name="*) value="${line#*=}" ;; esac
	done <"$file"
	printf '%s' "$value"
}

# A setting as compose reads it: the environment first, then .env. HF_TOKEN
# comes from .env only, as it does for the node.
setting_value() {
	local name="$1"
	if [ "$name" != HF_TOKEN ] && [ -n "${!name:-}" ]; then printf '%s' "${!name}"; else env_file_value "$name"; fi
}

# The REQUIRED_SETTINGS that are empty or still the .env.example placeholder.
# Prints nothing when the NAME=value in REQUIRED_UNLESS holds, in the
# environment or in .env.
missing_settings() {
	local name value missing=""
	if [ -n "$REQUIRED_UNLESS" ] && [ "$(setting_value "${REQUIRED_UNLESS%%=*}")" = "${REQUIRED_UNLESS#*=}" ]; then
		return 0
	fi
	for name in $REQUIRED_SETTINGS; do
		value="$(setting_value "$name")"
		if [ -z "$value" ] || [ "$value" = "$(env_file_value "$name" "$REPO_ROOT/.env.example")" ]; then
			missing="$missing${missing:+ }$name"
		fi
	done
	printf '%s' "$missing"
}

# Stop when a required setting is missing. Its value is never printed.
require_settings() {
	local name
	for name in $REQUIRED_SETTINGS ${REQUIRED_UNLESS%%=*}; do
		[ "$name" = HF_TOKEN ] && continue
		case " $NODE_SETTINGS " in
		*" $name "*) ;;
		*) die "deploy/scripts/lib.sh names $name in REQUIRED_SETTINGS or REQUIRED_UNLESS and not in NODE_SETTINGS, so the node would not get it." ;;
		esac
	done
	for name in $(missing_settings); do
		die "$name is not set, and the demo cannot run without it. Put its value on the $name= line in .env, then run this again.${REQUIRED_UNLESS:+ To run without it, set $REQUIRED_UNLESS in .env.}"
	done
}

# Create .env from .env.example if it is missing. If it exists, append any
# setting the example has and .env lacks. Existing lines are never changed.
ensure_env_file() {
	local file="$REPO_ROOT/.env" example="$REPO_ROOT/.env.example" line name added=""
	[[ ! -L "$file" && ! -L "$example" ]] || die ".env and .env.example must be files in this checkout."
	if [ ! -f "$file" ]; then
		(umask 077 && cp "$example" "$file")
		log "created .env from .env.example"
	fi
	chmod 600 "$file"
	[ -f "$example" ] || return 0
	while IFS= read -r line || [ -n "$line" ]; do
		[[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)= ]] || continue
		name="${BASH_REMATCH[1]}"
		grep -q "^$name=" "$file" && continue
		# End the file with a newline before appending.
		[ -z "$(tail -c 1 "$file")" ] || printf '\n' >>"$file"
		printf '%s\n' "$line" >>"$file"
		added="$added $name"
	done <"$example"
	[ -z "$added" ] || log "added to .env, from .env.example:$added"
}

# Set NAME=value in .env: replace the line, or append it. The value passes
# only through bash builtins and a mode-600 temp file, so it reaches no other
# process.
set_env_var() {
	local name="$1" value="$2" file="$REPO_ROOT/.env" tmp line found=""
	# .env.tmp* is gitignored, so a run killed here leaves nothing to commit.
	tmp="$(umask 077 && mktemp "$REPO_ROOT/.env.tmp.XXXXXX")"
	if [ -f "$file" ]; then
		while IFS= read -r line || [ -n "$line" ]; do
			case "$line" in
			"$name="*)
				printf '%s=%s\n' "$name" "$value"
				found=1
				;;
			*) printf '%s\n' "$line" ;;
			esac
		done <"$file" >"$tmp"
	fi
	[ -n "$found" ] || printf '%s=%s\n' "$name" "$value" >>"$tmp"
	mv "$tmp" "$file"
	chmod 600 "$file"
}

# A valid key: 32 to 128 letters, digits, dashes or underscores.
key_is_valid() {
	[[ "${1:-}" =~ ^[A-Za-z0-9_-]{32,128}$ ]]
}

# Reuse the key in .env if it is valid, otherwise generate one and save it.
# Exports DEMO_API_KEY and sets KEY_STATE to "reused" or "generated". Do not
# call it in $(...): the export would be lost.
# shellcheck disable=SC2034
KEY_STATE=""
ensure_api_key() {
	ensure_env_file
	load_env
	if key_is_valid "${DEMO_API_KEY:-}"; then
		# shellcheck disable=SC2034
		KEY_STATE=reused
		return 0
	fi
	[ -z "${DEMO_API_KEY:-}" ] \
		|| die "DEMO_API_KEY in .env is not a valid key: 32 to 128 letters, digits, dash or underscore. Empty the line and run make env to get a new one."
	require_cmd openssl
	DEMO_API_KEY="$(openssl rand -hex 32)"
	export DEMO_API_KEY
	set_env_var DEMO_API_KEY "$DEMO_API_KEY"
	# shellcheck disable=SC2034
	KEY_STATE=generated
}

# Replace the key in .env. make deploy does this for every new node, because
# Akamai Cloud reuses IP addresses and an old browser tab may still send the
# old key to that address.
rotate_api_key() {
	require_cmd openssl
	DEMO_API_KEY="$(openssl rand -hex 32)"
	export DEMO_API_KEY
	set_env_var DEMO_API_KEY "$DEMO_API_KEY"
}

# ---- modes ------------------------------------------------------------------

# private: only SSH is open, and the gateway is reached through `make tunnel`.
# public:  80 and 443 are open, and the gateway has a certificate for a name.
deploy_mode() {
	if [ -n "${DOMAIN:-}" ]; then printf 'public'; else printf 'private'; fi
}

valid_port() {
	[[ "$1" =~ ^[0-9]{1,5}$ ]] && ((10#$1 >= 1 && 10#$1 <= 65535))
}

validate_gateway_settings() {
	local path="${READY_PATH:-/}"
	valid_port "${GATEWAY_PORT:-8443}" || die "GATEWAY_PORT must be a port from 1 to 65535."
	require_plain READY_PATH "$path"
	[[ "$path" == /* ]] || die "READY_PATH in .env must start with a slash."
	case "${DOMAIN:-}" in '' | auto) ;;
	*) [[ "$DOMAIN" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]] \
		|| die "DOMAIN must be empty, auto, or a lower-case hostname such as demo.example.com." ;;
	esac
}

# The gateway's public name. DOMAIN=auto means the node's IP address, with a
# Let's Encrypt certificate for the address. The reverse DNS name under
# ip.linodeusercontent.com is not used.
public_host() {
	local ip
	case "${DOMAIN:-}" in
	'') return 0 ;;
	auto)
		ip="$(node_ip)" || return 1
		printf '%s' "$ip"
		;;
	*) printf '%s' "$DOMAIN" ;;
	esac
}

# ---- the node's .env --------------------------------------------------------

node_line() {
	require_plain "$1" "$2"
	printf '%s=%s\n' "$1" "$2"
}

# Print the node's .env. It holds the key, so deploy.sh keeps it in a variable
# and sends it over ssh's stdin.
node_env() {
	local name host
	key_is_valid "${DEMO_API_KEY:-}" || die "DEMO_API_KEY is missing or not a valid key. Run make env."

	echo "# Written by make deploy from this demo's .env. Mode 600, owned by the deploy user."
	node_line DEMO_API_KEY "$DEMO_API_KEY"
	# COMPOSE_FILE makes every docker compose on the node use these files, and
	# no docker-compose.override.yml.
	if [ "$(deploy_mode)" = public ]; then
		host="$(public_host)"
		node_line COMPOSE_FILE docker-compose.yml:docker-compose.public.yml
		node_line DOMAIN "$host"
		# The certificate type: for an IP address, or for a hostname.
		if [ "${DOMAIN:-}" = auto ]; then node_line TLS_MODE ip; else node_line TLS_MODE default; fi
	else
		node_line COMPOSE_FILE docker-compose.yml
	fi
	# From .env only, not from the shell's environment.
	node_line HF_TOKEN "$(env_file_value HF_TOKEN)"
	for name in $NODE_SETTINGS; do
		if [ -n "${!name:-}" ]; then
			node_line "$name" "${!name}"
		fi
	done
}

# ---- addresses --------------------------------------------------------------

# An IPv4 address as one number. 10# reads a leading zero as decimal.
ipv4_int() {
	local a b c d
	IFS=. read -r a b c d <<<"$1"
	printf '%d' $(((10#$a << 24) | (10#$b << 16) | (10#$c << 8) | 10#$d))
}

# True if the address is inside the CIDR block. Plain bash: macOS has no
# ipcalc.
ip_in_cidr() {
	local ip="$1" cidr="$2" bits mask
	bits="${cidr#*/}"
	mask=$((bits == 0 ? 0 : (0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF))
	[ $(($(ipv4_int "$ip") & mask)) -eq $(($(ipv4_int "${cidr%/*}") & mask)) ]
}

# ---- ssh --------------------------------------------------------------------

# A keypair for this repo only, never one from ~/.ssh. It has no passphrase,
# so the scripts can run unattended.
ensure_ssh_key() {
	mkdir -p "$SSH_DIR"
	chmod 700 "$SSH_DIR"
	if [ ! -f "$SSH_KEY" ]; then
		require_cmd ssh-keygen
		log "making a deploy keypair at .local/ssh/id_ed25519"
		ssh-keygen -t ed25519 -N '' -C "$DEMO_NAME" -f "$SSH_KEY" -q
	fi
	chmod 600 "$SSH_KEY"
}

# Fills SSH_OPTS. Set here, not read with mapfile, because macOS has bash 3.2.
# accept-new saves the node's host key on first connect and refuses a
# different one later. The path is quoted because ssh splits options on spaces.
SSH_OPTS=()
set_ssh_opts() {
	SSH_OPTS=(
		-i "$SSH_KEY"
		-o IdentitiesOnly=yes
		-o "UserKnownHostsFile=\"$KNOWN_HOSTS\""
		-o StrictHostKeyChecking=accept-new
		-o ConnectTimeout=10
		-o LogLevel=ERROR
	)
}

# Run a command on the node. stdin is forwarded.
ssh_node() {
	local ip user
	# NODE_IP and NODE_USER, if set, save two terraform calls.
	ip="${NODE_IP:-$(node_ip)}"
	user="${NODE_USER:-$(tf_output deploy_user)}"
	set_ssh_opts
	# The command is expanded here, before ssh sends it. Callers rely on that.
	# shellcheck disable=SC2029
	ssh "${SSH_OPTS[@]}" "$user@$ip" "$@"
}

# The hint for ssh exit 255, which means no connection. Usually the deployer
# changed networks.
ssh_blocked_hint() {
	warn "ssh could not reach $1, or lost the connection."
	note "the firewall lets SSH in only from the address make deploy ran from."
	note "on another network, run make deploy again there. It shows the change to that rule and asks first."
	note "make check, make status, make key and make destroy do not use SSH."
}

# ---- terraform --------------------------------------------------------------

tf() { terraform -chdir="$TF_DIR" "$@"; }

tf_output() {
	local value
	value="$(tf output -raw "$1" 2>/dev/null)" || die "no terraform output named $1. Has make deploy run?"
	[ -n "$value" ] || die "terraform output $1 is empty."
	printf '%s' "$value"
}

# Cached, because several scripts call it in a loop.
NODE_IP=""
node_ip() {
	[ -n "$NODE_IP" ] || NODE_IP="$(tf_output ip_address)" || return 1
	[[ "$NODE_IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "terraform returned an invalid node address."
	printf '%s' "$NODE_IP"
}

# Relative to the repo root, so it fits the length limit of a Unix socket
# path. Callers cd to REPO_ROOT first.
tunnel_socket() { printf '.local/ssh/gateway-%s-%s.sock' "$1" "${GATEWAY_PORT:-8443}"; }

has_state() {
	local resources
	[ -f "$TF_DIR/terraform.tfstate" ] || return 1
	resources="$(tf state list)" || die "could not read this checkout's Terraform state."
	[ -n "$resources" ]
}

# The instance in terraform's state as "id address", or nothing. Needs
# terraform init.
node_in_state() {
	tf show -json -no-color 2>/dev/null | jq -r '
		.values.root_module.resources[]?
		| select(.address == "linode_instance.node")
		| "\(.values.id) \(.values.ipv4 | first)"' 2>/dev/null || true
}

# ---- the Linode API ---------------------------------------------------------

require_token() {
	[ -n "${LINODE_TOKEN:-}" ] || die "LINODE_TOKEN is not set. Export it in your shell, not in .env. Terraform reads it from the environment."
}

# The API root. Tests point it at a stand-in.
LINODE_API_BASE="${LINODE_API_BASE:-https://api.linode.com/v4}"

# A read-only API call. Extra arguments go to curl. The token goes to curl on
# stdin as a config line, never in its arguments.
linode_api() {
	local path="$1"
	shift
	require_cmd curl
	printf 'header = "Authorization: Bearer %s"\n' "$LINODE_TOKEN" \
		| curl -q --config - -sf --max-time 30 "$@" "${LINODE_API_BASE}${path}"
}

# A plan's hourly price in a region. Falls back to the base price.
plan_price() {
	local type="$1" region="${2:-}"
	linode_api "/linode/types/$type" | jq -r --arg region "$region" '
		[(.region_prices[]? | select(.id == $region) | .hourly), .price.hourly]
		| map(select(. != null)) | first // empty' 2>/dev/null || true
}

# ---- DNS, for a hostname ----------------------------------------------------
# DOMAIN=demo.example.com needs example.com in DNS Manager in this account.
# make deploy writes one A record and make destroy deletes it. No other record
# is touched.

# The nameservers every DNS Manager zone is served from.
DNS_NAMESERVERS="ns1.linode.com ns2.linode.com ns3.linode.com ns4.linode.com ns5.linode.com"

# Create or change one DNS record. The body holds no secret, so it may be an
# argument.
linode_api_send() {
	local method="$1" path="$2" json="$3"
	require_cmd curl
	printf 'header = "Authorization: Bearer %s"\n' "$LINODE_TOKEN" \
		| curl -q --config - -sf --max-time 30 -X "$method" -H 'Content-Type: application/json' --data "$json" "${LINODE_API_BASE}${path}"
}

# Delete one DNS record. Prints the status code: 200, or 404 when it is
# already gone.
linode_api_delete() {
	require_cmd curl
	printf 'header = "Authorization: Bearer %s"\n' "$LINODE_TOKEN" \
		| curl -q --config - -s -o /dev/null -w '%{http_code}' --max-time 30 -X DELETE "${LINODE_API_BASE}$1"
}

# The zone in this account that a hostname belongs to, as "id domain". The
# longest match wins. Nothing when the account holds no such zone.
dns_zone_for() {
	linode_api "/domains?page_size=500" | jq -r --arg h "$1" '
		if (.pages // 1) > 1 then error("more zones than one page") else . end
		| [.data[] | select(.type == "master" and .status == "active")
			| .domain as $d | select($h == $d or ($h | endswith("." + $d)))]
		| sort_by(.domain | length) | last | if . then "\(.id) \(.domain)" else empty end'
}

# The record's name inside its zone: demo.example.com in example.com is demo.
dns_record_name() {
	local name="${1%"$2"}"
	printf '%s' "${name%.}"
}

# Every address or alias record in a zone with one name, as "id type target".
dns_records_named() {
	linode_api "/domains/$1/records?page_size=500" | jq -r --arg n "$2" '
		if (.pages // 1) > 1 then error("more records than one page") else .data[] end
		| select(.name == $n and (.type == "A" or .type == "AAAA" or .type == "CNAME"))
		| "\(.id) \(.type) \(.target)"'
}

# The A records one nameserver gives for a name, one per line. Asks the
# nameserver directly, so no cached answer. Uses dig, or Python without it.
dns_ask() {
	local host="$1" ns="$2"
	if command -v dig >/dev/null 2>&1; then
		dig +short +norecurse +time=3 +tries=1 A "$host" "@$ns" 2>/dev/null | grep -E '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' || true
		return 0
	fi
	python3 -I -c 'import os, socket, struct, sys
host, server = sys.argv[1], sys.argv[2]
ident = int.from_bytes(os.urandom(2), "big")
name = b"".join(bytes([len(part)]) + part.encode() for part in host.rstrip(".").split(".")) + bytes(1)
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    sock.settimeout(3)
    sock.sendto(struct.pack(">HHHHHH", ident, 0, 1, 0, 0, 0) + name + struct.pack(">HH", 1, 1), (server, 53))
    data = sock.recv(4096)
got, flags, questions, answers = struct.unpack(">HHHH", data[:8])
if got != ident or flags & 15:
    raise SystemExit(0)
def after_name(at):
    while data[at]:
        if data[at] & 192 == 192:
            return at + 2
        at += data[at] + 1
    return at + 1
at = 12
for _ in range(questions):
    at = after_name(at) + 4
for _ in range(answers):
    at = after_name(at)
    kind, _, _, size = struct.unpack(">HHIH", data[at:at + 10])
    at += 10
    if kind == 1 and size == 4:
        print(".".join(str(part) for part in data[at:at + 4]))
    at += size' "$host" "$ns" 2>/dev/null || true
}

# How many of the five nameservers answer a name with an address. With no
# address given: how many answer it with anything at all.
dns_live_count() {
	local host="$1" ip="${2:-}" n=0 ns answer
	for ns in $DNS_NAMESERVERS; do
		answer="$(dns_ask "$host" "$ns" | head -n 1)"
		if [ -n "$ip" ]; then
			[ "$answer" != "$ip" ] || n=$((n + 1))
		else
			[ -z "$answer" ] || n=$((n + 1))
		fi
	done
	printf '%s' "$n"
}

# ---- the gateway ------------------------------------------------------------

# The gateway's address from this machine: https://<host> in public mode,
# otherwise localhost:GATEWAY_PORT, which is the local stack or the tunnel.
node_gateway() {
	local host
	if [ "$(deploy_mode)" = public ]; then
		host="$(public_host)" || return 1
		printf 'https://%s' "$host"
	else
		printf 'http://localhost:%s' "${GATEWAY_PORT:-8443}"
	fi
}

GATEWAY_CURL=(curl -q --noproxy '*')

# curl through the gateway with the key. The key goes in on stdin as a curl
# config line, so it is never in argv, the shell history, or a log.
keyed_curl() {
	key_is_valid "${DEMO_API_KEY:-}" || die "DEMO_API_KEY is missing or not a valid key. Run make env."
	printf 'header = "Authorization: Bearer %s"\n' "$DEMO_API_KEY" | "${GATEWAY_CURL[@]}" --config - "$@"
}

# The gateway's address from the node itself. Private: loopback 8443. Public:
# port 443 with the host's certificate, sent to loopback with --connect-to so
# DNS is not trusted.
node_url_args() {
	local path="$1" host
	if [ "$(deploy_mode)" = public ]; then
		host="$(public_host)"
		printf "%s" "--connect-to $host:443:127.0.0.1:443 'https://$host$path'"
	else
		printf "%s" "'http://127.0.0.1:8443$path'"
	fi
}

# The status code the node's gateway gives a path with the key. The key goes
# to the remote curl on stdin.
node_status() {
	local path="$1"
	printf 'header = "Authorization: Bearer %s"\n' "$DEMO_API_KEY" \
		| ssh_node "curl -q --noproxy '*' --config - -s -o /dev/null -w '%{http_code}' --max-time 20 $(node_url_args "$path")"
}
