#!/usr/bin/env bash
# Delete everything this demo made, then ask the API whether anything with its
# tag is left.
#
#   make destroy           asks you to type the instance's label first
#   FORCE=1 make destroy   does not ask
#
# The instance bills by the hour whether or not anything talks to it. This is
# the script that stops the meter. It deletes one instance and one firewall,
# both carrying this demo's tag, and refuses when terraform's state would
# delete anything else. The check after it looks for this demo's tag and no
# other.
#
# When make deploy wrote a DNS record for a hostname, that record goes first,
# and this waits until no nameserver gives it out. A name must never point at
# an address this demo has given up: the next customer to get the address
# could answer for the name.
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

require_cmd terraform curl jq python3
lock_lifecycle
load_env
require_token
DNS_WAIT_S="${DNS_WAIT_S:-900}"
[[ "$DNS_WAIT_S" =~ ^(0|[1-9][0-9]{0,7})$ ]] || die "DNS_WAIT_S must be a whole number of seconds."

# The hostname make deploy wrote a record for, or nothing.
dns_host() {
	local zone rec host
	[ -f "$DNS_NOTE" ] || return 0
	read -r zone rec host <"$DNS_NOTE" || true
	[[ "$zone" =~ ^[0-9]+$ && "$rec" =~ ^[0-9]+$ ]] || return 0
	printf '%s' "$host"
}

# Delete that record, and wait until no nameserver gives it out.
dns_cleanup() {
	local zone rec host code deadline said=""
	if [ -z "$(dns_host)" ]; then
		case "${DOMAIN:-}" in
		'' | auto) ;;
		*) warn "this checkout has no note of a DNS record for $DOMAIN. If DNS Manager still holds one, delete it there: it would point at an address this demo has given up." ;;
		esac
		return 0
	fi
	read -r zone rec host <"$DNS_NOTE"
	log "deleting the DNS record for $host first"
	code="$(linode_api_delete "/domains/$zone/records/$rec")" || code=""
	case "$code" in
	200 | 404) ;;
	*) die "could not delete the DNS record for $host. The API answered ${code:-nothing}, and the token needs read and write on Domains. Nothing was deleted. Fix the token, or delete the record in DNS Manager, and run make destroy again." ;;
	esac
	deadline=$((SECONDS + DNS_WAIT_S))
	until [ "$(dns_live_count "$host")" = 0 ]; do
		[ "$SECONDS" -lt "$deadline" ] \
			|| die "the DNS record for $host is deleted, but the nameservers still give it out after $DNS_WAIT_S seconds. Nothing else was deleted, and the node still bills. Run make destroy again in a few minutes."
		[ -n "$said" ] || note "waiting until no nameserver gives $host out. In a test that took 5 minutes"
		said=1
		sleep 5
	done
	rm -f "$DNS_NOTE"
	note "no nameserver gives $host out any more"
}

if ! has_state; then
	log "no terraform state, so terraform has nothing to delete"
	dns_cleanup
