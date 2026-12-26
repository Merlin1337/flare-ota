#!/usr/bin/env node
import { parseArgs } from "node:util";
import { isPlatform, PLATFORMS, type BuildSummary, type GroupSummary, type Overview, type Platform, type UpdateMetrics } from "@flare-ota/core";
import { Client, resolveClientOptions } from "./api.ts";
import { addBuild, findBuilds, type AddedBuild } from "./builds.ts";
import { doctor } from "./doctor.ts";
import { init } from "./init.ts";
import { serveMcp } from "./mcp.ts";
import { setup } from "./setup.ts";
import { upgrade } from "./upgrade.ts";
import { publishUpdate, type PublishResult } from "./publish.ts";
import { terminalQr } from "./qr.ts";
import { c, ReportedError, short, terminal } from "./ui.ts";

const HELP = `flare-ota — self-hosted OTA updates for Expo on Cloudflare

Usage: flare-ota <command> [options]

Server
  setup [--stage production] [--app <name>] [--yes] [--no-waf] [--dir <path>] [--ref <git ref>]
                                                                  Deploy your server; run it in your Expo app to connect it too
  upgrade [--stage production] [--app <name>] [--dir <path>]      Bring the deployed server to this CLI's version

App setup
  init [--channel production] [--cert ./certs/certificate.pem]   Configure app.json for this server
  doctor                                                          Check app config, server, token and signing

Releases
  publish --branch <b> --message <m> [--platform ios|android] [--rollout <1-100>] [--profile <eas profile>] [--skip-checks] [--allow-local] [--no-patches] [--no-sourcemaps]
  builds [add [<.ipa|.apk|.aab|link>] [--platform p]]             Register an app build, so new installs get a patch too
  groups [--branch <b>] [--limit n]                               List published update groups
  rollout <groupId> <percent>                                     Raise a rollout (it only goes up)
  pause <groupId> | resume <groupId>                              Stop / resume offering a group
  rollback --branch <b> [--to previous|embedded] [--platform p]   Republish the last good bundle
  promote <groupId> --branch <b> [--rollout <1-100>]              Copy a group to another branch
  preview <groupId> [--ttl <minutes>] [--scheme <scheme>]         Signed preview link + QR code

Operations
  overview                                                        Channels, active devices, runtimes, latest groups
  metrics [--branch <b>] [--platform p]                           Adoption per update
  channels [set <channel> <branch>]                               List or repoint channels
  tokens [create <name> --scope read|publish|admin | revoke <id>] Manage API/MCP tokens
  audit [--limit n]                                               Recent administrative actions
  whoami                                                          Show the token's identity and scope
  mcp                                                             MCP server over stdio for local agents

Environment: FLARE_OTA_URL (updates server), FLARE_OTA_TOKEN (API token).
Options: --json for machine-readable output, --project <dir> (default: cwd), --server, --token.
Prefer FLARE_OTA_TOKEN over --token: command-line arguments are visible to other processes.`;

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    branch: { type: "string" },
    message: { type: "string", short: "m" },
    platform: { type: "string" },
    rollout: { type: "string" },
    to: { type: "string" },
    ttl: { type: "string" },
    scheme: { type: "string" },
    scope: { type: "string" },
    limit: { type: "string" },
    channel: { type: "string" },
    cert: { type: "string" },
    project: { type: "string" },
    server: { type: "string" },
    token: { type: "string" },
    json: { type: "boolean" },
    force: { type: "boolean" },
    "skip-checks": { type: "boolean" },
    "allow-local": { type: "boolean" },
    "no-patches": { type: "boolean" },
    "no-sourcemaps": { type: "boolean" },
    profile: { type: "string" },
    "runtime-version": { type: "string" },
    stage: { type: "string" },
    app: { type: "string" },
    dir: { type: "string" },
    ref: { type: "string" },
    yes: { type: "boolean", short: "y" },
    "no-waf": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

const json = Boolean(flags.json);
const projectDir = flags.project ?? process.cwd();
const out = (data: unknown, text: () => string) => {
  process.stdout.write(json ? `${JSON.stringify(data, null, 2)}\n` : `${text()}\n`);
};

function client() {
  return new Client(resolveClientOptions({ server: flags.server, token: flags.token }));
}

