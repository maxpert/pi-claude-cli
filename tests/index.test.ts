import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type {
  ProviderConfig,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";

// This suite enforces the modernization from the legacy @mariozechner/pi-ai +
// @mariozechner/pi-coding-agent APIs (0.52.x) to the installed
// @earendil-works/pi-ai + @earendil-works/pi-coding-agent APIs (0.84.x).
// Real types from the new packages are imported directly so assertions are
// checked against the actual upstream contract, not a hand-rolled copy.

const ROOT_DIR = join(__dirname, "..");
const SRC_DIR = join(ROOT_DIR, "src");
const INDEX_FILE = join(ROOT_DIR, "index.ts");

function readAllSourceFiles(): { path: string; content: string }[] {
  const srcFiles = readdirSync(SRC_DIR).filter((f) => f.endsWith(".ts"));
  return [
    { path: "index.ts", content: readFileSync(INDEX_FILE, "utf-8") },
    ...srcFiles.map((f) => ({
      path: `src/${f}`,
      content: readFileSync(join(SRC_DIR, f), "utf-8"),
    })),
  ];
}

/** Base ExtensionAPI mock shape shared across describe blocks in this file. */
function createMockPi(overrides: Record<string, unknown> = {}) {
  return {
    registerProvider: vi.fn(),
    on: vi.fn(),
    getAllTools: vi.fn(() => []),
    getActiveTools: vi.fn(() => []),
    setActiveTools: vi.fn(),
    ...overrides,
  } as any;
}

describe("migration: @earendil-works imports replace @mariozechner", () => {
  it("no source file imports from the legacy @mariozechner scope", () => {
    for (const { path, content } of readAllSourceFiles()) {
      expect(content, `${path} still imports from @mariozechner`).not.toMatch(
        /@mariozechner\//,
      );
    }
  });

  it("index.ts imports ExtensionAPI from @earendil-works/pi-coding-agent", () => {
    const content = readFileSync(INDEX_FILE, "utf-8");
    expect(content).toMatch(/from ["']@earendil-works\/pi-coding-agent["']/);
  });

  it("does not depend on the deprecated pi-ai compat/api-registry entrypoint", () => {
    // @earendil-works/pi-ai/compat is documented as "the api-registry" —
    // a temporary shim preserving the old global stream()/registerApiProvider()
    // surface. Providers that supply streamSimple() directly (as this extension
    // does) never need it; depending on it anyway is exactly the "custom API
    // registry" coupling the modernization must remove.
    for (const { path, content } of readAllSourceFiles()) {
      expect(
        content,
        `${path} depends on the deprecated /compat entrypoint`,
      ).not.toMatch(/@earendil-works\/pi-ai\/compat/);
    }
  });

  it("provider.ts and event-bridge.ts import streaming types from @earendil-works/pi-ai", () => {
    const providerContent = readFileSync(join(SRC_DIR, "provider.ts"), "utf-8");
    const bridgeContent = readFileSync(
      join(SRC_DIR, "event-bridge.ts"),
      "utf-8",
    );
    expect(providerContent).toMatch(/from ["']@earendil-works\/pi-ai["']/);
    expect(bridgeContent).toMatch(/from ["']@earendil-works\/pi-ai["']/);
  });
});

describe("extension registration against the real ExtensionAPI contract", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("registers a provider without throwing or logging a custom-API-registry error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mockPi = createMockPi();

    const mod = await import("../index");
    expect(() => mod.default(mockPi)).not.toThrow();

    expect(mockPi.registerProvider).toHaveBeenCalledTimes(1);

    const loggedMessages = [...errorSpy.mock.calls, ...warnSpy.mock.calls]
      .flat()
      .map((v) => String(v));
    for (const message of loggedMessages) {
      expect(message).not.toMatch(
        /unknown api|api.?registry|no.*provider.*registered/i,
      );
    }

    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("registers a provider config that structurally satisfies the real ProviderConfig type", async () => {
    const mockPi = createMockPi();
    const mod = await import("../index");
    mod.default(mockPi);

    const [name, config]: [string, ProviderConfig] =
      mockPi.registerProvider.mock.calls[0];

    expect(typeof name).toBe("string");
    // Per ProviderConfig's own docs, baseUrl/apiKey/api are required when models are defined.
    expect(typeof config.baseUrl).toBe("string");
    expect(typeof config.apiKey).toBe("string");
    expect(typeof config.api).toBe("string");
    expect(typeof config.streamSimple).toBe("function");
    expect(Array.isArray(config.models)).toBe(true);
  });

  it("exposes native provider models that are globally selectable (valid ProviderModelConfig entries)", async () => {
    const mockPi = createMockPi();
    const mod = await import("../index");
    mod.default(mockPi);

    const [, config]: [string, ProviderConfig] =
      mockPi.registerProvider.mock.calls[0];
    const models = config.models as ProviderModelConfig[];

    // pi's /model picker and --list-models enumerate config.models directly —
    // for a model to be globally selectable it must satisfy every required
    // field on the real ProviderModelConfig contract.
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
      expect(typeof model.id).toBe("string");
      expect(model.id.length).toBeGreaterThan(0);
      expect(typeof model.name).toBe("string");
      expect(typeof model.reasoning).toBe("boolean");
      expect(Array.isArray(model.input)).toBe(true);
      expect(model.cost).toBeDefined();
      expect(typeof model.contextWindow).toBe("number");
      expect(typeof model.maxTokens).toBe("number");
    }
  });

  it("registers a session_start handler", async () => {
    const mockPi = createMockPi();
    const mod = await import("../index");
    mod.default(mockPi);

    const sessionStartCall = mockPi.on.mock.calls.find(
      (call: unknown[]) => call[0] === "session_start",
    );
    expect(sessionStartCall).toBeDefined();
    expect(typeof sessionStartCall[1]).toBe("function");
  });
});

describe("tool schemas are computed dynamically per turn, not cached once", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doMock("../src/provider.js", () => ({
      streamViaCli: vi.fn(() => ({ push: vi.fn(), end: vi.fn() })),
    }));
    vi.doMock("../src/mcp-config.js", () => ({
      getCustomToolDefs: vi.fn((tools: any[] | undefined) =>
        (tools ?? []).map((t: any) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.parameters,
        })),
      ),
      writeMcpConfig: vi.fn(
        (defs: unknown[]) => `/tmp/mcp-config-${defs.length}-tools.json`,
      ),
      cleanupMcpConfigFiles: vi.fn(),
    }));
  });

  it("recomputes the MCP tool schema config from context.tools when the active tool set changes between turns", async () => {
    const toolsTurn1 = [{ name: "search", description: "d1", parameters: {} }];
    const toolsTurn2 = [
      { name: "search", description: "d1", parameters: {} },
      { name: "deploy", description: "d2", parameters: {} },
    ];

    const mockPi = createMockPi();

    const mod = await import("../index");
    mod.default(mockPi);

    const { streamViaCli } = await import("../src/provider.js");
    const { writeMcpConfig } = await import("../src/mcp-config.js");

    const [, config] = mockPi.registerProvider.mock.calls[0];

    // Turn 1: this request's Context carries one active custom tool.
    config.streamSimple(
      { id: "claude-x" } as any,
      { messages: [], tools: toolsTurn1 } as any,
      {},
    );
    // Turn 2: a different custom tool is active for this request.
    config.streamSimple(
      { id: "claude-x" } as any,
      { messages: [], tools: toolsTurn2 } as any,
      {},
    );

    // A stale, resolve-once cache would call writeMcpConfig a single time and
    // reuse that path forever, silently hiding tools active after turn 1.
    expect(writeMcpConfig).toHaveBeenCalledTimes(2);

    const firstMcpConfigPath = (streamViaCli as any).mock.calls[0][2]
      .mcpConfigPath;
    const secondMcpConfigPath = (streamViaCli as any).mock.calls[1][2]
      .mcpConfigPath;
    expect(secondMcpConfigPath).not.toBe(firstMcpConfigPath);
  });

  it("derives the schema from context.tools, not pi's full tool registry", async () => {
    const mockPi = createMockPi({
      // The full registry includes a tool that is NOT active for this turn.
      getAllTools: vi.fn(() => [
        { name: "search", description: "d1", parameters: {} },
        { name: "inactive-heavy-tool", description: "d2", parameters: {} },
      ]),
    });

    const mod = await import("../index");
    mod.default(mockPi);

    const { getCustomToolDefs } = await import("../src/mcp-config.js");
    const [, config] = mockPi.registerProvider.mock.calls[0];

    const activeTools = [{ name: "search", description: "d1", parameters: {} }];
    config.streamSimple(
      { id: "claude-x" } as any,
      { messages: [], tools: activeTools } as any,
      {},
    );

    // getCustomToolDefs must be called with this request's own context.tools
    // — never with pi.getAllTools(), which would include inactive tools and
    // produce a stale schema advertising tools the CLI subprocess wasn't
    // actually granted for this turn.
    expect(getCustomToolDefs).toHaveBeenCalledWith(activeTools);
    expect(mockPi.getAllTools).not.toHaveBeenCalled();
  });
});

describe("built-in tool activation on session_start: exact union behavior", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  async function fireSessionStart(mockPi: any) {
    const mod = await import("../index");
    mod.default(mockPi);
    const sessionStartCall = mockPi.on.mock.calls.find(
      (call: unknown[]) => call[0] === "session_start",
    );
    expect(sessionStartCall).toBeDefined();
    const handler = sessionStartCall[1] as (
      event: unknown,
      ctx: unknown,
    ) => unknown;
    await handler({ type: "session_start", reason: "new" }, {});
  }

  it("unions the currently active tools with only the registered built-ins this bridge can map", async () => {
    const mockPi = createMockPi({
      getAllTools: vi.fn(() => [
        { name: "read", description: "", parameters: {} },
        { name: "write", description: "", parameters: {} },
        { name: "custom-heavy-tool", description: "", parameters: {} },
      ]),
      getActiveTools: vi.fn(() => ["custom-heavy-tool"]),
    });

    await fireSessionStart(mockPi);

    expect(mockPi.setActiveTools).toHaveBeenCalledTimes(1);
    const activated: string[] = mockPi.setActiveTools.mock.calls[0][0];

    // Preserves the pre-existing active (e.g. dynamically-scoped custom) tool.
    expect(activated).toContain("custom-heavy-tool");
    // Unions in only the registered built-ins this bridge can actually
    // emit/map as native Claude CLI tool calls — not every registered tool.
    expect(activated).toContain("read");
    expect(activated).toContain("write");
    expect(activated).toHaveLength(3);
  });

  it("does not activate a custom tool just because it is registered", async () => {
    const mockPi = createMockPi({
      getAllTools: vi.fn(() => [
        { name: "read", description: "", parameters: {} },
        { name: "deploy", description: "", parameters: {} },
      ]),
    });

    await fireSessionStart(mockPi);

    const activated: string[] = mockPi.setActiveTools.mock.calls[0][0];
    expect(activated).not.toContain("deploy");
  });

  it("does not activate ls, since this bridge has no Claude CLI-native mapping for it", async () => {
    const mockPi = createMockPi({
      getAllTools: vi.fn(() => [
        { name: "read", description: "", parameters: {} },
        { name: "ls", description: "", parameters: {} },
      ]),
    });

    await fireSessionStart(mockPi);

    const activated: string[] = mockPi.setActiveTools.mock.calls[0][0];
    expect(activated).toContain("read");
    expect(activated).not.toContain("ls");
  });

  it("activates all 6 bridge built-ins when registered, and nothing else", async () => {
    const mockPi = createMockPi({
      getAllTools: vi.fn(() => [
        { name: "read", description: "", parameters: {} },
        { name: "write", description: "", parameters: {} },
        { name: "edit", description: "", parameters: {} },
        { name: "bash", description: "", parameters: {} },
        { name: "grep", description: "", parameters: {} },
        { name: "find", description: "", parameters: {} },
      ]),
    });

    await fireSessionStart(mockPi);

    const activated: string[] = mockPi.setActiveTools.mock.calls[0][0];
    expect(new Set(activated)).toEqual(
      new Set(["read", "write", "edit", "bash", "grep", "find"]),
    );
  });

  it("does not duplicate a built-in that is both already active and registered", async () => {
    const mockPi = createMockPi({
      getAllTools: vi.fn(() => [
        { name: "read", description: "", parameters: {} },
      ]),
      getActiveTools: vi.fn(() => ["read"]),
    });

    await fireSessionStart(mockPi);

    const activated: string[] = mockPi.setActiveTools.mock.calls[0][0];
    expect(activated.filter((name) => name === "read")).toHaveLength(1);
  });

  it("does not call setActiveTools when no bridge built-ins are registered", async () => {
    const mockPi = createMockPi({
      getAllTools: vi.fn(() => [
        { name: "custom-only-tool", description: "", parameters: {} },
      ]),
    });

    await fireSessionStart(mockPi);

    expect(mockPi.setActiveTools).not.toHaveBeenCalled();
  });

  it("does not throw and does not call setActiveTools when the tool registry is not ready yet", async () => {
    const mockPi = createMockPi({
      getAllTools: vi.fn(() => undefined),
    });

    await expect(fireSessionStart(mockPi)).resolves.not.toThrow();
    expect(mockPi.setActiveTools).not.toHaveBeenCalled();
  });

  it("warns but does not throw if getAllTools/getActiveTools/setActiveTools fail", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mockPi = createMockPi({
      getAllTools: vi.fn(() => {
        throw new Error("registry not ready");
      }),
    });

    await expect(fireSessionStart(mockPi)).resolves.not.toThrow();
    expect(warnSpy).toHaveBeenCalled();

    warnSpy.mockRestore();
  });
});

