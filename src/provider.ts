/**
 * Provider orchestration for bridging pi requests to the Claude CLI subprocess.
 *
 * streamViaCli is the core function that:
 * 1. Builds the prompt from conversation context
 * 2. Spawns a Claude CLI subprocess with correct flags
 * 3. Writes the user message to stdin as NDJSON
 * 4. Reads stdout line-by-line, parsing NDJSON
 * 5. Routes stream events through the event bridge to pi's stream
 * 6. Handles result/error messages and cleans up the subprocess
 * 7. Implements break-early: kills subprocess at message_stop when
 *    built-in or custom-tools MCP tool_use blocks are seen
 * 8. Hardened lifecycle: inactivity timeout, subprocess exit handler,
 *    streamEnded guard, abort via SIGKILL, process registry
 * 9. Only --resume's a CLI session once its prior turn durably completed
 *    (see session-continuity.ts) -- break-early, errors, aborts, timeouts,
 *    and abnormal closes all rebuild full context into a fresh CLI session
 *    id on the next call rather than risking a stale --resume
 */

import { createInterface } from "node:readline";
import type { ChildProcess } from "node:child_process";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
  buildPrompt,
  buildSystemPrompt,
  buildResumePrompt,
} from "./prompt-builder.js";
import {
  spawnClaude,
  writeUserMessage,
  cleanupProcess,
  captureStderr,
  forceKillProcess,
  registerProcess,
  cleanupSystemPromptFile,
} from "./process-manager.js";
import { cleanupMcpConfigFiles } from "./mcp-config.js";
import { parseLine } from "./stream-parser.js";
import { createEventBridge } from "./event-bridge.js";
import { handleControlRequest } from "./control-handler.js";
import { mapThinkingEffort } from "./thinking-config.js";
import { isPiKnownClaudeTool } from "./tool-mapping.js";
import {
  beginTurn,
  resolveResumeSessionId,
  resolveNewCliSessionId,
  markContinuationDurable,
  invalidateContinuation,
} from "./session-continuity.js";
/** Inactivity timeout: kill subprocess if no stdout for 180 seconds (3 minutes). */
const INACTIVITY_TIMEOUT_MS = 180_000;

/**
 * Extended inactivity timeout used only while a top-level internal Claude
 * Code tool (Task, Agent, Skill, ToolSearch, etc. -- anything
 * !isPiKnownClaudeTool) is executing between that turn's message_stop and
 * the next top-level message_start. These tools run inside the CLI process
 * itself and can legitimately produce no stdout for several minutes.
 */
const INTERNAL_TOOL_INACTIVITY_TIMEOUT_MS = 600_000;

/** Extended stream options: pi's SimpleStreamOptions plus optional cwd and mcpConfigPath */
type StreamViaCLiOptions = SimpleStreamOptions & {
  cwd?: string;
  mcpConfigPath?: string;
};

/**
 * Stream a response from Claude CLI as an AssistantMessageEventStream.
 *
 * Orchestrates the full subprocess lifecycle: spawn, write prompt, parse NDJSON,
 * bridge events, handle result, and clean up. Implements break-early pattern:
 * at message_stop, if any built-in or custom-tools MCP tool was seen, kills
 * the subprocess before Claude CLI can auto-execute the tools.
 *
 * Hardened with: inactivity timeout (180s), subprocess exit handler with stderr
 * surfacing, streamEnded guard against double errors, abort via SIGKILL, and
 * process registry integration for teardown cleanup.
 *
 * @param model - The model to use (from pi's model catalog)
 * @param context - The conversation context with messages and system prompt
 * @param options - Optional cwd, abort signal, reasoning level, thinking budgets, and mcpConfigPath
 * @returns An AssistantMessageEventStream that receives bridged events
 */
