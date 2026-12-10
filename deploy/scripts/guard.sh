#!/usr/bin/env bash
# Runs on the Ubuntu node, in the deployed repo. Serialize Compose startup,
# confirmation and rollback so an old timer cannot stop a newer deployment.
set -euo pipefail

action="$1"
attempt="$2"
[[ "$attempt" =~ ^[a-f0-9]{32}$ ]] || exit 2
exec 9>>.gate-lock
flock -x 9

case "$action" in
start)
	[[ "${3:-}" =~ ^[0-9]+$ ]] || exit 2
	printf '%s\n' "$attempt" >.gate-pending
	# Open a fresh lock in the child. It waits for the entire startup below
	# to finish before it counts down, including a long image build.
	nohup bash "$0" expire "$attempt" "$3" 9>&- </dev/null >/dev/null 2>&1 &
	docker compose up -d --build
	# The Caddyfile is a bind mount and is read on startup.
	docker compose restart gateway
	exit 0 ;;
expire)
	[[ "${3:-}" =~ ^[0-9]+$ ]] || exit 2
	flock -u 9
	sleep "$3"
	flock -x 9 ;;
stop | confirm) ;;
*) exit 2 ;;
esac

if [ ! -f .gate-pending ] || [ "$(<.gate-pending)" != "$attempt" ]; then
	[ "$action" != confirm ]
	exit
fi
[ "$action" = confirm ] || docker compose down
rm -f .gate-pending
