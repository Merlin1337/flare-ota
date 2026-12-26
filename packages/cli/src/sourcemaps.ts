// Source maps for the app's error tracker. Errors from an update point into a minified bundle:
// Sentry and PostHog can only show the real file and line if they got that update's source map.
// Publish exports the maps and hands them to the tracker's own uploader. They never go to the
// flare-ota server, and a failed upload never stops a publish.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { dotenv } from "./public-env.ts";

const run = promisify(execFile);

interface Tracker {
  name: "Sentry" | "PostHog";
  /** The SDK the app depends on. Its `<sdk>/metro` plugin puts the map's id in the bundle. */
  sdk: string;
  bin: string;
  args: (outputDir: string) => string[];
  secret: string;
  /** Where the secret is sent: only ever read from the same place as the secret. */
  host: string;
  variables: string[];
  metro: string;
  install: string;
}

const TRACKERS: Tracker[] = [
  {
    name: "PostHog",
    sdk: "posthog-react-native",
    bin: "hog",
    args: (dir) => ["error-tracking", "upload", dir, "--kind", "hermes"],
    secret: "HOG_PERSONAL_API_KEY",
    host: "HOG_HOST",
    variables: ["HOG_PROJECT_ID"],
    metro: "getPostHogExpoConfig from posthog-react-native/metro",
    install: "`npm i -D hog`, then `npx hog auth login`",
  },
  // Last: its uploader rewrites the .map files.
  {
    name: "Sentry",
    sdk: "@sentry/react-native",
    bin: "sentry-expo-upload-sourcemaps",
    args: (dir) => [dir],
    secret: "SENTRY_AUTH_TOKEN",
    host: "SENTRY_URL",
    variables: ["SENTRY_ORG", "SENTRY_PROJECT"],
    metro: "getSentryExpoConfig from @sentry/react-native/metro",
    install: "`npx expo install @sentry/react-native`",
  },
];

export interface SourcemapTarget {
  tracker: Tracker;
  /** Whether the Metro config names the tracker's plugin. */
  plugin: boolean;
  env: Record<string, string | undefined>;
}

async function text(path: string): Promise<string> {
  return readFile(path, "utf8").catch(() => "");
}

/** The error trackers this app sends errors to: its SDK, plus its Metro plugin or its credentials. */
export async function sourcemapTargets(projectDir: string, env: NodeJS.ProcessEnv = process.env): Promise<SourcemapTarget[]> {
  const pkg = JSON.parse((await text(join(projectDir, "package.json"))) || "{}") as Record<string, Record<string, string> | undefined>;
  const installed = TRACKERS.filter(({ sdk }) => pkg.dependencies?.[sdk] ?? pkg.devDependencies?.[sdk]);
  if (installed.length === 0) return [];
  const metro = (await Promise.all(["js", "cjs", "mjs", "ts"].map((ext) => text(join(projectDir, `metro.config.${ext}`))))).join("\n");
  const files = await dotenv(projectDir, [".env.sentry-build-plugin"]);
  return installed.flatMap((tracker) => {
    const source = env[tracker.secret] ? env : files[tracker.secret] ? files : null;
    // An SDK alone may only be there for analytics: say nothing then.
    const plugin = metro.includes(`${tracker.sdk}/metro`);
    if (!source && !plugin) return [];
    if (!source) return [{ tracker, plugin, env: {} }];
    const values: SourcemapTarget["env"] = { [tracker.secret]: source[tracker.secret], [tracker.host]: source[tracker.host] };
    for (const key of tracker.variables) values[key] = env[key] ?? files[key];
    return [{ tracker, plugin, env: values }];
  });
}

/** The app's own copy of a command (workspace roots included), then the one on PATH. */
function findBin(projectDir: string, bin: string): string | null {
  for (let dir = resolve(projectDir); ; dir = dirname(dir)) {
    const path = join(dir, "node_modules", ".bin", bin);
    if (existsSync(path)) return path;
    if (dirname(dir) === dir) break;
  }
  return (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir: string) => join(dir, bin)).find((path: string) => existsSync(path)) ?? null;
}

const SENTRY_MARK = "sentry-dbid-";

/**
 * Whether every platform's bundle carries the id of its map where this tracker looks for it.
 * Without the tracker's Metro plugin it does not, and the upload "succeeds" but no error ever
 * finds its map. Sentry's plugin writes `sentry-dbid-<id>`, PostHog's the id alone.
 */
export async function mapsLinked(outputDir: string, { tracker, plugin }: Pick<SourcemapTarget, "tracker" | "plugin">): Promise<boolean> {
  const { fileMetadata } = JSON.parse(await readFile(join(outputDir, "metadata.json"), "utf8")) as { fileMetadata: Record<string, { bundle: string }> };
  for (const { bundle } of Object.values(fileMetadata)) {
    const { debugId } = JSON.parse((await text(join(outputDir, `${bundle}.map`))) || "{}") as { debugId?: string };
    if (!debugId) return false;
    const code = (await readFile(join(outputDir, bundle))).toString("latin1");
    const sentry = code.includes(SENTRY_MARK + debugId);
    // With both plugins, Hermes may store PostHog's id only as the end of Sentry's string.
    const posthog = code.replaceAll(SENTRY_MARK + debugId, "").includes(debugId) || (sentry && plugin);
    if (!(tracker.name === "Sentry" ? sentry : posthog)) return false;
  }
  return true;
}

/** The useful part of a failed upload's output, without the secret. */
function reason(error: Error & { stdout?: string; stderr?: string; killed?: boolean }, secret: string | undefined): string {
  if (error.killed) return "no answer after 2 minutes";
  const lines = `${error.stdout ?? ""}\n${error.stderr ?? ""}`.split("\n").map((line) => line.trim()).filter(Boolean);
  let message = lines.findLast((line) => /error|fail|must|could not|invalid/i.test(line)) ?? lines.at(-1) ?? "the upload command failed";
  try {
    const parsed = (JSON.parse(message) as { error: { message: string; hint?: string } }).error;
    message = [parsed.message, parsed.hint].filter(Boolean).join(" ");
  } catch {
    // Plain text.
  }
  return (secret ? message.replaceAll(secret, "***") : message).slice(0, 400);
}

export interface SourcemapReport {
  uploaded: Tracker["name"][];
  skipped: string[];
}

export async function uploadSourcemaps(projectDir: string, outputDir: string, targets: SourcemapTarget[], extraEnv: Record<string, string> = {}): Promise<SourcemapReport> {
  const report: SourcemapReport = { uploaded: [], skipped: [] };
  for (const target of targets) {
    const { tracker, env } = target;
    const skip = (why: string) => report.skipped.push(`${tracker.name} will show this update's errors minified: ${why}`);
    const bin = findBin(projectDir, tracker.bin);
    if (!(await mapsLinked(outputDir, target))) skip(`metro.config.js must use ${tracker.metro}.`);
    else if (!bin) skip(`its uploader is missing, run ${tracker.install}.`);
    else if (tracker.name === "Sentry" && !env[tracker.secret]) skip("set SENTRY_AUTH_TOKEN (shell, CI secret or .env.local) to send it the source maps.");
    else {
      try {
        await run(bin, tracker.args(outputDir), {
          cwd: projectDir,
          env: { ...process.env, ...extraEnv, ...env, NODE_ENV: "production" },
          maxBuffer: 64 * 1024 * 1024,
          timeout: 120_000,
        });
        report.uploaded.push(tracker.name);
      } catch (error) {
        skip(reason(error as Error, env[tracker.secret]));
      }
    }
  }
  return report;
}
