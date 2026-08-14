/**
 * Process-wide crash/exit backstop.
 *
 * pi hot-reloads this extension by re-importing index.ts on every `/reload`
 * (a fresh module instance each time). Normal teardown happens through pi's
 * `session_shutdown` hook, registered fresh by each runtime instance -- see
 * index.ts. This module exists only for the last-resort path: cleaning up
 * if the host process exits without a clean `session_shutdown` (e.g. a
 * crash).
 *
 * A `process.on("exit", ...)` registered at module scope would accumulate
 * one listener per reload for the life of the host process, since each
 * reload re-evaluates index.ts's top level. setCrashCleanup() avoids that:
 * it installs a single `process.on("exit", ...)` listener at most once for
 * the life of the process (guarded by a flag stored on `process` itself via
 * Symbol.for, so the guard survives module re-evaluation across reloads),
 * and that listener always invokes whichever cleanup was passed to the most
 * recent setCrashCleanup() call. So repeated reloads never add listeners,
 * and the backstop always acts on the current runtime's resources -- never
 * a stale closure over a prior, already-torn-down runtime.
 */

const INSTALLED = Symbol.for("pi-claude-cli.exitBackstop.installed");
const CLEANUP = Symbol.for("pi-claude-cli.exitBackstop.cleanup");

type ProcessWithSlots = NodeJS.Process & {
  [INSTALLED]?: boolean;
  [CLEANUP]?: () => void;
};

/**
 * Point the shared crash backstop at `cleanup`, replacing whatever a prior
 * extension runtime (if any) had registered. Safe to call on every
 * extension load/reload.
 */
export function setCrashCleanup(cleanup: () => void): void {
  const proc = process as ProcessWithSlots;
  proc[CLEANUP] = cleanup;

  if (proc[INSTALLED]) return;
  proc[INSTALLED] = true;

  process.on("exit", () => {
    (process as ProcessWithSlots)[CLEANUP]?.();
  });
}
