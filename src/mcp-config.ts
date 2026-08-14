/**
 * Custom tool discovery and MCP config file generation.
 *
 * Discovers non-built-in tools from the current provider Context, writes
 * their schemas to a temp file, and generates an MCP config that points to
 * the schema-only MCP server.
 */

import { writeFileSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { Tool } from "@earendil-works/pi-ai";
import { BUILT_IN_PI_TOOL_NAMES } from "./tool-mapping.js";

/** A custom tool definition with MCP-compatible schema. */
export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Get custom tool definitions from the tools active in the current provider
 * Context, filtering out the built-in tools this bridge already handles
 * natively.
 *
 * `tools` must be the request's own `Context.tools` (or equivalent), not
 * pi's full tool registry — the registry includes tools that aren't active
 * for this turn, which would produce a stale MCP schema advertising tools
 * the CLI subprocess was never granted.
 *
 * @param tools - Tools active in the current provider Context
 * @returns Array of custom tool definitions (empty if none or all built-in)
 */
export function getCustomToolDefs(tools: Tool[] | undefined): McpToolDef[] {
  if (!Array.isArray(tools)) {
    return [];
  }

  return tools
    .filter((tool) => !BUILT_IN_PI_TOOL_NAMES.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters as Record<string, unknown>,
    }));
}

/**
 * Config path -> schema path for every temp file pair currently on disk,
 * keyed by the path handed back to the request that owns it. Lets
 * cleanupMcpConfigFiles(configPath) remove exactly one request's pair
 * without touching any other in-flight request's files.
 */
const pendingMcpFiles = new Map<string, string>();

/**
 * Write MCP config and tool schemas to temp files.
 *
 * Creates two temp files:
 * 1. Schema file: JSON array of tool definitions
 * 2. Config file: MCP config pointing to the schema-only server
 *
 * Each call gets a fresh, uniquely-named pair of files (pid + random id) so
 * concurrent in-flight requests never clobber each other's schema. The pair
 * is tracked by config path so the owning request can clean up exactly its
 * own files via cleanupMcpConfigFiles(configPath) once its subprocess is
 * done with them.
 *
 * @param toolDefs - Array of custom tool definitions
 * @returns Path to the MCP config file
 */
export function writeMcpConfig(toolDefs: McpToolDef[]): string {
  const uniqueId = `${process.pid}-${randomUUID()}`;

  // Write tool schemas to temp file
  const schemaFilePath = join(
    tmpdir(),
    `pi-claude-mcp-schemas-${uniqueId}.json`,
  );
  writeFileSync(schemaFilePath, JSON.stringify(toolDefs));

  // Resolve path to the schema server .cjs file (sibling of this module)
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  const serverPath = join(__dirname, "mcp-schema-server.cjs");

  // Build MCP config
  const config = {
    mcpServers: {
      "custom-tools": {
        command: "node",
        args: [serverPath, schemaFilePath],
      },
    },
  };

  // Write config to temp file
  const configFilePath = join(
    tmpdir(),
    `pi-claude-mcp-config-${uniqueId}.json`,
  );
  writeFileSync(configFilePath, JSON.stringify(config));

  pendingMcpFiles.set(configFilePath, schemaFilePath);

  return configFilePath;
}

/**
 * Remove the schema/config temp file pair for one request.
 *
 * Called with the specific `configPath` returned to that request by
 * writeMcpConfig, so only files that request owns are ever deleted — a
 * concurrently in-flight request's pair is untouched. Called with no
 * argument, it is a process-exit fallback that sweeps up any pair left
 * behind by a request that never reached its own cleanup (e.g. a crash).
 *
 * Safe to call multiple times, with an untracked path, or when nothing was
 * ever written.
 *
 * @param configPath - The config path to clean up; omit to sweep all pairs
 */
export function cleanupMcpConfigFiles(configPath?: string): void {
  if (configPath !== undefined) {
    const schemaPath = pendingMcpFiles.get(configPath);
    if (schemaPath === undefined) return; // Not owned by this module, or already cleaned up.
    unlinkIgnoringErrors(schemaPath);
    unlinkIgnoringErrors(configPath);
    pendingMcpFiles.delete(configPath);
    return;
  }

  for (const [cfgPath, schemaPath] of pendingMcpFiles) {
    unlinkIgnoringErrors(schemaPath);
    unlinkIgnoringErrors(cfgPath);
  }
  pendingMcpFiles.clear();
}

function unlinkIgnoringErrors(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already removed or never created — ignore
  }
}