describe("process-wide exit listener stays singular across repeated reloads", () => {
  beforeEach(() => {
    vi.resetModules();
    // checkCliStartup() otherwise shells out to the real `claude` CLI on
    // every reload -- mocked here so the loop below exercises the reload
    // path itself, not real subprocess latency.
    vi.doMock("../src/process-manager.js", () => ({
      validateCliPresence: vi.fn(),
      validateCliAuth: vi.fn(() => true),
      killAllProcesses: vi.fn(),
      cleanupSystemPromptFile: vi.fn(),
    }));
  });

  it("caps the process 'exit' listener count at 1 regardless of how many times the extension is imported and instantiated", async () => {
    // Simulates repeated `/reload`: pi re-imports index.ts fresh each time
    // (see src/process-lifecycle.ts) and re-invokes the factory it exports.
    for (let i = 0; i < 25; i++) {
      vi.resetModules();
      vi.doMock("../src/process-manager.js", () => ({
        validateCliPresence: vi.fn(),
        validateCliAuth: vi.fn(() => true),
        killAllProcesses: vi.fn(),
        cleanupSystemPromptFile: vi.fn(),
      }));
      const mod = await import("../index");
      mod.default(createMockPi());
    }

    expect(process.listenerCount("exit")).toBeLessThanOrEqual(1);
  });

  it("registers a session_shutdown handler for normal per-session cleanup", async () => {
    const mockPi = createMockPi();
    const mod = await import("../index");
    mod.default(mockPi);

    const sessionShutdownCall = mockPi.on.mock.calls.find(
      (call: unknown[]) => call[0] === "session_shutdown",
    );
    expect(sessionShutdownCall).toBeDefined();
    expect(typeof sessionShutdownCall[1]).toBe("function");
  });
});

