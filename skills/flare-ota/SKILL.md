---
name: flare-ota
description: Set up and operate self-hosted Expo OTA updates with flare-ota on Cloudflare — deploy the server, connect an Expo app (expo-updates), publish, roll out, roll back, preview links, CI and MCP. Use when the user wants OTA / over-the-air / CodePush-style updates for an Expo or React Native app without EAS Update, or mentions flare-ota.
---

# flare-ota

flare-ota is a self-hosted server for the standard `expo-updates` client, running on the user's
own Cloudflare account (Workers + D1 + R2 + Access). Repo: https://github.com/Merlin1337/flare-ota.
Read its `docs/` for details; this skill is the operating procedure.

## Rules

- **Secrets never appear in output, files or argv.** The signing key, preview secret, API tokens
  and Cloudflare tokens live in the OS keychain, a password manager or CI secrets, and reach
  commands through environment variables. Read them inline (`FLARE_OTA_TOKEN="$(security find-generic-password … -w)" npx flare-ota …`);
  never `echo` them, never write them to `.env*`, never commit them.
- **Production changes need the user's explicit go**: publishing to the production branch, raising
  a production rollout, rollback, promote to production, channel changes. Staging and read-only
  commands do not.
- Tokens get the smallest scope that works: `publish` for CI, `read` for agents that only look,
  `admin` only for people/agents that operate releases.
- Never disable code signing, never set `INSECURE_DASHBOARD` outside local development, never
  enable `workers.dev` on the Worker.

## Deploy the server (once per stage)

