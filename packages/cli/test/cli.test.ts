// The CLI against the real server app (in-memory bindings), over real HTTP on localhost.

import { chmod, mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { harness, manifestHeaders, parseMultipart, verifySignature, type Harness } from "../../server/test/support.ts";
import { Client } from "../src/api.ts";
import { addBuild, findBuilds, readBuild } from "../src/builds.ts";
import { appScheme, connectApp, isExpoApp } from "../src/connect.ts";
import { applyPatch } from "../src/diff.ts";
import { signedPart } from "../src/doctor.ts";
import { init } from "../src/init.ts";
import { mcpHandler } from "../src/mcp.ts";
import { publishUpdate, readExport } from "../src/publish.ts";
import { terminalQr } from "../src/qr.ts";
import { reach } from "../src/reach.ts";
import { missingPermissions } from "../src/setup.ts";
import { sourcemapTargets, uploadSourcemaps } from "../src/sourcemaps.ts";
import { recorder } from "../src/ui.ts";

let h: Harness;
let server: Server;
let base: string;

beforeAll(async () => {
  h = await harness();
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const response = await h.fetch(req.url!, {
      method: req.method,
      headers: Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === "string")) as Record<string, string>,
      ...(body && req.method !== "GET" ? { body } : {}),
    });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(() => server.close());

async function fakeExport(dir: string, source: string) {
  await mkdir(join(dir, "_expo/static/js/ios"), { recursive: true });
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(join(dir, "_expo/static/js/ios/index.hbc"), source);
  await writeFile(join(dir, "assets/abc"), "png-bytes");
  await writeFile(join(dir, "assets/def"), "png-bytes"); // same bytes: deduplicated
  await writeFile(
    join(dir, "metadata.json"),
    JSON.stringify({ fileMetadata: { ios: { bundle: "_expo/static/js/ios/index.hbc", assets: [{ path: "assets/abc", ext: "png" }, { path: "assets/def", ext: "png" }] } } }),
  );
}

describe("readExport", () => {
  it("content-addresses the bundle and deduplicates assets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flare-export-"));
    await fakeExport(dir, "bundle");
    const { files, perPlatform } = await readExport(dir, ["ios"]);
    expect(files.size).toBe(2);
    expect(perPlatform.ios!.launchAsset).toMatchObject({ contentType: "application/javascript", fileExtension: ".bundle" });
    expect(perPlatform.ios!.assets).toHaveLength(1);
    expect(perPlatform.ios!.assets[0]!.hash).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("publish end to end", () => {
  it("checks, uploads only missing files, publishes, and the server serves a signed manifest", async () => {
    const admin = await h.token("publish", "ci");
    const client = new Client({ server: base, token: admin });
    const tools = {
      expoConfig: async () => ({ name: "demo", version: "1.2.0", sdkVersion: "58.0.0", updates: { url: `${base}/manifest` } }),
      exportBundles: async (_cwd: string, _platforms: unknown, out: string) => fakeExport(out, "console.log('v1')"),
      runtimeVersion: async () => "rt-1",
      gitCommit: async () => "abcdef1",
    };
    const steps = recorder();
    const { group, uploaded, devices, dashboardUrl } = await publishUpdate(client, { projectDir: ".", branch: "production", message: "v1", platforms: ["ios"], rolloutPercent: 100, tools, reporter: steps });
    expect(group.updates[0]).toMatchObject({ platform: "ios", runtimeVersion: "rt-1" });
    expect(uploaded).toEqual({ files: 2, bytes: "console.log('v1')".length + "png-bytes".length, reused: 0 });
    expect(devices).toEqual({ ios: 0 });
    expect(dashboardUrl).toBe(`https://admin.test/groups/${group.id}`);
    expect(steps.lines.map((l) => l.split(":")[0])).toEqual(["✓ App config", "✓ Server", "✓ Environment", "✓ Code signing", "! The app has no codeSigningCertificate", "✓ Export", "✓ Runtime", "✓ Upload", "✓ Patches", "✓ Publish"]);
    expect(steps.lines[0]).toContain("demo 1.2.0");
    // Same content again: nothing to upload, and a branch no channel serves is called out.
    const again = recorder();
    const second = await publishUpdate(client, { projectDir: ".", branch: "nightly", message: "again", platforms: ["ios"], rolloutPercent: 100, tools, reporter: again });
    expect(second.uploaded).toMatchObject({ files: 0, reused: 2 });
    expect(again.lines.some((l) => l.startsWith("! No channel serves nightly"))).toBe(true);

    const response = await fetch(`${base}/manifest`, { headers: manifestHeaders() });
    const parts = await parseMultipart(response);
    expect(await verifySignature(h.publicKey, parts.manifest!.headers["expo-signature"]!, parts.manifest!.body)).toBe(true);
    expect(JSON.parse(parts.manifest!.body).id).toBe(group.updates[0]!.id);
  });

  it("stops before exporting when the token cannot publish", async () => {
    const client = new Client({ server: base, token: await h.token("read", "viewer") });
    let exported = false;
    const tools = {
      expoConfig: async () => ({ updates: { url: `${base}/manifest` } }),
      exportBundles: async () => {
        exported = true;
      },
    };
    const steps = recorder();
    await expect(publishUpdate(client, { projectDir: ".", branch: "production", message: "x", platforms: ["ios"], rolloutPercent: 100, tools, reporter: steps })).rejects.toThrow(/read scope/);
    expect(exported).toBe(false);
    expect(steps.lines.at(-1)).toMatch(/^✗ Server/);
  });

  it("sends the app icon so the dashboard can show the app", async () => {
    const project = await mkdtemp(join(tmpdir(), "flare-icon-"));
    await mkdir(join(project, "assets"), { recursive: true });
    await writeFile(join(project, "assets/icon.png"), "png-icon-bytes");
    const client = new Client({ server: base, token: await h.token("publish", "icon") });
    const tools = {
      expoConfig: async () => ({ name: "Acme", version: "2.4.0", icon: "./assets/icon.png", ios: { bundleIdentifier: "com.acme.app" }, updates: { url: `${base}/manifest` } }),
      exportBundles: async (_cwd: string, _platforms: unknown, out: string) => fakeExport(out, "console.log('icon')"),
      runtimeVersion: async () => "rt-1",
      gitCommit: async () => undefined,
    };
    await publishUpdate(client, { projectDir: project, branch: "production", message: "with icon", platforms: ["ios"], rolloutPercent: 100, tools });
    const { Store } = await import("../../server/src/store.ts");
    const identity = await new Store(h.env.DB).appIdentity();
    expect(identity).toMatchObject({ name: "Acme", version: "2.4.0", iosBundleId: "com.acme.app" });
    expect(h.bucket.objects.get(`assets/${identity.iconHash}`)?.contentType).toBe("image/png");
  });

  it("refuses to publish to a server the app does not point at", async () => {
    const client = new Client({ server: base, token: await h.token("publish") });
    const tools = { expoConfig: async () => ({ updates: { url: "https://elsewhere.example/manifest" } }) };
    await expect(publishUpdate(client, { projectDir: ".", branch: "production", message: "x", platforms: ["ios"], rolloutPercent: 100, tools })).rejects.toThrow(/updates.url/);
  });
});

describe("publish environment", () => {
  const appWith = async (files: Record<string, string>) => {
    const dir = await mkdtemp(join(tmpdir(), "flare-env-"));
    for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
    return dir;
  };
  const toolsFor = (seen: Record<string, string>[]) => ({
    expoConfig: async () => ({ name: "env", updates: { url: `${base}/manifest` } }),
    exportBundles: async (_cwd: string, _platforms: unknown, out: string, extra: Record<string, string> = {}) => {
      seen.push(extra);
      await fakeExport(out, "console.log('env')");
    },
    runtimeVersion: async () => "rt-env",
    gitCommit: async () => undefined,
  });

  it("refuses a localhost EXPO_PUBLIC_* value on production before exporting", async () => {
    const dir = await appWith({ ".env.local": "EXPO_PUBLIC_API_URL=http://localhost:3000\n" });
    const seen: Record<string, string>[] = [];
    const steps = recorder();
    const client = new Client({ server: base, token: await h.token("publish", "env-local") });
    await expect(
      publishUpdate(client, { projectDir: dir, branch: "production", message: "x", platforms: ["ios"], rolloutPercent: 100, checks: false, tools: toolsFor(seen), reporter: steps }),
    ).rejects.toThrow(/EXPO_PUBLIC_API_URL=http:\/\/localhost:3000/);
    expect(seen).toHaveLength(0);
    expect(steps.lines.at(-1)).toMatch(/^✗ Environment/);
  });

  it("uses the eas.json profile named with --profile, which overrides .env files", async () => {
    const dir = await appWith({
      ".env": "EXPO_PUBLIC_API_URL=http://192.168.1.20:3000\n",
      "eas.json": JSON.stringify({ build: { base: { env: { EXPO_PUBLIC_SENTRY: "on" } }, production: { extends: "base", env: { EXPO_PUBLIC_API_URL: "https://api.example.com" } } } }),
    });
    const seen: Record<string, string>[] = [];
    const steps = recorder();
    const client = new Client({ server: base, token: await h.token("publish", "env-eas") });
    await publishUpdate(client, { projectDir: dir, branch: "production", message: "eas", platforms: ["ios"], rolloutPercent: 100, checks: false, profile: "production", tools: toolsFor(seen), reporter: steps });
    expect(seen[0]).toEqual({ EXPO_PUBLIC_SENTRY: "on", EXPO_PUBLIC_API_URL: "https://api.example.com" });
    expect(steps.lines.find((l) => l.startsWith("✓ Environment"))).toContain('eas.json profile "production"');
    expect(steps.lines.some((l) => l.includes("EXPO_PUBLIC_API_URL https://api.example.com"))).toBe(true);
  });

  it("only warns about a private host off production", async () => {
    const dir = await appWith({ ".env": "EXPO_PUBLIC_API_URL=http://10.0.0.5\n" });
    const steps = recorder();
    const client = new Client({ server: base, token: await h.token("publish", "env-staging") });
    await publishUpdate(client, { projectDir: dir, branch: "staging-env", message: "s", platforms: ["ios"], rolloutPercent: 100, checks: false, tools: toolsFor([]), reporter: steps });
    expect(steps.lines.some((l) => l.startsWith("! EXPO_PUBLIC_API_URL=http://10.0.0.5"))).toBe(true);
  });
});

describe("localHost", () => {
  it("spots local and private hosts only", async () => {
    const { localHost } = await import("../src/public-env.ts");
    for (const value of ["http://localhost:8081", "http://127.0.0.1", "10.1.2.3:80", "http://192.168.0.2/api", "http://172.20.0.1", "http://[::1]:3000", "http://mac.local"]) {
      expect(localHost(value), value).not.toBeNull();
    }
    for (const value of ["https://api.example.com", "http://172.32.0.1", "true", "pk_live_abc", ""]) {
      expect(localHost(value), value).toBeNull();
    }
  });
});

describe("init", () => {
  it("warns when native folders would keep the old settings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flare-native-"));
    await writeFile(join(dir, "app.json"), JSON.stringify({ expo: { name: "demo", scheme: "demo" } }));
    await mkdir(join(dir, "ios"));
    const notes = await init({ projectDir: dir, server: "https://ota.example.com", channel: "production", certificate: "./certs/certificate.pem" });
    expect(notes.some((n) => n.startsWith("Warning: ios/ already exists"))).toBe(true);
    expect(notes.some((n) => n.includes("npx expo prebuild --clean"))).toBe(true);
  });

  it("writes the updates config and keeps a backup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flare-app-"));
    await writeFile(join(dir, "app.json"), JSON.stringify({ expo: { name: "demo", updates: { requestHeaders: { "x-keep": "1" } } } }));
    const notes = await init({ projectDir: dir, server: "https://ota.example.com", channel: "production", certificate: "./certs/certificate.pem" });
    const app = JSON.parse(await readFile(join(dir, "app.json"), "utf8"));
    expect(app.expo.updates).toMatchObject({
      url: "https://ota.example.com/manifest",
      codeSigningMetadata: { keyid: "main", alg: "rsa-v1_5-sha256" },
      requestHeaders: { "x-keep": "1", "expo-channel-name": "production", "flare-preview": "" },
    });
    expect(app.expo.runtimeVersion).toEqual({ policy: "fingerprint" });
    expect(notes.join("\n")).toMatch(/codesigning:generate/);
    expect(notes.join("\n")).toMatch(/scheme/);
  });
});

