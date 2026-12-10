# AI Pictionary. The same targets as every Akamai Cloud demo.
#
# On your own machine: make up, make check, make down.
# On Akamai Cloud: make deploy, make tunnel, make check, make destroy.
#
# `make help` prints the targets in the groups below. "On your own machine"
# needs no cloud account. "On Akamai Cloud" makes a node that bills by the
# hour until make destroy.

SHELL := /bin/bash
.DEFAULT_GOAL := help

# The docker command. Plain docker unless you say otherwise. Where this user
# cannot reach the Docker socket without sudo, run make with
# DOCKER="sudo docker", on make up, make check and make down alike. Compose
# then reads GATEWAY_PORT from .env only, because sudo drops what the shell
# set. DOCKER="sudo -E docker" keeps it.
DOCKER ?= docker
# One compose file, named. Left to itself, compose also loads a
# docker-compose.override.yml when one is lying there, and that file could
# give the app a port of its own.
COMPOSE := $(DOCKER) compose -f docker-compose.yml

# The gateway's port on this machine: the environment's GATEWAY_PORT, else the
# one in .env, else 8443. The local stack binds it on 127.0.0.1.
GATEWAY_PORT ?= $(or $(shell sed -n 's/^GATEWAY_PORT=//p' .env 2>/dev/null | tail -n 1),8443)
export DOCKER GATEWAY_PORT

SCRIPTS := deploy/scripts

# How long `make up` waits for the gateway.
WAIT_S ?= 60
export WAIT_S

.PHONY: help env key up down logs ps check \
	deploy tunnel status destroy ssh logs-node \
	safety lint test

# ---- On your own machine ----------------------------------------------------
# The app in Docker behind the gateway, on localhost:GATEWAY_PORT.

help: ## Show the targets
	@awk 'BEGIN { FS = ":.*## " } \
		/^# ---- / { t = $$0; sub(/^# ---- /, "", t); sub(/ -+$$/, "", t); printf "%s%s\n", (n++ ? "\n" : ""), t; next } \
		/^[a-z][a-zA-Z0-9_-]*:.*## / { printf "  \033[1m%-12s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

env: ## Create .env if it is missing, with a new DEMO_API_KEY
	@$(SCRIPTS)/env.sh

key: ## Print the access key, to paste into the key page
	@$(SCRIPTS)/key.sh

up: env ## Build and start the app behind the gateway on localhost:GATEWAY_PORT
	$(COMPOSE) up -d --build
	@# The Caddyfile is a bind mount, and up does not recreate the gateway
	@# when only the file changed. Caddy reads it at start.
	$(COMPOSE) restart gateway
	@for i in $$(seq 1 "$$WAIT_S"); do \
		if curl -q --noproxy '*' -sf --max-time 2 -o /dev/null "http://127.0.0.1:$$GATEWAY_PORT/livez"; then \
			echo "the demo is at http://localhost:$$GATEWAY_PORT. make key prints the key it asks for"; exit 0; \
		fi; \
		sleep 1; \
	done; \
	echo "the gateway did not answer in $$WAIT_S seconds. try: make logs"; exit 1

down: ## Stop the stack and remove its containers. Stored matches stay in the ai-pictionary_data volume
	$(COMPOSE) down

logs: ## Follow the container logs
	$(COMPOSE) logs -f --tail=100

ps: ## What is running
	$(COMPOSE) ps

check: ## Prove the key is enforced and nothing else is open. Read-only
	@$(SCRIPTS)/check.sh

# ---- On Akamai Cloud --------------------------------------------------------
# One instance and one firewall, tagged with the name in deploy/demo.name.
# Export LINODE_TOKEN in your shell first. It never goes in a file.

deploy: ## Create the node and start the stack. Shows the price and asks first
	@$(SCRIPTS)/deploy.sh

tunnel: ## Forward localhost:GATEWAY_PORT to the node's gateway. Runs until ctrl-c
	@$(SCRIPTS)/tunnel.sh

status: ## Where the node is, what it costs an hour, and how to reach it
	@$(SCRIPTS)/status.sh

destroy: ## Delete everything this demo created, then check nothing is left
	@$(SCRIPTS)/destroy.sh

ssh: ## A shell on the node, with the repo's own key
	@$(SCRIPTS)/node.sh shell

logs-node: ## Follow the stack's logs on the node
	@$(SCRIPTS)/node.sh logs

# ---- Development ------------------------------------------------------------

test: ## Type check, lint, and unit tests. Needs Node 22.12 or newer and npm ci
	npm run typecheck
	npm run lint
	npm test

safety: ## The static safety checks make deploy runs first
	@python3 $(SCRIPTS)/safety.py .

lint: env safety ## safety, shellcheck, compose and terraform checks. No token needed
	shellcheck -x $(SCRIPTS)/*.sh deploy/cloud-init/bootstrap.sh
	$(COMPOSE) config --quiet
	DOMAIN=demo.example.com $(COMPOSE) -f docker-compose.public.yml config --quiet
	terraform -chdir=deploy/terraform fmt -check -recursive
	terraform -chdir=deploy/terraform init -backend=false -lockfile=readonly -input=false >/dev/null
	terraform -chdir=deploy/terraform validate
	terraform -chdir=deploy/terraform test
