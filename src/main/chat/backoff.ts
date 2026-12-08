export interface BackoffOptions {
  /** Delay for the first retry, in milliseconds. */
  baseMs?: number
  /** Upper bound for any retry delay, in milliseconds. */
  maxMs?: number
  /** 0..1 fraction of a delay that may be randomized; 0 disables jitter. */
  jitter?: number
  /** Injectable RNG, for tests. */
  random?: () => number
}

const DEFAULT_BASE = 1_000
const DEFAULT_MAX = 30_000
const DEFAULT_JITTER = 0.5
const MAX_EXPONENT = 30

/**
 * Exponential backoff with equal jitter.
 *
 * `attempt` is the zero-based retry index: 0 -> baseMs, 1 -> 2 * baseMs, ...
 * The raw delay is capped at `maxMs`, then spread over
 * `[raw * (1 - jitter), raw]` so several clients reconnecting at once do not
 * hammer the server in lockstep.
 */
export function backoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const baseMs = Math.max(1, options.baseMs ?? DEFAULT_BASE)
  const maxMs = Math.max(baseMs, options.maxMs ?? DEFAULT_MAX)
  const jitter = Math.min(1, Math.max(0, options.jitter ?? DEFAULT_JITTER))
  const random = options.random ?? Math.random

  const index = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0
  const raw = Math.min(maxMs, baseMs * 2 ** Math.min(index, MAX_EXPONENT))
  const roll = Math.min(1, Math.max(0, random()))
  const jittered = raw * (1 - jitter) + raw * jitter * roll
  return Math.round(Math.min(maxMs, Math.max(0, jittered)))
}

/** Whole seconds shown in status details, never below 1. */
export function retrySeconds(delayMs: number): number {
  return Math.max(1, Math.ceil(delayMs / 1000))
}
