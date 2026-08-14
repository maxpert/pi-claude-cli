/**
 * Process manager for spawning and managing Claude CLI subprocesses.
 *
 * Handles subprocess lifecycle: spawn with correct CLI flags, write NDJSON
 * messages to stdin, force-kill after result (CLI hangs bug), and stderr capture.
 * Also provides startup validation for CLI presence and authentication.
 */

import spawn from "cross-spawn";
import { execSync } from "node:child_process";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { killProcessGroup } from "./process-tree.js";

/** The result of spawning a Claude CLI subprocess. */
export interface SpawnClaudeResult {
  /** The spawned ChildProcess with piped stdin/stdout/stderr. */
  proc: ChildProcess;
  /**
   * Path to this request's system prompt temp file, if one was written.
   * The caller owns this file and must pass it to cleanupSystemPromptFile()
   * once its request is done with the subprocess.
   */
  systemPromptFilePath?: string;
}

/**
 * Spawn a Claude CLI subprocess with all required flags for stream-json communication.
 *
 * @param modelId - The model ID to pass via --model flag
 * @param systemPrompt - Optional system prompt appended via --append-system-prompt
 * @param options - Optional cwd, AbortSignal, and effort level
 * @returns The spawned ChildProcess plus the system prompt temp file path (if any)
 */
export function spawnClaude(
  modelId: string,
  systemPrompt?: string,
  options?: {
    cwd?: string;
    signal?: AbortSignal;
    effort?: string;
    mcpConfigPath?: string;
    resumeSessionId?: string;
    newSessionId?: string;
  },
): SpawnClaudeResult {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    modelId,
    "--permission-prompt-tool",
    "stdio",
  ];

  if (options?.resumeSessionId) {
    // Resume an existing session — CLI loads prior conversation from disk
    args.push("--resume", options.resumeSessionId);
  } else if (options?.newSessionId) {
    // First turn: create session with this ID so subsequent turns can --resume it
    args.push("--session-id", options.newSessionId);
  }

  let systemPromptFilePath: string | undefined;
  if (systemPrompt) {
    // Write system prompt to a temp file to avoid ENAMETOOLONG on Windows.
    // Claude CLI's --append-system-prompt accepts a file path or literal text.
    // Unique per call (pid + random id) so concurrent in-flight requests
    // never overwrite each other's system prompt while their subprocess is
    // still reading it.
    systemPromptFilePath = join(
      tmpdir(),
      `pi-claude-cli-sysprompt-${process.pid}-${randomUUID()}.txt`,
    );
    writeFileSync(systemPromptFilePath, systemPrompt, "utf-8");
    pendingSystemPromptFiles.add(systemPromptFilePath);
    args.push("--append-system-prompt", systemPromptFilePath);
  }

  if (options?.effort) {
    args.push("--effort", options.effort);
  }

  if (options?.mcpConfigPath) {
    args.push("--mcp-config", options.mcpConfigPath);
  }

  const proc = spawn("claude", args, {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: options?.cwd ?? process.cwd(),
    // Own process group on POSIX so killProcessGroup() can reach descendants
    // (e.g. the MCP server the CLI spawns) with a single group signal.
    // Windows has no such concept; taskkill /T walks the tree by parent pid
    // regardless of this flag.
    detached: process.platform !== "win32",
  });

  return { proc: proc as ChildProcess, systemPromptFilePath };
}

/** System prompt temp files written by spawnClaude, tracked for process-exit fallback cleanup. */
const pendingSystemPromptFiles = new Set<string>();

/**
 * Remove one request's system prompt temp file.
 *
 * Called with the specific `filePath` returned to that request by
 * spawnClaude, so only the file that request owns is ever deleted — a
 * concurrently in-flight request's system prompt file is untouched. Called
 * with no argument, it is a process-exit fallback that sweeps up any file
 * left behind by a request that never reached its own cleanup (e.g. a
 * crash).
 *
 * Safe to call multiple times, with an untracked path, or when no file
 * exists.
 *
 * @param filePath - The system prompt file to remove; omit to sweep all
 */
export function cleanupSystemPromptFile(filePath?: string): void {
  if (filePath !== undefined) {
    try {
      unlinkSync(filePath);
    } catch {
      // File doesn't exist or already deleted — ignore
    }
    pendingSystemPromptFiles.delete(filePath);
    return;
  }

  for (const file of pendingSystemPromptFiles) {
    try {
      unlinkSync(file);
    } catch {
      // Already removed or never created — ignore
    }
  }
  pendingSystemPromptFiles.clear();
}

/**
 * Write a user message to the subprocess stdin as NDJSON.
 * Does NOT call stdin.end() -- stdin stays open for control_response in Phase 2.
 *
 * Accepts both string (text-only prompt) and array (ContentBlock[] with images)
 * content. JSON.stringify handles both natively. The stream-json protocol
 * supports either format in the content field.
 *
 * @param proc - The Claude subprocess
 * @param prompt - The prompt text or ContentBlock[] to send
 */
