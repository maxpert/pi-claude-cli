import { describe, it, expect, vi, beforeEach } from "vitest";

// Hoist mock references so they survive vi.mock hoisting
const mocks = vi.hoisted(() => ({
  writeFileSync: vi.fn(),
  unlinkSync: vi.fn(),
  tmpdir: vi.fn(() => "/tmp"),
}));

// Mock node:fs writeFileSync/unlinkSync to avoid disk I/O
vi.mock("node:fs", () => ({
  writeFileSync: mocks.writeFileSync,
  unlinkSync: mocks.unlinkSync,
}));

// Mock node:os tmpdir
vi.mock("node:os", () => ({
  tmpdir: mocks.tmpdir,
}));

import {
  getCustomToolDefs,
  writeMcpConfig,
  cleanupMcpConfigFiles,
} from "../src/mcp-config";
import type { McpToolDef } from "../src/mcp-config";

const BUILT_IN_TOOLS = [
  { name: "read", description: "Read file", parameters: { type: "object" } },
  { name: "write", description: "Write file", parameters: { type: "object" } },
  { name: "edit", description: "Edit file", parameters: { type: "object" } },
  { name: "bash", description: "Run bash", parameters: { type: "object" } },
  { name: "grep", description: "Search", parameters: { type: "object" } },
  { name: "find", description: "Find files", parameters: { type: "object" } },
];

describe("getCustomToolDefs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("filters out all 6 built-in tools and returns only custom tools", () => {
    const tools = [
      ...BUILT_IN_TOOLS,
      {
        name: "search",
        description: "Custom search tool",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
        },
      },
      {
        name: "deploy",
        description: "Deploy app",
        parameters: {
          type: "object",
          properties: { target: { type: "string" } },
        },
      },
    ] as any;

    const result = getCustomToolDefs(tools);

    expect(result).toHaveLength(2);
    expect(result[0].name).toBe("search");
    expect(result[1].name).toBe("deploy");
  });

  it("returns empty array when all tools are built-in", () => {
    const result = getCustomToolDefs(BUILT_IN_TOOLS as any);
    expect(result).toEqual([]);
  });

  it("routes ls through the generic custom-tool MCP path, since it has no Claude CLI-native equivalent", () => {
    const tools = [
      ...BUILT_IN_TOOLS,
      { name: "ls", description: "List directory", parameters: {} },
    ] as any;

    const result = getCustomToolDefs(tools);

    // Claude CLI has no built-in "ls" tool (only Read/Write/Edit/Bash/Grep/
    // Glob — see tool-mapping.ts), so if pi's own "ls" is active it must be
    // exposed like any other custom tool for the CLI to be able to call it
    // at all; pi executes the resulting toolCall exactly like "search" or
    // "deploy" below.
    expect(result.find((t) => t.name === "ls")).toBeDefined();
  });

  it("includes custom tool with correct name, description, inputSchema from parameters", () => {
    const customParams = {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        limit: { type: "number" },
      },
      required: ["query"],
    };

    const tools = [
      {
        name: "custom_search",
        description: "Search the codebase",
        parameters: customParams,
      },
    ] as any;

    const result = getCustomToolDefs(tools);

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("custom_search");
    expect(result[0].description).toBe("Search the codebase");
    expect(result[0].inputSchema).toBe(customParams);
  });

  it("handles an empty tools array", () => {
    expect(getCustomToolDefs([])).toEqual([]);
  });

  it("returns empty array when tools is undefined (no active-context tools)", () => {
    expect(getCustomToolDefs(undefined)).toEqual([]);
  });

  it("returns empty array when tools is not an array", () => {
    expect(getCustomToolDefs(null as any)).toEqual([]);
  });
});

describe("writeMcpConfig", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tmpdir.mockReturnValue("/tmp");
  });

  it("writes schema file to tmpdir with correct content (JSON array of tool defs)", () => {
    const toolDefs: McpToolDef[] = [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ];

    writeMcpConfig(toolDefs);

    // First writeFileSync call is the schema file
    const schemaCall = mocks.writeFileSync.mock.calls[0];
    expect(schemaCall[0]).toMatch(/pi-claude-mcp-schemas/);
    expect(JSON.parse(schemaCall[1])).toEqual(toolDefs);
  });

  it("writes config file to tmpdir with mcpServers.custom-tools entry", () => {
    const toolDefs: McpToolDef[] = [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ];

    writeMcpConfig(toolDefs);

    // Second writeFileSync call is the config file
    const configCall = mocks.writeFileSync.mock.calls[1];
    const config = JSON.parse(configCall[1]);
    expect(config).toHaveProperty("mcpServers");
    expect(config.mcpServers).toHaveProperty("custom-tools");
  });

  it("config uses 'command': 'node' format (not 'type': 'http')", () => {
    const toolDefs: McpToolDef[] = [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ];

    writeMcpConfig(toolDefs);

    const configCall = mocks.writeFileSync.mock.calls[1];
    const config = JSON.parse(configCall[1]);
    const server = config.mcpServers["custom-tools"];

    expect(server.command).toBe("node");
    expect(server).not.toHaveProperty("type");
  });

  it("config args include path to mcp-schema-server.cjs and schema file path", () => {
    const toolDefs: McpToolDef[] = [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ];

    writeMcpConfig(toolDefs);

    const configCall = mocks.writeFileSync.mock.calls[1];
    const config = JSON.parse(configCall[1]);
    const server = config.mcpServers["custom-tools"];

    expect(server.args).toHaveLength(2);
    // First arg should be the server .cjs path (normalize separators for Windows)
    expect(server.args[0].replace(/\\/g, "/")).toContain(
      "mcp-schema-server.cjs",
    );
    // Second arg should be the schema file path
    expect(server.args[1]).toMatch(/pi-claude-mcp-schemas/);
  });

  it("returns the config file path", () => {
    const toolDefs: McpToolDef[] = [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ];

    const result = writeMcpConfig(toolDefs);

    expect(result).toMatch(/pi-claude-mcp-config/);
    expect(result).toMatch(/\.json$/);
  });

  it("gives each call a unique schema and config path, even with identical toolDefs", () => {
    const toolDefs: McpToolDef[] = [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object" },
      },
    ];

    const firstConfigPath = writeMcpConfig(toolDefs);
    const secondConfigPath = writeMcpConfig(toolDefs);

    // Distinct config paths mean a stale/in-flight subprocess reading the
    // first turn's schema file is never clobbered by a later turn's write.
    expect(secondConfigPath).not.toBe(firstConfigPath);

    const firstSchemaPath = JSON.parse(mocks.writeFileSync.mock.calls[1][1])
      .mcpServers["custom-tools"].args[1];
    const secondSchemaPath = JSON.parse(mocks.writeFileSync.mock.calls[3][1])
      .mcpServers["custom-tools"].args[1];
    expect(secondSchemaPath).not.toBe(firstSchemaPath);
  });
});

