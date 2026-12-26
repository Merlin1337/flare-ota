# flare-ota

CLI and Expo helper for [flare-ota](https://github.com/Merlin1337/flare-ota), self-hosted OTA
updates for Expo on Cloudflare.

```sh
npm i flare-ota
npx flare-ota setup                   # deploys your server and connects the Expo app you run it in
export FLARE_OTA_URL=https://ota.example.com FLARE_OTA_TOKEN=fota_…
npx flare-ota doctor
npx flare-ota publish --branch production --message "Fix checkout" [--rollout 10] [--json]
npx flare-ota builds add              # after a store build: new installs download only the difference too
npx flare-ota rollback --branch production
npx flare-ota --help
```

Devices download only what changed since the bundle they run, checked against the signed manifest.

If the app uses Sentry or PostHog error tracking, `publish` also sends it the update's source maps, so
errors show the real file and line.

For AI agents, `npx flare-ota mcp` is a local MCP server that can also publish (`publish_update`) and
register app builds (`add_build`); your server has a remote one at `/mcp`.

Preview links in the app:

```ts
import { handlePreviewUrl, exitPreview } from "flare-ota/expo";
```

Docs: https://github.com/Merlin1337/flare-ota#documentation · MIT
