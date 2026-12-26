# CI

## Publish updates from GitHub Actions

Create a **publish** token (dashboard → Tokens, or `flare-ota tokens create github-actions --scope publish`)
and store it as the repository secret `FLARE_OTA_TOKEN`. A publish token can upload and publish,
but cannot change rollouts, roll back or create tokens.

```yaml
# .github/workflows/ota.yml in your app
name: OTA
on:
  push:
    branches: [main]
    paths-ignore: ["**.md"]
  workflow_dispatch:
    inputs:
      branch: { type: choice, options: [staging, production], default: staging }
      message: { required: true }
      rollout: { default: "100" }

concurrency: ota-${{ inputs.branch || 'staging' }}

jobs:
  publish:
    runs-on: ubuntu-latest
    env:
      BRANCH: ${{ inputs.branch || 'staging' }}
      # Through env, never inline in `run`: a commit message is untrusted text the shell would execute.
      MESSAGE: ${{ inputs.message || github.event.head_commit.message }}
      ROLLOUT: ${{ inputs.rollout || '100' }}
      OTA_STAGE: ${{ inputs.branch || 'staging' }}          # if you use the app.config.ts pattern
      FLARE_OTA_URL: https://ota.example.com
      FLARE_OTA_TOKEN: ${{ secrets.FLARE_OTA_TOKEN }}
      EXPO_PUBLIC_API_URL: https://api.example.com           # every EXPO_PUBLIC_* the bundle needs
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - run: npm ci
      - run: >
          npx flare-ota publish --branch "$BRANCH"
          --message "$MESSAGE" --rollout "$ROLLOUT" --json
```

Pushes go to staging; production is a manual run. The fingerprint computed on Linux matches the
one built on macOS, so CI targets the same devices as your store builds.

If the app reports errors to Sentry or PostHog, add its secret to `env` so `publish` can send the
[source maps](expo-app.md#readable-errors-in-sentry-or-posthog): `SENTRY_AUTH_TOKEN`, or
`HOG_PERSONAL_API_KEY` and `HOG_PROJECT_ID`.

## Register store builds from CI

After a job that makes a store build (Expo SDK 58+), one more step with the same two variables lets
new installs download their first update as a patch:

```yaml
      - run: npx flare-ota builds add path/to/app.aab   # or .ipa, .apk
```

With EAS Build, use the `eas-build-on-success` hook in the [quick start](quick-start.md#new-installs-too).

## Deploy the server from CI

```sh
pnpm server:deploy-token --stage production   # scoped, cannot mint tokens
```

On macOS the token goes to your login keychain (`--print` shows it instead); elsewhere it is printed
once. Store it as `CLOUDFLARE_API_TOKEN`, plus `CLOUDFLARE_ACCOUNT_ID`,
`FLARE_OTA_SIGNING_KEY` and `FLARE_OTA_PREVIEW_SECRET` as secrets, and the non-secret settings
from `.env.production` as variables:

```yaml
- uses: actions/checkout@v4
  with: { repository: Merlin1337/flare-ota, ref: v0.1.9 }   # the version you run
- uses: pnpm/action-setup@v4
- uses: actions/setup-node@v4
  with: { node-version: 24 }
- run: pnpm install --frozen-lockfile
- run: pnpm server:deploy --stage production
  env:
    FLARE_OTA_NAME: ${{ vars.FLARE_OTA_NAME }}               # only if you used --app
    CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
    FLARE_OTA_SIGNING_KEY: ${{ secrets.FLARE_OTA_SIGNING_KEY }}
    FLARE_OTA_PREVIEW_SECRET: ${{ secrets.FLARE_OTA_PREVIEW_SECRET }}
    FLARE_OTA_UPDATES_HOST: ${{ vars.FLARE_OTA_UPDATES_HOST }}
    FLARE_OTA_DASHBOARD_HOST: ${{ vars.FLARE_OTA_DASHBOARD_HOST }}
    FLARE_OTA_ACCESS_TEAM_DOMAIN: ${{ vars.FLARE_OTA_ACCESS_TEAM_DOMAIN }}
    FLARE_OTA_ACCESS_AUD: ${{ vars.FLARE_OTA_ACCESS_AUD }}
    FLARE_OTA_APP_SCHEME: ${{ vars.FLARE_OTA_APP_SCHEME }}
```
