import { utf8 } from "@flare-ota/core";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDeviceDebounce } from "../src/devices.ts";
import { acceptsPatch, patchedSize } from "../src/patches.ts";
import { bearer, harness, manifestHeaders, publish, uploadBundle, type Harness } from "./support.ts";

let h: Harness;
let publisher: string;
let admin: string;

beforeEach(async () => {
  resetDeviceDebounce();
  h = await harness();
  publisher = await h.token("publish", "ci");
  admin = await h.token("admin", "ops");
});

/** A file shaped like a bsdiff patch that claims to produce `newSize` bytes. */
function fakePatch(newSize: number, length = 40): Uint8Array<ArrayBuffer> {
  const patch = new Uint8Array(length);
  patch.set(utf8("BSDIFF40"));
  new DataView(patch.buffer).setUint32(24, newSize, true);
  return patch;
}

/** Bundles long enough for a 40-byte patch to be a gain. */
const source = (name: string) => `// ${name}\n${"console.log('x');".repeat(8)}`;

async function release(name: string, branch = "production") {
  const ios = await uploadBundle(h, publisher, source(name));
  const response = await publish(h, publisher, { branch, message: name, updates: { ios } });
  expect(response.status, await response.clone().text()).toBe(201);
  const group = (await response.json()) as { updates: { id: string }[] };
  return { updateId: group.updates[0]!.id, hash: ios.launchAsset.hash, size: source(name).length };
}

const putPatch = (base: string, target: string, patch: Uint8Array<ArrayBuffer>, token = publisher) =>
  h.fetch(`/api/v1/patches/${base}/${target}`, { method: "PUT", headers: { ...bearer(token), "content-length": String(patch.length) }, body: patch });

const download = (hash: string, headers: Record<string, string> = {}) => h.fetch(`/assets/${hash}`, { headers });

