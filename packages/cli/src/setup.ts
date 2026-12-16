// `npx flare-ota setup`: fetches the server source at the version of this CLI, installs it, and
// runs the same guided setup as `pnpm server:setup` from a clone. The source stays on disk
// (default ~/.flare-ota/server): later deploys and scripts run from there.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { appScheme, connectApp, isExpoApp } from "./connect.ts";
import { c, ReportedError, terminal, type Reporter } from "./ui.ts";

const REPO = "https://github.com/Merlin1337/flare-ota.git";
/** Inside .git of the checkouts this CLI clones: only those are moved to a new version. */
const MANAGED_MARKER = "flare-ota-managed";

export interface SetupOptions {
  dir?: string;
  stage: string;
  app?: string;
  /** Git ref to fetch (default: the tag of this CLI's version). */
  ref?: string;
}

function cliVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return pkg.version;
}

function run(command: string, args: string[], cwd?: string): boolean {
  return spawnSync(command, args, { cwd, stdio: "inherit" }).status === 0;
}

/** Runs a command with its output captured; the log is printed only if it fails. */
export function captured(command: string, args: string[], cwd: string | undefined, update: (detail: string) => void, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    const take = (chunk: Buffer) => {
      log += chunk.toString();
      const last = log.trimEnd().split("\n").at(-1)?.replace(/\x1b\[[0-9;]*m/g, "").trim();
      if (last) update(last.slice(0, 60));
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) return resolvePromise();
      process.stderr.write(`\n${c.dim(log.trimEnd())}\n\n`);
      reject(new Error(`${command} ${args[0]} exited with ${code}`));
    });
  });
}

function quiet(command: string, args: string[], cwd?: string): boolean {
  return spawnSync(command, args, { cwd, stdio: "ignore" }).status === 0;
}

/** pnpm, or pnpm through corepack (bundled with Node), at the version the repo pins. */
function pnpm(): string[] {
  if (quiet("pnpm", ["--version"])) return ["pnpm"];
  if (quiet("corepack", ["pnpm", "--version"])) return ["corepack", "pnpm"];
  throw new Error("The server needs pnpm: run `corepack enable` (or `npm i -g pnpm`), then retry.");
}

/** What setup and upgrade do on Cloudflare. cf names each permission in one of two styles. */
const PERMISSIONS: [string, string[]][] = [
  ["Workers", ["workers-scripts.write", "workers_scripts:write"]],
  ["Worker domains", ["workers-routes.write", "workers_routes:write"]],
  ["D1", ["d1.write", "d1:write"]],
  ["R2", ["workers-r2.write", "workers:write"]],
  ["Access", ["access-app.write", "access:write"]],
  ["DNS", ["dns.read", "dns_records:read", "dns_records:edit"]],
  ["WAF", ["zone-waf.write"]],
];

export function missingPermissions(scopes: string[]): string[] {
  return PERMISSIONS.filter(([, names]) => !names.some((name) => scopes.includes(name))).map(([label]) => label);
}

/** An existing session is reused; a new login is only needed without one, or when it lacks a permission. */
function cloudflareLogin(serverDir: string): { ready: boolean; detail: string } {
  if (process.env.CLOUDFLARE_API_TOKEN) return { ready: true, detail: "CLOUDFLARE_API_TOKEN from the environment" };
  const result = spawnSync("npx", ["--no-install", "cf", "auth", "whoami"], { cwd: serverDir, encoding: "utf8" });
  let me: { authenticated?: boolean; tokenValid?: boolean; authSource?: string; scopes?: string[] } = {};
  try {
    me = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
  } catch {}
  if (!me.authenticated || me.tokenValid === false) return { ready: false, detail: "no Cloudflare session on this machine" };
  const missing = /^OAuth/.test(me.authSource ?? "") && me.scopes?.length ? missingPermissions(me.scopes) : [];
  if (missing.length) return { ready: false, detail: `this Cloudflare session lacks: ${missing.join(", ")}` };
  return { ready: true, detail: "Cloudflare session found" };
}

