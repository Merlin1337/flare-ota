# MCP

flare-ota speaks the Model Context Protocol, so an agent can inspect releases and act on them:
"how is yesterday's release doing?", "raise it to 50%", "roll production back".

## Remote (Streamable HTTP)

The server exposes `POST https://<updates-host>/mcp`, authenticated with a flare-ota token. The
token's scope decides which tools the agent sees: give it **read** to explore safely, **admin**
to let it change rollouts.

Claude Code:

```sh
claude mcp add --transport http flare-ota https://ota.example.com/mcp \
  --header "Authorization: Bearer $FLARE_OTA_TOKEN"
```

## Local (stdio)

`flare-ota mcp` forwards every tool to the server and adds the two that need files on your machine
(the remote server never reads any): `publish_update`, which exports and publishes the app from a
local directory, and `add_build`, which registers a store build. Both need a **publish** token:

```json
{
  "mcpServers": {
    "flare-ota": {
      "command": "npx",
      "args": ["flare-ota", "mcp"],
      "env": { "FLARE_OTA_URL": "https://ota.example.com", "FLARE_OTA_TOKEN": "fota_…" }
    }
  }
}
```

## Tools

| Tool | Scope | |
|---|---|---|
| `get_overview` | read | Channels, active devices, runtimes, latest groups |
| `list_channels` | read | Channel → branch |
| `list_groups` | read | Groups on a branch |
| `get_group` | read | One group: message, commit, actor, per-platform rollout |
| `get_metrics` | read | Served / running / failed per update, out of the eligible devices |
| `get_audit_log` | read | Who did what |
| `set_rollout` | admin | Raise a rollout (never lowers) |
| `pause_group` / `resume_group` | admin | Stop / resume offering a group |
| `rollback` | admin | Previous bundle or embedded JS |
| `promote_group` | admin | Copy a group to another branch |
| `set_channel` | admin | Point a channel at a branch |
| `create_preview_link` | admin | Signed deep link for one device |
| `publish_update` | publish | stdio only: export and publish from a local project (`profile` reuses an eas.json profile's env), with [source maps](expo-app.md#readable-errors-in-sentry-or-posthog) for Sentry or PostHog |
| `add_build` | publish | stdio only: register an app build (SDK 58+), so the first update after an install is a patch |

Every action is recorded in the audit log with the token's name.
