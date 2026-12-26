// Guided first deployment of one stage of one app. Safe to rerun: every step reuses what exists.
//   pnpm server:setup --stage production [--app myapp]
//
// One server serves one app. For a second app, run setup again with another --app: it gets its
// own Worker, database, bucket, settings file (.env.<app>.<stage>), certificate and keychain entries.
//
// 1. works out the settings from the Cloudflare login and the app (one question: which domain) and
//    saves them to .env.<stage> (gitignored). Values set in the environment always win, and
//    without a terminal (agents, CI, --yes) nothing is asked: it runs, or says what is missing.
// 2. generates the code-signing key in memory and the certificate your app embeds
//    (on macOS the key goes straight into the login keychain; elsewhere into a 0600 file you move
//    to your password manager), plus the preview-link secret
// 3. Cloudflare Access for the dashboard, database + migrations, deploy, first admin token
// 4. optional WAF rules, then a health check

import { execFileSync, spawnSync } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { checkHost, freeHosts, pickDomain, zoneOf, type Zone } from "./discover.ts";
import { cf, cfJson, env, keychainRead, keychainService, keychainWrite, stageArgs, upsertEnvFile, workerName, zoneFor, SERVER_DIR } from "./lib.ts";
import { c, exitCleanly, fail, header, note, ok, question, quietly, row, section, task, warn } from "./ui.ts";

exitCleanly();

const { stage, app, envFile, forward, values } = stageArgs({ yes: { type: "boolean", short: "y" }, "no-waf": { type: "boolean" } });
const interactive = Boolean(process.stdin.isTTY) && !process.env.CI && values.yes !== true;
const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null;

async function ask(label: string, hint: string, fallback?: string): Promise<string> {
  if (!rl) throw new Error(`${label} is needed.`);
  return (await rl.question(question(label, hint, fallback))).trim() || fallback || "";
}

/** Runs another setup script with its output captured (shown only if it fails). */
const script = (name: string, update: (line: string) => void, extra: string[] = []) =>
  quietly("node", [join(SERVER_DIR, "scripts", name), ...forward, ...extra], { update });

/** Runs another setup script in the foreground (it prints something the user must see). */
function foreground(name: string, extra: string[] = []) {
  const result = spawnSync("node", [join(SERVER_DIR, "scripts", name), ...forward, ...extra], { stdio: "inherit", env: process.env });
  if (result.status !== 0) throw new Error(`${name} failed`);
}

const started = performance.now();

// `npx flare-ota setup` already printed the header.
if (!env("FLARE_OTA_SETUP_WRAPPED")) header("setup", `${workerName(stage)} ${c.dim(`· ${stage}`)}`);
note(`settings in ${envFile}`);

section("Cloudflare");
let zones: Zone[];
try {
  const listed = await cfJson<{ id: string; name: string; status: string; account: { id: string; name: string } }[]>(["zones", "list", "--per-page", "50"]);
  zones = listed
    .filter((z) => z.status === "active" && (!env("CLOUDFLARE_ACCOUNT_ID") || z.account.id === env("CLOUDFLARE_ACCOUNT_ID")))
    .map((z) => ({ id: z.id, name: z.name, accountId: z.account.id, accountName: z.account.name }));
} catch (error) {
  throw new Error(`Could not read your Cloudflare domains: run \`npx cf auth login\` (it opens your browser), then rerun setup. (${(error as Error).message})`);
}

// The domain answers two questions at once: the hostnames and the account. Nobody copies an ID.
let updatesHost = env("FLARE_OTA_UPDATES_HOST") ? checkHost(env("FLARE_OTA_UPDATES_HOST")!, "FLARE_OTA_UPDATES_HOST") : null;
let zone = updatesHost ? zoneOf(updatesHost, zones) : null;
if (updatesHost && !zone) {
  // More than 50 domains: look this one up by name.
  const found = await zoneFor(updatesHost);
  if (env("CLOUDFLARE_ACCOUNT_ID") && found.accountId !== env("CLOUDFLARE_ACCOUNT_ID")) throw new Error(`${updatesHost} is not on a domain of account ${env("CLOUDFLARE_ACCOUNT_ID")}.`);
  zone = { ...found, accountName: found.accountId };
}
if (!zone) {
  if (zones.length === 0) throw new Error("This Cloudflare login has no active domain. Add one in the dashboard (https://dash.cloudflare.com → Add a domain), then rerun.");
  if (zones.length === 1) zone = zones[0]!;
  else if (!interactive) throw new Error(`Several domains to choose from: set FLARE_OTA_UPDATES_HOST (for example ota.${zones[0]!.name}) and rerun. Domains: ${zones.map((z) => z.name).join(", ")}.`);
  else {
    const width = Math.max(...zones.map((z) => z.name.length)) + 3;
    zones.forEach((z, i) => process.stdout.write(`    ${c.flame(String(i + 1).padStart(2))}  ${z.name.padEnd(width)}${c.dim(z.accountName)}\n`));
    while (!zone) {
      const picked = pickDomain(await ask("Domain", "a number, or the full hostname devices will call"), zones);
      if (picked) ({ zone, updatesHost } = picked);
      else warn("Not one of these domains.");
    }
  }
}
process.env.CLOUDFLARE_ACCOUNT_ID = zone.accountId;
ok("Domain", `${zone.name} ${c.dim(`· ${zone.accountName}`)}`);

