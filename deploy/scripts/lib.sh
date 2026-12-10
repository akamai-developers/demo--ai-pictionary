#!/usr/bin/env bash
# Shared helpers for the deploy scripts. Sourced, never run.
#
# The rule every function here keeps: the access key and the Linode token are
# never printed, never logged, and never an argument of a command, where `ps`
# would show them. They reach curl and ssh on stdin.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
TF_DIR="$REPO_ROOT/deploy/terraform"

# Everything a deploy leaves on this machine lives under .local/, which is
# gitignored: the deploy keypair and this repo's own known_hosts.
SSH_DIR="$REPO_ROOT/.local/ssh"
SSH_KEY="$SSH_DIR/id_ed25519"
KNOWN_HOSTS="$SSH_DIR/known_hosts"
# The DNS record make deploy wrote for a hostname, as "zone-id record-id
# hostname". make destroy deletes that record and no other.
# shellcheck disable=SC2034
DNS_NOTE="$REPO_ROOT/.local/dns-record"

# The demo's name, from the one-line file deploy/demo.name. It is the tag on
# every cloud resource, the instance label, and the directory on the node.
# Terraform reads the same file, so the two cannot disagree, and destroy.sh
# never looks for a tag that deploy did not write.
DEMO_NAME="$(tr -d '[:space:]' <"$REPO_ROOT/deploy/demo.name")"
[[ "$DEMO_NAME" =~ ^[a-z][a-z0-9-]{2,30}$ ]] || {
	printf 'error: deploy/demo.name must be 3 to 31 lower-case letters, digits or dashes, starting with a letter.\n' >&2
	exit 1
}
# The scripts that source this file read these. shellcheck cannot see across a
# source.
# shellcheck disable=SC2034
TAG="$DEMO_NAME"
# shellcheck disable=SC2034
NODE_DIR="/opt/$DEMO_NAME"
# What cloud-init leaves on the node. bootstrap.sh writes "installed" before
# its reboot, and bootcmd turns that into "ready" on the boot after.
# shellcheck disable=SC2034
READY_MARKER="/var/lib/$DEMO_NAME/ready"
# shellcheck disable=SC2034
BOOTSTRAP_LOG="/var/log/$DEMO_NAME-bootstrap.log"

# Names from this machine's .env that the node's .env needs too, separated by
# spaces. Add the demo's own settings here. The key, DOMAIN and HF_TOKEN are
# handled below and do not belong in this list.
NODE_SETTINGS="AKAMAI_API_KEY AKAMAI_BASE_URL VISION_MODEL_ID DEMO_MODE EVENT_NAME ADMIN_TOKEN BOOTH_AUTOPLAY"

# ---- output -----------------------------------------------------------------
# Everything goes to stderr, so a function can still return a value on stdout.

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

# A value that goes into the node's .env or into terraform's variables. Both
# are read by more than one parser, compose, bash and HCL, so only characters
# all three read the same way are let through.
is_plain() {
	[[ "$1" =~ ^[A-Za-z0-9._:/@+-]*$ ]]
}
require_plain() {
	local name="$1" value="$2"
	is_plain "$value" \
		|| die "$name has a character this script cannot pass on safely. Letters, digits and . _ : / @ + - only."
}

# ---- .env -------------------------------------------------------------------

# Keep the checked stage, saved plan and generated variables together through
# confirmation and apply. The kernel releases the lock when the shell exits.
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