Prerequisites: a Cloudflare account with a zone, Zero Trust and R2 enabled once in the dashboard
(both have free tiers; the user must click them), Node 24.22+, pnpm, openssl. If one is missing, say exactly what the user must do (e.g. "open one.dash.cloudflare.com
and pick a team name") and wait.

```sh
cd <the Expo app> && FLARE_OTA_UPDATES_HOST=ota.<domain> npx flare-ota setup --yes [--stage staging] [--app <name>]
```

Everything else is worked out: account, dashboard hostname, dashboard e-mail, app scheme. Never ask
the user for an API key or account ID. Without `FLARE_OTA_UPDATES_HOST`, setup picks the domain when the
login has only one, and otherwise stops and lists them: ask the user which one. Override the rest
with `FLARE_OTA_DASHBOARD_HOST`, `FLARE_OTA_ACCESS_EMAILS`, `FLARE_OTA_APP_SCHEME`, `--no-waf`.

Without a terminal it never waits: it stops and says what is missing. "no Cloudflare session" or
"lacks: …" means the user runs `npx cf auth login` (a browser opens); R2 or Zero Trust off means
they open the link it prints. Then rerun the same command: every step is reused.

**Setup needs the user's go**: it creates DNS records, an Access application and WAF rules on their
zone. Tell them the domain and what it creates. If your permissions block the command, do not work
around it: give them that exact command to run (in Claude Code, prefixed with `!`) and continue from
its output. The same goes for `access`, `waf` and `deploy-token`.

Run inside an Expo app, setup also connects it (certificate and `app.json`) and prints what is left.

One server serves one app. For a second app, use `--app <name>` on setup and every
`pnpm server:*` script: it keeps its own Worker, database, settings file, certificate and keychain entries.

Setup creates a first admin token. On macOS it is stored in the keychain as
`flare-ota.<name>.admin-token` (account `flare-ota`) and never printed: read it inline when needed.
Elsewhere it is printed once (`--print` forces that): ask the user to store it in their password
manager, never paste it back into the conversation. Tell the user to back up the signing key (`security find-generic-password -s flare-ota.<name>.signing-key-b64 -a flare-ota -w | pbcopy`
on macOS): losing it means a store build for every user.

## Upgrade

When `publish` or `doctor` says the server is older than the CLI: `npx flare-ota upgrade [--stage …] [--app …]`.
It redeploys with the existing settings and keychain secrets, applies migrations, then checks
`/health`. It is a production deploy: ask the user first, and hand it over like setup if your
permissions block it.

## Connect an Expo app

Setup run from the app's folder already did steps 2 and 3, except with a dynamic `app.config.*`.

1. `npx expo install expo-updates` and `npm i flare-ota` in the app.
2. Copy `~/.flare-ota/<name>/certificate.pem` (`<name>` is `flare-ota` without `--app`) to
   `certs/certificate.pem`; commit it.
3. `FLARE_OTA_URL=https://<updates-host> npx flare-ota init --channel production`.
   With a dynamic `app.config.*`, merge the printed fields instead. For staging builds, use the
   `OTA_STAGE` pattern in `docs/expo-app.md` so store builds keep `app.json` exactly.
4. Add a URL `scheme` and the preview hook (`handlePreviewUrl` from `flare-ota/expo`) if the user
   wants preview links.
5. These are native settings: a **new store/release build** is required before OTA works. Say so.
   If the app has an `ios/`/`android/` folder (`init` warns about it), run `npx expo prebuild --clean`
   first or the build keeps the old URL/certificate.
6. `npx flare-ota doctor` must pass (it verifies the server's signature against the certificate).
7. Once that build exists (SDK 58+), register it: `npx flare-ota builds add` (see below).

## Everyday operations

```sh
npx flare-ota doctor                                          # before publishing: setup, and which devices this code can reach
npx flare-ota overview                                        # channels, devices, runtimes, latest groups
npx flare-ota publish --branch staging -m "…"                 # staging: no confirmation needed
npx flare-ota publish --branch production -m "…" --rollout 10 # ask first
npx flare-ota metrics --branch production                     # watch running / failed
npx flare-ota rollout <groupId> 50                            # only increases
npx flare-ota pause <groupId>                                 # stop new devices getting it
npx flare-ota rollback --branch production [--to embedded]    # incident
npx flare-ota promote <groupId> --branch production
npx flare-ota preview <groupId> --ttl 60                      # QR for one device
npx flare-ota builds add [<build>]                            # once per store build: first update as a patch
```

`publish` lists the `EXPO_PUBLIC_*` values the export will inline and refuses localhost or private
IPs on production. Do not reach for `--allow-local`: set the production values in the shell or pass
`--profile <eas build profile>` to reuse that profile's `env` block.

`publish` also uploads patches so devices download only the difference (`patches` in `--json`: `size`
instead of `bundleSize`). `none` is normal for a first publish on a runtime; it never blocks a publish.

With Sentry or PostHog error tracking, `publish` sends the update's source maps to it (`sourcemaps` in
`--json`). A warning "will show this update's errors minified" names the missing piece (Metro plugin,
uploader or credentials); the update is published anyway. Setup: `docs/expo-app.md`, "Readable errors".
Credentials go in the shell, a CI secret or `.env.local`: the user puts them there, never ask for them in chat.

After each store build (Expo SDK 58+), run `npx flare-ota builds add [<.ipa|.apk|.aab|EAS link>]` once with
a publish token: the first update after an install is then a patch too. Without a path it takes the
newest local build of each platform. It changes nothing on devices, so no confirmation is needed. With
EAS Build, offer the `eas-build-on-success` hook from `docs/quick-start.md`.

A native change (new native module, permissions, `app.json` fields, even an Android-only one for
iOS) changes the fingerprint: an OTA cannot deliver it. `doctor` (`ios reach` / `android reach`) and
`publish` (`warnings`, also in `--json`) say when no device runs the current runtime: the publish
would succeed and reach nobody. Tell the user a store build is needed, or publish from a checkout
of the commit that build came from plus the JS fix.

`rollback` goes back to the bundle before the latest release, for the platforms of that release.
Run twice, it changes nothing the second time (409 "already rolled back"): to go further back, use
`promote <older groupId>` or `--to embedded`.

Reading `metrics`: an update downloads on one launch and applies on the next. `served` minus
`running` is mostly devices that have not reopened the app; only `failed` means a broken launch.

## CI and MCP

- CI: `docs/ci.md` — publish token as `FLARE_OTA_TOKEN` secret, staging on push, production on
  manual dispatch. Use `gh secret set NAME --repo … < <(…)` piping from the keychain so the value
  never appears in argv or output.
- MCP: `claude mcp add --transport http flare-ota https://<updates-host>/mcp --header "Authorization: Bearer $FLARE_OTA_TOKEN"`
  with a `read` token by default; `npx flare-ota mcp` locally adds `publish_update` and `add_build` (both need a `publish` token).

## When something fails

- `doctor` names the failing check. "signature does NOT match": the server's key and the app's
  certificate differ — redeploy with the right key; never swap the certificate in a shipped app.
- Publish refused with 409: a partial rollout is running on that branch — raise it to 100%, pause
  it or roll back first.
- Device not updating: same channel? same runtime (fingerprint)? rollout bucket? Relaunch twice
  (download on launch, apply on next start). Check the dashboard's device counts.
