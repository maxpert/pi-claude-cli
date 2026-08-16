import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

// Mock cross-spawn with PassThrough streams for readline compatibility
vi.mock("cross-spawn", () => ({
  default: vi.fn(() => {
    const proc = new EventEmitter();
    const stdin = { write: vi.fn(), end: vi.fn() };
    const stdout = new PassThrough();
    const stderr = new EventEmitter();
    (proc as any).stdin = stdin;
    (proc as any).stdout = stdout;
    (proc as any).stderr = stderr;
    (proc as any).killed = false;
    (proc as any).exitCode = null;
    (proc as any).kill = vi.fn(() => {
      (proc as any).killed = true;
    });
    (proc as any).pid = 99999;
    return proc;
  }),
}));

// Mock child_process.execSync for validateCliPresence/validateCliAuth
vi.mock("node:child_process", () => ({
  execSync: vi.fn(() => Buffer.from("1.0.0")),
}));

const mockModels = [
  {
    id: "claude-sonnet-4-5-20250929",
    name: "Claude Sonnet 4.5",
    api: "anthropic",
    provider: "anthropic",
    reasoning: false,
    input: "text",
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200000,
    maxTokens: 8192,
  },
  {
    id: "claude-opus-4-6-20260301",
    name: "Claude Opus 4.6",
    api: "anthropic",
    provider: "anthropic",
    reasoning: true,
    input: "text",
    cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    contextWindow: 200000,
    maxTokens: 16384,
  },
];

const { MockAssistantMessageEventStream } = vi.hoisted(() => {
  const MockAssistantMessageEventStream: any = vi.fn(function (this: any) {
    const events: any[] = [];
    this.push = vi.fn((event: any) => events.push(event));
    this.end = vi.fn();
    this._events = events;
  });
  return { MockAssistantMessageEventStream };
});

// Mock for the migrated @earendil-works/pi-ai package that src/provider.ts
// now imports. createAssistantMessageEventStream is the factory the real
// package recommends (and src/provider.ts uses); AssistantMessageEventStream
// is kept too since other modules under test still reference it as a type.
vi.mock("@earendil-works/pi-ai", () => ({
  getModels: vi.fn(() => mockModels),
  AssistantMessageEventStream: MockAssistantMessageEventStream,
  createAssistantMessageEventStream: vi.fn(
    () => new MockAssistantMessageEventStream(),
  ),
  calculateCost: vi.fn(),
}));

import spawn from "cross-spawn";
import { existsSync, readFileSync } from "node:fs";
import { streamViaCli } from "../src/provider";
import { writeMcpConfig } from "../src/mcp-config";

// Provider registration (the extension's default export) is covered in
// tests/index.test.ts, including conformance to the real @earendil-works
// ProviderConfig/ProviderModelConfig types. This file focuses on streamViaCli.