describe("helpers", () => {
  it("extracts the signed part of a protocol response", async () => {
    const response = await h.fetch("/manifest", { headers: manifestHeaders({ "expo-channel-name": "nope" }) });
    const part = signedPart(response.headers.get("content-type")!, await response.text());
    expect(part?.json).toBe('{"type":"noUpdateAvailable"}');
    expect(part?.header).toMatch(/^sig="/);
  });

  it("renders a rectangular terminal QR code", () => {
    const lines = terminalQr("myapp://flare-ota/preview?token=abc").split("\n");
    expect(new Set(lines.map((l) => [...l].length)).size).toBe(1);
    expect(lines.length).toBeGreaterThan(10);
  });
});

describe("versions", () => {
  it("orders releases and treats a missing version as oldest", async () => {
    const { compareVersions, FLARE_OTA_VERSION } = await import("@flare-ota/core");
    expect(compareVersions("0.1.2", "0.1.3")).toBeLessThan(0);
    expect(compareVersions("0.2.0", "0.1.9")).toBeGreaterThan(0);
    expect(compareVersions(undefined, "0.1.3")).toBeLessThan(0);
    expect(compareVersions(FLARE_OTA_VERSION, FLARE_OTA_VERSION)).toBe(0);
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.version).toBe(FLARE_OTA_VERSION);
  });
});

