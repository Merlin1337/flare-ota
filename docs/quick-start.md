# Quick start

From zero to an update on a device. Budget 20 minutes, plus one native build.

## 0. Prerequisites

- A Cloudflare account with a domain (zone) on it. Workers Free is enough to start; see [costs](costs.md).
- Two one-time switches in the Cloudflare dashboard, for that account (cf cannot flip them):
  - **Zero Trust**: https://one.dash.cloudflare.com → pick a team name, Free plan (up to 50 users).
  - **R2**: dashboard → R2 Object Storage → enable (free tier: 10 GB). Cloudflare may ask for a
    payment method even for free usage.
- Node 24.22+ and pnpm 10 (`corepack enable`), `openssl` (preinstalled on macOS and Linux).
- An Expo app on SDK 52 or newer.

## 1. Deploy the server

From your Expo app's folder:

```sh
npx flare-ota setup
```

It asks for one thing, the domain to use, then shows what it is about to create and waits for Enter:

- **Login**: an existing `cf` session on the machine is reused. Your browser only opens when there is
  none, or when it lacks a permission setup needs (it says which). No API key to create or paste.
- **Account and hostnames**: they follow from the domain. `ota.<domain>` and `ota-admin.<domain>`,
  or the next free names if those already have a DNS record.
- **Dashboard access**: the e-mail of your Cloudflare login. **App scheme**: read from your app config.
- **R2 and Zero Trust** are checked first. If one is off, setup lists it with its link and stops
  before creating anything.

Type `e` at the summary to change any of these. Then setup:

1. generates the code-signing key and the certificate your app embeds (macOS: the key goes to the
   login keychain; Linux: a 0600 file you move to your password manager). A rerun reuses the key,
   and refuses one that does not match the certificate;
2. creates the Cloudflare Access application for the dashboard;
3. creates the D1 database, applies migrations, deploys the Worker with its secrets;
4. creates a first **admin** token: on macOS it goes to the login keychain
   (`flare-ota.<name>.admin-token`, account `flare-ota`) and is never printed; elsewhere, or with
   `bootstrap-token --print`, it is printed once;
5. applies the WAF rules (`--no-waf` to skip them) next to the rules your zone already has, then
   runs the health check;
6. in an Expo app, copies the certificate and writes the update settings (step 2 below). An app
   that already uses another update server or certificate is left as it is.

The server source goes to `~/.flare-ota/server` (`--dir` to choose), at the CLI's version. From a
clone of this repo, `pnpm install && npx cf auth login && pnpm server:setup` runs the same setup,
without step 6. `--stage staging` creates a separate server for staging.

Everything it does is a script you can rerun on its own (`packages/server/scripts/`):
`access`, `migrate`, `deploy`, `bootstrap-token`, `waf`, `deploy-token`, `doctor`.

**One server per app.** For a second app, pass `--app <name>` to `setup` and to every script
(`pnpm server:deploy --stage production --app myapp`): it gets its own Worker, database, bucket,
settings file (`.env.<name>.<stage>`), certificate folder (`~/.flare-ota/<name>/`) and keychain entries.

**Without prompts** (CI, an agent, `--yes`): nothing is asked when there is no terminal. Setup uses
the defaults above and stops with a clear message if it cannot choose, for example when the login
has several domains. Any answer can come from the environment: `FLARE_OTA_UPDATES_HOST`,
`FLARE_OTA_DASHBOARD_HOST`, `FLARE_OTA_ACCESS_EMAILS`, `FLARE_OTA_APP_SCHEME`, `CLOUDFLARE_ACCOUNT_ID`.

```sh
FLARE_OTA_UPDATES_HOST=ota.your-domain.com npx flare-ota setup --yes
```

**Using an AI agent?** Setup creates DNS records, an Access application and WAF rules on your zone.
Agents that guard infrastructure changes may refuse to run it: run that one command yourself, then
let the agent take over.

Back up the signing key now. Installed apps only trust its certificate: losing the key means a
new store build for everyone.

### Upgrading

