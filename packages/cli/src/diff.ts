// The patches expo-updates applies are classic bsdiff (BSDIFF40, bzip2). bsdiff-wasm is Colin
// Percival's own code compiled to WebAssembly: nothing to install, same output on every machine.

import { loadBsdiff, loadBspatch } from "bsdiff-wasm";

type Load = typeof loadBsdiff;

/** Runs one tool on in-memory files and returns the file it writes last. */
async function run(load: Load, files: Record<string, Uint8Array>, args: string[], output: string): Promise<Uint8Array> {
  const log: string[] = [];
  // The compiled program sets the exit code of the whole process when it fails.
  const exitCode = process.exitCode;
  try {
    const tool = await load({ print: (line) => log.push(line), printErr: (line) => log.push(line) });
    for (const [name, data] of Object.entries(files)) tool.FS.writeFile(name, data);
    const code = tool.callMain(args);
    if (code !== 0) throw new Error(log.join(" ") || `the patch tool exited with ${code}`);
    return tool.FS.readFile(output);
  } catch (error) {
    // Emscripten throws its own objects (out of memory, exit): keep whatever text there is.
    throw error instanceof Error ? error : new Error(log.join(" ") || "the patch tool failed");
  } finally {
    process.exitCode = exitCode;
  }
}

export const applyPatch = (base: Uint8Array, patch: Uint8Array) => run(loadBspatch, { base, patch }, ["base", "next", "patch"], "next");

/** The patch from `base` to `next`, applied once here to prove it gives back `next` exactly. */
export async function bsdiff(base: Uint8Array, next: Uint8Array): Promise<Uint8Array> {
  const patch = await run(loadBsdiff, { base, next }, ["base", "next", "patch"], "patch");
  if (Buffer.compare(await applyPatch(base, patch), next) !== 0) throw new Error("the patch does not give back the bundle");
  return patch;
}
