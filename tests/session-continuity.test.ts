import { describe, it, expect, beforeEach } from "vitest";
import {
  beginTurn,
  resolveResumeSessionId,
  resolveNewCliSessionId,
  markContinuationDurable,
  invalidateContinuation,
  clearAllContinuationState,
} from "../src/session-continuity";

describe("session-continuity", () => {
  beforeEach(() => {
    clearAllContinuationState();
  });

  describe("first turn", () => {
    it("never resumes when no state has ever been tracked", () => {
      expect(
        resolveResumeSessionId("sess-1", [{ role: "user" }]),
      ).toBeUndefined();
    });

    it("mints a fresh CLI session id instead of reusing pi's own id on the first turn", () => {
      const first = resolveNewCliSessionId("sess-1");
      const second = resolveNewCliSessionId("sess-1");

      expect(first).toMatch(/^[0-9a-f-]{36}$/);
      expect(first).not.toBe("sess-1");
      expect(second).not.toBe("sess-1");
      expect(second).not.toBe(first);
    });

    it("returns undefined for both when piSessionId is not provided (stateless mode)", () => {
      expect(
        resolveResumeSessionId(undefined, [{ role: "user" }]),
      ).toBeUndefined();
      expect(resolveNewCliSessionId(undefined)).toBeUndefined();
    });
  });

  describe("durable resume", () => {
    it("resumes with the durable CLI session id and the exact cut index once the conversation has grown past it", () => {
      const turn1 = [{ role: "user", content: "hi" }];
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", "cli-abc", turn1, gen1);

      const turn2 = [
        ...turn1,
        { role: "assistant", content: "hello" },
        { role: "user", content: "again" },
      ];
      expect(resolveResumeSessionId("sess-1", turn2)).toEqual({
        cliSessionId: "cli-abc",
        cutIndex: turn1.length,
      });
    });

    it("cutIndex always equals the durable message count, regardless of how much new content has since been appended", () => {
      const turn1 = [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ];
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", "cli-abc", turn1, gen1);

      const grown = [
        ...turn1,
        { role: "user", content: "one" },
        { role: "user", content: "two" },
        { role: "toolResult", toolName: "read", content: "three" },
      ];
      const resumePoint = resolveResumeSessionId("sess-1", grown);
      expect(resumePoint).toEqual({ cliSessionId: "cli-abc", cutIndex: 2 });
      // The cut index is exactly where the new tail begins -- every message
      // from there on must be treated as appended, none guessed away.
      expect(grown.slice(resumePoint!.cutIndex)).toEqual([
        { role: "user", content: "one" },
        { role: "user", content: "two" },
        { role: "toolResult", toolName: "read", content: "three" },
      ]);
    });

    it("does not resume when the message count has not grown since the durable point", () => {
      const turn1 = [{ role: "user", content: "hi" }];
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", "cli-abc", turn1, gen1);

      // Same length as the durable snapshot -- no new turn appended yet.
      expect(resolveResumeSessionId("sess-1", turn1.slice())).toBeUndefined();
    });

    it("does not resume when the message count shrank (e.g. compaction)", () => {
      const turn1 = [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "more" },
      ];
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", "cli-abc", turn1, gen1);

      expect(resolveResumeSessionId("sess-1", [turn1[0]])).toBeUndefined();
    });

    it("still resumes when pi reconstructs an equivalent message as a new object (no false mismatch from identity alone)", () => {
      const turn1 = [{ role: "user", content: "hi" }];
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", "cli-abc", turn1, gen1);

      // A different object, but structurally identical content -- e.g. pi
      // rebuilt its message array from serialized state between calls.
      // This must still be treated as an unchanged prefix.
      const reconstructed = [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
      ];
      expect(resolveResumeSessionId("sess-1", reconstructed)).toEqual({
        cliSessionId: "cli-abc",
        cutIndex: 1,
      });
    });

    it("does not resume when a message in the durable prefix was replaced with different content (branch/compaction/edit)", () => {
      const turn1 = [{ role: "user", content: "hi" }];
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", "cli-abc", turn1, gen1);

      // A compaction-style rewrite: the original message is replaced by a
      // summary with different content at the same position.
      const turn2 = [
        { role: "user", content: "[compacted summary]" },
        { role: "assistant", content: "hello" },
      ];
      expect(resolveResumeSessionId("sess-1", turn2)).toBeUndefined();
    });

    it("never resumes when a durable message was unserializable (circular), even against an identical-looking circular message next time", () => {
      const circular: any = { role: "user" };
      circular.self = circular;
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", "cli-abc", [circular], gen1);

      const anotherCircular: any = { role: "user" };
      anotherCircular.self = anotherCircular;
      const turn2 = [anotherCircular, { role: "assistant", content: "hello" }];
      // Conservative: an unserializable message can never be proven
      // unchanged, so it always forces a rebuild rather than a stale resume.
      expect(resolveResumeSessionId("sess-1", turn2)).toBeUndefined();
    });

    it("does not mint a new CLI session id while a durable resume is available", () => {
      const turn1 = [{ role: "user", content: "hi" }];
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", "cli-abc", turn1, gen1);
      // resolveNewCliSessionId is orthogonal -- the caller only invokes it
      // when resolveResumeSessionId returned undefined -- but confirm it
      // still mints fresh ids rather than ever returning the durable one,
      // since callers must not accidentally reuse it as a "new" id.
      expect(resolveNewCliSessionId("sess-1")).not.toBe("sess-1");
      expect(resolveNewCliSessionId("sess-1")).not.toBe("cli-abc");
    });
  });

  describe("invalidation (break-early / error / abort / timeout / abnormal close)", () => {
    it("no longer resumes after invalidation, even if it was previously durable", () => {
      const turn1 = [{ role: "user", content: "hi" }];
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", "cli-abc", turn1, gen1);
      const gen2 = beginTurn("sess-1");
      invalidateContinuation("sess-1", "cli-abc", gen2);

      const turn2 = [...turn1, { role: "assistant", content: "hello" }];
      expect(resolveResumeSessionId("sess-1", turn2)).toBeUndefined();
    });

    it("mints a fresh CLI session id (distinct from pi's own and the prior CLI id) after invalidation", () => {
      const gen1 = beginTurn("sess-1");
      invalidateContinuation("sess-1", "cli-broken", gen1);

      const nextId = resolveNewCliSessionId("sess-1");
      expect(nextId).toBeDefined();
      expect(nextId).not.toBe("sess-1");
      expect(nextId).not.toBe("cli-broken");
    });

    it("is a no-op when piSessionId is undefined", () => {
      expect(() => invalidateContinuation(undefined, "cli-x", 1)).not.toThrow();
      expect(resolveNewCliSessionId(undefined)).toBeUndefined();
    });

    it("falls back to the previously tracked CLI session id when invalidated without one explicitly given", () => {
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", "cli-abc", [{ role: "user" }], gen1);
      const gen2 = beginTurn("sess-1");
      invalidateContinuation("sess-1", undefined, gen2);

      // No longer durable/resumable, but still known-attempted -- the next
      // id must be freshly minted, not pi's own session id.
      expect(
        resolveResumeSessionId("sess-1", [
          { role: "user" },
          { role: "assistant" },
        ]),
      ).toBeUndefined();
      expect(resolveNewCliSessionId("sess-1")).not.toBe("sess-1");
    });

    it("invalidating a session that was never tracked still marks it as attempted", () => {
      const gen1 = beginTurn("sess-never-seen");
      invalidateContinuation("sess-never-seen", undefined, gen1);
      // Because it's now "attempted", the next id must be freshly minted,
      // not pi's own session id (which the very-first-turn path would use).
      expect(resolveNewCliSessionId("sess-never-seen")).not.toBe(
        "sess-never-seen",
      );
    });

    it("a later durable turn after a rebuild resumes the replacement id (not the broken one)", () => {
      // Turn 1: broke early.
      const gen1 = beginTurn("sess-1");
      invalidateContinuation("sess-1", "cli-broken", gen1);

      // Turn 2: rebuild mints a fresh id and this turn completes durably.
      const freshId = resolveNewCliSessionId("sess-1")!;
      expect(freshId).not.toBe("cli-broken");
      const turn2Messages = [
        { role: "user", content: "hi" },
        { role: "assistant", content: "[used tool]" },
        { role: "toolResult", content: "result" },
      ];
      const gen2 = beginTurn("sess-1");
      markContinuationDurable("sess-1", freshId, turn2Messages, gen2);

      // Turn 3: resumes the replacement id, not the original broken one.
      const turn3Messages = [
        ...turn2Messages,
        { role: "assistant", content: "done" },
        { role: "user", content: "thanks" },
      ];
      expect(resolveResumeSessionId("sess-1", turn3Messages)).toEqual({
        cliSessionId: freshId,
        cutIndex: turn2Messages.length,
      });
    });
  });

  describe("concurrent pi sessions", () => {
    it("tracks continuation state independently per pi session id", () => {
      const messagesA = [{ role: "user", content: "A1" }];
      const messagesB = [{ role: "user", content: "B1" }];
      const genA = beginTurn("sess-A");
      markContinuationDurable("sess-A", "cli-A", messagesA, genA);
      const genB = beginTurn("sess-B");
      invalidateContinuation("sess-B", "cli-B", genB);

      expect(
        resolveResumeSessionId("sess-A", [
          ...messagesA,
          { role: "assistant", content: "ok" },
        ]),
      ).toEqual({ cliSessionId: "cli-A", cutIndex: messagesA.length });
      expect(
        resolveResumeSessionId("sess-B", [
          ...messagesB,
          { role: "assistant", content: "ok" },
        ]),
      ).toBeUndefined();
    });
  });

  describe("overlapping calls for the same pi session (generation CAS)", () => {
    it("a slower older turn's durable completion never overwrites a newer turn's already-recorded outcome", () => {
      const gen1 = beginTurn("sess-1"); // Turn 1 starts first...
      const gen2 = beginTurn("sess-1"); // ...but turn 2 starts (and finishes) before turn 1 does.

      const turn2Messages = [{ role: "user", content: "turn 2" }];
      markContinuationDurable("sess-1", "cli-turn2", turn2Messages, gen2);

      // Turn 1 finally completes durably, late, with its own (older) view.
      const turn1Messages = [{ role: "user", content: "turn 1" }];
      markContinuationDurable("sess-1", "cli-turn1", turn1Messages, gen1);

      // Turn 2's outcome must still be what's recorded -- the stale turn 1
      // write must have been dropped rather than clobbering it.
      expect(
        resolveResumeSessionId("sess-1", [
          ...turn2Messages,
          { role: "assistant", content: "ok" },
        ]),
      ).toEqual({ cliSessionId: "cli-turn2", cutIndex: turn2Messages.length });
    });

    it("a slower older turn's invalidation never overwrites a newer turn's durable completion", () => {
      const gen1 = beginTurn("sess-1"); // Turn 1 (will break-early, late)
      const gen2 = beginTurn("sess-1"); // Turn 2 (starts after, completes durably first)

      const turn2Messages = [{ role: "user", content: "turn 2" }];
      markContinuationDurable("sess-1", "cli-turn2", turn2Messages, gen2);

      // Turn 1's break-early invalidation arrives late, after turn 2 already
      // recorded a durable outcome. It must not blow away turn 2's state.
      invalidateContinuation("sess-1", "cli-turn1", gen1);

      expect(
        resolveResumeSessionId("sess-1", [
          ...turn2Messages,
          { role: "assistant", content: "ok" },
        ]),
      ).toEqual({ cliSessionId: "cli-turn2", cutIndex: turn2Messages.length });
    });

    it("a slower older turn's durable completion never resurrects resumability after a newer turn invalidated it", () => {
      const gen1 = beginTurn("sess-1"); // Turn 1 (slow, will complete durably late)
      const gen2 = beginTurn("sess-1"); // Turn 2 (breaks early first)

      invalidateContinuation("sess-1", "cli-turn2", gen2);

      // Turn 1 finally reaches its own "result" and reports durable -- but
      // it's stale. It must not resurrect resume-safety out from under the
      // invalidation a newer turn already recorded.
      const turn1Messages = [{ role: "user", content: "turn 1" }];
      markContinuationDurable("sess-1", "cli-turn1", turn1Messages, gen1);

      expect(
        resolveResumeSessionId("sess-1", [
          ...turn1Messages,
          { role: "assistant", content: "ok" },
        ]),
      ).toBeUndefined();
    });

    it("beginTurn hands out strictly increasing tokens per pi session, independent across sessions", () => {
      const a1 = beginTurn("sess-A");
      const a2 = beginTurn("sess-A");
      const b1 = beginTurn("sess-B");
      expect(a2).toBeGreaterThan(a1);
      expect(b1).not.toBe(a2);
    });

    it("beginTurn is a stateless no-op (token 0) when piSessionId is undefined", () => {
      expect(beginTurn(undefined)).toBe(0);
      expect(beginTurn(undefined)).toBe(0);
    });
  });

  describe("clearAllContinuationState", () => {
    it("drops all tracked state so every session rebuilds from scratch", () => {
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", "cli-abc", [{ role: "user" }], gen1);
      const gen2 = beginTurn("sess-2");
      invalidateContinuation("sess-2", "cli-def", gen2);

      clearAllContinuationState();

      expect(
        resolveResumeSessionId("sess-1", [
          { role: "user" },
          { role: "assistant" },
        ]),
      ).toBeUndefined();
      // Post-clear, sess-2 rebuilds under a fresh Claude id rather than
      // risking collision with a transcript from the cleared runtime.
      const rebuiltId = resolveNewCliSessionId("sess-2");
      expect(rebuiltId).toMatch(/^[0-9a-f-]{36}$/);
      expect(rebuiltId).not.toBe("sess-2");
      expect(rebuiltId).not.toBe("cli-def");
    });

    it("resets generations too, so a pre-clear token can never validate a post-clear write", () => {
      const staleGen = beginTurn("sess-1");
      clearAllContinuationState();

      // The pre-clear generation must no longer be "current" for sess-1.
      markContinuationDurable(
        "sess-1",
        "cli-abc",
        [{ role: "user" }],
        staleGen,
      );
      expect(
        resolveResumeSessionId("sess-1", [
          { role: "user" },
          { role: "assistant" },
        ]),
      ).toBeUndefined();
    });

    it("never reuses a pre-clear token for a post-clear turn on the same pi session (ABA)", () => {
      const staleGen = beginTurn("sess-1"); // Old turn, still in flight.
      clearAllContinuationState(); // e.g. session_shutdown / crash backstop.
      const newGen = beginTurn("sess-1"); // Same pi session id resumes with a new turn.

      // The whole bug this guards against: a naive per-session counter that
      // resets on clear would hand out the exact same token number again,
      // letting the old turn's late callback masquerade as current.
      expect(newGen).not.toBe(staleGen);

      // The new turn records its own durable outcome first.
      markContinuationDurable(
        "sess-1",
        "cli-new",
        [{ role: "user", content: "new turn" }],
        newGen,
      );

      // The old turn's close callback finally fires late, using the token it
      // was handed before the clear. It must be dropped, not clobber the new
      // turn's state -- whether it tries to invalidate...
      invalidateContinuation("sess-1", "cli-stale", staleGen);
      expect(
        resolveResumeSessionId("sess-1", [
          { role: "user", content: "new turn" },
          { role: "assistant" },
        ]),
      ).toEqual({ cliSessionId: "cli-new", cutIndex: 1 });

      // ...or tries to overwrite with its own (stale) durable claim.
      markContinuationDurable(
        "sess-1",
        "cli-stale",
        [{ role: "user", content: "stale turn" }],
        staleGen,
      );
      expect(
        resolveResumeSessionId("sess-1", [
          { role: "user", content: "new turn" },
          { role: "assistant" },
        ]),
      ).toEqual({ cliSessionId: "cli-new", cutIndex: 1 });
    });
  });

  describe("markContinuationDurable guards", () => {
    it("is a no-op when piSessionId is undefined", () => {
      const gen1 = beginTurn(undefined);
      expect(() =>
        markContinuationDurable(undefined, "cli-x", [{ role: "user" }], gen1),
      ).not.toThrow();
      expect(
        resolveResumeSessionId(undefined, [{ role: "user" }]),
      ).toBeUndefined();
    });

    it("is a no-op when cliSessionId is undefined", () => {
      const gen1 = beginTurn("sess-1");
      markContinuationDurable("sess-1", undefined, [{ role: "user" }], gen1);
      expect(
        resolveResumeSessionId("sess-1", [
          { role: "user" },
          { role: "assistant" },
        ]),
      ).toBeUndefined();
    });

    it("is a no-op when the generation is stale (a newer turn has since begun)", () => {
      const gen1 = beginTurn("sess-1");
      beginTurn("sess-1"); // A newer turn begins before turn 1 writes.
      markContinuationDurable("sess-1", "cli-abc", [{ role: "user" }], gen1);
      expect(
        resolveResumeSessionId("sess-1", [
          { role: "user" },
          { role: "assistant" },
        ]),
      ).toBeUndefined();
    });
  });
});