# Read the repo's .env into the environment. A value already set in the
# environment wins, so DOMAIN=auto make deploy works for one run, and a
# LINODE_TOKEN from a shell profile is not clobbered.
#
# Only demo settings belong in child processes. The operator's credentials,
# approval flags, shell settings and tool configuration come from the caller.
load_env() {
	local file="$REPO_ROOT/.env"
	[ -f "$file" ] || return 0
	local line name value
	while IFS= read -r line || [ -n "$line" ]; do
		case "$line" in '' | '#'*) continue ;; esac
		[[ "$line" == *=* ]] || continue
		name="${line%%=*}"
		value="${line#*=}"
		# Only names that look like environment variables, so a stray line in
		# .env cannot run anything.
		[[ "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
		case "$name" in
		DEMO_API_KEY | GATEWAY_PORT | LINODE_REGION | LINODE_TYPE | GPU_DRIVER_BRANCH | ADMIN_CIDR | DOMAIN | READY_PATH | READY_WAIT_S | APP_WAIT_S | PROBE_PORTS | DNS_WAIT_S) ;;
		*) case " $NODE_SETTINGS " in *" $name "*) ;; *) continue ;; esac ;;
		esac
		[ -n "${!name:-}" ] && continue
		export "$name=$value"
	done <"$file"
}

# One value from the repo's .env itself, never from the environment. For a
# setting a shell profile may hold for some other purpose.
env_file_value() {
	local name="$1" file="$REPO_ROOT/.env" line value=""
	[ -f "$file" ] || return 0
	while IFS= read -r line || [ -n "$line" ]; do
		case "$line" in "$name="*) value="${line#*=}" ;; esac
	done <"$file"
	printf '%s' "$value"
}

# Create .env from the example, because deploy.sh is often the first thing a
# reader runs.
#
# A .env that is already there may be older than a setting: one made before
# the repo had a deploy path has no LINODE_TYPE. So every setting the example
# has and .env lacks is added at the end, with the example's value. A line
# that is there is never changed, and only the names are printed.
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
		# A last line with no newline would swallow the one added after it.
		[ -z "$(tail -c 1 "$file")" ] || printf '\n' >>"$file"
		printf '%s\n' "$line" >>"$file"
		added="$added $name"
	done <"$example"
	[ -z "$added" ] || log "added to .env, from .env.example:$added"
}

# Put NAME=value in the repo's .env, in place of the line for NAME, or at the
# end when there is none. The value reaches no other process: read and printf
# are bash builtins, and the temp file is mode 600 from the start.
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

# What the gateway accepts as a key: 32 to 128 letters, digits, dash or
# underscore. Those are safe in a header, a cookie, a link and a .env line.
key_is_valid() {
	[[ "${1:-}" =~ ^[A-Za-z0-9_-]{32,128}$ ]]
}

# Reuse the key in .env when it is valid, otherwise make one and write it
# there. Exports DEMO_API_KEY, and sets KEY_STATE to "reused" or "generated"
# so the caller can say which without ever seeing the value. Not run in
# $(...): a key made in a subshell would never reach the caller.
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

# A new key in .env, in place of the one there. make deploy does this for a
# new node. Akamai Cloud hands addresses out again, so a browser left open on
# an older node of this demo may now be sending the old key to a stranger.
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

# What the gateway is called in public mode. DOMAIN=auto is the node's own IP
# address: Let's Encrypt issues a certificate for an address, so no domain
# and no DNS record are needed. The name Akamai Cloud gives every address,
# under ip.linodeusercontent.com, is its reverse DNS name. It is not used: it
# is not yours, and it can change.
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