describe("streamViaCli", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns an AssistantMessageEventStream", () => {
    const model = mockModels[0] as any;
    const context = {
      messages: [{ role: "user", content: "Hello" }],
      systemPrompt: "Be helpful",
    };

    const result = streamViaCli(model, context);
    expect(result).toBeDefined();
    expect(result.push).toBeDefined();
    expect(result.end).toBeDefined();
  });

  it("spawns subprocess and writes user message to stdin", async () => {
    const model = mockModels[0] as any;
    const context = {
      messages: [{ role: "user", content: "Hello" }],
    };

    streamViaCli(model, context);

    // Allow async IIFE to start
    await vi.advanceTimersByTimeAsync(0);

    // Verify spawn was called
    expect(spawn).toHaveBeenCalled();

    // Verify user message was written to stdin
    const proc = (spawn as any).mock.results[0].value;
    expect(proc.stdin.write).toHaveBeenCalledTimes(1);

    const written = proc.stdin.write.mock.calls[0][0] as string;
    const parsed = JSON.parse(written.trim());
    expect(parsed.type).toBe("user");
    expect(parsed.message.role).toBe("user");
  });

  it("handles full text streaming sequence via NDJSON", async () => {
    const model = mockModels[0] as any;
    const context = {
      messages: [{ role: "user", content: "Hello" }],
    };

    streamViaCli(model, context);
    await vi.advanceTimersByTimeAsync(0);

    // Get the mock process
    const proc = (spawn as any).mock.results[0].value;

    // Simulate NDJSON output on stdout
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "test" }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "message_start",
          message: { usage: { input_tokens: 10, output_tokens: 0 } },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hello" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: " world" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_stop", index: 0 },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 5 },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "message_stop" },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        result: "Hello world",
      }),
    ];

    // Write each line to stdout PassThrough stream (readline reads from it)
    for (const line of lines) {
      proc.stdout.write(line + "\n");
    }
    // End the stream so readline finishes
    proc.stdout.end();

    // Allow async processing
    await vi.advanceTimersByTimeAsync(100);

    // The stream should have received events from the event bridge
    const mockStream = MockAssistantMessageEventStream.mock.instances[0];
    const events = mockStream._events;

    // Verify we got the expected event types
    const eventTypes = events.map((e: any) => e.type);
    expect(eventTypes).toContain("text_start");
    expect(eventTypes).toContain("text_delta");
    expect(eventTypes).toContain("text_end");
    expect(eventTypes).toContain("done");
  });

  it("represents a result error as a valid AssistantMessageEvent error event", async () => {
    const model = mockModels[0] as any;
    const context = {
      messages: [{ role: "user", content: "Hello" }],
    };

    streamViaCli(model, context);
    await vi.advanceTimersByTimeAsync(0);

    const proc = (spawn as any).mock.results[0].value;

    // Write error result to stdout
    const errorLine = JSON.stringify({
      type: "result",
      subtype: "error",
      error: "Rate limit exceeded",
    });
    proc.stdout.write(errorLine + "\n");
    proc.stdout.end();
    await vi.advanceTimersByTimeAsync(100);

    const mockStream = MockAssistantMessageEventStream.mock.instances[0];
    // Per @earendil-works/pi-ai's AssistantMessageEvent contract, streams
    // terminate with a dedicated "error" event carrying a valid AssistantMessage
    // (stopReason "error"|"aborted" + errorMessage) — not a "done" event
    // disguising the failure as a normal stop.
    const errorEvent = mockStream._events.find((e: any) => e.type === "error");
    expect(errorEvent).toBeDefined();
    expect(["error", "aborted"]).toContain(errorEvent.reason);
    expect(errorEvent.error).toBeDefined();
    expect(["error", "aborted"]).toContain(errorEvent.error.stopReason);
    expect(errorEvent.error.errorMessage).toContain("Rate limit exceeded");
    expect(mockStream.end).toHaveBeenCalled();
  });

  it("calls cleanupProcess after receiving result", async () => {
    const model = mockModels[0] as any;
    const context = {
      messages: [{ role: "user", content: "Hello" }],
    };

    streamViaCli(model, context);
    await vi.advanceTimersByTimeAsync(0);

    const proc = (spawn as any).mock.results[0].value;

    // Write result to stdout
    proc.stdout.write(
      JSON.stringify({ type: "result", subtype: "success", result: "ok" }) +
        "\n",
    );
    proc.stdout.end();
    await vi.advanceTimersByTimeAsync(100);

    // Advance timer past cleanup grace period (500ms after Phase 5 hardening)
    vi.advanceTimersByTime(500);
    expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("kills subprocess when abort signal fires", async () => {
    const model = mockModels[0] as any;
    const context = {
      messages: [{ role: "user", content: "Hello" }],
    };
    const controller = new AbortController();

    streamViaCli(model, context, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);

    const proc = (spawn as any).mock.results[0].value;

    // Trigger abort -- this should call kill on the process
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(proc.kill).toHaveBeenCalled();

    // End stdout to allow readline loop to finish and prevent hanging
    proc.stdout.end();
    await vi.advanceTimersByTimeAsync(100);
  });

  it("routes control_request through handleControlRequest and writes response to stdin", async () => {
    const model = mockModels[0] as any;
    const context = {
      messages: [{ role: "user", content: "Hello" }],
    };

    streamViaCli(model, context);
    await vi.advanceTimersByTimeAsync(0);

    const proc = (spawn as any).mock.results[0].value;

    // Clear initial stdin.write (user message)
    proc.stdin.write.mockClear();

    // Simulate a control_request NDJSON line arriving on stdout
    const controlRequest = JSON.stringify({
      type: "control_request",
      request_id: "req_123",
      request: {
        subtype: "can_use_tool",
        tool_name: "Read",
        input: { file_path: "/foo.ts" },
      },
    });

    // Then follow with stream events and result so stream completes
    const lines = [
      controlRequest,
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "message_start",
          message: { usage: { input_tokens: 10, output_tokens: 0 } },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "message_stop" },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        result: "ok",
      }),
    ];

    for (const line of lines) {
      proc.stdout.write(line + "\n");
    }
    proc.stdout.end();
    await vi.advanceTimersByTimeAsync(100);

    // Verify control_response was written to stdin
    expect(proc.stdin.write).toHaveBeenCalled();
    const stdinCalls = proc.stdin.write.mock.calls;
    const controlResponse = stdinCalls.find((call: any[]) => {
      try {
        const parsed = JSON.parse(call[0]);
        return parsed.type === "control_response";
      } catch {
        return false;
      }
    });
    expect(controlResponse).toBeDefined();
    const parsed = JSON.parse(controlResponse[0]);
    expect(parsed.request_id).toBe("req_123");
    expect(parsed.response.response.behavior).toBe("allow");
  });

  describe("thinking effort wiring", () => {
    it("passes effort to spawnClaude when options.reasoning is provided on non-Opus model", async () => {
      const model = mockModels[0] as any; // sonnet (non-Opus)
      const context = {
        messages: [{ role: "user", content: "Think about this" }],
      };

      streamViaCli(model, context, { reasoning: "high" } as any);
      await vi.advanceTimersByTimeAsync(0);

      // Verify spawn was called with effort arg
      const args = (spawn as any).mock.calls[0][1] as string[];
      expect(args).toContain("--effort");
      const idx = args.indexOf("--effort");
      expect(args[idx + 1]).toBe("high");
    });

    it("passes elevated effort to spawnClaude when options.reasoning is provided on Opus model", async () => {
      const model = mockModels[1] as any; // opus
      const context = {
        messages: [{ role: "user", content: "Think about this" }],
      };

      streamViaCli(model, context, { reasoning: "high" } as any);
      await vi.advanceTimersByTimeAsync(0);

      // Opus "high" should map to "max"
      const args = (spawn as any).mock.calls[0][1] as string[];
      expect(args).toContain("--effort");
      const idx = args.indexOf("--effort");
      expect(args[idx + 1]).toBe("max");
    });

    it("does not pass effort when reasoning is undefined", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[0][1] as string[];
      expect(args).not.toContain("--effort");
    });

    it("passes medium effort for medium reasoning on non-Opus", async () => {
      const model = mockModels[0] as any; // sonnet
      const context = {
        messages: [{ role: "user", content: "Think" }],
      };

      streamViaCli(model, context, { reasoning: "medium" } as any);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[0][1] as string[];
      const idx = args.indexOf("--effort");
      expect(args[idx + 1]).toBe("medium");
    });

    it("passes high effort for medium reasoning on Opus (elevated)", async () => {
      const model = mockModels[1] as any; // opus
      const context = {
        messages: [{ role: "user", content: "Think" }],
      };

      streamViaCli(model, context, { reasoning: "medium" } as any);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[0][1] as string[];
      const idx = args.indexOf("--effort");
      expect(args[idx + 1]).toBe("high");
    });
  });

  it("stream events continue flowing after control_request handling", async () => {
    const model = mockModels[0] as any;
    const context = {
      messages: [{ role: "user", content: "Hello" }],
    };

    streamViaCli(model, context);
    await vi.advanceTimersByTimeAsync(0);

    const proc = (spawn as any).mock.results[0].value;

    // control_request followed by normal stream events
    const lines = [
      JSON.stringify({
        type: "control_request",
        request_id: "req_456",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "ls" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "message_start",
          message: { usage: { input_tokens: 10, output_tokens: 0 } },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "After control" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_stop", index: 0 },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 3 },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "message_stop" },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        result: "ok",
      }),
    ];

    for (const line of lines) {
      proc.stdout.write(line + "\n");
    }
    proc.stdout.end();
    await vi.advanceTimersByTimeAsync(100);

    // Verify the stream still received text events after the control_request
    const mockStream = MockAssistantMessageEventStream.mock.instances[0];
    const events = mockStream._events;
    const eventTypes = events.map((e: any) => e.type);
    expect(eventTypes).toContain("text_start");
    expect(eventTypes).toContain("text_delta");
    expect(eventTypes).toContain("done");
  });

  describe("mcpConfigPath passthrough", () => {
    it("passes mcpConfigPath to spawnClaude options", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context, {
        mcpConfigPath: "/tmp/mcp-config.json",
      } as any);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[0][1] as string[];
      expect(args).toContain("--mcp-config");
      const idx = args.indexOf("--mcp-config");
      expect(args[idx + 1]).toBe("/tmp/mcp-config.json");

      // End stdout to prevent hanging
      const proc = (spawn as any).mock.results[0].value;
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });
  });

  describe("break-early logic", () => {
    it("kills subprocess at message_stop when built-in tool_use seen and emits done event", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Read a file" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Simulate tool_use stream: message_start, content_block_start (tool_use Read),
      // content_block_delta (input_json_delta), content_block_stop, message_delta, message_stop
      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "tool_1",
              name: "Read",
              input: "",
            },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: '{"file_path":"/foo.ts"}',
            },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 5 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
      ];

      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      // End stdout to let readline close
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      // Verify process was killed (break-early)
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");

      // Verify the stream received a done event (from event bridge handleMessageStop)
      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const events = mockStream._events;
      const eventTypes = events.map((e: any) => e.type);
      expect(eventTypes).toContain("done");
      expect(eventTypes).toContain("toolcall_start");
      expect(eventTypes).toContain("toolcall_end");
    });

    it("kills subprocess at message_stop when custom-tools MCP tool seen", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Search for something" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "tool_2",
              name: "mcp__custom-tools__search",
              input: "",
            },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 5 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
      ];

      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      // Verify process was killed (break-early for custom-tools MCP)
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
    });

    it("does NOT break-early when stream has no tool_use blocks", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Text-only stream
      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Hello!" },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 1 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "Hello!",
        }),
      ];

      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      // Process should NOT have been killed with SIGKILL immediately
      // It should only be killed via cleanupProcess after result (500ms grace)
      const killCalls = proc.kill.mock.calls;
      const sigkillBeforeResult = killCalls.filter(
        (call: any[]) => call[0] === "SIGKILL",
      );
      // If killed, it was only after the cleanup grace period, not at message_stop
      // The kill should only happen after we advance past the 500ms timer
      expect(sigkillBeforeResult).toHaveLength(0);

      // Now advance past cleanup timer
      vi.advanceTimersByTime(500);
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
    });

    it("does NOT break-early for internal Claude Code tools (ToolSearch, Task, etc.)", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Use weather tool" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "tool_ts",
              name: "ToolSearch",
            },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 5 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "ok",
        }),
      ];

      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      // Process should NOT have been killed at message_stop (ToolSearch is internal)
      const killCalls = proc.kill.mock.calls;
      const sigkillBeforeResult = killCalls.filter(
        (call: any[]) => call[0] === "SIGKILL",
      );
      expect(sigkillBeforeResult).toHaveLength(0);

      vi.advanceTimersByTime(500);
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
    });

    it("does NOT break-early for pi-known tools inside sub-agents (parent_tool_use_id set)", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Run an agent" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Top-level: Agent tool_use (not pi-known, no break-early)
      // Then sub-agent uses Read (pi-known, but parent_tool_use_id is set)
      // Then sub-agent message_stop (should NOT trigger break-early)
      // Then top-level text response and message_stop (no tool_use, no break-early)
      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
          parent_tool_use_id: null,
        }),
        // Top-level: Agent tool call
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "agent_1",
              name: "Agent",
            },
          },
          parent_tool_use_id: null,
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
          parent_tool_use_id: null,
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 5 },
          },
          parent_tool_use_id: null,
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
          parent_tool_use_id: null,
        }),
        // Sub-agent: Read tool (pi-known, but inside sub-agent)
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "read_1",
              name: "Read",
            },
          },
          parent_tool_use_id: "agent_1",
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
          parent_tool_use_id: "agent_1",
        }),
        // Top-level: final text response
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 20, output_tokens: 0 } },
          },
          parent_tool_use_id: null,
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          parent_tool_use_id: null,
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Agent found the code." },
          },
          parent_tool_use_id: null,
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
          parent_tool_use_id: null,
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 10 },
          },
          parent_tool_use_id: null,
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
          parent_tool_use_id: null,
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "Agent found the code.",
        }),
      ];

      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      // Should NOT have been killed at any message_stop (no top-level pi-known tools)
      // The Read inside the sub-agent should be ignored for break-early
      const killBeforeResult = proc.kill.mock.calls.filter(
        (call: any[]) => call[0] === "SIGKILL",
      );
      expect(killBeforeResult).toHaveLength(0);

      // Should have received the final text response
      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const textEvents = mockStream._events.filter(
        (e: any) => e.type === "text_delta",
      );
      expect(textEvents.length).toBeGreaterThan(0);

      vi.advanceTimersByTime(500);
    });

    it("does NOT break-early when only user MCP tools are seen (not custom-tools)", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Use user MCP tool" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "tool_3",
              name: "mcp__user-server__tool",
              input: "",
            },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 5 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "ok",
        }),
      ];

      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      // Process should NOT have been killed at message_stop (only user MCP tool)
      const killCalls = proc.kill.mock.calls;
      const sigkillBeforeResult = killCalls.filter(
        (call: any[]) => call[0] === "SIGKILL",
      );
      expect(sigkillBeforeResult).toHaveLength(0);

      // After cleanup grace period, process gets killed
      vi.advanceTimersByTime(500);
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
    });
  });

  describe("subprocess error handling", () => {
    it("represents a subprocess spawn failure as a valid error event", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Emit process error (e.g. ENOENT from failed spawn)
      proc.emit("error", new Error("spawn ENOENT"));
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const errorEvent = mockStream._events.find(
        (e: any) => e.type === "error",
      );
      expect(errorEvent).toBeDefined();
      expect(["error", "aborted"]).toContain(errorEvent.error.stopReason);
      expect(errorEvent.error.errorMessage).toContain("spawn ENOENT");
      expect(mockStream.end).toHaveBeenCalled();
    });

    it("represents a non-zero subprocess exit as a valid error event", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Emit close with non-zero exit code (no result written first)
      proc.emit("close", 1, null);
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const errorEvent = mockStream._events.find(
        (e: any) => e.type === "error",
      );
      expect(errorEvent).toBeDefined();
      expect(["error", "aborted"]).toContain(errorEvent.error.stopReason);
      expect(errorEvent.error.errorMessage).toContain("code 1");
      expect(mockStream.end).toHaveBeenCalled();
    });

    it("includes stderr in the error event's errorMessage on crash", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Emit stderr data, then close with non-zero exit
      proc.stderr.emit("data", Buffer.from("segfault in libfoo.so"));
      proc.emit("close", 139, null);
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const errorEvent = mockStream._events.find(
        (e: any) => e.type === "error",
      );
      expect(errorEvent).toBeDefined();
      expect(errorEvent.error.errorMessage).toContain("segfault in libfoo.so");
    });

    it("does not push error on normal close (code 0)", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Write result to stdout then close with code 0
      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "ok" }),
      ];
      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      proc.emit("close", 0, null);
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const errorEvent = mockStream._events.find(
        (e: any) => e.type === "error",
      );
      expect(errorEvent).toBeUndefined();
    });

    it("does not push error after break-early (broken flag)", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Read a file" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Simulate tool_use break-early sequence
      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "tool_1",
              name: "Read",
              input: "",
            },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 5 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
      ];
      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      await vi.advanceTimersByTimeAsync(50);

      // Now emit close with non-zero code (from SIGKILL)
      proc.emit("close", null, "SIGKILL");
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      // Should have done event but no error event
      const eventTypes = mockStream._events.map((e: any) => e.type);
      expect(eventTypes).toContain("done");
      expect(eventTypes).not.toContain("error");
    });
  });

  describe("inactivity timeout", () => {
    function writeToolTurn(
      proc: any,
      toolName: string,
      parentToolUseId: string | null = null,
    ) {
      const lines = [
        {
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
          parent_tool_use_id: parentToolUseId,
        },
        {
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "tool_1", name: toolName },
          },
          parent_tool_use_id: parentToolUseId,
        },
        {
          type: "stream_event",
          event: { type: "message_stop" },
          parent_tool_use_id: parentToolUseId,
        },
      ];
      for (const line of lines) proc.stdout.write(`${JSON.stringify(line)}\n`);
    }

    function timeoutErrors(): any[] {
      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      return mockStream._events.filter((event: any) => event.type === "error");
    }

    it("kills subprocess and pushes error after 180s of no output", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Advance timers by 180 seconds without writing to stdout
      await vi.advanceTimersByTimeAsync(180_000);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const errorEvent = mockStream._events.find(
        (e: any) => e.type === "error",
      );
      expect(errorEvent).toBeDefined();
      expect(errorEvent.error.errorMessage).toContain("timed out");
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");

      // Clean up - end stdout so readline closes
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("keeps the 180s window before an internal tool reaches message_stop", async () => {
      const model = mockModels[0] as any;
      streamViaCli(model, {
        messages: [{ role: "user", content: "Start an internal tool" }],
      });
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;
      const lines = [
        {
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
          parent_tool_use_id: null,
        },
        {
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "tool_1", name: "Agent" },
          },
          parent_tool_use_id: null,
        },
      ];
      for (const line of lines) proc.stdout.write(`${JSON.stringify(line)}\n`);
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(179_999);
      expect(timeoutErrors()).toHaveLength(0);
      expect(proc.kill).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(timeoutErrors()).toHaveLength(1);
      expect(timeoutErrors()[0].error.errorMessage).toContain("180 seconds");
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");

      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("gives a top-level internal tool 600s of inactivity after message_stop", async () => {
      const model = mockModels[0] as any;
      streamViaCli(model, {
        messages: [{ role: "user", content: "Delegate internally" }],
      });
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;
      writeToolTurn(proc, "Agent");
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(180_000);
      expect(timeoutErrors()).toHaveLength(0);
      expect(proc.kill).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(419_999);
      expect(timeoutErrors()).toHaveLength(0);
      expect(proc.kill).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(timeoutErrors()).toHaveLength(1);
      expect(timeoutErrors()[0].error.errorMessage).toContain("600 seconds");
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");

      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("restores the 180s window at the next top-level message_start", async () => {
      const model = mockModels[0] as any;
      streamViaCli(model, {
        messages: [{ role: "user", content: "Delegate then continue" }],
      });
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;
      writeToolTurn(proc, "Task");
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(300_000);
      expect(timeoutErrors()).toHaveLength(0);

      proc.stdout.write(
        `${JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 20, output_tokens: 0 } },
          },
          parent_tool_use_id: null,
        })}\n`,
      );
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(179_999);
      expect(timeoutErrors()).toHaveLength(0);
      expect(proc.kill).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(timeoutErrors()).toHaveLength(1);
      expect(timeoutErrors()[0].error.errorMessage).toContain("180 seconds");
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");

      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("keeps pi-known top-level tools on the immediate break-early path", async () => {
      const model = mockModels[0] as any;
      streamViaCli(model, {
        messages: [{ role: "user", content: "Read a file" }],
      });
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;
      writeToolTurn(proc, "Read");
      await vi.advanceTimersByTimeAsync(0);

      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
      expect(timeoutErrors()).toHaveLength(0);

      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("does not widen the timer for nested internal-tool events alone", async () => {
      const model = mockModels[0] as any;
      streamViaCli(model, {
        messages: [{ role: "user", content: "Observe nested events" }],
      });
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;
      writeToolTurn(proc, "Agent", "parent_tool_1");
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(179_999);
      expect(timeoutErrors()).toHaveLength(0);
      expect(proc.kill).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(timeoutErrors()).toHaveLength(1);
      expect(timeoutErrors()[0].error.errorMessage).toContain("180 seconds");
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");

      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("resets timer on each stdout line", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Advance to 170s then write a line
      await vi.advanceTimersByTimeAsync(170_000);

      // Write a stream event line
      proc.stdout.write(
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }) + "\n",
      );
      await vi.advanceTimersByTimeAsync(0);

      // Advance another 170s (340s total, 170s since last line) -- should NOT timeout
      await vi.advanceTimersByTimeAsync(170_000);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const errorEvent = mockStream._events.find(
        (e: any) => e.type === "error",
      );
      expect(errorEvent).toBeUndefined();

      // Advance 10 more seconds (180s since last line) -- NOW should timeout
      await vi.advanceTimersByTimeAsync(10_000);

      const errorEvent2 = mockStream._events.find(
        (e: any) => e.type === "error",
      );
      expect(errorEvent2).toBeDefined();
      expect(errorEvent2.error.errorMessage).toContain("timed out");

      // Clean up
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("clears timer on normal completion", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Write normal result to stdout
      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "ok" }),
      ];
      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      // Advance past 180s -- should NOT timeout since result was received
      await vi.advanceTimersByTimeAsync(180_000);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const errorEvents = mockStream._events.filter(
        (e: any) => e.type === "error",
      );
      expect(errorEvents).toHaveLength(0);
    });
  });

  describe("abort handler fix", () => {
    it("abort signal sends SIGKILL not SIGTERM", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };
      const controller = new AbortController();

      streamViaCli(model, context, { signal: controller.signal });
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Trigger abort
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);

      // Verify SIGKILL was used (not SIGTERM)
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
      // Ensure SIGTERM was NOT used
      const sigTermCalls = proc.kill.mock.calls.filter(
        (call: any[]) => call[0] === "SIGTERM",
      );
      expect(sigTermCalls).toHaveLength(0);

      // Clean up
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });
  });

  describe("abort signal already aborted", () => {
    it("kills subprocess immediately when signal is already aborted", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };
      const controller = new AbortController();
      controller.abort(); // Abort BEFORE calling streamViaCli

      streamViaCli(model, context, { signal: controller.signal });
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;
      expect(proc.kill).toHaveBeenCalledWith("SIGKILL");

      // Clean up
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });
  });

  describe("cancellation produces a valid aborted error event", () => {
    it("ends the stream with an error event whose reason is 'aborted' after abort kills the subprocess", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };
      const controller = new AbortController();

      streamViaCli(model, context, { signal: controller.signal });
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      controller.abort();
      await vi.advanceTimersByTimeAsync(0);

      // Simulate the OS reporting the SIGKILL termination, then EOF on stdout
      // (both of which a real killed subprocess produces).
      proc.emit("close", null, "SIGKILL");
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const eventTypes = mockStream._events.map((e: any) => e.type);
      // Cancellation is not a normal "done"/"stop" completion — it must be
      // reported through the dedicated error event with reason "aborted",
      // per the AssistantMessageEvent contract in @earendil-works/pi-ai.
      expect(eventTypes).not.toContain("done");
      const errorEvent = mockStream._events.find(
        (e: any) => e.type === "error",
      );
      expect(errorEvent).toBeDefined();
      expect(errorEvent.reason).toBe("aborted");
      expect(errorEvent.error.stopReason).toBe("aborted");
    });
  });

  describe("MCP config with custom tool results", () => {
    it("keeps MCP config even when conversation ends with custom tool result", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [
          { role: "user", content: "deploy it" },
          {
            role: "assistant",
            content: [
              { type: "toolCall", name: "deploy", arguments: { env: "prod" } },
            ],
          },
          {
            role: "toolResult",
            content: "Deployed successfully",
            toolName: "deploy",
          },
        ],
      };

      streamViaCli(model, context, {
        mcpConfigPath: "/tmp/mcp.json",
      } as any);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[0][1] as string[];
      // MCP config should always be passed so consecutive MCP tool calls work
      expect(args).toContain("--mcp-config");

      // Clean up
      const proc = (spawn as any).mock.results[0].value;
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("does NOT suppress MCP config when conversation ends with user message", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context, {
        mcpConfigPath: "/tmp/mcp.json",
      } as any);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[0][1] as string[];
      expect(args).toContain("--mcp-config");

      // Clean up
      const proc = (spawn as any).mock.results[0].value;
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });
  });

  describe("effectiveReason override logic", () => {
    it("overrides toolUse stopReason to stop when no pi-known tool calls in content", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Stream a sequence where Claude calls a user MCP tool (not pi-known)
      // The event bridge filters it out so content has no toolCall items
      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "tool_user",
              name: "mcp__user-server__tool",
            },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 5 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "ok" }),
      ];
      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      // Advance past cleanup
      vi.advanceTimersByTime(500);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const doneEvent = mockStream._events.find((e: any) => e.type === "done");
      expect(doneEvent).toBeDefined();
      // Reason should be overridden to "stop" (not "toolUse")
      expect(doneEvent.reason).toBe("stop");
      expect(doneEvent.message.stopReason).toBe("stop");
    });

    it("keeps toolUse stopReason when pi-known tool calls are present", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Read a file" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Stream a sequence where Claude calls a built-in tool (Read)
      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "tool_read",
              name: "Read",
              input: "",
            },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: '{"file_path":"/foo.ts"}',
            },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 5 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
      ];
      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      // Break-early kills and closes readline
      await vi.advanceTimersByTimeAsync(100);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const doneEvent = mockStream._events.find((e: any) => e.type === "done");
      expect(doneEvent).toBeDefined();
      expect(doneEvent.reason).toBe("toolUse");
      expect(doneEvent.message.stopReason).toBe("toolUse");

      // Clean up
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("handles undefined output.content without crashing", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      // Stream a minimal sequence with no content blocks — just message_start,
      // message_delta with stop_reason, message_stop, and result.
      // This produces output.content = undefined in the event bridge.
      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 0 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "ok" }),
      ];
      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      vi.advanceTimersByTime(500);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const doneEvent = mockStream._events.find((e: any) => e.type === "done");
      expect(doneEvent).toBeDefined();
      // Should not crash — stopReason should be "stop" (end_turn maps to stop)
      expect(doneEvent.reason).toBe("stop");
    });

    it("passes through length stopReason unchanged", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Write a very long essay" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const proc = (spawn as any).mock.results[0].value;

      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Long text..." },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "max_tokens" },
            usage: { output_tokens: 8192 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
        JSON.stringify({ type: "result", subtype: "success", result: "ok" }),
      ];
      for (const line of lines) {
        proc.stdout.write(line + "\n");
      }
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      vi.advanceTimersByTime(500);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const doneEvent = mockStream._events.find((e: any) => e.type === "done");
      expect(doneEvent).toBeDefined();
      expect(doneEvent.reason).toBe("length");
      expect(doneEvent.message.stopReason).toBe("length");
    });
  });

  /** Drives one streamViaCli call to a normal, durable, text-only completion. */
  async function completeTextTurn(
    model: any,
    context: any,
    options: any,
  ): Promise<any> {
    streamViaCli(model, context, options);
    await vi.advanceTimersByTimeAsync(0);
    const proc = (spawn as any).mock.results[
      (spawn as any).mock.results.length - 1
    ].value;
    const lines = [
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "message_start",
          message: { usage: { input_tokens: 10, output_tokens: 0 } },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "hi" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_stop", index: 0 },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 1 },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "message_stop" },
      }),
      JSON.stringify({ type: "result", subtype: "success", result: "hi" }),
    ];
    for (const line of lines) proc.stdout.write(line + "\n");
    proc.stdout.end();
    await vi.advanceTimersByTimeAsync(100);
    vi.advanceTimersByTime(500);
    return proc;
  }

  describe("session resume via options.sessionId (durable continuation)", () => {
    it("passes a fresh Claude --session-id on the first turn, never pi's own id", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context, { sessionId: "sess-new" } as any);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[0][1] as string[];
      expect(args).not.toContain("--resume");
      expect(args).toContain("--session-id");
      const idx = args.indexOf("--session-id");
      expect(args[idx + 1]).toMatch(/^[0-9a-f-]{36}$/);
      expect(args[idx + 1]).not.toBe("sess-new");

      // Clean up
      const proc = (spawn as any).mock.results[0].value;
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("does not pass --resume or --session-id when no sessionId option", async () => {
      const model = mockModels[0] as any;
      const context = {
        messages: [{ role: "user", content: "Hello" }],
      };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[0][1] as string[];
      expect(args).not.toContain("--resume");
      expect(args).not.toContain("--session-id");

      // Clean up
      const proc = (spawn as any).mock.results[0].value;
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("does NOT resume on the next call when the first turn never durably completed (no prior result)", async () => {
      const model = mockModels[0] as any;
      const piSessionId = "sess-never-durable";

      streamViaCli(model, { messages: [{ role: "user", content: "Hello" }] }, {
        sessionId: piSessionId,
      } as any);
      await vi.advanceTimersByTimeAsync(0);
      // First turn's subprocess closes without ever emitting "result".
      const proc1 = (spawn as any).mock.results[0].value;
      proc1.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      const context2 = {
        messages: [
          { role: "user", content: "Hello" },
          { role: "assistant", content: "partial" },
          { role: "user", content: "Follow-up" },
        ],
      };
      streamViaCli(model, context2, { sessionId: piSessionId } as any);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[1][1] as string[];
      expect(args).not.toContain("--resume");
      // Rebuild mints a fresh id, never pi's own session id a second time.
      expect(args).toContain("--session-id");
      const idx = args.indexOf("--session-id");
      expect(args[idx + 1]).not.toBe(piSessionId);

      const proc2 = (spawn as any).mock.results[1].value;
      proc2.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("passes --resume once the prior turn for the same sessionId durably completed", async () => {
      const model = mockModels[0] as any;
      const piSessionId = "sess-durable";

      await completeTextTurn(
        model,
        { messages: [{ role: "user", content: "Hello" }] },
        { sessionId: piSessionId } as any,
      );
      const firstArgs = (spawn as any).mock.calls[0][1] as string[];
      const firstCliSessionId =
        firstArgs[firstArgs.indexOf("--session-id") + 1];
      expect(firstCliSessionId).not.toBe(piSessionId);

      const context2 = {
        messages: [
          { role: "user", content: "Hello" },
          { role: "assistant", content: "hi" },
          { role: "user", content: "Follow-up" },
        ],
      };
      streamViaCli(model, context2, { sessionId: piSessionId } as any);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[1][1] as string[];
      expect(args).toContain("--resume");
      const idx = args.indexOf("--resume");
      expect(args[idx + 1]).toBe(firstCliSessionId);

      const proc2 = (spawn as any).mock.results[1].value;
      proc2.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("uses buildResumePrompt (sends only the tail appended since the durable cut point, not the full history) once resuming", async () => {
      const model = mockModels[0] as any;
      const piSessionId = "sess-resume";

      await completeTextTurn(
        model,
        { messages: [{ role: "user", content: "first message" }] },
        { sessionId: piSessionId } as any,
      );

      const context2 = {
        messages: [
          { role: "user", content: "first message" },
          { role: "assistant", content: "response" },
          { role: "user", content: "follow-up" },
        ],
      };
      streamViaCli(model, context2, { sessionId: piSessionId } as any);
      await vi.advanceTimersByTimeAsync(0);

      const proc2 = (spawn as any).mock.results[1].value;
      const written = proc2.stdin.write.mock.calls[0][0] as string;
      const parsed = JSON.parse(written.trim());
      // The durable turn only covered ["first message"] -- everything from
      // there on (the echoed assistant response, then the new user message)
      // is the tail and must be replayed in full, not just the latest user
      // message, and never the original "first message" itself.
      expect(parsed.message.content).toBe(
        "ASSISTANT:\nresponse\nUSER:\nfollow-up",
      );
      expect(parsed.message.content).not.toContain("first message");

      proc2.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("preserves two consecutive new user steering messages when resuming, instead of dropping the earlier one", async () => {
      const model = mockModels[0] as any;
      const piSessionId = "sess-resume-two-user";

      await completeTextTurn(
        model,
        { messages: [{ role: "user", content: "first message" }] },
        { sessionId: piSessionId } as any,
      );

      const context2 = {
        messages: [
          { role: "user", content: "first message" },
          { role: "assistant", content: "response" },
          { role: "user", content: "first steering message" },
          { role: "user", content: "second steering message" },
        ],
      };
      streamViaCli(model, context2, { sessionId: piSessionId } as any);
      await vi.advanceTimersByTimeAsync(0);

      const proc2 = (spawn as any).mock.results[1].value;
      const written = proc2.stdin.write.mock.calls[0][0] as string;
      const parsed = JSON.parse(written.trim());
      expect(parsed.message.content).toContain("first steering message");
      expect(parsed.message.content).toContain("second steering message");

      proc2.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("does not resume (rebuilds full history) when the durable prefix was rewritten underneath it (branch/compaction)", async () => {
      const model = mockModels[0] as any;
      const piSessionId = "sess-resume-compacted";

      await completeTextTurn(
        model,
        { messages: [{ role: "user", content: "original first message" }] },
        { sessionId: piSessionId } as any,
      );

      // The durable prefix's own message was rewritten (e.g. a compaction
      // summary replaced it) rather than merely appended after -- this must
      // force a full rebuild, never a --resume with a stale prompt.
      const context2 = {
        messages: [
          { role: "user", content: "[compacted summary]" },
          { role: "user", content: "follow-up" },
        ],
      };
      streamViaCli(model, context2, { sessionId: piSessionId } as any);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[1][1] as string[];
      expect(args).not.toContain("--resume");

      const proc2 = (spawn as any).mock.results[1].value;
      const written = proc2.stdin.write.mock.calls[0][0] as string;
      const parsed = JSON.parse(written.trim());
      // Full rebuild: both messages present, not just a resume-style tail.
      expect(parsed.message.content).toContain("[compacted summary]");
      expect(parsed.message.content).toContain("follow-up");

      proc2.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("does not pass system prompt once resuming", async () => {
      const model = mockModels[0] as any;
      const piSessionId = "sess-resume-2";

      await completeTextTurn(
        model,
        {
          messages: [{ role: "user", content: "Hello" }],
          systemPrompt: "Be helpful",
        },
        { sessionId: piSessionId } as any,
      );

      const context2 = {
        messages: [
          { role: "user", content: "Hello" },
          { role: "assistant", content: "Hi" },
          { role: "user", content: "follow-up" },
        ],
        systemPrompt: "Be helpful",
      };
      streamViaCli(model, context2, { sessionId: piSessionId } as any);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[1][1] as string[];
      expect(args).toContain("--resume");
      expect(args).not.toContain("--append-system-prompt");

      const proc2 = (spawn as any).mock.results[1].value;
      proc2.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });

    it("resumes using the CLI's own reported session_id when it differs from what was requested", async () => {
      const model = mockModels[0] as any;
      const piSessionId = "sess-reported";

      streamViaCli(model, { messages: [{ role: "user", content: "Hello" }] }, {
        sessionId: piSessionId,
      } as any);
      await vi.advanceTimersByTimeAsync(0);
      const proc1 = (spawn as any).mock.results[0].value;
      const lines = [
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "hi",
          session_id: "cli-actual-id",
        }),
      ];
      for (const line of lines) proc1.stdout.write(line + "\n");
      proc1.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
      vi.advanceTimersByTime(500);

      const context2 = {
        messages: [
          { role: "user", content: "Hello" },
          { role: "assistant", content: "hi" },
          { role: "user", content: "Follow-up" },
        ],
      };
      streamViaCli(model, context2, { sessionId: piSessionId } as any);
      await vi.advanceTimersByTimeAsync(0);

      const args = (spawn as any).mock.calls[1][1] as string[];
      const idx = args.indexOf("--resume");
      expect(args[idx + 1]).toBe("cli-actual-id");

      const proc2 = (spawn as any).mock.results[1].value;
      proc2.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });
  });

  describe("continuation state after break-early", () => {
    it("next call does not resume, rebuilds full history including the tool call/result, starts a fresh CLI session id, and a later durable turn resumes that replacement id", async () => {
      const model = mockModels[0] as any;
      const piSessionId = "sess-break-early";

      // Turn 1: assistant calls a built-in tool -- break-early kills the
      // subprocess before the CLI ever emits "result".
      streamViaCli(
        model,
        { messages: [{ role: "user", content: "Read a file" }] },
        { sessionId: piSessionId } as any,
      );
      await vi.advanceTimersByTimeAsync(0);
      const proc1 = (spawn as any).mock.results[0].value;
      const breakEarlyLines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "tool_1",
              name: "Read",
              input: "",
            },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: '{"file_path":"/foo.ts"}',
            },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 5 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
      ];
      for (const line of breakEarlyLines) proc1.stdout.write(line + "\n");
      proc1.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      expect(proc1.kill).toHaveBeenCalledWith("SIGKILL");
      const firstArgs = (spawn as any).mock.calls[0][1] as string[];
      // First-ever turn for this pi session uses a fresh Claude id so it
      // cannot collide with a transcript left by an earlier runtime.
      expect(firstArgs).not.toContain("--resume");
      expect(firstArgs).toContain("--session-id");
      const firstCliSessionId =
        firstArgs[firstArgs.indexOf("--session-id") + 1];
      expect(firstCliSessionId).not.toBe(piSessionId);

      // Turn 2: pi executed the tool locally and follows up with the tool
      // result -- this is exactly the call that must not resume stale state.
      const context2 = {
        messages: [
          { role: "user", content: "Read a file" },
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "tool_1",
                name: "read",
                arguments: { file_path: "/foo.ts" },
              },
            ],
          },
          { role: "toolResult", content: "file contents", toolName: "read" },
        ],
      };
      streamViaCli(model, context2, { sessionId: piSessionId } as any);
      await vi.advanceTimersByTimeAsync(0);

      const secondArgs = (spawn as any).mock.calls[1][1] as string[];
      expect(secondArgs).not.toContain("--resume");
      expect(secondArgs).toContain("--session-id");
      const secondCliSessionId =
        secondArgs[secondArgs.indexOf("--session-id") + 1];
      // Fresh id -- distinct from both pi's own session id and the broken CLI id.
      expect(secondCliSessionId).not.toBe(piSessionId);
      expect(secondCliSessionId).not.toBe(firstCliSessionId);

      const proc2 = (spawn as any).mock.results[1].value;
      const written = proc2.stdin.write.mock.calls[0][0] as string;
      const parsed = JSON.parse(written.trim());
      // Full history was rebuilt -- includes the historical tool call and
      // its result, not just a "new tail" the way a --resume would.
      expect(String(parsed.message.content)).toContain("Read a file");
      expect(String(parsed.message.content)).toContain("file contents");

      // Turn 2 completes durably this time.
      const turn2ResultLines = [
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Here it is." },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "content_block_stop", index: 0 },
        }),
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 3 },
          },
        }),
        JSON.stringify({
          type: "stream_event",
          event: { type: "message_stop" },
        }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          result: "Here it is.",
        }),
      ];
      for (const line of turn2ResultLines) proc2.stdout.write(line + "\n");
      proc2.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
      vi.advanceTimersByTime(500);

      // Turn 3: a later durable turn resumes the replacement id from turn 2,
      // not the original broken one.
      const context3 = {
        messages: [
          ...context2.messages,
          { role: "assistant", content: "Here it is." },
          { role: "user", content: "Thanks!" },
        ],
      };
      streamViaCli(model, context3, { sessionId: piSessionId } as any);
      await vi.advanceTimersByTimeAsync(0);

      const thirdArgs = (spawn as any).mock.calls[2][1] as string[];
      expect(thirdArgs).toContain("--resume");
      const resumedId = thirdArgs[thirdArgs.indexOf("--resume") + 1];
      expect(resumedId).toBe(secondCliSessionId);

      const proc3 = (spawn as any).mock.results[2].value;
      proc3.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });
  });

  describe("abnormal termination outside intentional break-early", () => {
    it("emits a valid aborted error event when the subprocess is signal-terminated mid-turn (not break-early, not caller abort)", async () => {
      const model = mockModels[0] as any;
      const context = { messages: [{ role: "user", content: "Hello" }] };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);
      const proc = (spawn as any).mock.results[0].value;

      proc.stdout.write(
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 0 } },
          },
        }) + "\n",
      );
      await vi.advanceTimersByTimeAsync(0);

      // Terminated by a signal we never sent as part of break-early or a
      // caller-requested abort -- e.g. an external kill, or killAllProcesses()
      // during session_shutdown/reload racing with an in-flight turn.
      proc.emit("close", null, "SIGTERM");
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const eventTypes = mockStream._events.map((e: any) => e.type);
      expect(eventTypes).not.toContain("done");
      const errorEvent = mockStream._events.find(
        (e: any) => e.type === "error",
      );
      expect(errorEvent).toBeDefined();
      expect(errorEvent.reason).toBe("aborted");
      expect(errorEvent.error.stopReason).toBe("aborted");
      expect(errorEvent.error.errorMessage).toContain("SIGTERM");
    });

    it("does not fabricate a successful done when the subprocess closes (stdout EOF) without ever emitting a result -- e.g. a session_shutdown/reload kill", async () => {
      const model = mockModels[0] as any;
      const context = { messages: [{ role: "user", content: "Hello" }] };

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);
      const proc = (spawn as any).mock.results[0].value;

      proc.stdout.write(
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        }) + "\n",
      );
      proc.stdout.write(
        JSON.stringify({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "partial" },
          },
        }) + "\n",
      );
      await vi.advanceTimersByTimeAsync(0);

      // The subprocess is torn down externally -- stdout just ends, with no
      // "result" line ever written and no proc "close" event fired (the
      // race this test guards: readline sees EOF before/without a signal
      // being observed on the process itself).
      proc.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const eventTypes = mockStream._events.map((e: any) => e.type);
      expect(eventTypes).not.toContain("done");
      const errorEvent = mockStream._events.find(
        (e: any) => e.type === "error",
      );
      expect(errorEvent).toBeDefined();
      expect(errorEvent.reason).toBe("aborted");
      expect(mockStream.end).toHaveBeenCalled();
    });

    it("invalidates continuation state after a signal-terminated close so the next call does not resume", async () => {
      const model = mockModels[0] as any;
      const piSessionId = "sess-killed-mid-turn";

      await completeTextTurn(
        model,
        { messages: [{ role: "user", content: "Hello" }] },
        { sessionId: piSessionId } as any,
      );

      const firstArgs = (spawn as any).mock.calls[0][1] as string[];
      expect(firstArgs).not.toContain("--resume");

      // Turn 2 resumes correctly...
      const context2 = {
        messages: [
          { role: "user", content: "Hello" },
          { role: "assistant", content: "hi" },
          { role: "user", content: "Tell me more" },
        ],
      };
      streamViaCli(model, context2, { sessionId: piSessionId } as any);
      await vi.advanceTimersByTimeAsync(0);
      const secondArgs = (spawn as any).mock.calls[1][1] as string[];
      expect(secondArgs).toContain("--resume");

      // ...but turn 2 is killed by an external signal mid-turn, never
      // reaching "result".
      const proc2 = (spawn as any).mock.results[1].value;
      proc2.emit("close", null, "SIGKILL");
      proc2.stdout.end();
      await vi.advanceTimersByTimeAsync(100);

      // Turn 3 must rebuild, not resume the now-untrusted session.
      const context3 = {
        messages: [
          ...context2.messages,
          { role: "assistant", content: "more" },
          { role: "user", content: "And more" },
        ],
      };
      streamViaCli(model, context3, { sessionId: piSessionId } as any);
      await vi.advanceTimersByTimeAsync(0);
      const thirdArgs = (spawn as any).mock.calls[2][1] as string[];
      expect(thirdArgs).not.toContain("--resume");

      const proc3 = (spawn as any).mock.results[2].value;
      proc3.stdout.end();
      await vi.advanceTimersByTimeAsync(100);
    });
  });

  describe("setup failure before the event bridge exists", () => {
    it("ends the stream with a valid error event when prompt building throws synchronously", async () => {
      const model = mockModels[0] as any;
      // Missing `messages` makes buildPrompt's internal array access throw
      // before spawnClaude (and therefore the event bridge) ever runs.
      const context = {} as any;

      streamViaCli(model, context);
      await vi.advanceTimersByTimeAsync(0);

      // No subprocess was ever spawned -- the failure happened before that.
      expect(spawn).not.toHaveBeenCalled();

      const mockStream = MockAssistantMessageEventStream.mock.instances[0];
      const errorEvent = mockStream._events.find(
        (e: any) => e.type === "error",
      );
      expect(errorEvent).toBeDefined();
      expect(errorEvent.reason).toBe("error");
      expect(errorEvent.error.role).toBe("assistant");
      expect(errorEvent.error.stopReason).toBe("error");
      expect(typeof errorEvent.error.errorMessage).toBe("string");
      expect(mockStream.end).toHaveBeenCalled();
    });
  });
});

