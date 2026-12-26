// `flare-ota builds add`: tells the server which bundle an app build carries, so a device that
// just installed the app downloads its first update as a patch. Everything needed is read from
// the build itself: expo-updates and expo-constants write it there at build time.

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { compareVersions, UUID, type Platform } from "@flare-ota/core";
import type { Client } from "./api.ts";
import { bsdiff } from "./diff.ts";
import { fetchBundle, uploadPatch, type Diff } from "./patches.ts";
import { bytes, c, short, silent, type Reporter } from "./ui.ts";
import { openZip } from "./zip.ts";

/** First SDK whose expo-updates patches the bundle built into the app (58.0.1). */
const FIRST_SDK = 58;

export interface AppBuild {
  platform: Platform;
  /** Embedded update id. */
  id: string;
  runtimeVersion: string;
  appVersion: string | null;
  sdk: number | null;
  /** `updates.url` the app was built with. */
  updatesUrl: string | null;
  bundle: Buffer;
}

interface Contents {
  names: string[];
  read(name: string): Promise<Buffer>;
  close(): Promise<void>;
}

const LAYOUT: Record<Platform, Record<"manifest" | "bundle" | "config" | "fingerprint", RegExp>> = {
  ios: {
    manifest: /(^|\/)EXUpdates\.bundle\/app\.manifest$/,
    bundle: /^(Payload\/[^/]+\.app\/)?main\.jsbundle$/,
    config: /(^|\/)EXConstants\.bundle\/app\.config$/,
    fingerprint: /(^|\/)EXUpdates\.bundle\/fingerprint$/,
  },
  android: {
    manifest: /^(base\/)?assets\/app\.manifest$/,
    bundle: /^(base\/)?assets\/index\.android\.bundle$/,
    config: /^(base\/)?assets\/app\.config$/,
    fingerprint: /^(base\/)?assets\/fingerprint$/,
  },
};

