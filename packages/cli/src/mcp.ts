// `flare-ota mcp`: a stdio MCP server for local agents (Claude Code, Cursor…). It forwards every
// tool to the server's remote /mcp endpoint, so both transports share one contract, and adds
// `publish_update` and `add_build`, which need files on this machine.

import { createInterface } from "node:readline";
import { LOCAL_TOOLS, isPlatform, scopeAllows, type Platform, type Scope } from "@flare-ota/core";
import type { Client } from "./api.ts";
import { addBuild } from "./builds.ts";
import { publishUpdate, type PublishOptions } from "./publish.ts";
import { recorder } from "./ui.ts";

interface RpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

const isObject = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Answers one message, or returns null for notifications. `tools` replaces the Expo tooling in tests. */
export function mcpHandler(client: Client, tools?: PublishOptions["tools"]) {
  const remote = async (message: RpcMessage): Promise<Record<string, any> | null> => {
    const response = await fetch(`${client.options.server}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${client.options.token ?? ""}`, "content-type": "application/json" },
      body: JSON.stringify(message),
    });
    if (response.status === 202) return null;
    if (!response.ok) {
      const hint = response.status === 401 ? " (FLARE_OTA_TOKEN is missing, wrong or revoked)" : "";
      return { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32000, message: `flare-ota server: HTTP ${response.status}${hint}` } };
    }
    return (await response.json()) as Record<string, any>;
  };

  const publish = async (args: Record<string, unknown>) => {
    const steps = recorder();
    try {
      for (const key of ["projectDir", "branch", "message"]) {
        if (typeof args[key] !== "string" || args[key] === "") throw new Error(`${key} is required.`);
      }
      if (args.platform !== undefined && !isPlatform(args.platform)) throw new Error("platform must be ios or android.");
      const platforms: Platform[] = isPlatform(args.platform) ? [args.platform] : ["ios", "android"];
      const rolloutPercent = args.rolloutPercent ?? 100;
      if (typeof rolloutPercent !== "number" || !Number.isInteger(rolloutPercent) || rolloutPercent < 1 || rolloutPercent > 100) throw new Error("rolloutPercent must be an integer from 1 to 100.");
      const { group, dashboardUrl, devices, patches, sourcemaps, warnings } = await publishUpdate(client, {
        projectDir: String(args.projectDir),
        branch: String(args.branch),
        message: String(args.message),
        platforms,
        rolloutPercent,
        ...(typeof args.profile === "string" && args.profile ? { profile: args.profile } : {}),
        ...(tools ? { tools } : {}),
        reporter: steps,
      });
      const text = `${steps.lines.join("\n")}\n\n${JSON.stringify({ ...group, dashboardUrl, devices, patches, sourcemaps, warnings }, null, 2)}`;
      return { content: [{ type: "text", text }] };
    } catch (error) {
      // A failed step already carries the error; anything else (bad arguments) gets it appended.
      const text = steps.lines.at(-1)?.startsWith("✗") ? steps.lines.join("\n") : [...steps.lines, (error as Error).message].join("\n");
      return { content: [{ type: "text", text }], isError: true };
    }
  };

  const registerBuild = async (args: Record<string, unknown>) => {
    const steps = recorder();
    try {
      if (typeof args.build !== "string" || args.build === "") throw new Error("build is required.");
      const added = await addBuild(client, { source: args.build, reporter: steps });
      return { content: [{ type: "text", text: `${steps.lines.join("\n")}\n\n${JSON.stringify(added, null, 2)}` }] };
    } catch (error) {
      return { content: [{ type: "text", text: steps.lines.join("\n") || (error as Error).message }], isError: true };
    }
  };
  const local: Record<string, (args: Record<string, unknown>) => Promise<Record<string, any>>> = { publish_update: publish, add_build: registerBuild };

  return async (message: RpcMessage): Promise<Record<string, any> | null> => {
    if (message.method === "tools/list") {
      const response = await remote(message);
      // A refused token must look like an error, not like a server with a single tool.
      if (!response?.result) return response;
      const { scope } = await client.get<{ scope: Scope }>("/api/v1/whoami");
      const offered = LOCAL_TOOLS.filter((tool) => scopeAllows(scope, tool.scope)).map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
        annotations: { readOnlyHint: false, destructiveHint: true },
      }));
      return { ...response, result: { ...response.result, tools: [...response.result.tools, ...offered] } };
    }
    const run = message.method === "tools/call" && Object.hasOwn(local, message.params?.name) ? local[message.params!.name] : undefined;
    if (run) {
      const args = message.params?.arguments;
      return { jsonrpc: "2.0", id: message.id ?? null, result: await run(isObject(args) ? args : {}) };
    }
    return remote(message);
  };
}

export async function serveMcp(client: Client): Promise<void> {
  const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const handle = mcpHandler(client);
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message: RpcMessage;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } });
      continue;
    }
    try {
      const result = await handle(message);
      if (result !== null && message.id !== undefined) send(result);
    } catch (error) {
      if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: (error as Error).message } });
    }
  }
}