// Everything that only a human can switch on, checked together before anything is created.
await task("Ready", async () => {
  const [access, r2] = await Promise.allSettled([cfJson(["zero-trust", "organization", "get"]), cf(["r2", "buckets", "list"])]);
  const blocked: string[] = [];
  if (access.status === "rejected") blocked.push(`Zero Trust: open https://one.dash.cloudflare.com and pick a team name (free plan). ${c.dim((access.reason as Error).message)}`);
  if (r2.status === "rejected") blocked.push(`R2: open https://dash.cloudflare.com/${zone.accountId}/r2 and enable it (free tier). ${c.dim((r2.reason as Error).message)}`);
  if (blocked.length) throw new Error(`${blocked.length === 1 ? "One thing" : "Two things"} to switch on in Cloudflare first:\n${blocked.map((line) => `    - ${line}`).join("\n")}`);
}, () => c.dim("Zero Trust and R2 are on"));

section("Settings");
const hasRecord = async (host: string) => (await cfJson<unknown[]>(["dns", "records", "list", "-z", zone.id, "--name", host])).length > 0;
if (!updatesHost) {
  const free = await freeHosts(zone.name, { stage, ...(app ? { app } : {}) }, hasRecord);
  updatesHost = free.updates;
  process.env.FLARE_OTA_DASHBOARD_HOST ??= free.dashboard;
}
let dashboardHost = checkHost(env("FLARE_OTA_DASHBOARD_HOST") ?? updatesHost.replace(/^([^.]+)/, "$1-admin"), "FLARE_OTA_DASHBOARD_HOST");
let emails = env("FLARE_OTA_ACCESS_EMAILS") ?? "";
if (!emails && !env("FLARE_OTA_ACCESS_EMAIL_DOMAINS")) {
  const me = await cfJson<{ email?: string }>(["auth", "whoami"]).catch(() => null);
  emails = me?.email ?? "";
}
// The CLI reads the scheme from the app it runs in; without one, preview links take --scheme.
let scheme = env("FLARE_OTA_APP_SCHEME") ?? env("FLARE_OTA_DETECTED_SCHEME") ?? "";
let waf = values["no-waf"] !== true && env("FLARE_OTA_WAF") !== "off";
const show = () => {
  row("Updates", `https://${updatesHost}`);
  row("Dashboard", `https://${dashboardHost}`);
  row("Admins", emails || env("FLARE_OTA_ACCESS_EMAIL_DOMAINS") || c.yellow("nobody yet"));
  row("App scheme", scheme || c.dim("none (preview links will need --scheme)"));
  row("WAF rules", waf ? `on ${c.dim(`· added to ${zone.name}, your own rules are kept`)}` : "off");
};
show();
if (interactive) {
  while ((!emails && !env("FLARE_OTA_ACCESS_EMAIL_DOMAINS")) || /^(e|edit|n|no)$/i.test(await ask("Deploy with these?", "Enter to go, e to edit"))) {
    updatesHost = checkHost(await ask("Updates host", "devices fetch updates here", updatesHost), "Updates host");
    dashboardHost = checkHost(await ask("Dashboard host", "behind Cloudflare Access", dashboardHost), "Dashboard host");
    emails = await ask("Dashboard emails", "comma-separated", emails);
    scheme = await ask("App scheme", "app.json \"scheme\", for preview links", scheme);
    waf = !/^n/i.test(await ask("WAF rules", "recommended edge rules on the zone", waf ? "Y/n" : "n"));
    show();
  }
}
if (!emails && !env("FLARE_OTA_ACCESS_EMAIL_DOMAINS")) throw new Error("Who may open the dashboard? Set FLARE_OTA_ACCESS_EMAILS and rerun.");
if (zoneOf(updatesHost, [zone]) === null || zoneOf(dashboardHost, [zone]) === null) throw new Error(`Both hostnames must be on ${zone.name}.`);
Object.assign(process.env, { FLARE_OTA_UPDATES_HOST: updatesHost, FLARE_OTA_DASHBOARD_HOST: dashboardHost, FLARE_OTA_ACCESS_EMAILS: emails, FLARE_OTA_APP_SCHEME: scheme, FLARE_OTA_WAF: waf ? "on" : "off" });
await upsertEnvFile(envFile, {
  CLOUDFLARE_ACCOUNT_ID: zone.accountId,
  FLARE_OTA_UPDATES_HOST: updatesHost,
  FLARE_OTA_DASHBOARD_HOST: dashboardHost,
  FLARE_OTA_ACCESS_EMAILS: emails,
  FLARE_OTA_APP_SCHEME: scheme,
  FLARE_OTA_WAF: waf ? "on" : "off",
  ...(app ? { FLARE_OTA_NAME: app } : {}),
});

