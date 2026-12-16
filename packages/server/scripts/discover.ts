// What setup can work out by itself from the Cloudflare login and the app, so that the only real
// question is which domain to use. Pure functions, tested in test/discover.test.ts.

export interface Zone {
  id: string;
  name: string;
  accountId: string;
  accountName: string;
}

/** The zone a hostname belongs to (the longest match), if this login has it. */
export function zoneOf(host: string, zones: Zone[]): Zone | null {
  return zones.filter((z) => host === z.name || host.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0] ?? null;
}

const HOSTNAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

/** Throws on anything that cannot be a real updates host, placeholders from the docs included. */
export function checkHost(host: string, name: string): string {
  const value = host.trim().toLowerCase();
  if (!HOSTNAME.test(value)) throw new Error(`${name}: "${host}" is not a hostname.`);
  if (/(^|\.)example\.(com|org|net)$/.test(value)) throw new Error(`${name}: ${value} is a placeholder. Use a hostname on one of your domains.`);
  return value;
}

/** Answer to the domain question: a number from the list, a domain, or a full updates hostname. */
export function pickDomain(answer: string, zones: Zone[]): { zone: Zone; updatesHost: string | null } | null {
  const value = answer.trim().toLowerCase();
  if (/^\d+$/.test(value)) {
    const zone = zones[Number(value) - 1];
    return zone ? { zone, updatesHost: null } : null;
  }
  const zone = zoneOf(value, zones);
  return zone ? { zone, updatesHost: zone.name === value ? null : value } : null;
}

/** Updates and dashboard hostnames on a zone, skipping names that already have a DNS record. */
export async function freeHosts(zone: string, options: { stage: string; app?: string }, taken: (host: string) => Promise<boolean>): Promise<{ updates: string; dashboard: string }> {
  const suffix = options.stage === "production" ? "" : `-${options.stage}`;
  const names = [...new Set(["ota", ...(options.app ? [`ota-${options.app}`] : []), "ota-updates", "flare-ota", "flare-ota-2", "flare-ota-3"])];
  for (const name of names) {
    const updates = `${name}${suffix}.${zone}`;
    const dashboard = `${name}${suffix}-admin.${zone}`;
    const used = await Promise.all([taken(updates), taken(dashboard)]);
    if (!used.includes(true)) return { updates, dashboard };
  }
  throw new Error(`The usual hostnames are all taken on ${zone}: set FLARE_OTA_UPDATES_HOST and FLARE_OTA_DASHBOARD_HOST.`);
}