describe("bundle patches", () => {
  it("reads a bsdiff header and the A-IM header", () => {
    expect(patchedSize(fakePatch(5_912_093))).toBe(5_912_093);
    expect(patchedSize(utf8("BSDIFF40"))).toBeNull();
    expect(patchedSize(new Uint8Array(40))).toBeNull();
    expect(acceptsPatch("vcdiff, BSDiff")).toBe(true);
    expect(acceptsPatch("gzip")).toBe(false);
    expect(acceptsPatch(null)).toBe(false);
  });

  it("sends the patch only to a device that runs its base bundle", async () => {
    const v1 = await release("v1");
    const other = await release("other");
    const v2 = await release("v2");
    const patch = fakePatch(v2.size);
    expect((await putPatch(v1.hash, v2.hash, patch)).status).toBe(201);

    const patched = await download(v2.hash, { "a-im": "bsdiff", "expo-current-update-id": v1.updateId.toUpperCase() });
    expect(patched.status).toBe(226);
    expect(patched.headers.get("im")).toBe("bsdiff");
    expect(patched.headers.get("expo-base-update-id")).toBe(v1.updateId);
    expect(patched.headers.get("cache-control")).toContain("no-store");
    expect(new Uint8Array(await patched.arrayBuffer())).toEqual(patch);

    const others: Record<string, string>[] = [
      {},
      { "expo-current-update-id": v1.updateId },
      { "a-im": "bsdiff" },
      { "a-im": "bsdiff", "expo-current-update-id": other.updateId },
      { "a-im": "bsdiff", "expo-current-update-id": crypto.randomUUID() },
      { "a-im": "bsdiff", "expo-current-update-id": "not-an-id" },
    ];
    for (const headers of others) {
      const full = await download(v2.hash, headers);
      expect(full.status, JSON.stringify(headers)).toBe(200);
      expect(await full.text()).toBe(source("v2"));
    }
  });

  it("serves the whole bundle when the patch file is gone", async () => {
    const v1 = await release("v1");
    const v2 = await release("v2");
    await putPatch(v1.hash, v2.hash, fakePatch(v2.size));
    h.bucket.objects.delete(`patches/${v1.hash}/${v2.hash}`);
    const response = await download(v2.hash, { "a-im": "bsdiff", "expo-current-update-id": v1.updateId });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(source("v2"));
  });

  it("refuses patches that cannot help", async () => {
    const v1 = await release("v1");
    const v2 = await release("v2");
    const reader = await h.token("read");
    expect((await putPatch(v1.hash, v2.hash, fakePatch(v2.size), reader)).status).toBe(403);
    expect((await putPatch(v1.hash, v1.hash, fakePatch(v1.size))).status).toBe(400);
    expect((await putPatch("A".repeat(43), v2.hash, fakePatch(v2.size))).status).toBe(400);
    expect((await putPatch(v1.hash, v2.hash, fakePatch(v2.size + 1))).status).toBe(400);
    expect((await putPatch(v1.hash, v2.hash, utf8("x".repeat(40)))).status).toBe(400);
    expect((await putPatch(v1.hash, v2.hash, fakePatch(v2.size, v2.size))).status).toBe(400);
    expect(h.bucket.objects.has(`patches/${v1.hash}/${v2.hash}`)).toBe(false);
  });

  it("proposes the bundles the branch's devices run, most devices first", async () => {
    const v1 = await release("v1");
    const staging = await release("staging-only", "staging");
    const v2 = await release("v2");
    const next = await uploadBundle(h, publisher, source("v3"));
    const seen = (updateId: string, channel = "production") =>
      h.db.raw
        .prepare("INSERT INTO devices (client_id, platform, runtime_version, channel, current_update_id, first_seen_at, last_seen_at) VALUES (?, 'ios', 'rt-1', ?, ?, ?, ?)")
        .run(crypto.randomUUID(), channel, updateId, new Date().toISOString(), new Date().toISOString());
    seen(v1.updateId);
    seen(v1.updateId);
    seen(v2.updateId);
    seen(staging.updateId, "staging");
    const bases = async (target = next.launchAsset.hash, token = publisher) => {
      const response = await h.fetch(`/api/v1/patches/bases?branch=production&platform=ios&runtimeVersion=rt-1&target=${target}`, { headers: bearer(token) });
      return response.ok ? ((await response.json()) as { bases: { hash: string; devices: number; size: number }[] }).bases : response.status;
    };
    expect(await bases()).toEqual([
      { hash: v1.hash, size: v1.size, devices: 2 },
      { hash: v2.hash, size: v2.size, devices: 1 },
    ]);
    // Already patched, or the target itself: nothing to do.
    await putPatch(v1.hash, next.launchAsset.hash, fakePatch(source("v3").length));
    expect(await bases()).toEqual([{ hash: v2.hash, size: v2.size, devices: 1 }]);
    expect(await bases(v2.hash)).toEqual([{ hash: v1.hash, size: v1.size, devices: 2 }]);
    expect(await bases(next.launchAsset.hash, await h.token("read"))).toBe(403);
  });

  it("proposes the branch's latest bundle before any device is known", async () => {
    await release("v1");
    const v2 = await release("v2");
    const next = await uploadBundle(h, publisher, source("v3"));
    const response = await h.fetch(`/api/v1/patches/bases?branch=production&platform=ios&runtimeVersion=rt-1&target=${next.launchAsset.hash}`, { headers: bearer(publisher) });
    expect(((await response.json()) as { bases: { hash: string }[] }).bases.map((base) => base.hash)).toEqual([v2.hash]);
  });

  it("removes a patch with the bundles it links", async () => {
    const orphanBase = await uploadBundle(h, publisher, source("orphan"));
    const live = await release("live");
    await putPatch(orphanBase.launchAsset.hash, live.hash, fakePatch(live.size));
    h.db.raw.exec("UPDATE assets SET touched_at = '2000-01-01T00:00:00.000Z', created_at = '2000-01-01T00:00:00.000Z'");
    const response = await h.fetch("/api/v1/gc", { method: "POST", headers: { ...bearer(admin), "content-type": "application/json" }, body: "{}" });
    expect(await response.json()).toMatchObject({ patches: 1 });
    expect(h.bucket.objects.has(`patches/${orphanBase.launchAsset.hash}/${live.hash}`)).toBe(false);
    expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM patches").get()).toEqual({ n: 0 });
    // The live bundle still downloads whole.
    const check = await h.fetch("/manifest", { headers: manifestHeaders() });
    expect(check.status).toBe(200);
    expect((await download(live.hash)).status).toBe(200);
  });
});