else
	tf init -lockfile=readonly -input=false -no-color >/dev/null
	label="$(tf output -raw label 2>/dev/null || echo '<unknown>')"
	ip="$(tf output -raw ip_address 2>/dev/null || echo '<unknown>')"

	# Terraform evaluates the config on a destroy too, and some variables have
	# no default, so it needs the values deploy.sh wrote.
	[ -f "$TF_DIR/deploy.auto.tfvars" ] \
		|| die "there is terraform state but no deploy/terraform/deploy.auto.tfvars, which holds the values deploy.sh used and terraform needs. Delete the instance at cloud.linode.com instead."

	# Plan the destroy into a file, look at what is in it, and apply exactly
	# that file. `terraform destroy` deletes everything the state holds, and a
	# state copied in from somewhere else can hold more than this demo made.
	mkdir -p "$REPO_ROOT/.local"
	PLAN_FILE="$REPO_ROOT/.local/destroy.tfplan"
	trap 'rm -f -- "$PLAN_FILE"' EXIT
	plan_text="$(tf plan -destroy -input=false -no-color -out="$PLAN_FILE" 2>&1)" || {
		printf '%s\n' "$plan_text" >&2
		die "terraform could not plan the destroy. The lines above say why. Nothing was deleted."
	}
	# One line for each resource the plan deletes: address, id, and whether it
	# carries this demo's tag.
	doomed="$(tf show -json "$PLAN_FILE" | jq -r --arg tag "$TAG" '
		.resource_changes[]?
		| select(.change.actions | index("delete"))
		| [.address, (.change.before.id // "?" | tostring),
		   (if ((.change.before.tags // []) | index($tag)) == null then "untagged" else "tagged" end)]
		| @tsv')"
	strangers="$(printf '%s\n' "$doomed" | awk -F'\t' 'NF && !(($1 == "linode_instance.node" || $1 == "linode_firewall.node") && $3 == "tagged")')"
	if [ -n "$strangers" ]; then
		rm -f "$PLAN_FILE"
		warn "terraform's state holds something this demo did not make:"
		printf '%s\n' "$strangers" | awk -F'\t' '{ printf "      %s  id %s  %s\n", $1, $2, $3 }' >&2
		die "nothing was deleted. This script deletes one instance and one firewall, both tagged $TAG, and the state would delete more. Check deploy/terraform/terraform.tfstate, or delete by hand at cloud.linode.com."
	fi

	if [ -z "$doomed" ]; then
		log "terraform has nothing to delete"
		dns_cleanup
	else
		cat >&2 <<EOF

About to delete, and nothing else:
$(printf '%s\n' "$doomed" | awk -F'\t' '{ printf "  %s  id %s\n", $1, $2 }')
  instance $label at $ip, and its disk with everything on it
$([ -z "$(dns_host)" ] || printf '  the DNS record for %s, first\n' "$(dns_host)")
EOF
		if [ "${FORCE:-0}" != 1 ]; then
			printf 'Type the instance label to confirm: ' >&2
			read -r answer
			[ "$answer" = "$label" ] || {
				rm -f "$PLAN_FILE"
				die "that was not $label. Nothing was deleted."
			}
		fi
		dns_cleanup
		log "terraform apply, of that destroy plan"
		tf apply -input=false -no-color "$PLAN_FILE"
	fi
	rm -f "$PLAN_FILE"
fi

# ---- the read-only check ----------------------------------------------------
# Terraform says it deleted what its state knew about. This asks the account.
# A run interrupted between the apply and the state write leaves a real
# instance terraform has never heard of, and that is the case worth catching,
# because it bills by the hour. The API filters by tag, and each row is checked
# again for the exact tag, so a resource with another tag is never counted, let
# alone touched.
log "asking the API whether anything tagged $TAG is left"
leftovers=0
for path in /linode/instances /networking/firewalls; do
	body="$(linode_api "$path?page_size=500" -H "X-Filter: {\"tags\": \"$TAG\"}")" || {
		warn "could not read $path. Check by hand at cloud.linode.com."
		leftovers=$((leftovers + 1))
		continue
	}
	left="$(printf '%s' "$body" | jq -rs --arg tag "$TAG" '
		if length == 1 then .[0] else error("missing resource list") end |
		if (.data | type) != "array" or (.pages // 1) > 1 then error("incomplete resource list") else .data[] end
		| select(.tags | index($tag)) | "      \(.id)  \(.label)"')" || {
		warn "could not verify the tagged resource list for $path. Check the account before assuming billing has stopped."
		leftovers=$((leftovers + 1))
		continue
	}
	if [ -z "$left" ]; then
		note "$path: nothing tagged $TAG"
	else
		warn "$path: still tagged $TAG:"
		printf '%s\n' "$left" >&2
		leftovers=$((leftovers + $(printf '%s\n' "$left" | wc -l)))
	fi
done

[ "$leftovers" = 0 ] || die "$leftovers resource(s) tagged $TAG may still be there. An instance bills by the hour. Delete it at cloud.linode.com, or run make destroy again."
log "nothing tagged $TAG is left. The meter is stopped."
note ".local/ssh/ and .env are untouched. The next make deploy reuses both."
