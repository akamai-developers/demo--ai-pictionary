#!/usr/bin/env bash
# Stand up the node on Akamai Cloud and start the stack. Safe to run again.
#
#   make deploy
#
# What it does, in order:
#   1. preflight: the tools, the token, the static safety checks, and a copy
#      of the files the node will get, checked again as it lies
#   2. a deploy keypair in .local/ssh, and an access key in .env
#   3. terraform plan, a look at everything the plan would touch, the price,
#      and one question before anything is created or changed
#   4. terraform apply: one instance and one firewall, both tagged with the
#      demo's name. A new node gets a new access key. When DOMAIN is a
#      hostname, its DNS record is written in this account's DNS Manager
#   5. wait for ssh, then for cloud-init's reboot
#   6. send that copy to the node, and write the node's .env at mode 600
#   7. docker compose up, then prove the gateway refuses a request with no
#      key, and only then wait for the app to answer with the key. The node
#      stops the stack by itself if that proof never arrives
#
# The node bills by the hour from step 4 until make destroy.
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

# How long to wait for each stage. The GPU driver install plus a reboot is the
# long one.
SSH_WAIT_S="${SSH_WAIT_S:-600}"
BOOTSTRAP_WAIT_S="${BOOTSTRAP_WAIT_S:-1800}"

# How long each stage took, printed at the end.
TIMES=()
stage_started=0
stage() {
	log "$1"
	stage_started=$SECONDS
}
stage_done() { TIMES+=("$1 $((SECONDS - stage_started)) s"); }

# ---- 1. preflight -----------------------------------------------------------

stage "preflight"
require_cmd terraform ssh rsync curl openssl ssh-keygen jq python3
lock_lifecycle
ensure_env_file
load_env
require_token

# The static safety checks. A port published to the world, a firewall that
# does not drop by default, or a key committed by mistake stops the deploy
# here, before anything exists to expose.
python3 "$SCRIPT_DIR/safety.py" --quiet "$REPO_ROOT" >&2 \
	|| die "the safety checks failed. The lines above say what to fix. Nothing was created."

# The files the node will get are copied aside now, and the copy is checked
# again as it lies. Step 6 sends that copy, however long the node takes to
# come up and whatever changes in the repo meanwhile. So what reaches the
# node is what was checked. Only files git lists are copied: a file that a
# nested .gitignore or your own global one hides was never read, so it is
# never sent.
STAGE_DIR="$REPO_ROOT/.local/stage"
PLAN_FILE="$REPO_ROOT/.local/deploy.tfplan"
trap 'rm -rf -- "$STAGE_DIR"; rm -f -- "$PLAN_FILE"' EXIT
rm -rf "$STAGE_DIR"
python3 "$SCRIPT_DIR/safety.py" --copy-to "$STAGE_DIR" "$REPO_ROOT" >&2 \
	|| die "could not set aside the files for the node. git has to be able to list this repo's files. Nothing was created."
python3 "$SCRIPT_DIR/safety.py" --quiet --staged "$STAGE_DIR" >&2 \
	|| die "the files set aside for the node failed the safety checks. The lines above say what to fix. Nothing was created."
[ -f "$STAGE_DIR/docker-compose.yml" ] \
	|| die "the files set aside for the node hold no docker-compose.yml. Nothing was created."
[ -f "$STAGE_DIR/deploy/scripts/guard.sh" ] \
	|| die "the node's startup guard is missing from the checked files. Restore deploy/scripts/guard.sh from the skill. Nothing was created."
STAGE_SUM="$(python3 "$SCRIPT_DIR/safety.py" --digest "$STAGE_DIR")"
note "safety checks passed, on the repo and on the copy the node will get"

# A read-only call. If the token is wrong, find out now rather than after
# terraform has half-built something.
linode_api /profile >/dev/null \
	|| die "the Linode API refused LINODE_TOKEN. Check the token, and that it can read and write Linodes and Firewalls."
