/**
 * Tracks, per pi session, whether the Claude CLI's on-disk session transcript
 * is durably synchronized with what pi believes the conversation history is
 * -- so streamViaCli only ever passes --resume when that's actually safe,
 * and rebuilds full context into a fresh CLI session id otherwise.
 *
 * A CLI turn is durable only once it reaches its own "result" message
 * naturally. Break-early (killing the subprocess right after message_stop,
 * before "result"), errors, aborts, inactivity timeouts, and signal-
 * terminated closes all end the turn before the CLI has necessarily flushed
 * it to disk. Resuming from any of those risks the CLI loading a stale or
 * partially-written transcript while pi's own history has already moved on
 * -- so every non-durable outcome invalidates continuation instead of
 * leaving the prior (possibly still-valid-looking) state in place.
 *
 * Concurrency: two overlapping streamViaCli calls for the same pi session
 * (e.g. an abort immediately followed by a retry) must never let the
 * slower call's completion clobber a faster, more recent call's outcome --
 * regardless of which one finishes first. beginTurn() hands out a
 * monotonically increasing generation token per pi session; every write
 * (markContinuationDurable / invalidateContinuation) must present the
 * token it was handed at the start of its turn, and is silently dropped if
 * a later turn has since begun. This is a compare-and-swap, not a lock --
 * writes never block, they just lose the race if they're stale.
 *
 * That token is drawn from a single counter shared across all pi sessions
 * (not reset per session) specifically so it also survives
 * clearAllContinuationState(): if it were reset with the map, a pre-clear
 * token could numerically collide with a post-clear token for the same
 * session id (ABA), letting a late close callback from the old, torn-down
 * turn pass the CAS against a brand-new turn's state. A globally
 * never-reused token makes that collision impossible regardless of how
 * many times state has been cleared in between.
 */

import { randomUUID } from "node:crypto";

interface ContinuationState {
  /** The Claude CLI's own session id currently associated with this pi session. */
  cliSessionId: string;
  /**
   * A structural fingerprint of each message present at the moment
   * cliSessionId's turn completed durably, kept only while resume is safe.
   * Undefined means this cliSessionId is not (or no longer) safe to resume
   * -- the next call must rebuild. Compared structurally (not by object
   * reference, since pi may reasonably reconstruct message objects between
   * calls) on the next call: if any of these no longer matches the message
   * at the same position, pi rewrote history underneath us (branch,
   * compaction, edit) rather than just appending after it, and the resume
   * prompt builder's "only the new tail" assumption no longer holds.
   */
  durableFingerprint?: readonly string[];
}

/** The exact durable cut point: which CLI session to resume, and where in
 * `messages` its durably-synced prefix ends. Every message from `cutIndex`
 * onward was appended after the CLI last durably saw this conversation and
 * must be replayed into the resume prompt -- none of it may be dropped or
 * guessed at from role adjacency. */
export interface ResumePoint {
  cliSessionId: string;
  cutIndex: number;
}

const continuationBySessionId = new Map<string, ContinuationState>();

/** Most recently claimed generation token per pi session, backing the CAS
 * in markContinuationDurable/invalidateContinuation (see module docstring).
 * Cleared by clearAllContinuationState(); deliberately does NOT reset
 * nextGeneration, so a token issued before a clear can never be mistaken
 * for one issued after it. */
const generationBySessionId = new Map<string, number>();

/** Global counter backing beginTurn()'s tokens. Shared across every pi
 * session and never reset (including across clearAllContinuationState())
 * so tokens are never reused -- see module docstring. */
let nextGeneration = 0;

/** Monotonic tiebreaker so a message that can't be fingerprinted (JSON.stringify throws, e.g. circular, or returns undefined, e.g. a function) never spuriously compares equal to another such message. */
let unfingerprintableCounter = 0;

/**
 * A structural fingerprint for a single message, used to detect whether pi
 * rewrote history rather than just appended to it. Content-based rather
 * than reference-based so two calls that legitimately rebuild the same
 * logical message as a new object (e.g. after (de)serializing state) still
 * compare equal.
 */
function fingerprint(message: unknown): string {
  try {
    const json = JSON.stringify(message);
    if (json !== undefined) return json;
  } catch {
    // Circular or otherwise unserializable -- fall through to the
    // never-matches fallback below.
  }
  return `\0unfingerprintable:${unfingerprintableCounter++}`;
}