async function openFolder(root: string): Promise<Contents> {
  const names = (await readdir(root, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => relative(root, join(e.parentPath, e.name)).replaceAll("\\", "/"));
  return { names, read: (name) => readFile(join(root, name)), close: async () => {} };
}

/** The runtime version the app reports, from its public config (or the fingerprint file next to it). */
function runtimeOf(config: Record<string, any>, platform: Platform, fingerprint: string | null): string | null {
  if (fingerprint) return fingerprint;
  const declared = config[platform]?.runtimeVersion ?? config.runtimeVersion;
  if (typeof declared === "string") return declared;
  return declared?.policy === "appVersion" ? (config[platform]?.version ?? config.version ?? null) : null;
}

/** Reads an .ipa, .apk, .aab, .app or .xcarchive. */
export async function readBuild(path: string, runtimeVersion?: string): Promise<AppBuild> {
  let contents: Contents;
  const info = await stat(path).catch(() => null);
  if (!info) throw new Error(`No build at ${path}.`);
  if (info.isDirectory()) {
    let root = path;
    if (/\.xcarchive\/?$/.test(path)) {
      const apps = join(path, "Products", "Applications");
      const app = (await readdir(apps)).find((name) => name.endsWith(".app"));
      if (!app) throw new Error(`No app in ${path}.`);
      root = join(apps, app);
    }
    contents = await openFolder(root);
  } else {
    contents = await openZip(path);
  }
  try {
    const find = (platform: Platform, what: keyof (typeof LAYOUT)["ios"]) => contents.names.find((name) => LAYOUT[platform][what].test(name));
    const platform = (["ios", "android"] as const).find((p) => find(p, "bundle"));
    if (!platform) throw new Error(`No JavaScript bundle in ${path}: give a release build (.ipa, .apk, .aab, .app or .xcarchive).`);
    const manifest = find(platform, "manifest");
    if (!manifest) throw new Error(`${path} was built without expo-updates.`);
    const id = String((JSON.parse((await contents.read(manifest)).toString("utf8")) as { id?: unknown }).id ?? "").toLowerCase();
    if (!UUID.test(id)) throw new Error(`${path}: its embedded update has no id.`);
    const configFile = find(platform, "config");
    const config = configFile ? (JSON.parse((await contents.read(configFile)).toString("utf8")) as Record<string, any>) : {};
    const fingerprintFile = find(platform, "fingerprint");
    const fingerprint = fingerprintFile ? (await contents.read(fingerprintFile)).toString("utf8").trim() : null;
    const runtime = runtimeVersion ?? runtimeOf(config, platform, fingerprint);
    if (!runtime) throw new Error(`Could not read the runtime version of ${path}: pass --runtime-version.`);
    return {
      platform,
      id,
      runtimeVersion: runtime,
      appVersion: config[platform]?.version ?? config.version ?? null,
      sdk: Number.parseInt(String(config.sdkVersion), 10) || null,
      updatesUrl: config.updates?.url ?? null,
      bundle: await contents.read(find(platform, "bundle")!),
    };
  } finally {
    await contents.close();
  }
}

/** Where Expo, Gradle, Xcode and `eas build --local` leave their builds. */
const USUAL_PLACES: [string, RegExp][] = [
  [".", /^build-\d+\.(ipa|apk|aab)$/],
  ["ios/build", /\.(ipa|xcarchive)$/],
  ["android/app/build/outputs/bundle/release", /\.aab$/],
  ["android/app/build/outputs/apk/release", /\.apk$/],
];

/** The newest build of each platform in the project. An .aab and its .apk carry the same bundle. */
export async function findBuilds(projectDir: string): Promise<string[]> {
  const newest = new Map<Platform, { path: string; at: number }>();
  for (const [folder, pattern] of USUAL_PLACES) {
    for (const name of await readdir(join(projectDir, folder)).catch(() => [] as string[])) {
      if (!pattern.test(name)) continue;
      const path = join(projectDir, folder, name);
      const at = (await stat(path)).mtimeMs;
      const platform: Platform = /\.(ipa|xcarchive)$/.test(name) ? "ios" : "android";
      if (at > (newest.get(platform)?.at ?? 0)) newest.set(platform, { path, at });
    }
  }
  return [...newest.values()].map(({ path }) => path);
}

export interface AddedBuild {
  id: string;
  platform: Platform;
  runtimeVersion: string;
  appVersion: string | null;
  /** Patches from this build to the updates its devices are offered now. */
  patches: { size: number; bundleSize: number }[];
  warnings: string[];
}

export interface AddBuildOptions {
  /** A build file, or the https:// link EAS gives for one. */
  source: string;
  runtimeVersion?: string;
  /** Accept a build made for another server. */
  force?: boolean;
  reporter?: Reporter;
  diff?: Diff;
}

export async function addBuild(client: Client, options: AddBuildOptions): Promise<AddedBuild> {
  const r = options.reporter ?? silent;
  const diff = options.diff ?? bsdiff;
  const remote = /^https:\/\//.test(options.source);
  const temp = remote ? await mkdtemp(join(tmpdir(), "flare-ota-build-")) : null;
  try {
    const build = await r.step(
      "Build",
      async (step) => {
        let path = options.source;
        if (temp) {
          step.update("downloading");
          const response = await fetch(options.source);
          if (!response.ok || !response.body) throw new Error(`Could not download the build: HTTP ${response.status}.`);
          path = join(temp, "build");
          await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), createWriteStream(path));
        }
        const build = await readBuild(path, options.runtimeVersion);
        if (build.sdk !== null && build.sdk < FIRST_SDK) {
          throw new Error(`This build uses Expo SDK ${build.sdk}: expo-updates patches the code built into the app from SDK ${FIRST_SDK}. Its first update stays a whole bundle, the next ones are patches.`);
        }
        const expected = `${client.options.server}/manifest`;
        if (!options.force && build.updatesUrl && build.updatesUrl !== expected) {
          throw new Error(`This build gets its updates from ${build.updatesUrl}, not ${expected} (--force to register it anyway).`);
        }
        return build;
      },
      (b) => `${b.platform} ${b.appVersion ?? ""} ${c.dim(`· runtime ${short(b.runtimeVersion)} · bundle ${bytes(b.bundle.length)}`)}`,
    );
    const { platform, id, runtimeVersion, appVersion } = build;
    const launchHash = createHash("sha256").update(build.bundle).digest("base64url");
    const { targets } = await r.step(
      "Register",
      async () => {
        const { version } = await client.get<{ version?: string }>("/api/v1/whoami");
        if (compareVersions(version, "0.1.8") < 0) throw new Error("The server is too old to know app builds: run `npx flare-ota upgrade` first.");
        const { missing } = await client.post<{ missing: string[] }>("/api/v1/assets/missing", { hashes: [launchHash] });
        if (missing.length) await client.request("PUT", `/api/v1/assets/${launchHash}`, new Uint8Array(build.bundle), { "content-type": "application/javascript" });
        return client.post<{ targets: string[] }>("/api/v1/builds", { id, platform, runtimeVersion, launchHash, appVersion });
      },
      () => `known as ${short(id)}`,
    );
    const warnings: string[] = [];
    const patches = targets.length
      ? await r.step(
          "Patches",
          async () => {
            const made: AddedBuild["patches"] = [];
            for (const hash of targets) {
              try {
                const target = await fetchBundle(client, hash);
                const size = await uploadPatch(client, { hash: launchHash, bytes: build.bundle }, { hash, bytes: target }, diff);
                if (size !== null) made.push({ size, bundleSize: target.length });
              } catch (error) {
                warnings.push(`patch skipped: ${(error as Error).message}`);
              }
            }
            return made;
          },
          (made) => (made.length ? made.map((p) => `${bytes(p.size)} ${c.dim(`instead of ${bytes(p.bundleSize)}`)}`).join(c.dim(" · ")) : c.dim("none worth it")),
        )
      : [];
    for (const warning of warnings) r.warn(warning);
    return { id, platform, runtimeVersion, appVersion, patches, warnings };
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}
