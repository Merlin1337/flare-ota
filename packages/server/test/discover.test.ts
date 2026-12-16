import { describe, expect, it } from "vitest";
import { checkHost, freeHosts, pickDomain, zoneOf, type Zone } from "../scripts/discover.ts";
import { cfError } from "../scripts/lib.ts";

const zone = (name: string, accountId = "a1"): Zone => ({ id: `z-${name}`, name, accountId, accountName: accountId });
const zones = [zone("acme.com"), zone("eu.acme.com", "a2"), zone("other.dev")];

describe("setup discovery", () => {
  it("finds the zone, and so the account, of a hostname", () => {
    expect(zoneOf("ota.acme.com", zones)?.accountId).toBe("a1");
    expect(zoneOf("ota.eu.acme.com", zones)?.accountId).toBe("a2");
    expect(zoneOf("notacme.com", zones)).toBeNull();
  });

  it("accepts a number, a domain or a full hostname", () => {
    expect(pickDomain("3", zones)).toEqual({ zone: zones[2], updatesHost: null });
    expect(pickDomain(" acme.com ", zones)).toEqual({ zone: zones[0], updatesHost: null });
    expect(pickDomain("updates.other.dev", zones)).toEqual({ zone: zones[2], updatesHost: "updates.other.dev" });
    for (const answer of ["", "0", "4", "elsewhere.io"]) expect(pickDomain(answer, zones)).toBeNull();
  });

  it("refuses placeholders and malformed hostnames", () => {
    expect(checkHost("OTA.acme.com", "X")).toBe("ota.acme.com");
    for (const host of ["ota.example.com", "example.com", "https://ota.acme.com", "ota", "ota acme.com"]) expect(() => checkHost(host, "X")).toThrow(/^X: /);
  });

  it("never proposes a hostname that is already in use", async () => {
    const used = (...hosts: string[]) => async (host: string) => hosts.includes(host);
    expect(await freeHosts("acme.com", { stage: "production" }, used())).toEqual({ updates: "ota.acme.com", dashboard: "ota-admin.acme.com" });
    expect((await freeHosts("acme.com", { stage: "staging" }, used())).updates).toBe("ota-staging.acme.com");
    expect((await freeHosts("acme.com", { stage: "production", app: "shop" }, used("ota-admin.acme.com"))).updates).toBe("ota-shop.acme.com");
    await expect(freeHosts("acme.com", { stage: "production" }, async () => true)).rejects.toThrow(/FLARE_OTA_UPDATES_HOST/);
  });

  it("reads cf's boxed errors", () => {
    const boxed = "\n┌ APIError\n│ [10003] could not find entrypoint ruleset in the http_ratelimit phase\n│ 404 Not Found\n└\n";
    expect(cfError(boxed)).toBe("[10003] could not find entrypoint ruleset in the http_ratelimit phase 404 Not Found");
  });
});