note "LINODE_TOKEN works"

REGION="${LINODE_REGION:-us-ord}"
TYPE="${LINODE_TYPE:-}"
DOMAIN="${DOMAIN:-}"
GPU_DRIVER_BRANCH="${GPU_DRIVER_BRANCH:-}"
READY_PATH="${READY_PATH:-/}"
READY_WAIT_S="${READY_WAIT_S:-600}"
MODE="$(deploy_mode)"
[ -n "$TYPE" ] || die "LINODE_TYPE is empty in .env. Set it to a plan, for example g6-standard-2."
# By the names .env gives them, so a refusal names the line to fix.
require_plain LINODE_REGION "$REGION"
require_plain LINODE_TYPE "$TYPE"
require_plain GPU_DRIVER_BRANCH "$GPU_DRIVER_BRANCH"
validate_gateway_settings
[[ "$READY_WAIT_S" =~ ^(0|[1-9][0-9]{0,7})$ ]] || die "READY_WAIT_S must be a whole number of seconds."
DNS_WAIT_S="${DNS_WAIT_S:-900}"
[[ "$DNS_WAIT_S" =~ ^(0|[1-9][0-9]{0,7})$ ]] || die "DNS_WAIT_S must be a whole number of seconds."

# The record an earlier deploy of this checkout wrote, if any.
note_zone=""
note_rec=""
note_host=""
if [ -f "$DNS_NOTE" ]; then
	read -r note_zone note_rec note_host <"$DNS_NOTE" || true
	[[ "$note_zone" =~ ^[0-9]+$ && "$note_rec" =~ ^[0-9]+$ ]] || note_rec=""
fi

# A hostname has to belong to a zone in this account's DNS Manager, because
# this script writes its record. Found out now, before anything exists. A
# record with that name that this checkout did not make is never overwritten.
DNS_ZONE_ID=""
DNS_ZONE_NAME=""
DNS_NAME=""
DNS_OWN_REC=""
DNS_OWN_TARGET=""
if [ "$MODE" = public ] && [ "$DOMAIN" != auto ]; then
	zone="$(dns_zone_for "$DOMAIN")" \
		|| die "could not list this account's DNS zones. For a hostname the token needs read and write on Domains too. Nothing was created or changed."
	[ -n "$zone" ] \
		|| die "DOMAIN is $DOMAIN, and DNS Manager in this account holds no zone it belongs to. Add the domain there first, or set DOMAIN=auto for HTTPS on the node's own address. Nothing was created or changed."
	DNS_ZONE_ID="${zone%% *}"
	DNS_ZONE_NAME="${zone#* }"
	DNS_NAME="$(dns_record_name "$DOMAIN" "$DNS_ZONE_NAME")"
	found="$(dns_records_named "$DNS_ZONE_ID" "$DNS_NAME")" \
		|| die "could not read the records of the zone $DNS_ZONE_NAME. Nothing was created or changed."
	while read -r rec_id rec_type rec_target; do
		[ -n "$rec_id" ] || continue
		if [ "$rec_type" = A ] && [ "$rec_id" = "$note_rec" ] && [ "$note_host" = "$DOMAIN" ]; then
			DNS_OWN_REC="$rec_id"
			DNS_OWN_TARGET="$rec_target"
		else
			die "$DOMAIN already has a record in the zone $DNS_ZONE_NAME, type $rec_type, and this checkout did not make it. Pick another name, or delete that record in DNS Manager. Nothing was created or changed."
		fi
	done <<<"$found"
	note "the zone $DNS_ZONE_NAME is in this account. The record for $DOMAIN is written there once the node has an address."
fi
# Every setting the node's .env will get, looked at now. Step 6 writes that
# file, and by then the node exists and bills by the hour. The value is never
# printed: one of them may be a key.
for name in HF_TOKEN $NODE_SETTINGS; do
	if [ "$name" = HF_TOKEN ]; then value="$(env_file_value HF_TOKEN)"; else value="${!name:-}"; fi
	is_plain "$value" \
		|| die "$name in .env has a character make deploy cannot pass on to the node safely. Letters, digits and . _ : / @ + - only. Nothing was created."
