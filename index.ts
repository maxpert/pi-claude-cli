/**
 * Pi extension entry point for pi-claude-cli.
 *
 * Registers a custom provider that routes LLM calls through the Claude Code CLI
 * subprocess using stream-json NDJSON protocol.
 */

import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { Context } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { streamViaCli } from "./src/provider.js";
import {
  validateCliPresence,
  validateCliAuth,
  killAllProcesses,
  cleanupSystemPromptFile,
} from "./src/process-manager.js";
import {
  getCustomToolDefs,
  writeMcpConfig,
  cleanupMcpConfigFiles,
} from "./src/mcp-config.js";
import { BUILT_IN_PI_TOOL_NAMES } from "./src/tool-mapping.js";
import { setCrashCleanup } from "./src/process-lifecycle.js";
import { clearAllContinuationState } from "./src/session-continuity.js";

const PROVIDER_ID = "pi-claude-cli";

/**
 * Kill all active Claude subprocesses and sweep any temp files a request
 * didn't get to clean up itself (e.g. a crash mid-request), and drop this
 * runtime's per-pi-session CLI continuation state. Normal cleanup happens
 * per-request in src/provider.ts as each subprocess completes; this is the
 * session/process-teardown fallback for anything left behind, and the only
 * place continuation state for a torn-down runtime is ever dropped.
 */
function cleanupThisRuntime(): void {
  killAllProcesses();
  cleanupMcpConfigFiles();
  cleanupSystemPromptFile();
  clearAllContinuationState();
}

/**
 * Best-effort startup checks. Failures are logged but never block provider
 * registration — the real failure (CLI missing or unauthenticated) surfaces
 * naturally as a stream error the first time a request actually spawns it.
 */
function checkCliStartup(): void {
  try {
    validateCliPresence();
    validateCliAuth();
  } catch (err) {
    console.warn(
      "[pi-claude-cli] Claude CLI startup check failed; requests will fail until it is installed and authenticated:",
      err,
    );
  }
}

/**
 * Activate the built-in tools this bridge can translate to/from Claude CLI
 * tool calls (read/write/edit/bash/grep/find — see tool-mapping.ts), without
 * touching custom tools.
 *
 * pi registers tools without activating them by default, so the bridge's
 * built-ins must be turned on explicitly or the CLI subprocess can never be
 * asked to use them. Blanket-activating every registered tool (including
 * custom ones this bridge can't dispatch, or hasn't been scoped to) would
 * defeat any per-agent/per-session tool scoping pi or other extensions have
 * set up — so this only unions the bridge's own built-ins into whatever is
 * already active, and only for built-ins that are actually registered.
 */
function activateBuiltInTools(pi: ExtensionAPI): void {
  try {
    const allTools = pi.getAllTools();
    if (!Array.isArray(allTools)) return;

    const registeredBuiltIns = allTools
      .map((tool) => tool.name)
      .filter((name) => BUILT_IN_PI_TOOL_NAMES.has(name));
    if (registeredBuiltIns.length === 0) return;

    const currentlyActive = pi.getActiveTools();
    const union = new Set([
      ...(Array.isArray(currentlyActive) ? currentlyActive : []),
      ...registeredBuiltIns,
    ]);
    pi.setActiveTools([...union]);
  } catch (err) {
    console.warn(
      "[pi-claude-cli] Failed to activate bridge built-in tools on session start:",
      err,
    );
  }
}

/**
 * Compute the MCP config path for this request's active custom tool set.
 * Uses context.tools — the tools pi actually activated for this turn — not
 * pi's full tool registry, so the schema never advertises a tool the CLI
 * subprocess wasn't granted. Regenerated fresh every request since the
 * active tool set can change between turns.
 */
function resolveMcpConfigPath(context: Context): string | undefined {
  try {
    const toolDefs = getCustomToolDefs(context.tools);
    if (toolDefs.length === 0) return undefined;
    return writeMcpConfig(toolDefs);
  } catch (err) {
    console.warn(
      "[pi-claude-cli] MCP config generation failed, custom tools unavailable:",
      err,
    );
    return undefined;
  }
}

export default function (pi: ExtensionAPI) {
  try {
    // Normal per-session teardown: idempotent, registered fresh by this
    // runtime instance every load/reload (see mcp-config.ts and
    // process-manager.ts for why each of these is itself safe to call more
    // than once). setCrashCleanup covers the case where the process exits
    // without a clean session_shutdown (e.g. a crash) -- see
    // src/process-lifecycle.ts for why that doesn't leak a listener per
    // reload.
    pi.on("session_shutdown", async () => {
      cleanupThisRuntime();
    });
    setCrashCleanup(cleanupThisRuntime);

    checkCliStartup();

    pi.on("session_start", () => {
      activateBuiltInTools(pi);
    });

    const models = getBuiltinModels("anthropic").map((model) => ({
      id: model.id,
      name: model.name,
      reasoning: model.reasoning,
      input: model.input,
      cost: model.cost,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    }));

    pi.registerProvider(PROVIDER_ID, {
      baseUrl: "pi-claude-cli",
      apiKey: "unused",
      api: "pi-claude-cli",
      models,
      streamSimple: (model, context, options) => {
        const mcpConfigPath = resolveMcpConfigPath(context);
        return streamViaCli(model, context, { ...options, mcpConfigPath });
      },
    });
  } catch (err) {
    console.error(`[pi-claude-cli] Failed to register provider:`, err);
  }
}
