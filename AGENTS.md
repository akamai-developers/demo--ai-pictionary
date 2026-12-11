<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# AI Pictionary

Guidance for coding agents working in this repo. `README.md` has the setup.
`docs/how-it-works.md` has the rules and the reasons.

## What this is

A demo for Akamai Inference. Two models draw the same prompt as SVG
with their names hidden, a vision model guesses each drawing, and the person
at the screen picks the winner. One Next.js 16 process, the `app` service in
`docker-compose.yml`, runs the match.

It runs two ways from the same `docker-compose.yml`: on this machine with
`make up`, and on one Akamai Cloud node with `make deploy`. Either way,
every request enters through the gateway in `deploy/gateway/`, which checks
one access key. The app publishes no port.

## Hard rules

- Never run `make deploy` or `make destroy` without the user's go-ahead.
  They create and delete billed cloud resources.
- Only the gateway publishes a port, on `127.0.0.1`. No `ports:` on the
  `app` service, and no `env_file:`, which would hand it the access key.
  The app gets each setting by its bare name under `environment:`.
  `-H 127.0.0.1` stays in the `dev` and `start` scripts.
  `tests/unit/repo-guards.test.ts` fails without these.
- Do not add a page, a QR code, or a setting that lets another machine reach
  the app around the gateway. `make deploy` is how someone else reaches it.
- Keep `deploy/gateway/`, `deploy/caddy-build/`, the gateway's `build`,
  `pull_policy` and `image` lines in `docker-compose.yml`,
  `deploy/scripts/safety.py` and `deploy/scripts/guard.sh` identical to the
  akamai-cloud-demo standard's copies. Its audit compares them.
- A line that opens anything beyond this machine carries a `public-ok`
  comment with the reason. Pin every image to a version.
- Never print, log, or commit `.env`, the access key, the API key, or
  `LINODE_TOKEN`. `.env` and `.local/` stay gitignored.
- No model id, name, maker, or color reaches a screen before the reveal. A
  test plays whole matches and checks every event.
- Model output is untrusted. It reaches a page only through the SVG engine's
  allowlist in `src/server/svg/`.
- `config/models.ts` is the only file with model IDs. They were checked
  against the endpoint. Do not rename them.
- A server you start for a check gets `-H 127.0.0.1`, port 3210, and its own
  `DATA_DIR` and `NEXT_DIST_DIR`. The scripts in `scripts/` already do this.

## Commands

| Command | What it does |
| :--- | :--- |
| `make up` | Build and start the app in Docker, behind the gateway on `http://localhost:8443` |
| `make key` | Print the access key the page asks for |
| `make check` | Prove the key is enforced and the app answers behind it. Read-only |
| `make down` | Stop the local stack |
| `make deploy` | Create the node and firewall on Akamai Cloud. Asks first |
| `make tunnel` | Forward `localhost:8443` to the node's gateway |
| `make destroy` | Delete this repo's tagged instance and firewall, then check the account for leftovers |
| `make lint` | Safety checks, shellcheck, and the Terraform tests. No token needed |
| `make test` | Type check, lint, and unit tests |
| `npm run dev` | Dev server on port 3000, on `127.0.0.1` |
| `npm run test:e2e` | Browser tests against a fake inference API, on ports 3210 and 3211 |
| `npm run offline` | Build, then play a match with every outbound connection blocked |

`package.json` lists every other script, and each file in `scripts/` opens
with a comment that says what it does. Settings go in `.env`, made
by `make env` from `.env.example`. `AKAMAI_API_KEY` is required, unless
`DEMO_MODE=replay`: `make up` and `make deploy` stop without it. Every
other app setting is optional.
`LINODE_TOKEN` lives in the shell.

## Verify

Run these before calling a change done. None of them needs an API key or a
cloud account.

1. `make test`
2. `npm run test:e2e`
3. `make lint`
4. `make up`, then `make check`, then `make down`. With no Inference key
   in `.env`, start it as `DEMO_MODE=replay make up`.
