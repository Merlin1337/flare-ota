// Before an update is published, uploads patches from the bundles devices already run, so they
// download the difference instead of the whole bundle. Nothing here can break a publish: a base
// that cannot be fetched or diffed is skipped, and devices then get the whole bundle as before.

import { createHash } from "node:crypto";
import type { Platform } from "@flare-ota/core";
import type { Client } from "./api.ts";

/** Produces a BSDIFF40 patch that turns `base` into `next`. */
export type Diff = (base: Uint8Array, next: Uint8Array) => Promise<Uint8Array>;

/** A patch must save at least this share of the bundle to be worth a second download path. */
const WORTH_IT = 0.9;

export interface PatchReport {
  platform: Platform;
  /** Devices running the base bundle, seen in the last 30 days. */
  devices: number;
  size: number;
  bundleSize: number;
}

interface Base {
  hash: string;
  size: number;
  devices: number;
}

export async function uploadPatches(
  client: Client,
  target: { branch: string; platform: Platform; runtimeVersion: string; hash: string; bytes: Uint8Array },
  diff: Diff,
): Promise<{ patches: PatchReport[]; skipped: string[] }> {
  const query = new URLSearchParams({ branch: target.branch, platform: target.platform, runtimeVersion: target.runtimeVersion, target: target.hash });
  const { bases } = await client.get<{ bases: Base[] }>(`/api/v1/patches/bases?${query}`);
  const patches: PatchReport[] = [];
  const skipped: string[] = [];
  for (const base of bases) {
    try {
      // Bundles are public, content-addressed files: no token, and the hash proves what came back.
      const response = await fetch(`${client.options.server}/assets/${base.hash}`);
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (createHash("sha256").update(bytes).digest("base64url") !== base.hash) throw new Error("the server returned other bytes than this bundle");
      const patch = await diff(bytes, target.bytes);
      if (patch.length > target.bytes.length * WORTH_IT) continue;
      await client.request("PUT", `/api/v1/patches/${base.hash}/${target.hash}`, patch, { "content-type": "application/octet-stream" });
      patches.push({ platform: target.platform, devices: base.devices, size: patch.length, bundleSize: target.bytes.length });
    } catch (error) {
      skipped.push(`${target.platform} patch skipped: ${(error as Error).message}`);
    }
  }
  return { patches, skipped };
}