function platforms(): Platform[] {
  if (!flags.platform) return ["ios", "android"];
  if (!isPlatform(flags.platform)) throw new Error("--platform must be ios or android.");
  return [flags.platform];
}

function percent(value: string | undefined, fallback: number): number {
  const n = Number(value ?? fallback);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error("Percentages are integers from 1 to 100.");
  return n;
}

function need(value: string | undefined, what: string): string {
  if (!value) throw new Error(`Missing ${what}. See flare-ota --help.`);
  return value;
}

const describeGroup = (g: GroupSummary) =>
  `${g.id}  ${g.branch}  ${g.createdAt.slice(0, 16).replace("T", " ")}  ${g.kind === "rollback-embedded" ? "[rollback to embedded] " : ""}${g.message}\n` +
  g.updates.map((u) => `    ${u.platform.padEnd(8)} runtime ${u.runtimeVersion}  rollout ${u.paused ? "paused" : `${u.rolloutPercent}%`}  ${u.id}`).join("\n");

/** The closing card of `publish`: what went out, where it lands, and what to do next. */
function published({ group, devices, dashboardUrl }: PublishResult, secs: number) {
  const row = (label: string, value: string) => `    ${c.dim(label.padEnd(11))}${value}`;
  const reach = (n: number | undefined) =>
    n === undefined ? "" : n === 0 ? c.dim(" · no device seen on this runtime yet") : c.dim(` · ${n.toLocaleString("en-US")} device${n > 1 ? "s" : ""} on this runtime`);
  const rollout = group.updates[0]?.rolloutPercent ?? 100;
  const next: [string, string][] = [
    [`flare-ota preview ${group.id}`, "QR code to try it on one phone"],
    ...(rollout < 100 ? ([[`flare-ota rollout ${group.id} ${Math.min(100, rollout * 5)}`, "reach more devices"]] as [string, string][]) : []),
    [`flare-ota rollback --branch ${group.branch}`, "undo it for everyone"],
  ];
  const width = Math.max(...next.map(([cmd]) => cmd.length)) + 3;
  return [
    "",
    `  ${c.green("●")} ${c.bold(`Live on ${group.branch}`)} ${c.dim(`in ${secs.toFixed(1)}s`)}`,
    "",
    row("Message", group.message),
    row("Group", group.id),
    ...[...group.updates]
      .sort((a, b) => PLATFORMS.indexOf(a.platform) - PLATFORMS.indexOf(b.platform))
      .map((u) => row(u.platform, `runtime ${short(u.runtimeVersion)}${reach(devices[u.platform])}`)),
    row("Rollout", rollout === 100 ? "100%" : `${rollout}% ${c.dim("of eligible devices")}`),
    ...(dashboardUrl ? [row("Dashboard", c.flame(dashboardUrl))] : []),
    "",
    `  ${c.dim("Next")}`,
    ...next.map(([cmd, what]) => `    ${cmd.padEnd(width)}${c.dim(what)}`),
    "",
  ].join("\n");
}