describe("session_shutdown performs the same cleanup as the crash backstop", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("invoking the registered session_shutdown handler kills subprocesses, sweeps temp files, and drops continuation state", async () => {
    const killAllProcesses = vi.fn();
    const cleanupSystemPromptFile = vi.fn();
    const cleanupMcpConfigFiles = vi.fn();
    const clearAllContinuationState = vi.fn();

    vi.doMock("../src/process-manager.js", () => ({
      validateCliPresence: vi.fn(),
      validateCliAuth: vi.fn(() => true),
      killAllProcesses,
      cleanupSystemPromptFile,
    }));
    vi.doMock("../src/mcp-config.js", () => ({
      getCustomToolDefs: vi.fn(() => []),
      writeMcpConfig: vi.fn(),
      cleanupMcpConfigFiles,
    }));
    vi.doMock("../src/session-continuity.js", () => ({
      clearAllContinuationState,
    }));

    const mockPi = createMockPi();
    const mod = await import("../index");
    mod.default(mockPi);

    const sessionShutdownCall = mockPi.on.mock.calls.find(
      (call: unknown[]) => call[0] === "session_shutdown",
    );
    expect(sessionShutdownCall).toBeDefined();
    await sessionShutdownCall[1]({ reason: "quit" }, {});

    expect(killAllProcesses).toHaveBeenCalledTimes(1);
    expect(cleanupMcpConfigFiles).toHaveBeenCalledTimes(1);
    expect(cleanupSystemPromptFile).toHaveBeenCalledTimes(1);
    expect(clearAllContinuationState).toHaveBeenCalledTimes(1);
  });

  it("reason 'reload' also drops continuation state -- the same runtime-teardown path as quit", async () => {
    const clearAllContinuationState = vi.fn();

    vi.doMock("../src/process-manager.js", () => ({
      validateCliPresence: vi.fn(),
      validateCliAuth: vi.fn(() => true),
      killAllProcesses: vi.fn(),
      cleanupSystemPromptFile: vi.fn(),
    }));
    vi.doMock("../src/mcp-config.js", () => ({
      getCustomToolDefs: vi.fn(() => []),
      writeMcpConfig: vi.fn(),
      cleanupMcpConfigFiles: vi.fn(),
    }));
    vi.doMock("../src/session-continuity.js", () => ({
      clearAllContinuationState,
    }));

    const mockPi = createMockPi();
    const mod = await import("../index");
    mod.default(mockPi);

    const sessionShutdownCall = mockPi.on.mock.calls.find(
      (call: unknown[]) => call[0] === "session_shutdown",
    );
    await sessionShutdownCall[1]({ reason: "reload" }, {});

    expect(clearAllContinuationState).toHaveBeenCalledTimes(1);
  });
});

