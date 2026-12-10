#!/usr/bin/env bash
# Prove what this demo claims about its front door.
#
#   make check     against the local stack after make up, against the node
#                  with make tunnel running in another terminal, or against
#                  the public address when DOMAIN is set
#
#   1. the gateway answers, and /livez is the one open route
#   2. without the key: 401 on every route, with a wrong key too, and the
#      refusal is the standard gateway's own
#   3. with the key: 200 as a header and as a cookie. This part runs only
#      when all of 2 passed. What answers on this address may be some other
#      program, or a gateway that lets requests through, and the key is not
#      sent to either
#   4. on a node: nothing answers on its public address but what the mode
#      allows
#
# The key never goes into an address here. That a key in an address opens
# nothing is proven by the skill's gateway test, with a key made for the test.
#
# Read-only. It creates nothing and costs nothing. Add the demo's own checks
# at the end, under "the demo".
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

load_env
cd -- "$REPO_ROOT"
validate_gateway_settings
require_cmd curl
key_is_valid "${DEMO_API_KEY:-}" || die "no valid DEMO_API_KEY in .env. Run make env."

GATEWAY="$(node_gateway)"
READY_PATH="${READY_PATH:-/}"
APP_WAIT_S="${APP_WAIT_S:-30}"
[[ "$APP_WAIT_S" =~ ^(0|[1-9][0-9]{0,7})$ ]] || die "APP_WAIT_S must be a whole number of seconds."
[ "$(deploy_mode)" = public ] || GATEWAY_CURL+=(--ipv4)
failures=0

pass() { printf '  \033[32mok\033[0m    %s\n' "$*" >&2; }
fail() {
	printf '  \033[31mFAIL\033[0m  %s\n' "$*" >&2
	failures=$((failures + 1))
}
# The status code of one request. Extra arguments go to curl.
status() {
	"${GATEWAY_CURL[@]}" -s -o /dev/null -w '%{http_code}' --max-time 20 "$@"
}
expect() {
	local got="$1" want="$2" what="$3"
	if [ "$got" = "$want" ]; then
		pass "$what: $got"
	else
		fail "$what: $got, wanted $want"
	fi
}
# curl with one extra config line on stdin, so a key is never in argv.
config_curl() {
	local line="$1"
	shift
	printf '%s\n' "$line" | "${GATEWAY_CURL[@]}" --config - "$@"
}

# A localhost response identifies the protocol, but every copy of the skill
# serves the same response. Send credentials inside this checkout's gateway
# container or through the private socket its SSH tunnel opened on this port.
select_private_gateway() {
	local id owner binding socket ip port="${GATEWAY_PORT:-8443}"
	local -a docker_cmd
	read -r -a docker_cmd <<<"${DOCKER:-docker}"
	if has_state; then
		ip="$(node_ip)" || return 1
		socket="$(tunnel_socket "$ip")"
		if [[ -S "$socket" && -O "$socket" && ! -L "$socket" && ! -L "$SSH_DIR" ]]; then
			# curl 8.5 cannot open a Unix socket with the TCP check's --ipv4.
			GATEWAY_CURL=(curl -q --noproxy '*' --unix-socket "$socket")
			return 0
		fi
	fi
	id="$("${docker_cmd[@]}" compose -f docker-compose.yml ps -q gateway 2>/dev/null)" || return 1
	[ -n "$id" ] || return 1
	owner="$("${docker_cmd[@]}" inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$id")" || return 1
	[ "$owner" -ef "$REPO_ROOT" ] || return 1
	binding="$("${docker_cmd[@]}" port "$id" 8443/tcp)" || return 1
	[ "$binding" = "127.0.0.1:$port" ] || return 1
	GATEWAY_CURL=("${docker_cmd[@]}" exec -i "$id" curl -q --noproxy '*' --connect-to "localhost:$port:127.0.0.1:8443")
}

# ---- 1. the gateway ---------------------------------------------------------