async function main() {
  const [command, ...args] = positionals;
  if (!command || flags.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  if (flags.token) process.stderr.write("Warning: --token is visible in the process list; prefer FLARE_OTA_TOKEN.\n");

  switch (command) {
    case "setup": {
      await setup({ projectDir, yes: Boolean(flags.yes), noWaf: Boolean(flags["no-waf"]), stage: flags.stage ?? "production", ...(flags.app ? { app: flags.app } : {}), ...(flags.dir ? { dir: flags.dir } : {}), ...(flags.ref ? { ref: flags.ref } : {}) });
      return;
    }
    case "upgrade": {
      await upgrade({ stage: flags.stage ?? "production", ...(flags.app ? { app: flags.app } : {}), ...(flags.dir ? { dir: flags.dir } : {}), ...(flags.ref ? { ref: flags.ref } : {}) });
      return;
    }
    case "init": {
      const server = resolveClientOptions({ server: flags.server, token: flags.token }).server;
      const notes = await init({ projectDir, server, channel: flags.channel ?? "production", certificate: flags.cert ?? "./certs/certificate.pem" });
      out({ notes }, () => notes.join("\n"));
      return;
    }
    case "doctor": {
      const checks = await doctor(projectDir, client());
      const mark = (check: (typeof checks)[number]) => (check.ok ? c.green("✓") : check.warn ? c.yellow("!") : c.red("✗"));
      const width = Math.max(...checks.map((check) => check.name.length)) + 2;
      out(checks, () => checks.map((check) => `  ${mark(check)} ${check.name.padEnd(width)}${check.ok ? check.detail : check.warn ? c.yellow(check.detail) : c.red(check.detail)}`).join("\n"));
      if (checks.some((check) => !check.ok && !check.warn)) process.exitCode = 1;
      return;
    }
    case "publish": {
      const branch = need(flags.branch, "--branch");
      const rolloutPercent = percent(flags.rollout, 100);
      const ui = terminal();
      const started = performance.now();
      const targets = platforms();
      if (!json) ui.line(`\n  ${c.bold(c.flame("flare-ota"))} ${c.dim("publish")}  ${branch} ${c.dim(`· ${targets.join(" + ")} · ${rolloutPercent}% rollout`)}\n`);
      const result = await publishUpdate(client(), {
        projectDir,
        branch,
        message: need(flags.message, "--message"),
        platforms: targets,
        rolloutPercent,
        force: Boolean(flags.force),
        checks: !flags["skip-checks"],
        ...(flags.profile ? { profile: flags.profile } : {}),
        allowLocal: Boolean(flags["allow-local"]),
        patches: !flags["no-patches"],
        sourcemaps: !flags["no-sourcemaps"],
        ...(json ? {} : { reporter: ui }),
      });
      out(result, () => published(result, (performance.now() - started) / 1000));
      return;
    }
    case "builds": {
      if (args[0] === "add") {
        const found = args[1] ? [args[1]] : (await findBuilds(projectDir)).filter((path) => !flags.platform || (/\.(ipa|xcarchive)$/.test(path) ? "ios" : "android") === platforms()[0]);
        if (found.length === 0) throw new Error("No build found in this project. Pass its path (.ipa, .apk, .aab) or the link EAS gives for it.");
        const added: AddedBuild[] = [];
        for (const source of found) {
          added.push(
            await addBuild(client(), {
              source,
              ...(flags["runtime-version"] ? { runtimeVersion: flags["runtime-version"] } : {}),
              force: Boolean(flags.force),
              ...(json ? {} : { reporter: terminal() }),
            }),
          );
        }
        out(added, () => added.map((b) => `${b.platform} ${b.appVersion ?? b.id}: devices that install it download their first update as a patch.`).join("\n"));
        return;
      }
      if (args[0]) throw new Error("Use `flare-ota builds` or `flare-ota builds add <build>`.");
      const builds = await client().get<BuildSummary[]>("/api/v1/builds");
      out(builds, () => builds.map((b) => `${b.id}  ${b.platform.padEnd(8)} ${(b.appVersion ?? "?").padEnd(10)} runtime ${short(b.runtimeVersion)}  ${b.devices} still on its built-in code  ${b.createdAt.slice(0, 10)}`).join("\n") || "No app build registered yet: `flare-ota builds add <build>`.");
      return;
    }
    case "groups": {
      const query = new URLSearchParams({ limit: flags.limit ?? "20", ...(flags.branch ? { branch: flags.branch } : {}) });
      const groups = await client().get<GroupSummary[]>(`/api/v1/groups?${query}`);
      out(groups, () => groups.map(describeGroup).join("\n") || "No update groups.");
      return;
    }
    case "rollout": {
      const group = await client().post<GroupSummary>(`/api/v1/groups/${need(args[0], "groupId")}/rollout`, { percent: percent(args[1], 0) });
      out(group, () => describeGroup(group));
      return;
    }
    case "pause":
    case "resume": {
      const group = await client().post<GroupSummary>(`/api/v1/groups/${need(args[0], "groupId")}/${command}`);
      out(group, () => describeGroup(group));
      return;
    }
    case "rollback": {
      const to = flags.to ?? "previous";
      if (to !== "previous" && to !== "embedded") throw new Error("--to must be previous or embedded.");
      const group = await client().post<GroupSummary>(`/api/v1/branches/${encodeURIComponent(need(flags.branch, "--branch"))}/rollback`, {
        to,
        platform: flags.platform ? platforms()[0] : null,
      });
      out(group, () => `Rolled back\n${describeGroup(group)}`);
      return;
    }
    case "promote": {
      const group = await client().post<GroupSummary>(`/api/v1/groups/${need(args[0], "groupId")}/promote`, {
        branch: need(flags.branch, "--branch"),
        rolloutPercent: percent(flags.rollout, 100),
      });
      out(group, () => `Promoted\n${describeGroup(group)}`);
      return;
    }
    case "preview": {
      const preview = await client().post<{ deepLink: string; expiresAt: string; token: string }>("/api/v1/previews", {
        groupId: need(args[0], "groupId"),
        ttlMinutes: Number(flags.ttl ?? 60),
        ...(flags.scheme ? { scheme: flags.scheme } : {}),
      });
      out(preview, () => `${terminalQr(preview.deepLink)}\n\n${preview.deepLink}\nExpires ${preview.expiresAt}`);
      return;
    }
    case "metrics": {
      const query = new URLSearchParams({ ...(flags.branch ? { branch: flags.branch } : {}), ...(flags.platform ? { platform: flags.platform } : {}) });
      const metrics = await client().get<UpdateMetrics[]>(`/api/v1/metrics?${query}`);
      out(metrics, () =>
        metrics
          .map((m) => `${m.updateId}  ${m.platform.padEnd(8)} ${m.paused ? "paused" : `${m.rolloutPercent}%`.padStart(4)}  running ${m.running}/${m.population}  served ${m.served}  failed ${m.failed}`)
          .join("\n") || "No updates yet.",
      );
      return;
    }
    case "overview": {
      const overview = await client().get<Overview>("/api/v1/overview");
      out(overview, () =>
        [
          `Devices   ${overview.devices.last24h} in 24 h, ${overview.devices.last30d} in 30 days`,
          `Channels  ${overview.channels.map((ch) => `${ch.name} → ${ch.branch}`).join(", ")}`,
          ...overview.runtimes.map((rt) => `Runtime   ${rt.platform.padEnd(8)} ${rt.runtimeVersion}  ${rt.devices} devices`),
          "",
          overview.latest.map(describeGroup).join("\n") || "No update groups.",
        ].join("\n"),
      );
      return;
    }
    case "channels": {
      if (args[0] === "set") {
        await client().request("PUT", `/api/v1/channels/${encodeURIComponent(need(args[1], "channel"))}`, { branch: need(args[2], "branch") });
      }
      const channels = await client().get<{ name: string; branch: string }[]>("/api/v1/channels");
      out(channels, () => channels.map((c) => `${c.name} → ${c.branch}`).join("\n"));
      return;
    }
    case "tokens": {
      const c = client();
      if (args[0] === "create") {
        const created = await c.post<{ id: string; token: string }>("/api/v1/tokens", { name: need(args[1], "token name"), scope: flags.scope ?? "publish" });
        out(created, () => `Created ${flags.scope ?? "publish"} token ${created.id}. Store it now, it is not shown again:\n${created.token}`);
        return;
      }
      if (args[0] === "revoke") {
        await c.request("DELETE", `/api/v1/tokens/${encodeURIComponent(need(args[1], "token id"))}`);
        out({ ok: true }, () => "Revoked.");
        return;
      }
      const tokens = await c.get<{ id: string; name: string; scope: string; lastUsedAt: string | null; revokedAt: string | null }[]>("/api/v1/tokens");
      out(tokens, () => tokens.map((t) => `${t.id}  ${t.scope.padEnd(7)} ${t.name}${t.revokedAt ? " (revoked)" : ""}  last used ${t.lastUsedAt ?? "never"}`).join("\n"));
      return;
    }
    case "audit": {
      const entries = await client().get<{ at: string; actor: string; action: string; target: string | null }[]>(`/api/v1/audit?limit=${flags.limit ?? "50"}`);
      out(entries, () => entries.map((e) => `${e.at.slice(0, 19).replace("T", " ")}  ${e.actor}  ${e.action}  ${e.target ?? ""}`).join("\n"));
      return;
    }
    case "whoami": {
      const me = await client().get<{ actor: string; scope: string }>("/api/v1/whoami");
      out(me, () => `${me.actor} (${me.scope})`);
      return;
    }
    case "mcp":
      await serveMcp(client());
      return;
    default:
      throw new Error(`Unknown command ${command}. See flare-ota --help.`);
  }
}

main().catch((error: Error) => {
  if (json) process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
  else if (error instanceof ReportedError) process.stderr.write("\n");
  else process.stderr.write(`flare-ota: ${error.message}\n`);
  process.exitCode = 1;
});