export function streamViaCli(
  model: Model<any>,
  context: { messages: any[]; systemPrompt?: string },
  options?: StreamViaCLiOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();

  (async () => {
    let proc: ChildProcess | undefined;
    let systemPromptFilePath: string | undefined;
    let abortHandler: (() => void) | undefined;
    // Guard against double stream.end() / double terminal events. Declared
    // outside the try block so the catch handler (which can fire before or
    // after other terminal-event paths) can see and honor it too.
    let streamEnded = false;
    // Guard against buffered readline lines firing after rl.close(), and
    // against endStreamWithError firing after an intentional break-early
    // kill. Declared before the abort handler below since an
    // already-aborted signal can call endStreamWithError synchronously.
    let broken = false;
    // pi's session id for this conversation, used as the key into
    // session-continuity's per-session continuation state. Declared outside
    // the try block so the catch handler can invalidate continuation too.
    const piSessionId = options?.sessionId;
    // This turn's CAS token for session-continuity's writes (see
    // session-continuity.ts's concurrency doc). Claimed unconditionally and
    // outside the try block -- alongside piSessionId -- so it's available
    // to every invalidateContinuation/markContinuationDurable call on every
    // path, including the catch handler for a failure before it would
    // otherwise be computed.
    const myGeneration = beginTurn(piSessionId);
    // The CLI session id actually used for this turn (resumed or freshly
    // minted), tracked so the result handler can mark it durable and any
    // failure path can invalidate exactly what ran.
    let cliSessionIdForThisTurn: string | undefined;

    try {
      const cwd = options?.cwd ?? process.cwd();

      // Only --resume when the prior CLI turn for this pi session completed
      // durably and pi's history still has it as an unchanged prefix (see
      // session-continuity.ts). Anything else -- first turn, a prior
      // break-early/error/aborted turn, or a branch/compaction that rewrote
      // history underneath us -- rebuilds full context into a fresh CLI
      // session instead of risking a stale --resume.
      const resumePoint = resolveResumeSessionId(piSessionId, context.messages);
      // buildResumePrompt replays every message from resumePoint.cutIndex
      // onward -- the exact durable cut point, never a role-adjacency guess
      // -- and returns null if that turns out to be unsafe (e.g. an empty
      // tail), in which case this turn conservatively falls back to a full
      // rebuild exactly as if resumePoint had never resolved.
      const resumePrompt = resumePoint
        ? buildResumePrompt(context, resumePoint.cutIndex)
        : null;
      const resumeSessionId =
        resumePrompt !== null ? resumePoint!.cliSessionId : undefined;
      const newCliSessionId = resumeSessionId
        ? undefined
        : resolveNewCliSessionId(piSessionId);
      cliSessionIdForThisTurn = resumeSessionId ?? newCliSessionId;

      // Build prompt: if resuming, only send the tail appended since the
      // durable cut point; otherwise build the full flattened conversation
      // history.
      const prompt = resumeSessionId ? resumePrompt! : buildPrompt(context);
      const systemPrompt = resumeSessionId
        ? undefined
        : buildSystemPrompt(context, cwd);

      // Compute effort level from reasoning options
      const effort = mapThinkingEffort(
        options?.reasoning,
        model.id,
        options?.thinkingBudgets,
      );

      // Spawn subprocess
      const spawnResult = spawnClaude(model.id, systemPrompt || undefined, {
        cwd,
        signal: options?.signal,
        effort,
        mcpConfigPath: options?.mcpConfigPath,
        resumeSessionId,
        newSessionId: newCliSessionId,
      });
      proc = spawnResult.proc;
      systemPromptFilePath = spawnResult.systemPromptFilePath;
      const getStderr = captureStderr(proc);

      // Register in global process registry for teardown cleanup
      registerProcess(proc);

      // Write user message to subprocess stdin
      writeUserMessage(proc, prompt);

      // Create event bridge (before endStreamWithError so bridge is in scope)
      const bridge = createEventBridge(stream, model);

      /**
       * End the stream with a proper "error" AssistantMessageEvent: reason
       * "error" or "aborted", and an AssistantMessage carrying that same
       * stopReason plus errorMessage, per @earendil-works/pi-ai's contract.
       */
      function endStreamWithError(
        errMsg: string,
        reason: "error" | "aborted" = "error",
      ) {
        if (streamEnded || broken) return;
        streamEnded = true;
        // Every error/aborted path means this turn never reached a durable
        // "result" -- the CLI session this turn used (if any) must not be
        // resumed from on the next call.
        invalidateContinuation(
          piSessionId,
          cliSessionIdForThisTurn,
          myGeneration,
        );
        const output = bridge.getOutput();
        const errorMessage: AssistantMessage = {
          ...output,
          stopReason: reason,
          errorMessage: errMsg,
        };
        stream.push({ type: "error", reason, error: errorMessage });
        stream.end();
      }

      // Inactivity timeout: kill subprocess if no stdout for activeTimeoutMs.
      // Starts (and is restored, at each top-level message_start) at
      // INACTIVITY_TIMEOUT_MS (180s). Widened to
      // INTERNAL_TOOL_INACTIVITY_TIMEOUT_MS (600s) only while a top-level
      // internal Claude Code tool is executing -- see the top-level-turn
      // tracking flags below.
      let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
      let activeTimeoutMs = INACTIVITY_TIMEOUT_MS;

      function resetInactivityTimer() {
        if (inactivityTimer !== undefined) clearTimeout(inactivityTimer);
        inactivityTimer = setTimeout(() => {
          forceKillProcess(proc!);
          endStreamWithError(
            `Claude CLI subprocess timed out: no output for ${activeTimeoutMs / 1000} seconds`,
          );
        }, activeTimeoutMs);
      }

      // Set up abort signal handler -- uses SIGKILL for immediate force-kill,
      // and ends the stream with a proper "aborted" error event right away
      // rather than waiting on subprocess/readline teardown to notice.
      if (options?.signal) {
        abortHandler = () => {
          if (proc) {
            forceKillProcess(proc);
          }
          endStreamWithError("Claude CLI request was aborted", "aborted");
        };

        if (options.signal.aborted) {
          abortHandler();
          return;
        }
        options.signal.addEventListener("abort", abortHandler, { once: true });
      }

      // Track tool_use blocks for break-early decision at message_stop
      let sawBuiltInOrCustomTool = false;

      // Track internal Claude Code tool_use blocks (Task, Agent, Skill,
      // ToolSearch, etc. -- anything !isPiKnownClaudeTool) seen in the
      // current top-level turn. These tools execute inside the CLI process
      // itself between message_stop and the next message_start, and can
      // legitimately produce no stdout for minutes -- see
      // INTERNAL_TOOL_INACTIVITY_TIMEOUT_MS below. Reset at every top-level
      // message_start alongside sawBuiltInOrCustomTool.
      let sawInternalTool = false;

      // Whether the CLI's own "result" message (success or error) was ever
      // processed. Used after readline closes to tell a legitimate
      // completion (or an already-handled break-early) apart from readline
      // closing because the subprocess was terminated from outside this
      // turn's lifecycle -- which must never be reported as a "done".
      let sawResultMessage = false;

      // Set up readline for line-by-line NDJSON parsing
      const rl = createInterface({
        input: proc.stdout!,
        crlfDelay: Infinity,
        terminal: false,
      });

      // Handle process error -- use endStreamWithError for guard
      proc.on("error", (err: Error) => {
        if (broken) return; // Break-early killed the process intentionally
        const stderr = getStderr();
        endStreamWithError(stderr || err.message);
      });

      // Handle subprocess close -- surface crashes with stderr and exit code
      proc.on("close", (code: number | null, signal: string | null) => {
        clearTimeout(inactivityTimer);
        if (broken) return; // Break-early kill, expected
        if (signal !== null) {
          // Terminated by a signal outside our own intentional break-early
          // path -- e.g. killAllProcesses() during session_shutdown/reload,
          // or an external kill. Must surface as an aborted error, never
          // silently fall through to a fabricated "done".
          endStreamWithError(
            `Claude CLI subprocess was terminated by signal ${signal} before completing the request`,
            "aborted",
          );
          return;
        }
        if (code !== 0 && code !== null) {
          const stderr = getStderr();
          const message = stderr
            ? `Claude CLI exited with code ${code}: ${stderr.trim()}`
            : `Claude CLI exited unexpectedly with code ${code}`;
          endStreamWithError(message);
        }
      });

      // Start inactivity timer after writing user message
      resetInactivityTimer();

      // Process NDJSON lines from stdout using event-based callback
      // NOTE: Using 'line' event instead of `for await` because the async
      // iterator batches lines, breaking real-time streaming to pi.
      rl.on("line", (line: string) => {
        if (broken) return; // Guard: ignore buffered lines after break-early

        // Reset inactivity timer on each line of output
        resetInactivityTimer();

        const msg = parseLine(line);
        if (!msg) return;

        if (msg.type === "stream_event") {
          // Only forward top-level events to pi's event bridge.
          // Sub-agent events (parent_tool_use_id !== null) are internal to the CLI.
          const isTopLevel = !(msg as any).parent_tool_use_id;
          if (isTopLevel) {
            bridge.handleEvent(msg.event);
          }

          // Start of a new top-level model turn: restore the normal 180s
          // inactivity window and reset the per-turn tool-tracking flags.
          // Nested message_start events (sub-agent turns, parent_tool_use_id
          // set) must never affect top-level timeout state, hence isTopLevel.
          if (isTopLevel && msg.event.type === "message_start") {
            sawBuiltInOrCustomTool = false;
            sawInternalTool = false;
            activeTimeoutMs = INACTIVITY_TIMEOUT_MS;
            resetInactivityTimer();
          }

          // Track tool_use blocks for break-early decision (top-level only)
          if (
            isTopLevel &&
            msg.event.type === "content_block_start" &&
            msg.event.content_block?.type === "tool_use"
          ) {
            const toolName = msg.event.content_block.name;
            if (toolName && isPiKnownClaudeTool(toolName)) {
              // Built-in tool (Read/Write/etc.) OR custom MCP tool (mcp__custom-tools__*)
              // Internal Claude Code tools (ToolSearch, Task, etc.) are excluded
              sawBuiltInOrCustomTool = true;
            } else if (toolName) {
              // Internal Claude Code tool (Task, Agent, Skill, ToolSearch,
              // etc.) -- executes inside the CLI process itself, not
              // through pi. See INTERNAL_TOOL_INACTIVITY_TIMEOUT_MS.
              sawInternalTool = true;
            }
          }

          // Break-early at message_stop: kill subprocess before CLI auto-executes tools
          // Only on top-level message_stop — sub-agent message_stop is internal
          if (
            isTopLevel &&
            msg.event.type === "message_stop" &&
            sawBuiltInOrCustomTool
          ) {
            broken = true; // Set guard BEFORE rl.close() to prevent buffered lines
            clearTimeout(inactivityTimer);
            // The subprocess is killed before Claude CLI can durably persist
            // this turn to its on-disk session transcript, so the next call
            // for this pi session must never --resume this CLI session id --
            // rebuild full context into a fresh one instead.
            invalidateContinuation(
              piSessionId,
              cliSessionIdForThisTurn,
              myGeneration,
            );
            // Pi will execute these tools. Kill subprocess to prevent CLI from executing them.
            forceKillProcess(proc!);
            rl.close();
            return; // Don't process further -- done event is pushed below, after readline closes
          }

          // Internal-only top-level message_stop: no pi-known tool was seen
          // (so break-early above did not fire) but at least one internal
          // Claude Code tool was. The CLI now executes it in-process with no
          // stdout until the next top-level message_start -- widen the
          // inactivity window to INTERNAL_TOOL_INACTIVITY_TIMEOUT_MS so a
          // healthy multi-minute internal run isn't killed as "stuck".
          if (
            isTopLevel &&
            msg.event.type === "message_stop" &&
            !sawBuiltInOrCustomTool &&
            sawInternalTool
          ) {
            activeTimeoutMs = INTERNAL_TOOL_INACTIVITY_TIMEOUT_MS;
            resetInactivityTimer();
          }
        } else if (msg.type === "control_request") {
          handleControlRequest(msg, proc!.stdin!);
        } else if (msg.type === "result") {
          sawResultMessage = true;
          if (msg.subtype === "error") {
            endStreamWithError(msg.error ?? "Unknown error from Claude CLI");
          } else {
            // Durably completed: safe to --resume from next time. Prefer
            // the CLI's own reported session_id -- if it ever diverges from
            // what we requested, that's the id actually safe to resume.
            markContinuationDurable(
              piSessionId,
              msg.session_id ?? cliSessionIdForThisTurn,
              context.messages,
              myGeneration,
            );
          }
          // For both success and error: clean up the subprocess
          clearTimeout(inactivityTimer);
          cleanupProcess(proc!);
          rl.close();
        }
      });

      // Wait for readline to close (result received or process ended)
      await new Promise<void>((resolve) => {
        rl.on("close", resolve);
      });

      // Push done event after readline closes (async). Pushing synchronously
      // inside handleMessageStop prevents pi from executing tools.
      // Guard with streamEnded to avoid pushing done after an error was already pushed.
      if (!streamEnded && !broken && !sawResultMessage) {
        // Readline closed without an intentional break-early and without
        // the CLI ever reporting its own "result" -- the subprocess was
        // terminated from outside this turn's lifecycle (e.g. a signal race
        // with the proc "close" handler above, or a close it triggered
        // without emitting any result at all). Never fabricate a successful
        // "done" out of whatever partial content happened to be buffered.
        endStreamWithError(
          "Claude CLI subprocess closed before completing the request",
          "aborted",
        );
      }
      if (!streamEnded) {
        const output = bridge.getOutput();

        // If stopReason is toolUse but there are no pi-known tool calls in content,
        // it means only user MCP tools were called (filtered by event bridge).
        // Override to "stop" so pi doesn't try to execute non-existent tools.
        const piToolCalls = (output.content || []).filter(
          (c: any) => c.type === "toolCall",
        );
        const effectiveReason =
          output.stopReason === "toolUse" && piToolCalls.length === 0
            ? "stop"
            : output.stopReason;

        streamEnded = true;
        stream.push({
          type: "done",
          reason:
            effectiveReason === "toolUse"
              ? "toolUse"
              : effectiveReason === "length"
                ? "length"
                : "stop",
          message: { ...output, stopReason: effectiveReason },
        });
        stream.end();
      }
    } catch (err: any) {
      // The stream may already have a terminal event (e.g. an abort that
      // raced with a later synchronous throw) -- never push a second one.
      if (streamEnded) {
        console.error("[pi-claude-cli] Error after stream already ended:", err);
        return;
      }
      streamEnded = true;
      invalidateContinuation(
        piSessionId,
        cliSessionIdForThisTurn,
        myGeneration,
      );
      // Setup can fail before the event bridge exists (e.g. buildPrompt or
      // spawnClaude throwing synchronously), so this fallback AssistantMessage
      // is built from scratch rather than via bridge.getOutput().
      const errorMessage: AssistantMessage = {
        role: "assistant",
        content: [],
        api: "pi-claude-cli",
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "error",
        errorMessage: err?.message ?? "Unexpected error in streamViaCli",
        timestamp: Date.now(),
      };
      stream.push({ type: "error", reason: "error", error: errorMessage });
      stream.end();
    } finally {
      // Clean up abort listener
      if (options?.signal && abortHandler) {
        options.signal.removeEventListener("abort", abortHandler);
      }
      // Each temp file pair is owned by this request alone (unique paths
      // per call), so cleaning up by the exact path here can never touch
      // another concurrently in-flight request's files.
      cleanupSystemPromptFile(systemPromptFilePath);
      cleanupMcpConfigFiles(options?.mcpConfigPath);
    }
  })();

  return stream;
}