section("Signing");
const keyService = keychainService(stage, "signing-key-b64");
const previewService = keychainService(stage, "preview-secret");
const certDir = join(homedir(), ".flare-ota", workerName(stage));
mkdirSync(certDir, { recursive: true, mode: 0o700 });
const certPath = join(certDir, "certificate.pem");
const keyPath = join(certDir, "signing-key.pem");
const storedKey = keychainRead(keyService);
let signingKey = env("FLARE_OTA_SIGNING_KEY") ?? (storedKey ? Buffer.from(storedKey, "base64").toString() : existsSync(keyPath) ? readFileSync(keyPath, "utf8") : null);
// Shipped apps trust this certificate only: a new or different key would make them refuse every update.
if (existsSync(certPath)) {
  const restore = platform() === "darwin" ? `restore the keychain entry ${keyService}, or set FLARE_OTA_SIGNING_KEY` : `set FLARE_OTA_SIGNING_KEY`;
  if (!signingKey) throw new Error(`${certPath} exists but its signing key is missing: ${restore}. If no app was ever shipped with this certificate, delete it and rerun.`);
  if (!new X509Certificate(readFileSync(certPath)).checkPrivateKey(createPrivateKey(signingKey))) throw new Error(`The signing key does not match ${certPath}: ${restore}.`);
}
let backup: string | null = null;
if (!signingKey) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  signingKey = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  if (platform() === "darwin") {
    keychainWrite(keyService, Buffer.from(signingKey).toString("base64"));
    ok("Signing key", `new · keychain ${c.dim(keyService)}`);
    backup = `security find-generic-password -s ${keyService} -a flare-ota -w | pbcopy`;
  } else {
    writeFileSync(keyPath, signingKey, { mode: 0o600 });
    ok("Signing key", `new · ${keyPath} ${c.dim("(0600)")}`);
    warn("Move it to your password manager or CI secrets, then delete the file.");
  }
} else {
  ok("Signing key", c.dim("existing key reused"));
}
process.env.FLARE_OTA_SIGNING_KEY = signingKey;
if (!existsSync(certPath)) {
  // The key reaches openssl on stdin only; the certificate is public.
  // expo-updates rejects certificates without the codeSigning extended key usage.
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-new", "-key", "/dev/stdin", "-sha256", "-days", "3650", "-subj", `/CN=${scheme || workerName(stage)} updates`,
      "-addext", "keyUsage=critical,digitalSignature", "-addext", "extendedKeyUsage=critical,codeSigning", "-out", certPath,
    ],
    { input: signingKey, stdio: ["pipe", "ignore", "ignore"] },
  );
}
ok("Certificate", `${certPath.replace(homedir(), "~")} ${c.dim("· public, goes in your app")}`);
let preview = env("FLARE_OTA_PREVIEW_SECRET") ?? keychainRead(previewService);
if (!preview) {
  preview = randomBytes(32).toString("base64url");
  if (platform() === "darwin") keychainWrite(previewService, preview);
  else warn("Set FLARE_OTA_PREVIEW_SECRET in your secrets store to keep preview links valid across deploys.");
}
process.env.FLARE_OTA_PREVIEW_SECRET = preview;
ok("Previews", c.dim("signing secret for preview links"));

