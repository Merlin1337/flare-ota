// Bundle diffing, as expo-updates implements it (SDK 55+): a device asks for its launch bundle
// with `A-IM: bsdiff` and the update it runs; the server may answer 226 with a bsdiff patch from
// that update's bundle. The client verifies the patched file against the hash in the signed
// manifest and downloads the whole bundle if anything is off, so a patch can never change what
// a device runs: it only changes how many bytes travel.

import { UUID } from "@flare-ota/core";
import type { Env } from "./env.ts";
import type { Store } from "./store.ts";

const MAGIC = "BSDIFF40";
const HEADER_BYTES = 32;
export const MAX_PATCH_BYTES = 32 * 1024 * 1024;

export const patchKey = (baseHash: string, targetHash: string) => `patches/${baseHash}/${targetHash}`;

/** The size of the file a bsdiff patch produces, or null if these bytes are not a bsdiff patch. */
export function patchedSize(patch: Uint8Array): number | null {
  if (patch.length < HEADER_BYTES) return null;
  for (let i = 0; i < MAGIC.length; i++) if (patch[i] !== MAGIC.charCodeAt(i)) return null;
  // Sizes are 8 bytes, little-endian, sign in the top bit. A bundle never needs the upper bytes.
  if (patch[30] || patch[31]) return null;
  let size = 0;
  for (let i = 29; i >= 24; i--) size = size * 256 + patch[i]!;
  return size;
}

/** `A-IM` lists the instance manipulations a client accepts (RFC 3229). */
export function acceptsPatch(aim: string | null | undefined): boolean {
  return (aim ?? "").split(",").some((value) => value.trim().toLowerCase() === "bsdiff");
}

/** The 226 response for a device that runs `currentUpdateId` and wants `targetHash`, if a patch exists. */
export async function patchResponse(env: Env, store: Store, targetHash: string, headers: Headers): Promise<{ response: Response; baseHash: string; size: number } | null> {
  const current = headers.get("expo-current-update-id");
  if (!acceptsPatch(headers.get("a-im")) || !current || !UUID.test(current)) return null;
  const patch = await store.patchFor(current.toLowerCase(), targetHash);
  if (!patch) return null;
  const object = await env.BUCKET.get(patchKey(patch.baseHash, targetHash));
  if (!object) return null;
  const response = new Response(object.body, {
    status: 226,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(object.size),
      im: "bsdiff",
      "expo-base-update-id": current.toLowerCase(),
      // The same URL answers with the whole bundle for everyone else.
      "cache-control": "private, no-store",
      vary: "A-IM, Expo-Current-Update-ID",
    },
  });
  return { response, baseHash: patch.baseHash, size: object.size };
}