describe("no secret or credential leakage during registration", () => {
  it("does not log anything resembling an API key or bearer token", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const mockPi = createMockPi();

    const mod = await import("../index");
    mod.default(mockPi);

    const allLogs = [
      ...logSpy.mock.calls,
      ...warnSpy.mock.calls,
      ...errorSpy.mock.calls,
    ]
      .flat()
      .map((v) => String(v));

    const secretPattern =
      /sk-[a-zA-Z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{10,}|(api[_-]?key)\s*[:=]\s*['"]?[A-Za-z0-9._-]{10,}/i;
    for (const line of allLogs) {
      expect(line).not.toMatch(secretPattern);
    }

    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

describe("startup and per-request checks stay non-blocking (warn, don't throw)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("still registers a provider when the Claude CLI is not on PATH", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("../src/process-manager.js", () => ({
      validateCliPresence: vi.fn(() => {
        throw new Error("Claude Code CLI not found");
      }),
      validateCliAuth: vi.fn(),
      killAllProcesses: vi.fn(),
      cleanupSystemPromptFile: vi.fn(),
    }));

    const mockPi = createMockPi();
    const mod = await import("../index");
    expect(() => mod.default(mockPi)).not.toThrow();

    expect(mockPi.registerProvider).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalled();

    warnSpy.mockRestore();
  });

  it("falls back to no MCP config when custom tool discovery throws, without breaking streamSimple", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const streamViaCli = vi.fn(() => ({ push: vi.fn(), end: vi.fn() }));
    vi.doMock("../src/provider.js", () => ({ streamViaCli }));
    vi.doMock("../src/mcp-config.js", () => ({
      getCustomToolDefs: vi.fn(() => {
        throw new Error("tool registry not ready");
      }),
      writeMcpConfig: vi.fn(),
      cleanupMcpConfigFiles: vi.fn(),
    }));

    const mockPi = createMockPi();
    const mod = await import("../index");
    mod.default(mockPi);

    const [, config] = mockPi.registerProvider.mock.calls[0];
    expect(() =>
      config.streamSimple(
        { id: "claude-x" } as any,
        { messages: [] } as any,
        {},
      ),
    ).not.toThrow();

    expect(streamViaCli).toHaveBeenCalledTimes(1);
    expect(
      (streamViaCli.mock.calls[0] as any)[2].mcpConfigPath,
    ).toBeUndefined();
    expect(warnSpy).toHaveBeenCalled();

    warnSpy.mockRestore();
  });

  it("logs and does not throw when registerProvider itself fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const mockPi = createMockPi({
      registerProvider: vi.fn(() => {
        throw new Error("registry unavailable");
      }),
    });

    const mod = await import("../index");
    expect(() => mod.default(mockPi)).not.toThrow();
    expect(errorSpy).toHaveBeenCalled();

    errorSpy.mockRestore();
  });
});