/** Validates the tools, brings the server source to this CLI's version, installs it, logs in. */
export async function prepareServer(options: SetupOptions, title: string, r: Reporter = terminal()) {
  const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
  if (major < 24 || (major === 24 && minor < 22)) throw new Error(`The server scripts need Node 24.22+ (this is ${process.versions.node}).`);
  if (!quiet("git", ["--version"])) throw new Error("git is required to fetch the server source.");
  if (!quiet("openssl", ["version"])) throw new Error("openssl is required to create the code-signing certificate.");
  if (!/^[a-z][a-z0-9-]{0,20}$/.test(options.stage)) throw new Error("--stage must be a short lowercase name");
  if (options.app && !/^[a-z][a-z0-9-]{0,30}$/.test(options.app)) throw new Error("--app must be a short lowercase name");

  const dir = resolve(options.dir ?? join(homedir(), ".flare-ota", "server"));
  const shown = dir.replace(homedir(), "~");
  const ref = options.ref ?? `v${cliVersion()}`;
  r.line(`\n  ${c.bold(c.flame("flare-ota"))} ${c.dim(title)}  ${options.app ?? "flare-ota"} ${c.dim(`· ${options.stage}`)}\n`);

  await r.step(
    "Source",
    async (step) => {
      if (existsSync(join(dir, "packages", "server", "cloudflare.config.ts"))) {
        // A clone of your own (a dev checkout, a fork) is never moved: only folders this CLI made.
        if (!existsSync(join(dir, ".git", MANAGED_MARKER))) return "yours";
        // Keep a managed checkout at this CLI's version: the server setup must match it.
        // Settings (.env.*) are gitignored, so they survive; local code edits stop the update.
        if (!quiet("git", ["diff", "--quiet", "HEAD"], dir)) return "modified";
        await captured("git", ["fetch", "--depth", "1", "origin", ref], dir, step.update).catch(() => {
          throw new Error(`could not fetch ${ref}. Pass --ref main for the latest source.`);
        });
        await captured("git", ["checkout", "--quiet", "--detach", "FETCH_HEAD"], dir, step.update);
        return "updated";
      }
      if (existsSync(dir)) throw new Error(`${shown} exists but is not a flare-ota checkout. Pass --dir <empty folder>.`);
      await captured("git", ["clone", "--depth", "1", "--branch", ref, REPO, dir], undefined, step.update).catch(() => {
        throw new Error(`could not fetch ${ref}. Pass --ref main for the latest source.`);
      });
      writeFileSync(join(dir, ".git", MANAGED_MARKER), `${ref}\n`);
      return "fetched";
    },
    (how) =>
      how === "yours"
        ? `${shown} ${c.dim("· your checkout, used as is")}`
        : how === "modified"
        ? `${shown} ${c.yellow("· local changes, left as is")}`
        : `${ref} ${c.dim(`→ ${shown}${how === "updated" ? " (updated)" : ""}`)}`,
  );

  const pm = pnpm();
  // CI: pnpm would otherwise stop to ask before replacing an older node_modules.
  await r.step("Dependencies", (step) => captured(pm[0]!, [...pm.slice(1), "install", "--frozen-lockfile"], dir, step.update, { ...process.env, CI: "true" }), () => `installed ${c.dim(`with ${pm.join(" ")}`)}`);

  const serverDir = join(dir, "packages", "server");
  const login = cloudflareLogin(serverDir);
  if (login.ready) {
    r.line(`  ${c.green("✓")} ${"Login".padEnd(14)}${login.detail}`);
  } else {
    // Never wait for a browser nobody is looking at.
    if (!process.stdin.isTTY || process.env.CI) throw new Error(`${login.detail}. Run \`npx cf auth login\` in a terminal (it opens your browser) or set CLOUDFLARE_API_TOKEN, then retry.`);
    r.line(`  ${c.flame("›")} ${"Login".padEnd(14)}${login.detail}: opening your browser`);
    if (!run("npx", ["--no-install", "cf", "auth", "login"], serverDir)) throw new Error("Cloudflare login failed.");
  }

  return { dir, shown, serverDir };
}

export async function setup(options: SetupOptions & { yes?: boolean; noWaf?: boolean; projectDir: string }): Promise<void> {
  const r = terminal();
  const { dir, shown, serverDir } = await prepareServer(options, "setup", r);
  const inApp = isExpoApp(options.projectDir) && options.stage === "production";
  const scheme = inApp ? await appScheme(options.projectDir) : null;
  const forward = [...forwardArgs(options), ...(options.yes ? ["--yes"] : []), ...(options.noWaf ? ["--no-waf"] : [])];
  const result = spawnSync("node", [join(serverDir, "scripts", "setup.ts"), ...forward], {
    cwd: serverDir,
    stdio: "inherit",
    env: { ...process.env, FLARE_OTA_SETUP_WRAPPED: "1", ...(inApp ? { FLARE_OTA_CONNECTS_APP: "1" } : {}), ...(scheme ? { FLARE_OTA_DETECTED_SCHEME: scheme } : {}) },
  });
  // The server setup already explained what failed and how to resume.
  if (result.status !== 0) throw new ReportedError("setup stopped");
  if (inApp) {
    const settings = parseEnv(readFileSync(settingsFile(dir, options), "utf8")) as Record<string, string | undefined>;
    const certificate = join(homedir(), ".flare-ota", settings.FLARE_OTA_NAME ?? "flare-ota", "certificate.pem");
    const { connected, notes } = await connectApp({ projectDir: options.projectDir, server: `https://${settings.FLARE_OTA_UPDATES_HOST}`, certificate });
    r.line(`  ${connected ? c.green("✓") : c.yellow("!")} ${"App".padEnd(14)}${connected ? "connected to this server" : "not changed"}`);
    for (const note of notes) r.line(`    ${note}`);
    r.line();
  }
  r.line(`  ${c.dim(`Server source and settings: ${shown}`)}\n`);
}

export const forwardArgs = (options: SetupOptions) => ["--stage", options.stage, ...(options.app ? ["--app", options.app] : [])];

export const settingsFile = (dir: string, options: SetupOptions) => join(dir, options.app ? `.env.${options.app}.${options.stage}` : `.env.${options.stage}`);