# The node's .env, on stdout. It holds the key, so deploy.sh keeps it in a
# variable and sends it over ssh's stdin, and it lands at mode 600.
node_env() {
	local name host
	key_is_valid "${DEMO_API_KEY:-}" || die "DEMO_API_KEY is missing or not a valid key. Run make env."

	echo "# Written by make deploy from this demo's .env. Mode 600, owned by the deploy user."
	node_line DEMO_API_KEY "$DEMO_API_KEY"
	# Compose reads COMPOSE_FILE itself, so every docker compose on the node
	# runs the stack as it was deployed, one typed by hand included: in public
	# mode, with the file that opens 80 and 443. It is set in private mode too.
	# Left to itself, compose would also load a docker-compose.override.yml,
	# and the files named here are the ones the audit holds to its rules.
	if [ "$(deploy_mode)" = public ]; then
		host="$(public_host)"
		node_line COMPOSE_FILE docker-compose.yml:docker-compose.public.yml
		node_line DOMAIN "$host"
		# Which certificate the gateway asks for: one for an address, or
		# Caddy's usual one for a hostname.
		if [ "${DOMAIN:-}" = auto ]; then node_line TLS_MODE ip; else node_line TLS_MODE default; fi
	else
		node_line COMPOSE_FILE docker-compose.yml
	fi
	# From .env only. An HF_TOKEN a shell profile exports for other work stays
	# on this machine.
	node_line HF_TOKEN "$(env_file_value HF_TOKEN)"
	for name in $NODE_SETTINGS; do
		if [ -n "${!name:-}" ]; then
			node_line "$name" "${!name}"
		fi
	done
}

# ---- addresses --------------------------------------------------------------