done
value=""
stage_done preflight

# ---- 2. keys ----------------------------------------------------------------

stage "keys"
ensure_ssh_key
note "ssh key .local/ssh/id_ed25519"
ensure_api_key
note "DEMO_API_KEY $KEY_STATE, in .env"

# The addresses allowed to reach port 22: ADMIN_CIDR from .env, one or more
# IPv4 blocks separated by commas, or else this machine's public address as a
# /32. Akamai's own echo service says which, over IPv4 because the rule is
# IPv4. It is asked even when .env pins ADMIN_CIDR, because every ssh below
# comes from this machine: a list with no block for it is a firewall that
# drops this script's own connections, found out ten minutes into a node that
# bills by the hour.
detected="$(curl -4 -sf --max-time 10 https://whatismyip.akamai.com || true)"
[[ "$detected" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || detected=""
ADMIN_BLOCKS=()
if [ -z "${ADMIN_CIDR:-}" ]; then
	[ -n "$detected" ] \
		|| die "could not find this machine's public IPv4 address. Set ADMIN_CIDR in .env, for example ADMIN_CIDR=203.0.113.4/32."
	ADMIN_CIDR="$detected/32"
	ADMIN_BLOCKS=("$ADMIN_CIDR")
	note "ADMIN_CIDR $ADMIN_CIDR, detected. Put it in .env to pin it."
else
	# A space after a comma is a habit, not an error.
	ADMIN_CIDR="${ADMIN_CIDR// /}"
	require_plain ADMIN_CIDR "${ADMIN_CIDR//,/}"
	IFS=, read -r -a ADMIN_BLOCKS <<<"$ADMIN_CIDR"
	[ "${#ADMIN_BLOCKS[@]}" -gt 0 ] || die "ADMIN_CIDR in .env is only commas. Nothing was created."
	for block in "${ADMIN_BLOCKS[@]}"; do
		[ -n "$block" ] || die "ADMIN_CIDR in .env has an empty entry between two commas. Nothing was created."
		[[ "$block" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/([1-9]|[12][0-9]|3[0-2])$ ]] \
			|| die "ADMIN_CIDR in .env holds $block, which is not an IPv4 CIDR block such as 203.0.113.4/32. A /0 is refused: it is the whole internet. Nothing was created."
	done
	if [ -z "$detected" ]; then
		warn "could not check ADMIN_CIDR against this machine's address: the echo did not answer. If ssh times out below, no block in $ADMIN_CIDR holds this machine."
		note "ADMIN_CIDR $ADMIN_CIDR, from .env"
	else
		inside=""
		for block in "${ADMIN_BLOCKS[@]}"; do
			if ip_in_cidr "$detected" "$block"; then
				inside="$block"
				break
			fi
		done
		[ -n "$inside" ] \
			|| die "ADMIN_CIDR in .env is $ADMIN_CIDR, and this machine's public IPv4 address is $detected. No block in it holds $detected, so the firewall would drop this script's own ssh. Add $detected/32 to ADMIN_CIDR, or empty the line to use $detected/32 alone. Nothing was created."
		note "ADMIN_CIDR $ADMIN_CIDR, from .env. This machine is $detected, inside $inside."
	fi
fi
# The blocks as an HCL list, for the tfvars below.
admin_hcl=""
for block in "${ADMIN_BLOCKS[@]}"; do
	admin_hcl="$admin_hcl${admin_hcl:+, }\"$block\""
done
stage_done keys

# ---- 3. the plan, the price, and one question -------------------------------

stage "terraform"

# One yes before anything is created or changed. YES=1 skips the question.
confirm() {
	if [ "${YES:-0}" = 1 ]; then return 0; fi
	[ -t 0 ] || die "this needs a yes, and there is no terminal to ask. Run it yourself, or set YES=1. Nothing was changed."
	printf '%s' "$1" >&2
	local answer
	read -r answer
	[ "$answer" = yes ] || die "that was not yes. Nothing was changed."
}

# Written rather than passed with -var, for three reasons: destroy.sh needs the
# same values and two of them have no default, a reader can run terraform plan
# by hand in deploy/terraform and see the real plan, and a rerun with the same
# .env is a plan with no changes. It is gitignored by the *.tfvars rule. None
# of it is secret: a public key, the admin addresses and four settings.
if [ "$MODE" = public ]; then public_hcl=true; else public_hcl=false; fi
cat >"$TF_DIR/deploy.auto.tfvars" <<EOF
# Written by deploy/scripts/deploy.sh from .env. Edit .env, not this file.
region            = "$REGION"
instance_type     = "$TYPE"
public            = $public_hcl
gpu_driver_branch = "$GPU_DRIVER_BRANCH"
admin_cidrs       = [$admin_hcl]
ssh_public_key    = "$(cat "$SSH_KEY.pub")"
EOF

tf init -lockfile=readonly -input=false -no-color >/dev/null
before="$(node_in_state)"

# Plan first, into a file, and apply exactly that file. Exit status 0 is "no
# changes", 2 is "changes", anything else is an error.
plan_status=0
plan_text="$(tf plan -input=false -no-color -detailed-exitcode -out="$PLAN_FILE" 2>&1)" || plan_status=$?
case "$plan_status" in
0 | 2) ;;
*)
	printf '%s\n' "$plan_text" >&2
	# The lock file holds one hash of the provider for each platform. On a
	# platform it has none for, terraform installs the provider and then
	# refuses it, with these words.
	case "$plan_text" in
	*"does not match any of the checksums recorded in the dependency lock file"*)
		warn "the provider lock file has no hash for this machine's platform. Run this once, then make deploy again:"
		note "terraform -chdir=deploy/terraform providers lock -platform=linux_amd64 -platform=linux_arm64 -platform=darwin_amd64 -platform=darwin_arm64"
		;;
	esac
	die "terraform plan failed. The lines above say why. Nothing was created or changed."
	;;