section("Cloudflare resources");
await task("Access", (update) => script("access.ts", update), () => `${dashboardHost} ${c.dim(`· ${emails}`)}`);
process.loadEnvFile(envFile);
await task("Deploy", (update) => script("deploy.ts", update), () => `${workerName(stage)} ${c.dim("· D1, R2, Worker")}`);
const me = emails.split(",")[0]!.trim() || "bootstrap-admin";
const tokenService = keychainService(stage, "admin-token");
/** A rerun keeps the admin token it already stored, as long as the server still accepts it. */
async function tokenWorks(token: string | null): Promise<boolean> {
  if (!token) return false;
  const response = await fetch(`https://${updatesHost}/api/v1/whoami`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  return response?.ok ?? false;
}
if (await tokenWorks(keychainRead(tokenService))) {
  ok("Admin token", c.dim("existing token reused"));
} else if (platform() === "darwin") {
  // The token goes to the keychain and is never printed (bootstrap-token --print to show it).
  await task("Admin token", (update) => script("bootstrap-token.ts", update, ["--name", me]), () => `keychain ${c.dim(tokenService)}`);
} else {
  foreground("bootstrap-token.ts", ["--name", me]);
}
if (waf) {
  // The server is live by now and checks everything itself: a full zone must not stop the setup.
  await task("WAF", (update) => script("waf.ts", update), () => `rule applied ${c.dim(`on ${zone.name}`)}`).catch(async () => {
    warn("The server works without its WAF rule. The Free plan allows 5 custom rules per domain: free one, then run pnpm server:waf.");
    process.env.FLARE_OTA_WAF = "off";
    await upsertEnvFile(envFile, { FLARE_OTA_WAF: "off" });
  });
}
else note("WAF skipped: pnpm server:waf later");
rl?.close();

section("Health check");
// DNS and certificates of a new hostname take a moment: retry before reporting a failure.
let report = "";
for (let attempt = 0; attempt < 10; attempt++) {
  const run = spawnSync("node", [join(SERVER_DIR, "scripts", "doctor.ts"), ...forward], { encoding: "utf8", env: process.env });
  report = `${run.stdout}${run.stderr}`;
  if (run.status === 0) break;
  if (attempt < 9) await new Promise((resolve) => setTimeout(resolve, 6000));
}
const results = [...report.matchAll(/^([✓✗]) ([^:\n]+): (.*)$/gm)];
for (const [, mark, name, detail] of results) (mark === "✓" ? ok : fail)(name!, detail!);
const healthy = results.length > 0 && results.every(([, mark]) => mark === "✓");
if (results.length === 0) warn(report.trim());

const secs = ((performance.now() - started) / 1000).toFixed(0);
process.stdout.write(`\n  ${healthy ? c.green("●") : c.yellow("●")} ${c.bold(healthy ? "Server live" : "Server deployed, but the health check is not green yet")} ${c.dim(`in ${secs}s`)}\n\n`);
row("Updates", `https://${updatesHost}`);
row("Dashboard", c.flame(`https://${dashboardHost}`));
row("Certificate", certPath.replace(homedir(), "~"));
if (platform() === "darwin") row("Admin token", `keychain ${c.dim(tokenService)}`);
// `npx flare-ota setup` run inside an Expo app does this part itself.
if (!env("FLARE_OTA_CONNECTS_APP")) {
  process.stdout.write(`\n  ${c.dim("Next, in your Expo app")}\n`);
  process.stdout.write(`    mkdir -p certs && cp ${certPath.replace(homedir(), "~")} certs/\n`);
  process.stdout.write(`    FLARE_OTA_URL=https://${updatesHost} npx flare-ota init --channel ${stage}\n`);
  note("then build a new binary: the URL and certificate are native settings");
}
if (backup) {
  process.stdout.write(`\n  ${c.yellow("!")} ${c.bold("Back up the signing key")} ${c.dim("losing it means a store build for every user")}\n`);
  process.stdout.write(`    ${backup}\n`);
}
process.stdout.write(`\n  ${c.dim("Update the server later:")} npx flare-ota upgrade${stage === "production" ? "" : ` --stage ${stage}`}${app ? ` --app ${app}` : ""}\n\n`);
if (!healthy) process.exitCode = 1;
