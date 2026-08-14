import { describe, it, expect, vi } from "vitest";
import { setCrashCleanup } from "../src/process-lifecycle";

describe("setCrashCleanup", () => {
  it("installs at most one process 'exit' listener even when called many times", () => {
    const before = process.listenerCount("exit");

    for (let i = 0; i < 10; i++) {
      setCrashCleanup(() => {});
    }

    expect(process.listenerCount("exit") - before).toBeLessThanOrEqual(1);
  });

  it("the exit listener always invokes the most recently registered cleanup, never a stale one from an earlier call", () => {
    const stale = vi.fn();
    const current = vi.fn();

    setCrashCleanup(stale);
    setCrashCleanup(current); // simulates a reload replacing the runtime

    process.emit("exit", 0 as unknown as never);

    expect(current).toHaveBeenCalledTimes(1);
    expect(stale).not.toHaveBeenCalled();
  });

  it("repointing the backstop to a new cleanup does not add a second listener", () => {
    const before = process.listenerCount("exit");

    setCrashCleanup(() => {});
    const afterFirst = process.listenerCount("exit");
    setCrashCleanup(() => {}); // simulates a second reload
    const afterSecond = process.listenerCount("exit");

    expect(afterFirst - before).toBeLessThanOrEqual(1);
    expect(afterSecond).toBe(afterFirst);
  });
});