describe("concurrent requests: temp file ownership and cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function schemaPathFor(mcpConfigPath: string): string {
    const config = JSON.parse(readFileSync(mcpConfigPath, "utf-8"));
    return config.mcpServers["custom-tools"].args[1];
  }

  function systemPromptPathFor(spawnCallIndex: number): string {
    const args = (spawn as any).mock.calls[spawnCallIndex][1] as string[];
    const idx = args.indexOf("--append-system-prompt");
    return args[idx + 1];
  }

  function completeRequest(procIndex: number) {
    const proc = (spawn as any).mock.results[procIndex].value;
    proc.stdout.write(
      JSON.stringify({ type: "result", subtype: "success", result: "ok" }) +
        "\n",
    );
    proc.stdout.end();
  }

  it("finishing one request's subprocess never deletes another in-flight request's system prompt or MCP files", async () => {
    const model = mockModels[0] as any;

    const mcpConfigPathA = writeMcpConfig([
      { name: "toolA", description: "Tool A", inputSchema: {} },
    ]);
    const mcpConfigPathB = writeMcpConfig([
      { name: "toolB", description: "Tool B", inputSchema: {} },
    ]);
    const schemaPathA = schemaPathFor(mcpConfigPathA);
    const schemaPathB = schemaPathFor(mcpConfigPathB);

    // Two requests in flight at once, each with its own system prompt and
    // MCP config/schema pair (mirrors two overlapping streamSimple turns).
    streamViaCli(
      model,
      { messages: [{ role: "user", content: "A" }], systemPrompt: "Prompt A" },
      { mcpConfigPath: mcpConfigPathA } as any,
    );
    streamViaCli(
      model,
      { messages: [{ role: "user", content: "B" }], systemPrompt: "Prompt B" },
      { mcpConfigPath: mcpConfigPathB } as any,
    );
    await vi.advanceTimersByTimeAsync(0);

    const sysPromptPathA = systemPromptPathFor(0);
    const sysPromptPathB = systemPromptPathFor(1);
    expect(sysPromptPathA).not.toBe(sysPromptPathB);

    // Everything is on disk while both requests are still in flight.
    expect(existsSync(sysPromptPathA)).toBe(true);
    expect(existsSync(sysPromptPathB)).toBe(true);
    expect(existsSync(mcpConfigPathA)).toBe(true);
    expect(existsSync(mcpConfigPathB)).toBe(true);
    expect(existsSync(schemaPathA)).toBe(true);
    expect(existsSync(schemaPathB)).toBe(true);

    // Request A completes first.
    completeRequest(0);
    await vi.advanceTimersByTimeAsync(100);

    // A's own files are gone; B's are untouched since B hasn't completed.
    expect(existsSync(sysPromptPathA)).toBe(false);
    expect(existsSync(mcpConfigPathA)).toBe(false);
    expect(existsSync(schemaPathA)).toBe(false);
    expect(existsSync(sysPromptPathB)).toBe(true);
    expect(existsSync(mcpConfigPathB)).toBe(true);
    expect(existsSync(schemaPathB)).toBe(true);
    expect(readFileSync(sysPromptPathB, "utf-8")).toBe("Prompt B");

    // Request B completes afterwards and cleans up only its own files.
    completeRequest(1);
    await vi.advanceTimersByTimeAsync(100);

    expect(existsSync(sysPromptPathB)).toBe(false);
    expect(existsSync(mcpConfigPathB)).toBe(false);
    expect(existsSync(schemaPathB)).toBe(false);
  });
});
