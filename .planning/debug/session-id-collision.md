---
status: resolved
trigger: "Every request on a pi session with history failed immediately with 'Error: Session ID <uuid> is already in use.' — the CLI rejected the turn before any model output."
created: 2026-08-11
updated: 2026-08-16
---

## Symptoms

expected: A new Claude CLI subprocess starts and streams a turn
actual: The subprocess exits immediately; the turn dies before any stream event
errors: `Error: Session ID 019ff6a4-15ce-77e0-a197-fbf225c02da8 is already in use.`
reproduction: Any pi session whose id had already been used as a CLI `--session-id` — i.e. any session that had previously run a turn through an earlier runtime, then ran another
started: Present since session continuity was introduced; surfaced when a long-lived pi session was reused across runtime restarts

## Root cause

`resolveNewCliSessionId()` returned **pi's own session id** as the CLI `--session-id` for a
new or rebuilt Claude session. Those two identities have no reason to coincide, and reusing
pi's id means the CLI is handed an id that may already own a transcript on disk. The Claude
CLI rejects that outright rather than appending, so the turn is killed before it starts.

The failing id (`019ff6a4-15ce-77e0-a197-fbf225c02da8`) was pi's session id for the
strangeq working session — the CLI had a transcript at that path from an earlier runtime.

**The general defect: pi's session identity and the CLI's session identity are independent,
and the code treated them as one.** A new CLI session must be a fresh id; `--resume` against
an existing id is a *separate* decision, and one that has to be earned by a durable `result`.

## Fix

`resolveNewCliSessionId()` now mints a fresh `randomUUID()` whenever a pi session id is
present (`src/session-continuity.ts`). It still returns `undefined` when there is no pi
session, so stateless callers are unaffected.

Resume is unchanged and remains gated separately: a CLI turn is durable only once it emits
its own `result`, and resume additionally requires a structural fingerprint match on the
durable prefix. Break-early, errors, aborts, inactivity timeouts, and signal-terminated
closes all invalidate continuation rather than leaving a resumable-looking state.

Landed in `9a36337` on branch `pi-0.84-migration-and-lifecycle-hardening`, together with the
pi 0.84 package migration — the two could not be split without an intermediate commit that
does not build.

## Verification — commands run, 2026-08-11

- focused session/provider tests: **81/81**
- `npm test`: **392/392** at that commit (the suite is 397 today; the internal-tool timeout
  fix in `71f540b` added five tests — see
  [internal-tool-timeout.md](internal-tool-timeout.md))
- the exact former collision reproduced as a smoke test: `EXIT=0`, `STDOUT=OK`

files_changed:
  - src/session-continuity.ts
  - tests/session-continuity.test.ts

## Why this record exists

Nothing recorded this defect when it was fixed. It was diagnosed, fixed, tested, and
committed with only the commit message carrying it — and a commit message is not where
anyone looks for "has this failure mode been seen before." The sibling record in
[internal-tool-timeout.md](internal-tool-timeout.md) shows the opposite failure of the same
system: a record that said `resolved` while no fix existed. **Both directions cost the same
thing — the next reader cannot tell the state of the tree from the notes.**
