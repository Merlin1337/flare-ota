// Who an update can reach: the project's runtime version against the runtimes devices report.
// A native change (even one line of app.json) moves the fingerprint, and an update published to
// the new runtime silently reaches nobody until a store build carries it.

import type { Overview, Platform } from "@flare-ota/core";
import { short } from "./ui.ts";

export interface Reach {
  /** Devices seen in the last 30 days on this runtime. */
  devices: number;
  /** Set when the platform has devices and none of them runs this runtime. */
  warning: string | null;
}

export function reach(overview: Pick<Overview, "runtimes">, platform: Platform, runtimeVersion: string): Reach {
  const fleet = overview.runtimes.filter((rt) => rt.platform === platform && rt.devices > 0);
  const devices = fleet.filter((rt) => rt.runtimeVersion === runtimeVersion).reduce((n, rt) => n + rt.devices, 0);
  if (devices > 0 || fleet.length === 0) return { devices, warning: null };
  const total = fleet.reduce((n, rt) => n + rt.devices, 0);
  const main = fleet.reduce((a, b) => (b.devices > a.devices ? b : a));
  return {
    devices,
    warning:
      `No ${platform} device runs runtime ${short(runtimeVersion)}: the ${total} seen in 30 days are on other runtimes (mostly ${short(main.runtimeVersion)}). ` +
      `The native config changed since that build, so they need a new store build to get this code.`,
  };
}