# An IPv4 address as one number. 10# so an octet with a leading zero is read
# as decimal, not octal.
ipv4_int() {
	local a b c d
	IFS=. read -r a b c d <<<"$1"
	printf '%d' $(((10#$a << 24) | (10#$b << 16) | (10#$c << 8) | 10#$d))
}

# Is the IPv4 address inside the CIDR block? Plain bash, because this runs on
# a Mac too, where there is no ipcalc to count on.
ip_in_cidr() {
	local ip="$1" cidr="$2" bits mask
	bits="${cidr#*/}"
	mask=$((bits == 0 ? 0 : (0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF))
	[ $(($(ipv4_int "$ip") & mask)) -eq $(($(ipv4_int "${cidr%/*}") & mask)) ]
}

# ---- ssh --------------------------------------------------------------------

# A keypair that belongs to this repo and nothing else. Never one from ~/.ssh:
# this one has no passphrase so the scripts can run unattended, and that is
# only acceptable for a key that reaches one demo node.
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

# Fills SSH_OPTS. An array set by a function, not printed and read back with
# mapfile, because macOS ships bash 3.2 and mapfile arrived in bash 4.
# accept-new learns the node's host key on the first connection, into this
# repo's own known_hosts, and refuses a different key after that. The path is
# quoted inside the option because ssh splits it on spaces, and a repo can
# live in a directory with a space in its name.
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

# Run a command on the node. Anything on stdin is forwarded, which is how the
# node's .env is written without the key touching a command line.
ssh_node() {
	local ip user
	# A caller that already knows the address and the user sets NODE_IP and
	# NODE_USER. Otherwise terraform is asked, which takes a second each time.
	ip="${NODE_IP:-$(node_ip)}"
	user="${NODE_USER:-$(tf_output deploy_user)}"
	set_ssh_opts
	# The command expands on this side before ssh sends it, which is what every
	# caller wants: each builds the remote command as one deliberate string.
	# shellcheck disable=SC2029
	ssh "${SSH_OPTS[@]}" "$user@$ip" "$@"
}

# What to say when ssh ends with 255, its own failure: it could not connect,
# or it lost the connection. The usual cause is a new network: the person who
# deployed is somewhere else now.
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

# Relative to the repo root so even a checkout with a long name fits in an
# OpenSSH Unix socket path. The directory belongs to this checkout (0700).
tunnel_socket() { printf '.local/ssh/gateway-%s-%s.sock' "$1" "${GATEWAY_PORT:-8443}"; }

has_state() {
	local resources
	[ -f "$TF_DIR/terraform.tfstate" ] || return 1
	resources="$(tf state list)" || die "could not read this checkout's Terraform state."
	[ -n "$resources" ]
}

# The instance in terraform's state as "id address", or nothing when there is
# none. Needs `terraform init` first.
node_in_state() {
	tf show -json -no-color 2>/dev/null | jq -r '
		.values.root_module.resources[]?
		| select(.address == "linode_instance.node")
		| "\(.values.id) \(.values.ipv4 | first)"' 2>/dev/null || true
}

# ---- the Linode API ---------------------------------------------------------

# Nothing here creates, changes or deletes a cloud resource without a token
# the reader put in their own shell.
require_token() {
	[ -n "${LINODE_TOKEN:-}" ] || die "LINODE_TOKEN is not set. Export it in your shell, not in .env. Terraform reads it from the environment."
}

# The API root. A test points it at a stand-in. Nothing else changes it.
LINODE_API_BASE="${LINODE_API_BASE:-https://api.linode.com/v4}"

# A read-only call: the token check before an apply, the price, and the count
# of what destroy left. Extra arguments go to curl. The token reaches curl on
# stdin as a config line, never in its arguments.
linode_api() {
	local path="$1"
	shift
	require_cmd curl
	printf 'header = "Authorization: Bearer %s"\n' "$LINODE_TOKEN" \
		| curl -q --config - -sf --max-time 30 "$@" "${LINODE_API_BASE}${path}"
}

# What a plan costs an hour in a region, from the price list. Some regions
# have their own price, and the plain one is the fallback.
plan_price() {
	local type="$1" region="${2:-}"
	linode_api "/linode/types/$type" | jq -r --arg region "$region" '
		[(.region_prices[]? | select(.id == $region) | .hourly), .price.hourly]
		| map(select(. != null)) | first // empty' 2>/dev/null || true
}

# ---- DNS, for a hostname ----------------------------------------------------
# DOMAIN=demo.example.com needs example.com in DNS Manager, in the account
# the token belongs to. make deploy writes one A record there and make destroy
# deletes it. Nothing here touches a record this checkout did not make.

# The nameservers every DNS Manager zone is served from.
DNS_NAMESERVERS="ns1.linode.com ns2.linode.com ns3.linode.com ns4.linode.com ns5.linode.com"

# A call that changes one DNS record. The body holds a name and an address,
# no secret, so it may be an argument. The answer is on stdout.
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

# The A records one nameserver gives for a name, one to a line. The question
# goes to the nameserver itself, so no resolver in between remembers an old
# answer. dig when it is installed, otherwise a few lines of Python.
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

# Where this machine reaches the gateway. https://<host> in public mode.
# Otherwise localhost on GATEWAY_PORT: the local stack, or the tunnel to the
# node. One of the two is on that port at a time.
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
# config line, so it is never in argv, never in the shell history, and never
# in a log line. printf is a bash builtin, so it does not fork either.
keyed_curl() {
	key_is_valid "${DEMO_API_KEY:-}" || die "DEMO_API_KEY is missing or not a valid key. Run make env."
	printf 'header = "Authorization: Bearer %s"\n' "$DEMO_API_KEY" | "${GATEWAY_CURL[@]}" --config - "$@"
}

# How the node reaches its own gateway: Caddy on its loopback 8443 in private
# mode. In public mode Caddy listens on 443 with a certificate for the host,
# so the request names that host, a hostname or the node's address, and is
# sent to the loopback with --connect-to rather than trusting whatever DNS
# says.
node_url_args() {
	local path="$1" host
	if [ "$(deploy_mode)" = public ]; then
		host="$(public_host)"
		printf "%s" "--connect-to $host:443:127.0.0.1:443 'https://$host$path'"
	else
		printf "%s" "'http://127.0.0.1:8443$path'"
	fi
}

# The status code the node's own gateway gives one path with the key. The key
# travels on the remote curl's stdin, so it is in neither the ssh command line
# nor the node's process list.
node_status() {
	local path="$1"
	printf 'header = "Authorization: Bearer %s"\n' "$DEMO_API_KEY" \
		| ssh_node "curl -q --noproxy '*' --config - -s -o /dev/null -w '%{http_code}' --max-time 20 $(node_url_args "$path")"
}
