# AI Pictionary

AI Pictionary is a demo for Akamai Inference. It is a blind evaluation of
open-weight models. Two models draw the same prompt as SVG, side by side,
with their names hidden. A vision model guesses each drawing, you pick the
winner, and a leaderboard ranks the models. It runs on your own machine, or
on one Akamai Cloud instance.

**$300 in free credit for Akamai Cloud.** [Sign up here](https://login.linode.com/signup?promo=akm-dev-git-300-72326-P153).

![The end of a match: the guesses, the vote, and the winner](docs/media/demo.gif)

| | |
| :--- | :--- |
| **Akamai Cloud products** | Akamai Inference: 10 drawing models, a vision model, an embedding model. Deployed: one Linode instance and a Cloud Firewall |
| **Stack** | Next.js 16, React 19, SQLite, Caddy, Docker Compose, Terraform |
| **Run it locally** | Docker on your own machine, and an Akamai Inference API key |
| **Deploy time** | About 7 minutes, measured 2026-12-11 |
| **Cost** | A live match is 5 requests on your Inference key. Deployed, the node is 0.036 USD an hour |
| **Access** | One generated key, on your machine and on the node |

## Architecture

```mermaid
flowchart LR
  you["You, in a browser"] -->|"1. access key"| gateway["Gateway (Caddy)"]
  gateway -->|"2. request"| app["Next.js server"]
  subgraph inference["Akamai Inference"]
    draw["Two drawing models"]
    vision["Vision model"]
    embed["Embedding model"]
  end
  app -->|"3. prompt"| draw
  app -->|"4. drawings"| vision
  app -->|"5. guesses"| embed
  app -->|"6. result"| db[("SQLite")]
```

1. **Gateway.** The only open door, on your machine and on the node. It
   asks for the access key on every route.
2. **Next.js server.** It runs the match and publishes no port.
3. **Draw.** Two open-weight models get the same prompt and stream SVG. The
   server keeps only allowlisted shapes.
4. **Guess.** A vision model, `gemma-4-26b-a4b-it`, sees each drawing as a
   PNG and says what it is.
5. **Score.** An embedding model, `qwen3-embedding-8b`, scores each guess
   against the prompt.
6. **SQLite.** It stores each live match and the leaderboard.

If the API fails, it plays matches recorded earlier on Akamai Inference.

## Prerequisites

To run it on your own machine:

- Docker, with Compose.
- `make`, `curl` and `openssl`.
- An Akamai Inference API key.

To deploy it to Akamai Cloud, which is optional:

- An Akamai Cloud account. **$300 in free credit for Akamai Cloud.** [Sign up here](https://login.linode.com/signup?promo=akm-dev-git-300-72326-P153).
- A personal access token for Linodes and Firewalls, and for Domains if
  you use a hostname.
- `ssh`, `rsync`, `jq`, `python3`, and `terraform` 1.7 or newer.

## Run it locally

Run `make env` to create `.env`, and put your Akamai Inference API key on
its `AKAMAI_API_KEY=` line. Then:

```bash
make up       # builds it and starts it on http://localhost:8443
make key      # prints the access key the page asks for
make check    # proves the key is enforced
make down     # stops it
```

The first `make up` compiles the gateway. `make up` stops without the key,
unless `.env` says `DEMO_MODE=replay`, which plays recorded matches.

## Deploy to Akamai Cloud

```bash
export LINODE_TOKEN=...   # in your shell, never in a file
make deploy               # shows the hourly price and asks before it creates anything
make tunnel               # keep this running, in a second terminal
make check                # proves the key is enforced and nothing else is open
```

`make deploy` creates one instance and one firewall, both tagged
`ai-pictionary`, and builds the app on the node. The app's settings in
`.env` go with it, your Inference key included.

**For a public address,** set `DOMAIN` in `.env` before `make deploy`:
`auto` for HTTPS on the node's IP address, or a hostname whose domain is in
your DNS Manager. `make status` prints the address, and `make key` the key.

## Use it

1. Open http://localhost:8443 and paste the key that `make key` prints.
2. You should see six prompt cards and a leaderboard. The dot says Live: the
   next match runs on Akamai Inference. Amber Replay means a recording.
3. Pick a card and press **Play**. Both models draw as their tokens arrive,
   with tokens a second under each. Then the vision model guesses each
   drawing.
4. Tap the drawing you like best. When the vote's 10 seconds are up, the
   names flip, and after a live match the leaderboard moves.

Ctrl+K opens the operator panel. Behind the gateway it needs
`ADMIN_TOKEN`.

The leaderboard is a game. Do not read it as a benchmark.

## Tear down

```bash
make destroy
```

It deletes the instance and the firewall in this repo's Terraform state,
stored matches included, then asks the API whether anything tagged
`ai-pictionary` is left. The node bills by the hour until you run it.

## Security and limits

**Demo. Not for production.** Tested on 2026-12-11: the unit tests on Node
22, `make up` and `make check` on Docker 29.1.3, and `make deploy`,
`make check` and `make destroy` on a `g6-standard-2` in `us-ord`, 0.036 USD
an hour.

What guards it:

- One access key. The gateway checks it on every route but `/livez`, on
  your machine and on the node. The app publishes no port.
- On the node, a Cloud Firewall that drops everything but SSH from the
  address you deployed from. The tunnel is the only way in.
- Model output never reaches the page as markup.

What it does not have:

- No accounts. Everyone with the key has the same access.
- No spending limit of its own. At most 8 live matches start in a minute.
- No backups, and one node.
- A signed-in browser sends the key cookie to every port on `localhost`.
  Use a private window.

With `DOMAIN` set, the gateway is on the internet, and the key is its only
guard.

## Resources

- In [docs/](docs/): `how-it-works.md`, `calibration.md` for the models,
  and `troubleshooting.md`.
- [Recorded demo](docs/media/demo.mp4).
- License: Apache 2.0. The bundled fonts keep the SIL Open Font License.
