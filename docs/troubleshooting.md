# Troubleshooting

A healthy start logs one line like this, with `live` in place of `replay`
when a key is set:

```
[arena] Started in replay mode for event "local" with 14 recorded matches.
```

**`npm ci` fails with node-gyp or Python errors.** The repo's `.npmrc`
turns off dependency install scripts, so npm uses the prebuilt SQLite and
resvg binaries. Make sure `.npmrc` is there; some copy tools skip
dotfiles.

**The server cannot load better-sqlite3, or npm warns `EBADENGINE`.** Use
Node 22.12 or newer. Check with `node --version`.

**Port 8443 is taken.** That is the gateway's port. Change it with
`GATEWAY_PORT` in `.env`. Under `npm run dev` the port is 3000:
`PORT=4000 npm run dev` picks another.

**The page asks for an access key.** That is the gateway, under `make up`
and on a node. `make key` prints the key. Paste it once, and the browser
keeps it for 12 hours.

**`make check` says nothing answered.** Nothing is listening on the
gateway's port. Run `make up` for the local stack, or `make tunnel` in a
second terminal for a node.

**`make check` says it could not identify this checkout's gateway.** It
sends the key only from inside this repo's gateway container, or through
this repo's tunnel. For the local stack it has to reach Docker: where
Docker needs sudo, run `make check DOCKER="sudo docker"`. For a node, start
`make tunnel` in a second terminal first.

**`make tunnel` cannot connect, or drops, on another network.** The
node's firewall lets SSH in only from the address `make deploy` ran from.
Run `make deploy` again from the new network: it shows the change to that
one rule and asks first. Some networks block port 22 on the way out, and
another machine cannot use the tunnel at all. For those, set `DOMAIN=auto`
in `.env` and run `make deploy`: the demo answers on a public HTTPS
address, behind the key, with no tunnel.

**The page reloads over and over under `npm run dev`.** A stale dev cache.
Stop the server, delete it with `rm -rf .next/dev`, and start again.

**The dot is amber although `.env` has a key.** The server log says why in
its `[arena]` lines. A wrong key, the rate limit, or no network all switch
the booth to recordings. `npm run smoke:live` plays one real match and
prints what failed. Once the API answers, the next match is live within a
minute.

**Another machine cannot open the demo.** That is on purpose: under
`make up` it answers only on the machine it runs on. To let other people
use it, deploy it: `make deploy` puts it on Akamai Cloud behind the access
key, and `DOMAIN` in `.env` gives it a public HTTPS address.

**The operator panel says the booth needs the admin token.** `ADMIN_TOKEN`
is set. Enter it, press Save, and repeat the command.

**The operator panel says operator commands work on the booth machine
only.** No `ADMIN_TOKEN` is set. Without one, custom prompts, skip, and the
mode switch work only in a browser on the machine that runs the server,
opened as `localhost`. In Docker the server cannot tell who is on the
booth machine. Set `ADMIN_TOKEN` in `.env` and restart. The same message
shows while `.env` still has `PUBLIC_URL` or `TRUST_PROXY=1` from an older
version. The server log says so at startup: remove the line.

**In Docker, tapping the screen does not stop an attract match.** With
`ADMIN_TOKEN` set, only a browser with the token saved can do that. Save
it there: press Ctrl+K, click the mode that is already on, enter the token
when the panel asks, and press Save.

**The log says an address is at the limit of 100 event streams, 100
voters, or 2 prompts in line.** In Docker every request comes from one
address. Raise `perAddressMax` or `queuePerAddress` in `config/arena.ts`.

**The log says client addresses are not known.** The build is from before
this check existed. Run `npm run build` again.

**Mix your own is missing.** Replay mode shows only the prompts that have a
recording, so a pick always plays what was picked.

**The booth stutters at 4K.** Run the screen at 1920x1080. To see why,
run `npm run frames`: it prints Chromium's renderer first, and SwiftShader
means no GPU. Open `chrome://gpu` in a normal Chrome window on the booth
laptop to see what Chrome uses.

**`npm run test:e2e` or `npm run frames` fails before it starts.** Port
3210 must be free (3211 too for the browser tests), and Chromium must be
installed once with `npx playwright install chromium`.

**`docker compose` says permission denied on `docker.sock`.** Your user
cannot reach the Docker daemon. Add `DOCKER="sudo docker"` to `make up`,
`make check`, and `make down`, or add your user to the `docker` group.