describe("init and preview helpers", () => {
  it("warns when the certificate is gitignored", async () => {
    const { execFileSync } = await import("node:child_process");
    const dir = await mkdtemp(join(tmpdir(), "flare-ignored-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    await writeFile(join(dir, ".gitignore"), "certs/\n");
    await writeFile(join(dir, "app.json"), JSON.stringify({ expo: { name: "demo", scheme: "demo" } }));
    const notes = await init({ projectDir: dir, server: "https://ota.example.com", channel: "production", certificate: "./certs/certificate.pem" });
    expect(notes.some((n) => n.includes("is gitignored"))).toBe(true);
  });

  it("recognises preview links only", async () => {
    const { vi } = await import("vitest");
    vi.doMock("expo-updates", () => ({}));
    const { isPreviewUrl } = await import("../src/expo-client.ts");
    expect(isPreviewUrl("myapp://flare-ota/preview?token=abc")).toBe(true);
    expect(isPreviewUrl("flare-ota/preview?token=abc")).toBe(true);
    expect(isPreviewUrl("/flare-ota/preview?token=abc")).toBe(true);
    expect(isPreviewUrl("/settings?token=abc")).toBe(false);
    expect(isPreviewUrl("myapp://flare-ota/preview")).toBe(false);
    expect(isPreviewUrl("myapp://settings")).toBe(false);
    expect(isPreviewUrl(null)).toBe(false);
  });
});

describe("reach", () => {
  const runtimes = [
    { platform: "ios" as const, runtimeVersion: "old-store-build", devices: 391 },
    { platform: "ios" as const, runtimeVersion: "older", devices: 3 },
    { platform: "android" as const, runtimeVersion: "current", devices: 90 },
  ];
  it("warns only when the platform has devices and none on this runtime", () => {
    expect(reach({ runtimes }, "android", "current")).toEqual({ devices: 90, warning: null });
    expect(reach({ runtimes: [] }, "ios", "current")).toEqual({ devices: 0, warning: null });
    const missed = reach({ runtimes }, "ios", "current");
    expect(missed.devices).toBe(0);
    expect(missed.warning).toMatch(/394 seen in 30 days.*mostly old-stor.*new store build/);
  });
});

describe("stdio MCP", () => {
  const tools = {
    expoConfig: async () => ({ name: "mcp", updates: { url: `${base}/manifest` } }),
    exportBundles: async (_cwd: string, _platforms: unknown, out: string) => fakeExport(out, "console.log('mcp')"),
    runtimeVersion: async () => "rt-after-native-change",
    gitCommit: async () => undefined,
  };
  const names = async (token: string) => {
    const response = await mcpHandler(new Client({ server: base, token }))({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    return (response!.result.tools as { name: string }[]).map((t) => t.name);
  };
  const call = async (args: unknown) =>
    (await mcpHandler(new Client({ server: base, token: await h.token("publish", "mcp") }), tools)({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "publish_update", arguments: args } }))!.result;

  it("offers publish_update only to tokens that can publish", async () => {
    expect(await names(await h.token("read", "mcp-read"))).not.toContain("publish_update");
    expect(await names(await h.token("publish", "mcp-publish"))).toContain("publish_update");
  });

  it("reports a refused token instead of an almost empty tool list", async () => {
    const response = await mcpHandler(new Client({ server: base, token: "fota_wrong" }))({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(response!.result).toBeUndefined();
    expect(response!.error.message).toMatch(/401.*FLARE_OTA_TOKEN/);
  });

  it("rejects missing arguments before doing anything", async () => {
    const result = await call({ branch: "staging", message: "x" });
    expect(result).toMatchObject({ isError: true });
    expect(result.content[0].text).toBe("projectDir is required.");
  });

  it("publishes with an eas.json profile and passes the warnings on", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flare-mcp-"));
    await writeFile(join(dir, ".env"), "EXPO_PUBLIC_API_URL=http://localhost:3000\n");
    await writeFile(join(dir, "eas.json"), JSON.stringify({ build: { production: { env: { EXPO_PUBLIC_API_URL: "https://api.example.com" } } } }));
    // One device in the field, on the runtime of the last store build.
    const at = new Date().toISOString();
    h.db.raw.prepare("INSERT INTO devices (client_id, platform, runtime_version, channel, first_seen_at, last_seen_at) VALUES (?, 'ios', 'rt-store', 'production', ?, ?)").run(crypto.randomUUID(), at, at);
    const args = { projectDir: dir, branch: "production", message: "from an agent", platform: "ios" };
    expect((await call(args)).content[0].text).toMatch(/EXPO_PUBLIC_API_URL=http:\/\/localhost:3000/);
    const result = await call({ ...args, profile: "production" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/No ios device runs runtime/);
    expect(JSON.parse(result.content[0].text.split("\n\n").at(-1)).warnings.some((w: string) => w.includes("new store build"))).toBe(true);
  });
});

describe("patches on publish", () => {
  const bundle = (name: string) => `// ${name}\n${Array.from({ length: 400 }, (_, i) => `f${(i * 7919) % 1009}(${i * i});`).join("")}`;

  it("uploads the patch from the bundle devices run, and devices get it", async () => {
    const client = new Client({ server: base, token: await h.token("publish", "patches") });
    const release = async (name: string, extra: Record<string, unknown> = {}) => {
      const tools = {
        expoConfig: async () => ({ name: "Demo", updates: { url: `${base}/manifest` } }),
        exportBundles: async (_dir: string, _platforms: string[], outputDir: string) => fakeExport(outputDir, bundle(name)),
        runtimeVersion: async () => "rt-patches",
        gitCommit: async () => null,
        ...extra,
      };
      return publishUpdate(client, { projectDir: ".", branch: "production", message: name, platforms: ["ios"], rolloutPercent: 100, checks: false, tools });
    };
    const first = await release("one");
    expect(first.patches).toEqual([]);
    const second = await release("two");
    expect(second.patches).toMatchObject([{ platform: "ios", devices: 0, bundleSize: bundle("two").length }]);
    expect(second.patches[0]!.size).toBeLessThan(bundle("two").length / 5);

    const headers = { ...manifestHeaders({ "expo-runtime-version": "rt-patches" }), "expo-current-update-id": first.group.updates[0]!.id };
    const manifest = JSON.parse((await parseMultipart(await h.fetch("/manifest", { headers }))).manifest!.body) as { launchAsset: { url: string } };
    const path = new URL(manifest.launchAsset.url).pathname;
    const patched = await h.fetch(path, { headers: { "a-im": "bsdiff", "expo-current-update-id": first.group.updates[0]!.id } });
    expect(patched.status).toBe(226);
    const rebuilt = await applyPatch(Buffer.from(bundle("one")), new Uint8Array(await patched.arrayBuffer()));
    expect(Buffer.from(rebuilt).toString()).toBe(bundle("two"));
    expect(await (await h.fetch(path)).text()).toBe(bundle("two"));

    // A patch that saves almost nothing is not uploaded, and a failing diff never blocks a publish.
    const big = await release("three", { diff: async (_b: Uint8Array, next: Uint8Array) => next });
    expect(big.patches).toEqual([]);
    const failing = await release("four", { diff: async () => Promise.reject(new Error("boom")) });
    expect(failing.patches).toEqual([]);
    expect(failing.warnings.join(" ")).toMatch(/patch skipped: boom/);
    expect(failing.group.id).toBeTruthy();
    expect((await release("five")).patches).toHaveLength(1);
  });

  it("reports a broken patch instead of ending the process", async () => {
    const before = process.exitCode;
    await expect(applyPatch(Buffer.from("base"), Buffer.from("not a patch, just text longer than 32 bytes"))).rejects.toThrow();
    expect(process.exitCode).toBe(before);
  });
});

describe("app builds", () => {
  const code = (name: string) => `// ${name}\n${Array.from({ length: 400 }, (_, i) => `f${(i * 7919) % 1009}(${i * i});`).join("")}`;

  /** A zip like the ones Xcode and Gradle write: some entries stored, others deflated. */
  function zip(files: Record<string, string>): Buffer {
    const locals: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    Object.entries(files).forEach(([name, text], i) => {
      const method = i % 2 ? 0 : 8;
      const data = method ? deflateRawSync(text) : Buffer.from(text);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(4, 28); // extra field only in the local header, as zipalign does
      const entry = Buffer.alloc(46);
      entry.writeUInt32LE(0x02014b50, 0);
      entry.writeUInt16LE(method, 10);
      entry.writeUInt32LE(data.length, 20);
      entry.writeUInt32LE(Buffer.byteLength(text), 24);
      entry.writeUInt16LE(name.length, 28);
      entry.writeUInt32LE(offset, 42);
      const record = Buffer.concat([local, Buffer.from(name), Buffer.alloc(4), data]);
      locals.push(record);
      central.push(entry, Buffer.from(name));
      offset += record.length;
    });
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, end]);
  }

  const embeddedId = "4C1B7E1A-54B5-4C1C-9C0B-0F2E6A2B7D11";
  const config = (extra: Record<string, unknown> = {}) => JSON.stringify({ version: "2.1.0", sdkVersion: "58.0.0", runtimeVersion: { policy: "fingerprint" }, updates: { url: `${base}/manifest` }, ...extra });
  const ipa = (extra: Record<string, unknown> = {}, name = "built in") => ({
    "Payload/Demo.app/main.jsbundle": code(name),
    "Payload/Demo.app/EXUpdates.bundle/app.manifest": JSON.stringify({ id: embeddedId, commitTime: 1, assets: [] }),
    "Payload/Demo.app/EXUpdates.bundle/fingerprint": "rt-builds",
    "Payload/Demo.app/EXConstants.bundle/app.config": config(extra),
  });
  const save = async (name: string, content: Buffer | string) => {
    const path = join(await mkdtemp(join(tmpdir(), "flare-build-")), name);
    await writeFile(path, content);
    return path;
  };

  it("reads an .ipa, an .apk and an .aab", async () => {
    expect(await readBuild(await save("app.ipa", zip(ipa())))).toMatchObject({ platform: "ios", id: embeddedId.toLowerCase(), runtimeVersion: "rt-builds", appVersion: "2.1.0", sdk: 58 });
    for (const [file, prefix] of [["app.apk", ""], ["app.aab", "base/"]] as const) {
      const files = {
        [`${prefix}assets/app.config`]: config({ runtimeVersion: { policy: "appVersion" }, android: { version: "2.1.1" } }),
        [`${prefix}assets/index.android.bundle`]: code("android"),
        [`${prefix}assets/app.manifest`]: JSON.stringify({ id: embeddedId }),
      };
      const build = await readBuild(await save(file, zip(files)));
      expect(build).toMatchObject({ platform: "android", runtimeVersion: "2.1.1" });
      expect(build.bundle.toString()).toBe(code("android"));
    }
  });

  it("explains what is wrong with a build", async () => {
    const client = new Client({ server: base, token: "unused" });
    const add = async (files: Record<string, string>) => addBuild(client, { source: await save("app.ipa", zip(files)) });
    await expect(readBuild(await save("app.ipa", "not a zip, only some text"))).rejects.toThrow(/not a zip/);
    await expect(readBuild(await save("app.ipa", zip(ipa()).subarray(0, 300)))).rejects.toThrow(/not a zip/);
    await expect(add({ "Payload/Demo.app/Info.plist": "" })).rejects.toThrow(/No JavaScript bundle/);
    await expect(add({ "Payload/Demo.app/main.jsbundle": "x" })).rejects.toThrow(/without expo-updates/);
    await expect(add(ipa({ sdkVersion: "57.0.0" }))).rejects.toThrow(/from SDK 58/);
    await expect(add(ipa({ updates: { url: "https://u.expo.dev/x" } }))).rejects.toThrow(/gets its updates from https:\/\/u.expo.dev/);
  });

  it("finds the newest build of each platform where the tools leave them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flare-builds-"));
    const place = async (path: string, at: number) => {
      await mkdir(join(dir, path, ".."), { recursive: true });
      await writeFile(join(dir, path), "");
      await utimes(join(dir, path), at, at);
      return join(dir, path);
    };
    expect(await findBuilds(dir)).toEqual([]);
    const local = await place("build-1735000000000.ipa", 200);
    await place("ios/build/Demo.ipa", 100);
    await place("android/app/build/outputs/apk/release/app-release.apk", 100);
    const aab = await place("android/app/build/outputs/bundle/release/app-release.aab", 300);
    await place("notes.apk", 900);
    expect((await findBuilds(dir)).sort()).toEqual([aab, local].sort());
  });

  it("gives the first update after an install a patch, for live and later releases", async () => {
    const client = new Client({ server: base, token: await h.token("publish", "builds") });
    const release = (name: string) =>
      publishUpdate(client, {
        projectDir: ".", branch: "production", message: name, platforms: ["ios"], rolloutPercent: 100, checks: false,
        tools: {
          expoConfig: async () => ({ name: "Demo", sdkVersion: "58.0.0", updates: { url: `${base}/manifest` } }),
          exportBundles: async (_dir: string, _platforms: string[], outputDir: string) => fakeExport(outputDir, code(name)),
          runtimeVersion: async () => "rt-builds",
          gitCommit: async () => null,
        } as never,
      });
    await release("first");
    const source = await save("app.ipa", zip(ipa()));
    const added = await addBuild(client, { source });
    expect(added).toMatchObject({ platform: "ios", appVersion: "2.1.0", warnings: [], patches: [{ bundleSize: code("first").length }] });
    // Safe to run again: the same build, and nothing left to patch.
    expect((await addBuild(client, { source })).patches).toEqual([]);

    const second = await release("second");
    expect(second.patches.map((p) => p.builtIn)).toEqual([false, true]);
    const headers = { ...manifestHeaders({ "expo-runtime-version": "rt-builds" }), "expo-current-update-id": embeddedId.toLowerCase() };
    const manifest = JSON.parse((await parseMultipart(await h.fetch("/manifest", { headers }))).manifest!.body) as { launchAsset: { url: string } };
    const patched = await h.fetch(new URL(manifest.launchAsset.url).pathname, { headers: { "a-im": "bsdiff", "expo-current-update-id": embeddedId.toLowerCase() } });
    expect(patched.status).toBe(226);
    expect(Buffer.from(await applyPatch(Buffer.from(code("built in")), new Uint8Array(await patched.arrayBuffer()))).toString()).toBe(code("second"));
  });
});

