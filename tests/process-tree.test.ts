import { describe, it, expect, vi, afterEach } from "vitest";
import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

// Mock cross-spawn only for the Windows taskkill branch, so it can be
// asserted on without actually shelling out. The POSIX branch below uses
// the real process.kill / real spawned processes.
vi.mock("cross-spawn", () => ({
  default: vi.fn(),
}));

import spawn from "cross-spawn";
import { killProcessGroup } from "../src/process-tree";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("killProcessGroup (mocked platform branches)", () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
    vi.clearAllMocks();
  });

  it("on win32, kills the tree via taskkill /pid /t /f passed as argv, never a shell string", () => {
    Object.defineProperty(process, "platform", { value: "win32" });

    killProcessGroup(4242, "SIGKILL");

    expect(spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, options] = (spawn as any).mock.calls[0];
    expect(cmd).toBe("taskkill");
    // argv array, not a single interpolated command string -- pid can never
    // break out into a shell command this way.
    expect(args).toEqual(["/pid", "4242", "/t", "/f"]);
    expect(options?.shell).not.toBe(true);
  });

  it("on POSIX, signals the negative pid (the whole process group) with the requested signal", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);

    killProcessGroup(777, "SIGTERM");

    expect(killSpy).toHaveBeenCalledWith(-777, "SIGTERM");
    killSpy.mockRestore();
  });

  it("on POSIX, swallows errors from an already-dead or nonexistent process group", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });

    expect(() => killProcessGroup(999999, "SIGKILL")).not.toThrow();
    killSpy.mockRestore();
  });
});

describe("killProcessGroup (real process tree)", () => {
  let child: ChildProcess | undefined;

  afterEach(() => {
    if (child?.pid !== undefined && isAlive(child.pid)) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    child = undefined;
  });

  it.skipIf(process.platform === "win32")(
    "kills a real child and its real grandchild process",
    async () => {
      // Mirrors production: the Claude CLI (child) spawns its own MCP
      // server (grandchild) without creating its own process group, so it
      // inherits the child's group -- exactly like mcp-config.ts's server.
      const script = `
        const { spawn } = require("node:child_process");
        const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
        grandchild.on("spawn", () => {
          process.stdout.write(JSON.stringify({ grandchildPid: grandchild.pid }) + "\\n");
        });
      `;

      child = nodeSpawn(process.execPath, ["-e", script], {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });

      const grandchildPid = await new Promise<number>((resolve, reject) => {
        let buf = "";
        child!.stdout!.on("data", (data: Buffer) => {
          buf += data.toString();
          const line = buf.split("\n").find((l) => l.trim().startsWith("{"));
          if (line) resolve(JSON.parse(line).grandchildPid);
        });
        child!.on("error", reject);
      });

      expect(isAlive(child.pid!)).toBe(true);
      expect(isAlive(grandchildPid)).toBe(true);

      killProcessGroup(child.pid!, "SIGKILL");

      await vi.waitFor(
        () => {
          expect(isAlive(child!.pid!)).toBe(false);
          expect(isAlive(grandchildPid)).toBe(false);
        },
        { timeout: 3000, interval: 50 },
      );
    },
  );
});