describe("cleanupMcpConfigFiles", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tmpdir.mockReturnValue("/tmp");
  });

  it("unlinks both files of the pair for the given config path", () => {
    const toolDefs: McpToolDef[] = [
      { name: "search", description: "Search", inputSchema: {} },
    ];
    const configPath = writeMcpConfig(toolDefs);
    const schemaPath = JSON.parse(mocks.writeFileSync.mock.calls[1][1])
      .mcpServers["custom-tools"].args[1];

    cleanupMcpConfigFiles(configPath);

    const unlinkedPaths = mocks.unlinkSync.mock.calls.map((call) => call[0]);
    expect(unlinkedPaths).toContain(configPath);
    expect(unlinkedPaths).toContain(schemaPath);
  });

  it("sweeps every pair still pending when called with no argument (process-exit fallback)", () => {
    const toolDefs: McpToolDef[] = [
      { name: "search", description: "Search", inputSchema: {} },
    ];
    const configPath = writeMcpConfig(toolDefs);

    cleanupMcpConfigFiles();

    const unlinkedPaths = mocks.unlinkSync.mock.calls.map((call) => call[0]);
    expect(unlinkedPaths).toContain(configPath);
    expect(unlinkedPaths.some((p) => p.includes("pi-claude-mcp-schemas"))).toBe(
      true,
    );
  });

  it("is safe to call with nothing written and safe to call twice", () => {
    expect(() => cleanupMcpConfigFiles()).not.toThrow();

    const toolDefs: McpToolDef[] = [
      { name: "search", description: "Search", inputSchema: {} },
    ];
    writeMcpConfig(toolDefs);
    cleanupMcpConfigFiles();

    expect(() => cleanupMcpConfigFiles()).not.toThrow();
    // Second call has nothing left to unlink.
    const callsAfterFirstCleanup = mocks.unlinkSync.mock.calls.length;
    cleanupMcpConfigFiles();
    expect(mocks.unlinkSync.mock.calls.length).toBe(callsAfterFirstCleanup);
  });

  it("no-ops on a path it never wrote, instead of deleting an arbitrary file", () => {
    expect(() =>
      cleanupMcpConfigFiles("/tmp/some-other-process-file.json"),
    ).not.toThrow();
    expect(mocks.unlinkSync).not.toHaveBeenCalled();
  });

  it("does not throw when a tracked file was already removed on disk", () => {
    mocks.unlinkSync.mockImplementationOnce(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    const toolDefs: McpToolDef[] = [
      { name: "search", description: "Search", inputSchema: {} },
    ];
    writeMcpConfig(toolDefs);

    expect(() => cleanupMcpConfigFiles()).not.toThrow();
  });

  describe("concurrency safety", () => {
    it("cleaning up one request's config path never touches another concurrently in-flight request's pair", () => {
      const toolDefs: McpToolDef[] = [
        { name: "search", description: "Search", inputSchema: {} },
      ];

      // Two "requests" in flight at once, each with its own schema+config pair.
      const configPathA = writeMcpConfig(toolDefs);
      const schemaPathA = JSON.parse(mocks.writeFileSync.mock.calls[1][1])
        .mcpServers["custom-tools"].args[1];
      const configPathB = writeMcpConfig(toolDefs);
      const schemaPathB = JSON.parse(mocks.writeFileSync.mock.calls[3][1])
        .mcpServers["custom-tools"].args[1];

      // Request A finishes first and cleans up only its own pair.
      cleanupMcpConfigFiles(configPathA);

      const unlinkedPaths = mocks.unlinkSync.mock.calls.map((call) => call[0]);
      expect(unlinkedPaths).toContain(configPathA);
      expect(unlinkedPaths).toContain(schemaPathA);
      expect(unlinkedPaths).not.toContain(configPathB);
      expect(unlinkedPaths).not.toContain(schemaPathB);

      // Request B can still clean up its own pair afterwards.
      mocks.unlinkSync.mockClear();
      cleanupMcpConfigFiles(configPathB);
      const secondUnlinkedPaths = mocks.unlinkSync.mock.calls.map(
        (call) => call[0],
      );
      expect(secondUnlinkedPaths).toContain(configPathB);
      expect(secondUnlinkedPaths).toContain(schemaPathB);
    });
  });
});