describe("setup from an Expo app", () => {
  const server = "https://ota.acme.dev";
  const app = async (expo: Record<string, unknown> = {}) => {
    const dir = await mkdtemp(join(tmpdir(), "flare-connect-"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ dependencies: { expo: "58" } }));
    await writeFile(join(dir, "app.json"), JSON.stringify({ expo: { name: "Shop", ...expo } }));
    const certificate = join(await mkdtemp(join(tmpdir(), "flare-cert-")), "certificate.pem");
    await writeFile(certificate, "CERT");
    const readConfig = async () => JSON.parse(await readFile(join(dir, "app.json"), "utf8")).expo;
    return { dir, certificate, readConfig };
  };

  it("copies the certificate, writes the settings and says what is left", async () => {
    const { dir, certificate, readConfig } = await app({ scheme: ["shop", "other"] });
    expect(isExpoApp(dir)).toBe(true);
    expect(isExpoApp(tmpdir())).toBe(false);
    expect(await appScheme(dir, readConfig)).toBe("shop");
    const { connected, notes } = await connectApp({ projectDir: dir, server, certificate, readConfig });
    expect(connected).toBe(true);
    expect(await readFile(join(dir, "certs/certificate.pem"), "utf8")).toBe("CERT");
    expect((await readConfig()).updates).toMatchObject({ url: `${server}/manifest`, requestHeaders: { "expo-channel-name": "production" } });
    expect(notes.join("\n")).toMatch(/npm i flare-ota[^]*npx expo install expo-updates[^]*new binary/);
    expect((await connectApp({ projectDir: dir, server, certificate, readConfig })).connected).toBe(true);
  });

  it("never repoints an app or replaces its certificate", async () => {
    const other = await app({ updates: { url: "https://u.expo.dev/123" } });
    const before = await readFile(join(other.dir, "app.json"), "utf8");
    expect((await connectApp({ projectDir: other.dir, server, ...other })).connected).toBe(false);
    expect(await readFile(join(other.dir, "app.json"), "utf8")).toBe(before);

    const shipped = await app();
    await mkdir(join(shipped.dir, "certs"));
    await writeFile(join(shipped.dir, "certs/certificate.pem"), "SHIPPED");
    expect((await connectApp({ projectDir: shipped.dir, server, ...shipped })).connected).toBe(false);
    expect(await readFile(join(shipped.dir, "certs/certificate.pem"), "utf8")).toBe("SHIPPED");
  });

  it("asks for a new login only when a permission is really missing", () => {
    expect(missingPermissions(["workers_scripts:write", "workers_routes:write", "d1:write", "workers:write", "access:write", "dns_records:edit", "zone-waf.write"])).toEqual([]);
    expect(missingPermissions(["workers-scripts.write", "workers-routes.write", "d1.write", "workers-r2.write", "dns.read", "zone-waf.write"])).toEqual(["Access"]);
  });
});