/**
 * Claim a generation token for a new streamViaCli turn on this pi session.
 * Must be called once per turn, before any write to this module's state,
 * and the returned token threaded through to that turn's eventual
 * markContinuationDurable/invalidateContinuation call. See module
 * docstring for the CAS this backs. Returns 0 (never a real token) when
 * piSessionId is undefined, since stateless calls never write anyway.
 *
 * Tokens are drawn from a global counter, not a per-session one, so they
 * are never reused -- including across a clearAllContinuationState() call
 * in between -- which is what keeps a stale pre-clear token from ever
 * numerically colliding with a post-clear token for the same session id.
 */
export function beginTurn(piSessionId: string | undefined): number {
  if (!piSessionId) return 0;
  const next = ++nextGeneration;
  generationBySessionId.set(piSessionId, next);
  return next;
}

/** Whether `generation` is still the most recently claimed token for
 * `piSessionId` -- i.e. no later turn has begun since it was claimed. */
function isCurrentGeneration(piSessionId: string, generation: number): boolean {
  return generationBySessionId.get(piSessionId) === generation;
}

/**
 * Decide whether it's safe to --resume for this pi session, and exactly
 * where its durable prefix ends. Returns undefined when the caller must
 * rebuild instead: no durable prior turn, the conversation didn't grow
 * since that turn, or its message prefix no longer matches
 * (branch/compaction/edit).
 */
export function resolveResumeSessionId(
  piSessionId: string | undefined,
  messages: readonly unknown[],
): ResumePoint | undefined {
  if (!piSessionId) return undefined;
  const state = continuationBySessionId.get(piSessionId);
  if (!state?.durableFingerprint) return undefined;

  const priorFingerprint = state.durableFingerprint;
  if (messages.length <= priorFingerprint.length) return undefined;
  for (let i = 0; i < priorFingerprint.length; i++) {
    if (fingerprint(messages[i]) !== priorFingerprint[i]) return undefined;
  }
  return {
    cliSessionId: state.cliSessionId,
    cutIndex: priorFingerprint.length,
  };
}

/**
 * The CLI session id to use when NOT resuming (first turn, or rebuilding
 * after an invalidated one). Always mint a brand-new UUID: a pi session id
 * may already name a Claude transcript left by an earlier extension runtime,
 * and Claude rejects --session-id when that id is already in use. The
 * pi-to-Claude association is recorded only after a durable result, so a
 * fresh id is the safe choice whenever continuation cannot be proven.
 */
export function resolveNewCliSessionId(
  piSessionId: string | undefined,
): string | undefined {
  return piSessionId ? randomUUID() : undefined;
}

/**
 * Record that `cliSessionId` durably reflects `messages` for `piSessionId`
 * -- safe to --resume from on a later call whose history still has these
 * exact messages as an unchanged, grown-upon prefix. `generation` must be
 * the token this turn claimed from beginTurn(); if a later turn has since
 * begun for the same pi session, this write is stale and dropped so it can
 * never overwrite that newer turn's outcome.
 */
export function markContinuationDurable(
  piSessionId: string | undefined,
  cliSessionId: string | undefined,
  messages: readonly unknown[],
  generation: number,
): void {
  if (!piSessionId || !cliSessionId) return;
  if (!isCurrentGeneration(piSessionId, generation)) return;
  continuationBySessionId.set(piSessionId, {
    cliSessionId,
    durableFingerprint: messages.map(fingerprint),
  });
}

/**
 * Discard resume-safety for `piSessionId` after a non-durable outcome
 * (break-early, error, abort, timeout, or an abnormal subprocess close).
 * `cliSessionId` records which CLI session id that non-durable turn used,
 * purely so a concurrent read of the map reflects what actually ran; it is
 * never treated as safe to resume. The pi session id itself stays tracked
 * (rather than being deleted) so the next call knows it has been attempted
 * before and mints a fresh CLI session id instead of reusing pi's own.
 * `generation` must be the token this turn claimed from beginTurn(); if a
 * later turn has since begun for the same pi session, this write is stale
 * and dropped so it can never overwrite that newer turn's outcome.
 */
export function invalidateContinuation(
  piSessionId: string | undefined,
  cliSessionId: string | undefined,
  generation: number,
): void {
  if (!piSessionId) return;
  if (!isCurrentGeneration(piSessionId, generation)) return;
  continuationBySessionId.set(piSessionId, {
    cliSessionId:
      cliSessionId ??
      continuationBySessionId.get(piSessionId)?.cliSessionId ??
      piSessionId,
  });
}

/**
 * Drop all tracked continuation state. Called on runtime/session teardown
 * (session_shutdown, crash backstop) so state never outlives the pi
 * sessions it describes.
 */
export function clearAllContinuationState(): void {
  continuationBySessionId.clear();
  generationBySessionId.clear();
}
