import { createHash, X509Certificate } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { compareVersions, FLARE_OTA_VERSION, scopeAllows, type AssetRef, type GroupSummary, type Overview, type Platform, type PlatformUpdateInput, type Scope } from "@flare-ota/core";
import type { Client } from "./api.ts";
import { CODE_SIGNING_EKU, probeSignature } from "./doctor.ts";
import { bsdiff } from "./diff.ts";
import { expoConfig, exportBundles, gitCommit, runtimeVersion } from "./expo.ts";
import { uploadPatches, type Diff, type PatchReport } from "./patches.ts";
import { localHost, publicEnv } from "./public-env.ts";
import { reach } from "./reach.ts";
import { sourcemapTargets, uploadSourcemaps } from "./sourcemaps.ts";
import { bytes, c, progressBar, short, silent, type Reporter } from "./ui.ts";

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon", heic: "image/heic",
  ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2",
  json: "application/json", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac",
  mp4: "video/mp4", mov: "video/quicktime", lottie: "application/json", txt: "text/plain", html: "text/html",
  db: "application/octet-stream", bin: "application/octet-stream", pdf: "application/pdf",
};

interface ExportMetadata {
  fileMetadata: Partial<Record<Platform, { bundle: string; assets: { path: string; ext: string }[] }>>;
}

export interface LocalFile {
  ref: AssetRef;
  path: string;
  size: number;
}

function refFor(bytes: Buffer, contentType: string, fileExtension: string): AssetRef {
  const digest = createHash("sha256").update(bytes).digest();
  return { hash: digest.toString("base64url"), key: digest.toString("hex"), contentType, fileExtension };
}

/** Reads `expo export` output into content-addressed asset references, per platform. */
export async function readExport(outputDir: string, platforms: Platform[]) {
  const metadata = JSON.parse(await readFile(join(outputDir, "metadata.json"), "utf8")) as ExportMetadata;
  const files = new Map<string, LocalFile>();
  const perPlatform: Partial<Record<Platform, { launchAsset: AssetRef; assets: AssetRef[] }>> = {};
  for (const platform of platforms) {
    const entry = metadata.fileMetadata[platform];
    if (!entry) throw new Error(`expo export produced nothing for ${platform}.`);
    const bundlePath = join(outputDir, entry.bundle);
    const bundle = await readFile(bundlePath);
    const launchAsset = refFor(bundle, "application/javascript", ".bundle");
    files.set(launchAsset.hash, { ref: launchAsset, path: bundlePath, size: bundle.length });
    const assets: AssetRef[] = [];
    for (const asset of entry.assets) {
      const path = join(outputDir, asset.path);
      const ext = asset.ext.replace(/^\./, "").toLowerCase();
      const content = await readFile(path);
      const ref = refFor(content, CONTENT_TYPES[ext] ?? "application/octet-stream", `.${ext}`);
      if (!files.has(ref.hash)) files.set(ref.hash, { ref, path, size: content.length });
      if (!assets.some((a) => a.hash === ref.hash)) assets.push(ref);
    }
    perPlatform[platform] = { launchAsset, assets };
  }
  return { files, perPlatform };
}

async function pool<T>(items: T[], size: number, worker: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) await worker(items[next++]!);
    }),
  );
}

export interface PublishOptions {
  projectDir: string;
  branch: string;
  message: string;
  platforms: Platform[];
  rolloutPercent: number;
  /** Skip the check that the app's updates.url points at this server. */
  force?: boolean;
  /** Run the signing checks before exporting (default true). */
  checks?: boolean;
  /** eas.json build profile whose `env` the export also uses (never guessed). */
  profile?: string;
  /** Publish to production even when an EXPO_PUBLIC_* value points at localhost or a private IP. */
  allowLocal?: boolean;
  reporter?: Reporter;
  /** Upload patches from the bundles devices run (default true). */
  patches?: boolean;
  /** Send source maps to the app's error tracker, Sentry or PostHog (default true). */
  sourcemaps?: boolean;
  /** Expo tooling, replaceable in tests. */
  tools?: Partial<ExpoTools>;
}

export interface ExpoTools {
  expoConfig: typeof expoConfig;
  exportBundles: typeof exportBundles;
  runtimeVersion: typeof runtimeVersion;
  gitCommit: typeof gitCommit;
  /** Makes the patch between two bundles. */
  diff: Diff;
}