esac

applied=1
if [ "$plan_status" = 0 ]; then
	note "terraform has nothing to change"
else
	# Everything the saved plan would touch, one line each: the address, what
	# happens to it, the id it has now, and whether it carries this demo's tag.
	# This kit makes one instance and one firewall. A state that came from
	# somewhere else can hold more, and applying the plan would change or
	# delete that too. So anything else in the plan stops the deploy here, the
	# same way make destroy stops.
	plan_rows="$(tf show -json "$PLAN_FILE" | jq -r --arg tag "$TAG" '
		if (.format_version | type) != "string" or ((.resource_changes // []) | type) != "array"
		then error("unrecognized Terraform plan") else (.resource_changes // [])[] end
		| (.change.actions | join("+")) as $actions
		| select($actions != "no-op" and $actions != "read")
		| [.address, $actions, (.change.before.id // "new" | tostring),
		   (if (["create","update","create+delete","delete+create"] | index($actions)) == null then "unexpected-action"
		    elif ((.change.after.tags // []) | index($tag)) == null then "missing-planned-tag"
		    elif $actions == "create" and .change.before == null then "new"
		    elif ((.change.before.tags // []) | index($tag)) != null then "tagged"
		    else "untagged" end)]
		| @tsv')" || {
		rm -f "$PLAN_FILE"
		die "could not read terraform's plan, so it was not applied. Nothing was created or changed."
	}
	strangers="$(printf '%s\n' "$plan_rows" | awk -F'\t' 'NF && !(($1 == "linode_instance.node" || $1 == "linode_firewall.node") && ($4 == "new" || $4 == "tagged"))')"
	if [ -n "$strangers" ]; then
		rm -f "$PLAN_FILE"
		warn "terraform's plan would touch something this demo did not make:"
		printf '%s\n' "$strangers" | awk -F'\t' '{ printf "      %s  %s  id %s  %s\n", $1, $2, $3, $4 }' >&2
		die "nothing was created or changed. make deploy makes one instance and one firewall, both tagged $TAG, and this plan would do more. Check deploy/terraform/terraform.tfstate."
	fi
	# What the plan deletes, said in plain words before the question.
	doomed="$(printf '%s\n' "$plan_rows" | awk -F'\t' 'NF && $2 ~ /delete/ { printf "  %s  id %s  is deleted%s\n", $1, $3, ($2 ~ /create/ ? " and made again" : "") }')"

	price="$(plan_price "$TYPE" "$REGION")"
	if [ "$MODE" = public ]; then
		firewall_line="SSH from $ADMIN_CIDR, and ports 80 and 443 from anywhere, behind the key"
	else
		firewall_line="SSH from $ADMIN_CIDR"
	fi
	if [ -z "$before" ] && [ -z "$doomed" ]; then
		cat >&2 <<EOF

About to create on Akamai Cloud:
  one $TYPE in $REGION, ${price:-an unknown number of} USD an hour, billed until make destroy
  one firewall: $firewall_line
  both tagged $TAG

EOF
		confirm 'Type yes to create them: '
	else
		# A node is already there, so say what a rerun would do to it before it
		# does it. A bigger plan costs more. "must be replaced" deletes the
		# node and its disk.
		cat >&2 <<EOF

A node is already deployed, and this run would change it:
$(printf '%s\n' "$plan_text" | grep -E '^  # |^Plan:' || true)
$([ -z "$doomed" ] || printf '\nDeleted by this run:\n%s\n' "$doomed")

  plan $TYPE in $REGION, ${price:-an unknown number of} USD an hour
  firewall: $firewall_line
  "must be replaced" means the node and its disk are deleted and made again.

EOF
		confirm 'Type yes to make these changes: '
	fi
	tf apply -input=false -no-color "$PLAN_FILE" || applied=0
fi
rm -f "$PLAN_FILE"
after="$(node_in_state)"

# Akamai Cloud hands out addresses again. Destroy a node and deploy another,
# and the new one can land on the address the old one had, with a different
# host key, and then every script here stops with REMOTE HOST IDENTIFICATION
# HAS CHANGED.
#
# So when this apply made the instance, or replaced it, forget the address
# before the first connection. A rerun against the same instance keeps the key
# it learned the first time. This runs even when the apply failed, because an
# apply can make the instance and then fail on something else. .local/ssh/
# known_hosts is this repo's own file. Your ~/.ssh/known_hosts is never
# touched.
if [ -n "$after" ] && [ "$after" != "$before" ]; then
	new_ip="${after#* }"
	if [ -f "$KNOWN_HOSTS" ] && ssh-keygen -F "$new_ip" -f "$KNOWN_HOSTS" >/dev/null 2>&1; then
		ssh-keygen -R "$new_ip" -f "$KNOWN_HOSTS" >/dev/null 2>&1
		note "forgot the host key for $new_ip. The instance is new, and an older node had its address."
	fi
	# A new node gets a new key, unless this run made the key a moment ago.
	# The address may have been another node's an hour ago, and this demo's
	# last address may now be a stranger's, with a browser still open on it.
	if [ "$KEY_STATE" != generated ]; then
		[ "$DEMO_API_KEY" = "$(env_file_value DEMO_API_KEY)" ] \
			|| warn "this shell exports a DEMO_API_KEY of its own, and it wins over .env. Run unset DEMO_API_KEY after this: the key in .env is about to change."
		rotate_api_key
		note "the node is new, so it gets a new access key, in .env. make key prints it. A local stack that is up keeps the old key until make up runs again."
	fi
fi
[ "$applied" = 1 ] || die "terraform apply failed. The lines above say why. Fix it and run make deploy again."

IP="$(node_ip)"
NODE_USER="$(tf_output deploy_user)"
# ssh_node reads these two, so the waits below do not start terraform twice
# for every command they send.
NODE_IP="$IP"
log "node $(tf_output label) at $IP, $TYPE in $(tf_output region)"
if [ "$MODE" = public ]; then
	PUBLIC_HOST="$(public_host)"
fi
# A record this checkout made for a name it no longer uses still points at
# this node. Delete it before anything else is written.
if [ -n "$note_rec" ] && { [ "$MODE" != public ] || [ "$DOMAIN" = auto ] || [ "$note_host" != "$DOMAIN" ]; }; then
	code="$(linode_api_delete "/domains/$note_zone/records/$note_rec")" || code=""
	case "$code" in
	200 | 404)
		rm -f "$DNS_NOTE"
		note "deleted the DNS record for $note_host, which this demo no longer uses"
		;;
	*) warn "could not delete the DNS record for $note_host, which this demo no longer uses. Delete it in DNS Manager: it still points at this node." ;;
	esac
fi
if [ "$MODE" = public ]; then
	if [ "$DOMAIN" = auto ]; then
		note "public address: https://$PUBLIC_HOST, the node's own address. Its certificate lasts six days and renews itself."
	else
		# The gateway asks for its certificate when the stack starts, and
		# Let's Encrypt looks the name up. So the record goes in first, and
		# this waits until every nameserver gives it out.
		wrote="$DNS_OWN_REC"
		if [ -z "$DNS_OWN_REC" ]; then
			wrote="$(linode_api_send POST "/domains/$DNS_ZONE_ID/records" "{\"type\": \"A\", \"name\": \"$DNS_NAME\", \"target\": \"$IP\", \"ttl_sec\": 300}" | jq -r '.id // empty')" || wrote=""
		elif [ "$DNS_OWN_TARGET" != "$IP" ]; then
			wrote="$(linode_api_send PUT "/domains/$DNS_ZONE_ID/records/$DNS_OWN_REC" "{\"target\": \"$IP\", \"ttl_sec\": 300}" | jq -r '.id // empty')" || wrote=""
		fi
		[[ "$wrote" =~ ^[0-9]+$ ]] \
			|| die "could not write the DNS record $PUBLIC_HOST A $IP. For a hostname the token needs read and write on Domains too. The node is up and billing: fix it and run make deploy again, or make destroy."
		printf '%s %s %s\n' "$DNS_ZONE_ID" "$wrote" "$PUBLIC_HOST" >"$DNS_NOTE"
		note "DNS record: $PUBLIC_HOST A $IP, in the zone $DNS_ZONE_NAME"
		dns_started=$SECONDS
		deadline=$((SECONDS + DNS_WAIT_S))
		until [ "$(dns_live_count "$PUBLIC_HOST" "$IP")" = 5 ]; do
			[ "$SECONDS" -lt "$deadline" ] \
				|| die "DNS Manager's nameservers did not all give out $PUBLIC_HOST A $IP in $DNS_WAIT_S seconds. The node is up and billing: run make deploy again, or make destroy."
			sleep 5
		done
		note "all five nameservers give out $PUBLIC_HOST, after $((SECONDS - dns_started)) s"
	fi
fi
stage_done terraform

# ---- 5. wait for the node ---------------------------------------------------

stage "waiting for ssh (up to $((SSH_WAIT_S / 60)) min)"
deadline=$((SECONDS + SSH_WAIT_S))
ssh_err=""
until ssh_err="$(ssh_node true 2>&1 >/dev/null)"; do
	[ "$SECONDS" -lt "$deadline" ] || {
		note "last ssh error: ${ssh_err:-none}"
		die "no ssh on $IP after $((SSH_WAIT_S / 60)) minutes. If the error above is a timeout, the address this machine leaves by is not in ADMIN_CIDR ($ADMIN_CIDR). The node is up and billing: fix it and run make deploy again, or run make destroy."
	}
	sleep 5
done
note "ssh is up"
stage_done ssh

# cloud-init installs Docker (and the GPU driver when asked), writes the
# "installed" marker, then reboots. bootcmd turns that into "ready" on the next
# boot. Waiting for "ready" rather than for cloud-init to finish is what keeps
# this from copying the repo onto a box that is about to go down.
stage "waiting for cloud-init and its reboot (up to $((BOOTSTRAP_WAIT_S / 60)) min)"
deadline=$((SECONDS + BOOTSTRAP_WAIT_S))
until ssh_node "test -f $READY_MARKER" 2>/dev/null; do
	[ "$SECONDS" -lt "$deadline" ] || {
		warn "cloud-init did not finish. The end of its log:"
		ssh_node "sudo tail -30 $BOOTSTRAP_LOG 2>/dev/null; sudo cloud-init status --long 2>/dev/null" >&2 || true
		die "the node never reported ready. It is up and billing: run make deploy again, or make destroy."
	}
	sleep 10
done
note "the node is ready"

if [ -n "$GPU_DRIVER_BRANCH" ]; then
	gpus="$(ssh_node 'nvidia-smi -L 2>/dev/null | wc -l')"
	gpus="${gpus//[!0-9]/}"
	[ "${gpus:-0}" -ge 1 ] || {
		ssh_node 'nvidia-smi 2>&1 | head -20' >&2 || true
		die "nvidia-smi lists no GPU, and GPU_DRIVER_BRANCH is set. Is LINODE_TYPE a GPU plan?"
	}
	ssh_node 'nvidia-smi -L' >&2
fi
stage_done "cloud-init"

# ---- 6. the repo and the node's .env ----------------------------------------

stage "copying the repo to $NODE_DIR"
set_ssh_opts
# rsync splits -e on spaces and keeps what is quoted, so each option is quoted.
rsh="ssh$(printf " '%s'" "${SSH_OPTS[@]}")"
# The copy set aside and checked in step 1 is what goes to the node. It is not
# made again here: the repo may have changed while the node came up, and
# nothing checked that. If the copy itself changed, the deploy stops.
[ "$(python3 "$SCRIPT_DIR/safety.py" --digest "$STAGE_DIR" 2>/dev/null || true)" = "$STAGE_SUM" ] \
	|| die "the files set aside for the node in .local/stage changed after they were checked, so they were not sent. The node is up and billing: run make deploy again, or make destroy."
# --delete removes what is no longer in the repo, so a deploy cannot leave a
# stale file behind. The excludes are not what keeps secrets here, the stage
# is. They are what keeps rsync from deleting files that live only on the
# node: its own .env, and anything the stack wrote that git ignores.
rsync -az --delete -e "$rsh" \
	--exclude=.git/ \
	--exclude=.env --exclude=.local/ \
	--exclude='.gate-*' \
	--exclude-from="$STAGE_DIR/.gitignore" \
	"$STAGE_DIR/" "$NODE_USER@$IP:$NODE_DIR/"
rm -rf "$STAGE_DIR"

# Built in a variable, not a file, and sent over ssh's stdin. A setting
# node_env refuses stops the run here, before the node's .env is touched.
body="$(node_env)"
printf '%s\n' "$body" | ssh_node "umask 077 && cat > $NODE_DIR/.env.tmp && mv $NODE_DIR/.env.tmp $NODE_DIR/.env"
body=""
note "$NODE_DIR/.env, mode 600, owned by $NODE_USER"
stage_done "copy"

# ---- 7. start, and wait for the app -----------------------------------------

stage "starting the stack"

# From here on, however this script ends, the stack is stopped again unless
# the gateway was proven to refuse a request with no key: a failed check, a
# failed command, or ctrl-c. A deploy that fails must not leave something
# running that nobody checked.
GATE_PROVEN=0
attempt="$(openssl rand -hex 16)"
node_guard() { ssh_node "cd $NODE_DIR && bash deploy/scripts/guard.sh $1 $attempt ${2:-}" >&2; }
stop_unless_proven() {
	if [ "$GATE_PROVEN" != 1 ]; then
		warn "the gateway was not proven, so the stack is being stopped"
		node_guard stop || warn "could not reach the node. Its rollback timer will check this attempt."
	fi
}
trap stop_unless_proven EXIT

# The node arms rollback before Compose runs. Its clock starts after the
# build and restart, even if this SSH connection disappears during startup.
node_guard start "$((READY_WAIT_S + 120))"

# The status the node's own gateway gives a path with no key at all.
anonymous_status() {
	ssh_node "curl -q --noproxy '*' -s -o /dev/null -w '%{http_code}' --max-time 20 $(node_url_args "$1")" </dev/null 2>/dev/null || true
}

# First the gate, before the app is even asked for. /livez is the gateway's
# own answer, so a 200 means it is up, and in public mode that its certificate
# has arrived.
log "waiting for the gateway (up to $((READY_WAIT_S / 60)) min)"
deadline=$((SECONDS + READY_WAIT_S))
until [ "$(anonymous_status /livez)" = 200 ]; do
	if [ "$SECONDS" -ge "$deadline" ]; then
		ssh_node "cd $NODE_DIR && docker compose ps" >&2 || true
		if [ "$MODE" = public ]; then
			note "in public mode the gateway needs a certificate first. Check that $PUBLIC_HOST resolves to $IP."
		fi
		die "the gateway did not answer /livez, so nothing could be verified. The node is still up and billing: run make deploy again, or make destroy."
	fi
	sleep 5
done
open_code="$(anonymous_status "$READY_PATH")"
if [ "$open_code" != 401 ]; then
	die "$READY_PATH answered ${open_code:-nothing} with no key, and it has to answer 401. The gateway is not doing its job. The node is still up and billing: fix docker-compose.yml and run make deploy again, or run make destroy."
fi
# Tell the node, so its timer leaves the stack running. If this fails, the
# stack is stopped: by the trap when ssh still works, by the timer when not.
node_guard confirm \
	|| die "the gateway refused a request with no key, and then the node could not be told so. The stack is being stopped. Run make deploy again."
GATE_PROVEN=1
note "the gateway refuses $READY_PATH without the key"

# Then the app, with the key.
log "waiting for $READY_PATH to answer with the key (up to $((READY_WAIT_S / 60)) min)"
deadline=$((SECONDS + READY_WAIT_S))
code=""
while true; do
	code="$(node_status "$READY_PATH" 2>/dev/null || true)"
	[ "$code" = 200 ] && break
	if [ "$SECONDS" -ge "$deadline" ]; then
		warn "$READY_PATH answered ${code:-nothing} with the key. What is running:"
		ssh_node "cd $NODE_DIR && docker compose ps" >&2 || true
		die "the app did not answer. The gateway is proven, so the stack was left running behind it for you to look at: make logs-node. The node is up and billing. Then make deploy again, or make destroy."
	fi
	sleep 5
done
note "$READY_PATH answers 200 with the key"
stage_done "start"

# ---- done -------------------------------------------------------------------

price="$(plan_price "$TYPE" "$REGION")"
cat >&2 <<EOF

$(printf '\033[1m')the node is up$(printf '\033[0m')  $IP  $MODE mode  $TYPE  ${price:-?} USD an hour

took: $(printf '%s, ' "${TIMES[@]}")$((SECONDS / 60)) min in all

next:
$(if [ "$MODE" = public ]; then
	echo "  https://$PUBLIC_HOST is the demo. It asks for the key."
else
	echo "  make tunnel     in another terminal. Then http://localhost:${GATEWAY_PORT:-8443} is the demo"
fi)
  make key        print the access key to paste into the key page
  make check      prove the key is enforced and nothing else is open
  make destroy    delete everything tagged $TAG. The node bills until you do

Demo. Not for production.

EOF