export function writeUserMessage(
  proc: ChildProcess,
  prompt: string | any[],
): void {
  const message = {
    type: "user",
    message: {
      role: "user",
      content: prompt,
    },
  };
  proc.stdin!.write(JSON.stringify(message) + "\n");
}

/**
 * Force-kill a subprocess and its process tree (e.g. an MCP server the
 * Claude CLI spawned) immediately via SIGKILL.
 * No-ops if the process is already dead (killed or exited).
 * Cross-platform safe: Node.js treats SIGKILL as forceful termination on Windows.
 * Cancels any pending cleanupProcess() grace-period timer for this process.
 *
 * @param proc - The subprocess to force-kill
 */
export function forceKillProcess(proc: ChildProcess): void {
  clearCleanupTimer(proc);
  if (proc.killed || proc.exitCode !== null) return;
  if (proc.pid !== undefined) {
    killProcessGroup(proc.pid, "SIGKILL");
  }
  proc.kill("SIGKILL");
}

/** Registry of active subprocesses for cleanup on teardown. */
const activeProcesses = new Set<ChildProcess>();

/**
 * Register a subprocess in the global process registry.
 * The process is automatically removed from the registry when it exits.
 *
 * @param proc - The subprocess to track
 */
export function registerProcess(proc: ChildProcess): void {
  activeProcesses.add(proc);
  proc.on("exit", () => activeProcesses.delete(proc));
}

/**
 * Force-kill all registered subprocesses and clear the registry.
 * Safe to call multiple times -- no-ops on already-dead processes.
 */
export function killAllProcesses(): void {
  for (const proc of activeProcesses) {
    forceKillProcess(proc);
  }
  activeProcesses.clear();
}

/** Pending cleanupProcess() grace-period timers, keyed by process so a
 * later, faster teardown path (abort, timeout, break-early, shutdown) can
 * cancel a still-pending one instead of leaving it to fire redundantly. */
const cleanupTimers = new Map<ChildProcess, ReturnType<typeof setTimeout>>();

function clearCleanupTimer(proc: ChildProcess): void {
  const timer = cleanupTimers.get(proc);
  if (timer !== undefined) {
    clearTimeout(timer);
    cleanupTimers.delete(proc);
  }
}

/**
 * Force-kill the subprocess after a 500ms grace period.
 * The Claude CLI hangs after emitting the result message (known bug).
 * Brief grace period allows final stdout flushing before force-kill.
 *
 * The timer is unref'd so it never holds the event loop open on its own,
 * and is cancelled if forceKillProcess(proc) runs through any other path
 * (abort, inactivity timeout, break-early, or process teardown) before it
 * fires.
 *
 * @param proc - The Claude subprocess to clean up
 */
export function cleanupProcess(proc: ChildProcess): void {
  clearCleanupTimer(proc);
  const timer = setTimeout(() => {
    cleanupTimers.delete(proc);
    forceKillProcess(proc);
  }, 500);
  timer.unref();
  cleanupTimers.set(proc, timer);
}

/** Maximum accumulated stderr size kept for error messages; a misbehaving or
 * looping subprocess must not be able to grow this buffer unbounded. */
const MAX_STDERR_LENGTH = 64 * 1024;
const STDERR_TRUNCATION_MARKER = "…[stderr truncated]…";

/**
 * Attach a data listener to stderr and accumulate output into a buffer,
 * bounded to MAX_STDERR_LENGTH (keeping the most recent output, since the
 * final error is usually the most relevant part).
 *
 * @param proc - The Claude subprocess
 * @returns A function that returns the accumulated stderr string
 */
export function captureStderr(proc: ChildProcess): () => string {
  let buffer = "";
  proc.stderr!.on("data", (data: Buffer) => {
    buffer += data.toString();
    if (buffer.length > MAX_STDERR_LENGTH) {
      buffer = STDERR_TRUNCATION_MARKER + buffer.slice(-MAX_STDERR_LENGTH);
    }
  });
  return () => buffer;
}

/**
 * Validate that the Claude CLI is installed and on PATH.
 * Throws with install instructions if not found.
 */
export function validateCliPresence(): void {
  try {
    execSync("claude --version", { stdio: "pipe", timeout: 5000 });
  } catch {
    throw new Error(
      "Claude Code CLI not found. Install it: npm install -g @anthropic-ai/claude-code\n" +
        "Then authenticate: claude auth login",
    );
  }
}

/**
 * Validate that the Claude CLI is authenticated.
 * Returns false and warns if not authenticated.
 *
 * @returns true if authenticated, false otherwise
 */
export function validateCliAuth(): boolean {
  try {
    execSync("claude auth status", { stdio: "pipe", timeout: 5000 });
    return true;
  } catch {
    console.warn(
      "[pi-claude-cli] Claude CLI is not authenticated. " +
        "Run 'claude auth login' to authenticate.",
    );
    return false;
  }
}