export interface PublishResult {
  group: GroupSummary;
  /** Dashboard URL when the server knows its dashboard host. */
  dashboardUrl: string | null;
  /** Devices seen on each platform's runtime in the last 30 days, when the token can read the overview. */
  devices: Partial<Record<Platform, number>>;
  uploaded: { files: number; bytes: number; reused: number };
  /** Patches uploaded with this publish: devices on those bundles download `size` instead of `bundleSize`. */
  patches: PatchReport[];
  /** Error trackers that got this update's source maps. */
  sourcemaps: string[];
  /** What the reporter warned about, so --json callers see it too. */
  warnings: string[];
}

interface Whoami {
  actor: string;
  scope: Scope;
  dashboardUrl?: string | null;
  /** Server release; absent before 0.1.3. */
  version?: string;
}

export async function publishUpdate(client: Client, options: PublishOptions): Promise<PublishResult> {
  const reporter = options.reporter ?? silent;
  const warnings: string[] = [];
  const r: Reporter = {
    step: (title, run, done) => reporter.step(title, run, done),
    line: (text) => reporter.line(text),
    warn(text) {
      warnings.push(text);
      reporter.warn(text);
    },
  };
  const tools: ExpoTools = { expoConfig, exportBundles, runtimeVersion, gitCommit, diff: bsdiff, ...options.tools };
  const checks = options.checks !== false;
  const dir = options.projectDir;

  const { config, full } = await r.step(
    "App config",
    async () => {
      const [config, full] = await Promise.all([tools.expoConfig(dir), checks ? tools.expoConfig(dir, "prebuild") : null]);
      const updatesUrl: string | undefined = config.updates?.url;
      const expected = `${client.options.server}/manifest`;
      if (!options.force && updatesUrl !== expected) {
        throw new Error(`updates.url is ${updatesUrl ?? "(unset)"}, this server is ${expected}. Run \`flare-ota init\` or select the matching app config (--force to override).`);
      }
      return { config, full };
    },
    ({ config }) => [config.name, config.version].filter(Boolean).join(" ") + (config.sdkVersion ? c.dim(` · SDK ${String(config.sdkVersion).split(".")[0]}`) : ""),
  );

  const me = await r.step(
    "Server",
    async () => {
      const [me, channels] = await Promise.all([client.get<Whoami>("/api/v1/whoami"), client.get<{ name: string; branch: string }[]>("/api/v1/channels")]);
      if (!scopeAllows(me.scope, "publish")) throw new Error(`token ${me.actor} has the ${me.scope} scope; publishing needs publish or admin.`);
      return { ...me, serving: channels.filter((ch) => ch.branch === options.branch).map((ch) => ch.name) };
    },
    (me) =>
      `${new URL(client.options.server).host} ${c.dim(`· ${me.actor} (${me.scope})`)}` +
      (me.serving.length ? c.dim(` · ${me.serving.map((name) => `${name} → ${options.branch}`).join(", ")}`) : ""),
  );
  if (compareVersions(me.version, FLARE_OTA_VERSION) < 0) {
    r.warn(`The server runs ${me.version ?? "a release before 0.1.3"}, this CLI is ${FLARE_OTA_VERSION}: \`npx flare-ota upgrade\` brings it up to date.`);
  }
  if (me.serving.length === 0) {
    r.warn(`No channel serves ${options.branch}: no device gets this update until \`flare-ota channels set <channel> ${options.branch}\`.`);
  }

  const production = options.branch === "production" || me.serving.includes("production");
  const env = await r.step(
    "Environment",
    async () => {
      const env = await publicEnv(dir, options.profile ? { profile: options.profile } : {});
      const local = Object.entries(env.values).flatMap(([key, { value }]) => {
        const host = localHost(value);
        return host ? [`${key}=${value}`] : [];
      });
      if (local.length && production && !options.allowLocal) {
        throw new Error(
          `${local.join(", ")} would ship to every production device. Set the production value in the shell (or --profile <eas profile>)` +
            ` (or pass --allow-local if this is intended).`,
        );
      }
      return { ...env, local };
    },
    (env) => {
      const count = Object.keys(env.values).length;
      const from = env.profile ? c.dim(` · eas.json profile "${env.profile}"`) : c.dim(" · shell and .env files");
      return `${count} EXPO_PUBLIC_* ${count === 1 ? "value" : "values"}${from}`;
    },
  );
  for (const [key, { value, source }] of Object.entries(env.values).sort(([a], [b]) => a.localeCompare(b))) {
    r.line(`    ${c.dim(key)} ${value} ${c.dim(`(${source === "eas" ? "eas.json" : source === "dotenv" ? ".env" : "shell"})`)}`);
  }
  for (const value of env.local) r.warn(`${value} points at a local or private host.`);

  if (full) {
    const signed = await r.step(
      "Code signing",
      async () => {
        const updates = full.updates ?? {};
        if (!updates.codeSigningCertificate) return null;
        const certificate = new X509Certificate(await readFile(join(dir, updates.codeSigningCertificate)));
        if (!(certificate.keyUsage ?? []).includes(CODE_SIGNING_EKU)) {
          throw new Error(`${updates.codeSigningCertificate} lacks the codeSigning extended key usage: devices would reject every update.`);
        }
        const probe = await probeSignature(client.options.server, updates.requestHeaders?.["expo-channel-name"] ?? "production", certificate);
        if (!probe.ok) throw new Error(probe.detail);
        return { path: updates.codeSigningCertificate as string, validTo: new Date(certificate.validTo) };
      },
      (signed) => (signed ? `server key matches ${basename(signed.path)} ${c.dim(`· valid to ${signed.validTo.getFullYear()}`)}` : c.dim("app not code-signed")),
    );
    if (!signed) r.warn("The app has no codeSigningCertificate: devices accept updates without checking their signature.");
  }

  const targets = options.sourcemaps === false ? [] : await sourcemapTargets(dir, { ...env.inject, ...process.env });
  const outputDir = await mkdtemp(join(tmpdir(), "flare-ota-export-"));
  try {
    const exported = await r.step(
      "Export",
      async (step) => {
        step.update(`expo export --platform ${options.platforms.join(",")}`);
        await tools.exportBundles(dir, options.platforms, outputDir, env.inject, targets.length > 0);
        const read = await readExport(outputDir, options.platforms);
        // The app icon travels with the publish so the dashboard can show which app this is.
        const appIcon = await iconFile(dir, config);
        if (appIcon && !read.files.has(appIcon.ref.hash)) read.files.set(appIcon.ref.hash, appIcon);
        return { ...read, appIcon };
      },
      ({ files, perPlatform }) => {
        const sizes = options.platforms.map((p) => `${p} ${bytes(files.get(perPlatform[p]!.launchAsset.hash)!.size)}`);
        const assets = new Set(options.platforms.flatMap((p) => perPlatform[p]!.assets.map((a) => a.hash))).size;
        return `${sizes.join(c.dim(" · "))} ${c.dim(`· ${assets} assets`)}`;
      },
    );

    const { updates, devices, unreached } = await r.step(
      "Runtime",
      async () => {
        const [versions, overview] = await Promise.all([
          Promise.all(options.platforms.map((p) => tools.runtimeVersion(dir, p))),
          client.get<Overview>("/api/v1/overview").catch(() => null),
        ]);
        const updates: Partial<Record<Platform, PlatformUpdateInput>> = {};
        const devices: Partial<Record<Platform, number>> = {};
        const unreached: string[] = [];
        options.platforms.forEach((platform, i) => {
          updates[platform] = { runtimeVersion: versions[i]!, ...exported.perPlatform[platform]! };
          if (overview) {
            const { devices: count, warning } = reach(overview, platform, versions[i]!);
            devices[platform] = count;
            if (warning) unreached.push(warning);
          }
        });
        return { updates, devices, unreached };
      },
      ({ updates }) => options.platforms.map((p) => `${p} ${c.dim(short(updates[p]!.runtimeVersion))}`).join(c.dim(" · ")),
    );
    for (const warning of unreached) r.warn(warning);

    const uploaded = await r.step(
      "Upload",
      async (step) => {
        const { missing } = await client.post<{ missing: string[] }>("/api/v1/assets/missing", { hashes: [...exported.files.keys()] });
        const total = missing.reduce((n, hash) => n + exported.files.get(hash)!.size, 0);
        let done = 0;
        let sent = 0;
        const show = () => step.update(`${progressBar(sent, total)} ${done}/${missing.length} · ${bytes(sent)} / ${bytes(total)}`);
        show();
        await pool(missing, 4, async (hash) => {
          const file = exported.files.get(hash)!;
          const body = await readFile(file.path);
          await client.request("PUT", `/api/v1/assets/${hash}`, new Uint8Array(body), { "content-type": file.ref.contentType });
          done += 1;
          sent += file.size;
          show();
        });
        return { files: missing.length, bytes: total, reused: exported.files.size - missing.length };
      },
      (u) => (u.files === 0 ? `nothing new ${c.dim(`· ${u.reused} files already on the server`)}` : `${u.files} files, ${bytes(u.bytes)} ${c.dim(`· ${u.reused} already on the server`)}`),
    );

    // Before the update goes live, so the first devices to see it already find their patch.
    let patches: PatchReport[] = [];
    if (options.patches !== false && compareVersions(me.version, "0.1.7") >= 0) {
      const made = await r.step(
        "Patches",
        async (step) => {
          const all = { patches: [] as PatchReport[], skipped: [] as string[], unknownBuilds: [] as string[] };
          for (const platform of options.platforms) {
            step.update(`${platform}: comparing with the bundles devices run`);
            const update = updates[platform]!;
            const bytes = await readFile(exported.files.get(update.launchAsset.hash)!.path);
            const one = await uploadPatches(client, { branch: options.branch, platform, runtimeVersion: update.runtimeVersion, hash: update.launchAsset.hash, bytes }, tools.diff).catch((error: Error) => ({
              patches: [],
              skipped: [`${platform} patches skipped: ${error.message}`],
              unknownBuildDevices: 0,
            }));
            all.patches.push(...one.patches);
            all.skipped.push(...one.skipped);
            // Older SDKs cannot patch the code built into the app: nothing to suggest there.
            if (one.unknownBuildDevices > 0 && Number.parseInt(config.sdkVersion, 10) >= 58) all.unknownBuilds.push(`${one.unknownBuildDevices} ${platform}`);
          }
          return all;
        },
        ({ patches }) =>
          patches.length === 0
            ? c.dim("none: devices download the whole bundle")
            : patches.map((p) => `${p.platform} ${bytes(p.size)} ${c.dim(`instead of ${bytes(p.bundleSize)} · ${p.builtIn ? "new installs, " : ""}${p.devices} ${p.devices === 1 ? "device" : "devices"}`)}`).join(c.dim(" · ")),
      );
      patches = made.patches;
      for (const reason of made.skipped) r.warn(reason);
      if (made.unknownBuilds.length) {
        r.line(`    ${c.dim(`${made.unknownBuilds.join(" and ")} devices still run the code built into the app and download the whole bundle: \`npx flare-ota builds add <build>\` gives them a patch.`)}`);
      }
    }

    // Also before the update goes live: an error that arrives first would stay minified.
    let sourcemaps: string[] = [];
    if (targets.length) {
      const sent = await r.step(
        "Source maps",
        async (step) => {
          step.update(`sending to ${targets.map((t) => t.tracker.name).join(" and ")}`);
          return uploadSourcemaps(dir, outputDir, targets, env.inject).catch((error: Error) => ({ uploaded: [], skipped: [`Source maps skipped: ${error.message}`] }));
        },
        ({ uploaded }) => (uploaded.length ? `sent to ${uploaded.join(" and ")}` : c.dim("not sent")),
      );
      sourcemaps = sent.uploaded;
      for (const why of sent.skipped) r.warn(why);
    }

    const group = await r.step(
      "Publish",
      async () =>
        client.post<GroupSummary>("/api/v1/groups", {
          branch: options.branch,
          message: options.message,
          gitCommit: await tools.gitCommit(dir),
          rolloutPercent: options.rolloutPercent,
          expoConfig: config,
          ...(exported.appIcon ? { appIcon: exported.appIcon.ref } : {}),
          updates,
        }),
      (group) => `group ${short(group.id)} ${c.dim(`on ${group.branch}`)}`,
    );
    return { group, dashboardUrl: me.dashboardUrl ? `${me.dashboardUrl}/groups/${group.id}` : null, devices, uploaded, patches, sourcemaps, warnings };
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
}

const ICON_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml" };

/** The icon declared in the app config (icon, then iOS, then Android), if it is a readable image. */
export async function iconFile(projectDir: string, config: Record<string, any>): Promise<LocalFile | null> {
  for (const candidate of [config.icon, config.ios?.icon, config.android?.icon]) {
    if (typeof candidate !== "string") continue;
    const path = join(projectDir, candidate);
    const type = ICON_TYPES[extname(path).toLowerCase()];
    if (!type) continue;
    try {
      await access(path);
    } catch {
      continue;
    }
    const content = await readFile(path);
    if (content.length > 2 * 1024 * 1024) continue;
    return { ref: refFor(content, type, extname(path).toLowerCase()), path, size: content.length };
  }
  return null;
}
