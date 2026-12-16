// Last step of `setup` when it runs inside an Expo app: puts the certificate in the project and
// writes the update settings, so the only thing left is a native build. Anything that looks like
// a choice already made (another update server, another certificate) is left alone and reported.

import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expoConfig } from "./expo.ts";
import { init } from "./init.ts";

const CERTIFICATE = "./certs/certificate.pem";

function dependencies(projectDir: string): Record<string, string> {
  try {
    return (JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {};
  } catch {
    return {};
  }
}

export const isExpoApp = (projectDir: string) => Boolean(dependencies(projectDir).expo);

/** The app's first URL scheme, for preview links. */
export async function appScheme(projectDir: string, readConfig: typeof expoConfig = expoConfig): Promise<string | null> {
  const scheme = await readConfig(projectDir).then((config) => (Array.isArray(config.scheme) ? config.scheme[0] : config.scheme), () => null);
  return typeof scheme === "string" && scheme ? scheme : null;
}

export async function connectApp(
  options: { projectDir: string; server: string; certificate: string; readConfig?: typeof expoConfig },
): Promise<{ connected: boolean; notes: string[] }> {
  const { projectDir, server } = options;
  const url = (await (options.readConfig ?? expoConfig)(projectDir)).updates?.url as string | undefined;
  if (url && url !== `${server}/manifest`) {
    return { connected: false, notes: [`This app already gets updates from ${url}: left as is. To switch it: FLARE_OTA_URL=${server} npx flare-ota init`] };
  }
  const target = join(projectDir, CERTIFICATE);
  if (!existsSync(target)) {
    await mkdir(dirname(target), { recursive: true });
    await copyFile(options.certificate, target);
  } else if (!readFileSync(target).equals(readFileSync(options.certificate))) {
    return { connected: false, notes: [`${CERTIFICATE} is another certificate than this server's (${options.certificate}): left as is. Builds already shipped trust the one in the app.`] };
  }
  const notes = await init({ projectDir, server, channel: "production", certificate: CERTIFICATE });
  const installed = dependencies(projectDir);
  if (!installed["expo-updates"]) notes.unshift("Run: npx expo install expo-updates");
  if (!installed["flare-ota"]) notes.unshift("Run: npm i flare-ota (or your package manager's equivalent)");
  return { connected: true, notes };
}