# /livez is the one open route, so a 200 here with a 401 later is a working
# gateway, and a failure here is a missing stack or tunnel.
if ! "${GATEWAY_CURL[@]}" -sf --max-time 5 -o /dev/null "$GATEWAY/livez"; then
	die "nothing answered $GATEWAY/livez. On a laptop run make up. For a node run make tunnel in another terminal, or set DOMAIN in .env for public mode."
fi
log "the gateway answers at $GATEWAY"
expect "$(status "$GATEWAY/livez")" 200 "GET /livez with no key"

# ---- 2. without the key -----------------------------------------------------

log "nothing is served without the key"
if [ "$("${GATEWAY_CURL[@]}" -s --max-time 20 "$GATEWAY/livez" || true)" = ok ]; then
	pass "/livez says ok and nothing else"
else
	fail "/livez did not say ok. What answers at $GATEWAY is not this demo's gateway."
fi
for path in "$READY_PATH" /a-path-that-does-not-exist /_gate/key.html /Caddyfile; do
	expect "$(status "$GATEWAY$path")" 401 "GET $path with no key"
done
expect "$(status -H 'Accept: text/html' "$GATEWAY$READY_PATH")" 401 "GET $READY_PATH as a browser with no key (the key page)"
wrong_key=not-the-key-not-the-key-not-the-key-0
[ "$wrong_key" != "$DEMO_API_KEY" ] || wrong_key=not-the-key-not-the-key-not-the-key-1
expect "$(config_curl "header = \"Authorization: Bearer $wrong_key\"" -s -o /dev/null -w '%{http_code}' --max-time 20 "$GATEWAY$READY_PATH")" 401 "GET $READY_PATH with a wrong key"
expect "$(config_curl "header = \"Cookie: demo_key=$wrong_key\"" -s -o /dev/null -w '%{http_code}' --max-time 20 "$GATEWAY$READY_PATH")" 401 "GET $READY_PATH with a wrong cookie"
expect "$(status -X POST "$GATEWAY/_gate/login")" 401 "POST /_gate/login with no key"
# The gateway's own words. Another program that happens to answer 401 on this
# port would say something else.
if [ "$("${GATEWAY_CURL[@]}" -s --max-time 20 "$GATEWAY$READY_PATH" || true)" = '{"detail":"This demo needs its access key."}' ]; then
	pass "the refusal is the standard gateway's"
else
	fail "the refusal is not the standard gateway's. Something else answers at $GATEWAY."
fi

# Everything above was sent with no key. If any of it failed, what answers
# here is not a gateway doing its job, and it does not get the key.
[ "$failures" = 0 ] \
	|| die "$failures check(s) failed before the key was used, so the key was not sent. On a laptop run make up. For a node, check that make tunnel is the only thing on that port."

# ---- 3. with the key --------------------------------------------------------

if [ "$(deploy_mode)" = private ]; then
	select_private_gateway || die "could not identify this checkout's gateway or tunnel, so the key was not sent. Run make up or make tunnel for this repo. Where Docker needs sudo, make check needs it too: make check DOCKER=\"sudo docker\"."
elif has_state; then
	host="$(public_host)"
	IP="$(node_ip)"
	# A hostname is pinned to the node's address. An address needs no pin: the
	# request already goes to it.
	[ "$host" = "$IP" ] || GATEWAY_CURL+=(--resolve "$host:443:$IP")
fi
expect "$(status "$GATEWAY$READY_PATH")" 401 "anonymous request on the connection used for credentials"
[ "$failures" = 0 ] || die "the connection failed its anonymous check, so the key was not sent."
log "the key opens it"
# Right after make up the gateway can be up while the app behind it is still
# starting. A 502 or a 503 is the gateway saying so. Ask again for a while
# before calling it a failure. By now the gateway is proven, so the key goes
# to nothing else.
ready_code=""
waited=0
while true; do
	ready_code="$(keyed_curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$GATEWAY$READY_PATH" || true)"
	case "$ready_code" in 502 | 503) ;; *) break ;; esac
	[ "$waited" -lt "$APP_WAIT_S" ] || break
	[ "$waited" != 0 ] || note "the app is not answering yet. Waiting up to ${APP_WAIT_S}s"
	waited=$((waited + 1))
	sleep 1
