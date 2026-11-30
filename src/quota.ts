// Pure quota exhaustion detection and reset-duration parsing across all 5 managed providers.
// Zero network calls, zero active CLI polling.

import type { ManagedProvider } from './protocol'

export interface QuotaMatch {
  matched: boolean
  providerHint: ManagedProvider | null
  resetMs: number | null
  reason: string
}

const IGNORE_NOISE =
  /Cache\(|retrieveUserQuotaSummary|quotaProject=|not logged into|admin controls|doRefreshQuota|mock|dry-run/i

// Provider-specific hard quota exhaustion phrases (5-hour, weekly, spend-cap, account limit)
const ANTIGRAVITY_HARD =
  /Individual quota reached|You have exhausted your (?:quota|capacity) on this model|Please upgrade your subscription to increase your limits|Contact your administrator to enable overages/i

const CLAUDE_HARD =
  /You'?ve hit your (?:usage )?limit|Claude usage limit reached|Claude AI usage limit reached|5-hour limit reached|five[- ]hour limit|weekly (?:usage )?limit reached|extra usage.*disabled|hit your rate limit/i

const CODEX_HARD =
  /You'?ve hit your usage limit|usage limit has been reached|exceeded your (?:current )?(?:quota|usage limit)|weekly usage limit|5-hour usage limit|rate_limit_exceeded.*(?:quota|limit|reset|upgrade)/i

const GENERIC_HARD =
  /(?:weekly|5[- ]hour|five[- ]hour|subscription|account|usage) (?:quota|limit) (?:reached|exceeded|exhausted)|out of (?:quota|credits)|insufficient_quota/i

const SOFT_429 =
  /(?:RESOURCE_EXHAUSTED|ResourceExhausted|HTTP 429|code 429|status 429|rate_limit_exceeded|rate_limit_error|Too Many Requests).*(?:quota|limit|exhausted|resets? (?:in|at|after)|try again in)/i

const RESET_LEAD = /\b(?:resets? (?:in|after)|retry in|try again in|available in)\s+/i
const CLOCK_RESET = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i

const DURATION_PART =
  /^(\d{1,9}(?:\.\d{1,12})?)\s*(milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])(?:\s*,)?(?:\s*and)?\s*/i

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000
}

const TRANSIENT_THRESHOLD_MS = 5 * 60_000

/** Parse relative reset waits like "1h41m54s", "4d 3h", or "3 hours and 5 minutes". */
export function parseResetMs(text: string, nowMs: number = Date.now()): number | null {
  const lead = RESET_LEAD.exec(text)
  if (lead) {
    let rest = text.slice(lead.index + lead[0].length)
    let total = 0
    let parts = 0
    while (parts < 6) {
      const m = DURATION_PART.exec(rest)
      if (!m) break
      const value = Number(m[1])
      const unit = m[2].toLowerCase()
      const mult =
        unit === 'ms' || unit.startsWith('milli')
          ? UNIT_MS.ms
          : unit === 'm' || unit.startsWith('mi')
            ? UNIT_MS.m
            : UNIT_MS[unit[0]]
      if (Number.isFinite(value) && mult) {
        total += value * mult
        parts += 1
      }
      rest = rest.slice(m[0].length)
    }
    if (parts > 0 && Number.isFinite(total) && total > 0) {
      return Math.round(total)
    }
  }

  // Fallback: "resets 3pm" / "resets at 14:30"
  const clock = CLOCK_RESET.exec(text)
  if (clock) {
    let hour = Number(clock[1])
    const minute = clock[2] ? Number(clock[2]) : 0
    const meridiem = clock[3]?.toLowerCase()
    if (meridiem === 'pm' && hour < 12) hour += 12
    if (meridiem === 'am' && hour === 12) hour = 0
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const target = new Date(nowMs)
      target.setHours(hour, minute, 0, 0)
      if (target.getTime() <= nowMs) {
        target.setDate(target.getDate() + 1)
      }
      const delta = target.getTime() - nowMs
      if (delta > 0 && delta <= 24 * 3_600_000) {
        return delta
      }
    }
  }

  return null
}

/** Detect whether a log or terminal line represents a real subscription quota exhaustion. */
export function detectQuotaExhaustion(
  line: string,
  expectedProvider: ManagedProvider | null = null,
  nowMs: number = Date.now()
): QuotaMatch {
  const trimmed = line.trim()
  if (!trimmed || trimmed.length > 4096) {
    return { matched: false, providerHint: null, resetMs: null, reason: '' }
  }
  if (IGNORE_NOISE.test(trimmed)) {
    return { matched: false, providerHint: null, resetMs: null, reason: '' }
  }

  const resetMs = parseResetMs(trimmed, nowMs)

  if (ANTIGRAVITY_HARD.test(trimmed)) {
    return {
      matched: true,
      providerHint: expectedProvider ?? 'antigravity',
      resetMs,
      reason: 'antigravity_quota_reached'
    }
  }
  if (CLAUDE_HARD.test(trimmed)) {
    return {
      matched: true,
      providerHint: expectedProvider ?? 'claude',
      resetMs,
      reason: 'claude_usage_limit'
    }
  }
  if (CODEX_HARD.test(trimmed)) {
    return {
      matched: true,
      providerHint: expectedProvider ?? 'codex',
      resetMs,
      reason: 'codex_usage_limit'
    }
  }
  if (GENERIC_HARD.test(trimmed)) {
    return {
      matched: true,
      providerHint: expectedProvider,
      resetMs,
      reason: 'subscription_quota_reached'
    }
  }
  if (SOFT_429.test(trimmed)) {
    // Ignore short (< 5m) transient per-minute capacity retries
    if (resetMs !== null && resetMs < TRANSIENT_THRESHOLD_MS) {
      return { matched: false, providerHint: null, resetMs, reason: 'transient_short_retry' }
    }
    return {
      matched: true,
      providerHint: expectedProvider,
      resetMs,
      reason: 'http_429_quota_limit'
    }
  }

  return { matched: false, providerHint: null, resetMs: null, reason: '' }
}

/** Infer which managed Orca provider an agent name or terminal title refers to. */
export function inferProvider(hint: string | null | undefined): ManagedProvider | null {
  if (!hint) return null
  const lower = hint.toLowerCase()
  if (lower.includes('antigravity') || /\bagy\b/.test(lower) || lower.includes('gemini')) {
    return 'antigravity'
  }
  if (lower.includes('claude')) return 'claude'
  if (lower.includes('codex')) return 'codex'
  if (lower.includes('opencode')) return 'opencode'
  if (lower.includes('devin')) return 'devin'
  return null
}

/** Parse comma-separated provider setting into normalized unique list. */
export function parseEnabledProviders(raw: unknown): ManagedProvider[] {
  const valid = new Set<ManagedProvider>(['antigravity', 'claude', 'codex', 'opencode', 'devin'])
  if (typeof raw !== 'string') {
    return ['antigravity', 'claude', 'codex', 'opencode', 'devin']
  }
  const out: ManagedProvider[] = []
  for (const token of raw.split(/[,\s]+/)) {
    const k = token.trim().toLowerCase() as ManagedProvider
    if (valid.has(k) && !out.includes(k)) {
      out.push(k)
    }
  }
  return out
}

export function clampCooldownMs(
  resetMs: number | null,
  fallbackMinutes: number
): number {
  const minMs = 10 * 60_000
  const maxMs = 7 * 86_400_000 + 3_600_000
  const raw = resetMs !== null && resetMs > 0 ? resetMs : fallbackMinutes * 60_000
  return Math.max(minMs, Math.min(maxMs, raw))
}