describe("source maps", () => {
  const KEY = "phx_secret";

  async function app(options: { deps?: string[]; metro?: string; files?: Record<string, string>; bins?: Record<string, string>; bundle?: string } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "flare-maps-"));
    const out = join(dir, "out");
    await mkdir(join(dir, "node_modules/.bin"), { recursive: true });
    await fakeExport(out, options.bundle ?? "bundle id-1 sentry-dbid-id-1");
    await writeFile(join(out, "_expo/static/js/ios/index.hbc.map"), JSON.stringify({ debugId: "id-1" }));
    await writeFile(join(dir, "package.json"), JSON.stringify({ dependencies: Object.fromEntries((options.deps ?? []).map((dep) => [dep, "1"])) }));
    if (options.metro) await writeFile(join(dir, "metro.config.js"), options.metro);
    for (const [name, content] of Object.entries(options.files ?? {})) await writeFile(join(dir, name), content);
    for (const [name, script] of Object.entries(options.bins ?? {})) {
      await writeFile(join(dir, "node_modules/.bin", name), `#!/bin/sh\n${script}\n`);
      await chmod(join(dir, "node_modules/.bin", name), 0o755);
    }
    return { dir, out };
  }
  const POSTHOG = 'require("posthog-react-native/metro")';
  const SENTRY = 'require("@sentry/react-native/metro")';

  it("stays silent for an app without an error tracker, or with PostHog only for analytics", async () => {
    expect(await sourcemapTargets((await app()).dir, {})).toEqual([]);
    expect(await sourcemapTargets((await app({ deps: ["posthog-react-native"] })).dir, {})).toEqual([]);
  });

  it("runs each tracker's own uploader on the export, with the credentials of the .env files", async () => {
    const { dir, out } = await app({
      deps: ["posthog-react-native", "@sentry/react-native"],
      metro: POSTHOG + SENTRY,
      files: { ".env.local": `HOG_PERSONAL_API_KEY=${KEY}\nHOG_PROJECT_ID=7\n`, ".env.sentry-build-plugin": "SENTRY_AUTH_TOKEN=tok\n" },
      bins: { hog: 'echo "$@ $HOG_PERSONAL_API_KEY $HOG_PROJECT_ID" > hog.log', "sentry-expo-upload-sourcemaps": 'echo "$@ $SENTRY_AUTH_TOKEN" > sentry.log' },
    });
    expect(await uploadSourcemaps(dir, out, await sourcemapTargets(dir, {}))).toEqual({ uploaded: ["PostHog", "Sentry"], skipped: [] });
    expect(await readFile(join(dir, "hog.log"), "utf8")).toBe(`error-tracking upload ${out} --kind hermes ${KEY} 7\n`);
    expect(await readFile(join(dir, "sentry.log"), "utf8")).toBe(`${out} tok\n`);
  });

  it("checks each tracker's own mark in the bundle", async () => {
    const sent = async (bundle: string, metro: string) => {
      const { dir, out } = await app({ deps: ["posthog-react-native", "@sentry/react-native"], metro, bundle, bins: { hog: "exit 0", "sentry-expo-upload-sourcemaps": "exit 0" } });
      return (await uploadSourcemaps(dir, out, await sourcemapTargets(dir, { HOG_PERSONAL_API_KEY: KEY, SENTRY_AUTH_TOKEN: "tok" }))).uploaded;
    };
    expect(await sent("id-1", POSTHOG)).toEqual(["PostHog"]);
    expect(await sent("sentry-dbid-id-1", SENTRY)).toEqual(["Sentry"]);
    expect(await sent("sentry-dbid-id-1", POSTHOG + SENTRY)).toEqual(["PostHog", "Sentry"]);
    expect(await sent("nothing", POSTHOG + SENTRY)).toEqual([]);
  });

  it("never sends a key from a file to a host from the shell", async () => {
    const { dir } = await app({ deps: ["posthog-react-native"], files: { ".env": `HOG_PERSONAL_API_KEY=${KEY}` } });
    const [target] = await sourcemapTargets(dir, { HOG_HOST: "https://elsewhere.test" });
    expect(target!.env).toMatchObject({ HOG_PERSONAL_API_KEY: KEY, HOG_HOST: undefined });
    expect("HOG_HOST" in target!.env).toBe(true);
  });

  it("says why errors would stay minified: no Metro plugin, no token, a refused upload (secret hidden)", async () => {
    const plain = await app({ deps: ["@sentry/react-native"], bundle: "bundle", bins: { "sentry-expo-upload-sourcemaps": "touch ran" } });
    const first = await uploadSourcemaps(plain.dir, plain.out, await sourcemapTargets(plain.dir, { SENTRY_AUTH_TOKEN: "tok" }));
    expect(first.uploaded).toEqual([]);
    expect(first.skipped[0]).toMatch(/Sentry .*getSentryExpoConfig/);
    await expect(readFile(join(plain.dir, "ran"))).rejects.toThrow();

    const noToken = await app({ deps: ["@sentry/react-native"], metro: SENTRY, bins: { "sentry-expo-upload-sourcemaps": "exit 0" } });
    expect((await uploadSourcemaps(noToken.dir, noToken.out, await sourcemapTargets(noToken.dir, {}))).skipped[0]).toContain("SENTRY_AUTH_TOKEN");

    const refused = await app({ deps: ["posthog-react-native"], metro: POSTHOG, bins: { hog: `echo '{"error":{"message":"key ${KEY} refused","hint":"Run hog auth login."}}' >&2; exit 3` } });
    expect((await uploadSourcemaps(refused.dir, refused.out, await sourcemapTargets(refused.dir, { HOG_PERSONAL_API_KEY: KEY }))).skipped).toEqual([
      "PostHog will show this update's errors minified: key *** refused Run hog auth login.",
    ]);
  });

  it("publishes even when the upload fails, and never sends a map to the flare-ota server", async () => {
    const { dir, out } = await app({ deps: ["posthog-react-native"], metro: POSTHOG, bins: { hog: "echo boom failed; exit 1" } });
    const { files } = await readExport(out, ["ios"]);
    expect([...files.values()].some((file) => file.path.endsWith(".map"))).toBe(false);
    let maps: boolean | undefined;
    const result = await publishUpdate(new Client({ server: base, token: await h.token("publish", "maps") }), {
      projectDir: dir, branch: "maps", message: "m", platforms: ["ios"], rolloutPercent: 100,
      tools: {
        expoConfig: async () => ({ name: "demo", version: "1.2.0", sdkVersion: "58.0.0", updates: { url: `${base}/manifest` } }),
        exportBundles: async (_cwd, _platforms, outputDir, _env, sourceMaps) => {
          maps = sourceMaps;
          await fakeExport(outputDir, "bundle id-1");
          await writeFile(join(outputDir, "_expo/static/js/ios/index.hbc.map"), JSON.stringify({ debugId: "id-1" }));
        },
        runtimeVersion: async () => "rt-maps",
        gitCommit: async () => undefined,
      },
    });
    expect(maps).toBe(true);
    expect(result.group.id).toBeTruthy();
    expect(result.sourcemaps).toEqual([]);
    expect(result.warnings.join("\n")).toContain("PostHog will show this update's errors minified: boom failed");
  });
});
