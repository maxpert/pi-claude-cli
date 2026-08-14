/**
 * Cross-platform process-tree termination.
 *
 * The Claude CLI subprocess spawns its own children (e.g. the MCP server
 * that exposes custom pi tools, started via `--mcp-config` -- see
 * mcp-config.ts). Signalling only the direct child leaves those
 * grandchildren orphaned. This module kills the whole tree rooted at a pid.
 */

import spawn from "cross-spawn";

/**
 * Send `signal` to every process in the tree rooted at `pid`.
 *
 * POSIX: `pid` must be the leader of its own process group (spawn the
 * subprocess with `detached: true` -- see spawnClaude). Any child it spawns
 * without creating its own group inherits that group, so
 * `process.kill(-pid, signal)` reaches the whole tree in one call. Errors
 * (already dead, not a group leader, no permission) are swallowed -- the
 * caller still signals `pid` directly as well.
 *
 * Windows has no POSIX process groups; `taskkill /T` walks the tree by
 * parent pid instead, independent of the `detached` option. It is spawned
 * via argv (no `shell: true`), so `pid` -- always a number here -- is never
 * interpolated into a shell string.
 *
 * @param pid - The root pid of the process tree to kill
 * @param signal - The signal to send (POSIX only; Windows taskkill /F is
 *   always a forceful kill regardless of `signal`)
 */
export function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
      stdio: "ignore",
    });
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    // Group already gone, pid was never a group leader, or no permission --
    // the caller's direct kill of pid itself still covers that one process.
  }
}
