// ============================================================================
// commitWithRetry — "two actions in the same instant both count".
//
// Every game action is: load the game → run the pure engine → commit, where the
// commit only succeeds if the room's `seq` is still the one we loaded
// (monopoly_commit / mundass_commit). When two actions arrive together, one
// loses that check. The functions used to hand the loser straight back to the
// browser as { conflict: true } and the browser dropped it silently — a vote, a
// finished task or a bid simply vanished. Measured on production with 12
// players acting at once: 9-10 of 12 actions were lost.
//
// The fix is to redo the loser HERE, against the fresh state: reload, re-run the
// engine (so the action is fully re-validated — if the game has moved on and the
// action is no longer legal, the player gets the engine's real reason), commit
// again. A short random wait between attempts spreads a burst out so the
// attempts stop colliding.
//
// Not everything should be retried: for a deadline `tick` (and `start`) losing
// the race means someone else already did the work, so the caller passes
// retry: false and the conflict is returned as before.
// ============================================================================

export type Step<Body> =
  | { reply: Body } // rejected / nothing to do → answer now, no commit
  | { expectedSeq: number; patch: unknown }

export interface RetryOptions<State, Body> {
  /** The state already loaded for the first attempt (saves a round trip). */
  first: State
  /** Reload the full state. Return null if the room no longer exists. */
  load: () => Promise<State | null>
  /** Run the engine against `state`. Must not rely on anything from a previous attempt. */
  step: (state: State) => Step<Body>
  /** Seq-gated commit. Resolves to the snapshot; `conflict: true` means the seq had moved. */
  commit: (expectedSeq: number, patch: unknown) => Promise<(Body & { conflict?: boolean }) | null>
  /** false → a conflict is final (ticks, start). */
  retry: boolean
  maxAttempts?: number
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

export interface RetryResult<Body> {
  /** ok = committed · reply = engine answered without a commit · conflict = gave up · gone = room vanished */
  outcome: 'ok' | 'reply' | 'conflict' | 'gone'
  body: Body | null
  attempts: number
}

export const DEFAULT_MAX_ATTEMPTS = 8

/** Wait before attempt number `attempt` (1-based retry index): grows with each retry, always random. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  return Math.round(20 + random() * 80 * attempt)
}

export async function commitWithRetry<State, Body>(o: RetryOptions<State, Body>): Promise<RetryResult<Body>> {
  const max = o.retry ? Math.max(1, o.maxAttempts ?? DEFAULT_MAX_ATTEMPTS) : 1
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const random = o.random ?? Math.random

  let state = o.first
  let last: (Body & { conflict?: boolean }) | null = null

  for (let i = 0; i < max; i++) {
    if (i > 0) {
      await sleep(backoffMs(i, random))
      const fresh = await o.load()
      if (!fresh) return { outcome: 'gone', body: null, attempts: i }
      state = fresh
    }
    const s = o.step(state)
    if ('reply' in s) return { outcome: 'reply', body: s.reply, attempts: i + 1 }
    const snap = await o.commit(s.expectedSeq, s.patch)
    if (!snap?.conflict) return { outcome: 'ok', body: snap as Body, attempts: i + 1 }
    last = snap
  }
  return { outcome: 'conflict', body: last as Body | null, attempts: max }
}