```sh
npm i flare-ota@latest          # in your app: the CLI
npx flare-ota upgrade              # the server, to the CLI's version (--stage, --app as for setup)
```

`upgrade` moves the server source folder to the new release, applies database migrations and
redeploys, reusing your settings and the keys in your keychain (or `FLARE_OTA_SIGNING_KEY` /
`FLARE_OTA_PREVIEW_SECRET` from the environment). No question asked. `publish` and `doctor` tell you
when the server is older than the CLI. A clone of your own (`--dir` on a dev checkout) is deployed
as it is, never moved.

## 2. Connect your app

```sh
cd your-expo-app
npx expo install expo-updates
npm i flare-ota      # a dependency, not a devDependency: the app imports flare-ota/expo
```

If you ran `setup` from this folder, the rest is done: go to the native build. Otherwise:

```sh
mkdir -p certs && cp ~/.flare-ota/flare-ota/certificate.pem certs/
export FLARE_OTA_URL=https://ota.example.com
npx flare-ota init --channel production
```

`init` writes `updates.url`, the channel, the code-signing settings, the `flare-preview` header and
a `fingerprint` runtime policy into `app.json`. These are native settings: **build and install a
new release binary** (`npx expo run:ios --configuration Release`, EAS Build, your CI…).

Create a token for publishing, in the dashboard (Tokens) or with the admin token:

```sh
FLARE_OTA_TOKEN="$(security find-generic-password -s flare-ota.flare-ota.admin-token -a flare-ota -w)" \
  npx flare-ota tokens create laptop --scope publish
```

## 3. Publish

```sh
export FLARE_OTA_TOKEN=fota_…            # publish token
npx flare-ota doctor                      # config, server, token, and signature vs your certificate
npx flare-ota publish --branch production --message "First OTA"
```

Open the app, close it, open it again: expo-updates downloads on launch and applies on the next
start. The dashboard shows the device moving to the new update.

### Devices download the difference

`publish` also uploads a patch from each bundle your devices run now (up to three per platform, and
the branch's latest), plus up to two from your other branches, so a group you promote from staging
to production has its patches too. A device that runs one of them downloads the patch instead of the whole
bundle, often a small fraction of it. There is nothing to set up: `expo-updates` supports it from
SDK 55, on by default from SDK 56 (on SDK 55, set `updates.enableBsdiffPatchSupport` to `true` and
ship a build).

The device checks the rebuilt bundle against the signed manifest, and downloads the whole bundle
if there is no patch or if it does not match. `--no-patches` turns this off for one publish.

### New installs too

A phone that just installed your app runs the code built into it, which the server has never seen.
Register each store build once (Expo SDK 58 or later) and the first update after an install is a
patch as well:

```sh
npx flare-ota builds add                      # finds the build Xcode, Gradle or `eas build --local` just made
npx flare-ota builds add ./MyApp.ipa          # or an .apk, .aab, .xcarchive
npx flare-ota builds add "https://expo.dev/artifacts/eas/….aab"   # or the link EAS gives for it
npx flare-ota builds                          # the builds the server knows
```

A publish token is enough. The command reads everything from the build, uploads its bundle, and
makes the patches to the updates that are live now; later publishes include it by themselves.
Builds already in the stores work too, if you still have the file.

With EAS Build, let each build register itself: add `FLARE_OTA_URL` and `FLARE_OTA_TOKEN` (a publish
token) to its environment, and this hook to the app's `package.json`:

```json
"scripts": { "eas-build-on-success": "npx flare-ota builds add || true" }
```

Add it before a store build, not after: `package.json` scripts and `.gitignore` are part of the
fingerprint, so changing them later stops updates from reaching the builds already out.

## 4. Roll out, roll back

```sh
npx flare-ota publish --branch production --message "Risky change" --rollout 10
npx flare-ota metrics --branch production
npx flare-ota rollout <groupId> 50
npx flare-ota rollback --branch production            # back to the bundle before the latest release
npx flare-ota rollback --branch production --to embedded
```

Next: [CI](ci.md), [preview links and staging builds](expo-app.md), [MCP](mcp.md).