done
expect "$ready_code" 200 "GET $READY_PATH with the key as a header"
expect "$(config_curl "header = \"Cookie: demo_key=$DEMO_API_KEY\"" -s -o /dev/null -w '%{http_code}' --max-time 20 "$GATEWAY$READY_PATH")" 200 "GET $READY_PATH with the key as a cookie"

# The key page's own request: a POST with the key gets a cookie back, and the
# cookie is HttpOnly so no page script can read it.
login_headers="$(keyed_curl -s -o /dev/null -D - -X POST --max-time 20 "$GATEWAY/_gate/login" || true)"
case "$login_headers" in
*' 204'*) pass "POST /_gate/login with the key: 204" ;;
*) fail "POST /_gate/login with the key did not answer 204" ;;
esac
cookie_line="$(printf '%s\n' "$login_headers" | grep -i '^set-cookie: demo_key=' || true)"
case "$cookie_line" in
*HttpOnly*) pass "the login cookie is HttpOnly" ;;
*) fail "the login did not set an HttpOnly demo_key cookie" ;;
esac
if [ "$(deploy_mode)" = public ]; then
	case "$cookie_line" in
	*Secure*) pass "the login cookie is Secure" ;;
	*) fail "the login cookie is not Secure, and this is HTTPS" ;;
	esac
fi
login_headers=""
cookie_line=""

# ---- 4. the node, from outside ----------------------------------------------

# Ports that must never answer on the node's public address: the gateway's
# internal port, the placeholder app's, and common inference ports. Add the
# demo's own service ports to PROBE_PORTS.
PROBE_PORTS="${PROBE_PORTS:-8443 8080 8000 8001 3000 11434}"
if has_state; then
	IP="$(node_ip)"
	log "nothing else answers on the node's public address, $IP"
	closed_ports="$PROBE_PORTS"
	[ "$(deploy_mode)" = public ] || closed_ports="80 443 $PROBE_PORTS"
	for port in $closed_ports; do
		valid_port "$port" || die "PROBE_PORTS contains an invalid port."
		# A server can accept TCP and then stay silent until curl times out.
		if connected="$(curl -q --noproxy '*' -s -o /dev/null -w '%{time_connect}' --max-time 4 "http://$IP:$port/" 2>/dev/null)"; then
			fail "port $port answers on $IP"
		else
			rc=$?
			case "$rc" in
			7) pass "port $port is closed on $IP" ;;
			28)
				if [ -n "${connected//[0.]/}" ]; then
					fail "port $port accepted a connection on $IP"
				else
					pass "port $port did not accept a connection on $IP"
				fi ;;
			*) fail "port $port on $IP did something other than refuse (curl exit $rc)" ;;
			esac
		fi
	done
	# The requests above were pinned to the node. A browser is not: it asks
	# DNS. So for a hostname, ask the nameservers too.
	if [ "$(deploy_mode)" = public ] && [ "${DOMAIN:-}" != auto ]; then
		host="$(public_host)"
		live="$(dns_live_count "$host" "$IP")"
		if [ "$live" = 5 ]; then
			pass "all five nameservers give out $host as $IP"
		else
			fail "$live of 5 nameservers give out $host as $IP. A browser may not find the demo. Run make deploy again"
		fi
	fi
else
	warn "no terraform state, so the outside check was skipped. That is expected for the local stack."
fi

# ---- the demo ---------------------------------------------------------------
# AI Pictionary's own check: the health route names the mode the app is in.
# keyed_curl keeps the key out of argv.

log "the app answers behind the gateway"
health="$(keyed_curl -s --max-time 20 "$GATEWAY/api/health" || true)"
case "$health" in
*'"mode":"live"'*) pass "/api/health says the app is up, in live mode" ;;
*'"mode":"replay"'*) pass "/api/health says the app is up, in replay mode: recorded matches, no inference calls" ;;
*) fail "/api/health did not name a mode. The app is not answering behind the gateway. Try: make logs" ;;
esac
health=""

echo >&2
[ "$failures" = 0 ] || die "$failures check(s) failed"
log "all checks passed"
