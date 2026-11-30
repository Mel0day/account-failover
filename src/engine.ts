// Core multi-provider account failover engine with per-account cooldowns,
// debounce guardrails, stale-account protection, and native Orca storage persistence.

import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AccountBackend, BackendAccount, BackendProviderAccounts } from './orca-cli'
import {
  ALL_PROVIDERS,
  type FailoverSnapshot,
  type ManagedProvider,
  type ProviderStatusView,
  type RotateResult,
  type SavedAccountView,
  type SwitchRecord
} from './protocol'
import { clampCooldownMs, parseEnabledProviders } from './quota'

export const STORAGE_KEY = 'failover.state.v1'
const MAX_HISTORY = 30

export interface CooldownEntry {
  provider: ManagedProvider
  accountId: string
  label: string
  until: number
  reason: string
  recordedAt: number
}

export interface PersistedState {
  cooldowns: Record<string, CooldownEntry>
  lastSwitchByProvider: Record<string, number>
  history: SwitchRecord[]
}

export interface PluginConfig {
  enabled: boolean
  enabledProviders: ManagedProvider[]
  debounceMs: number
  defaultCooldownMinutes: number
  watchAntigravityLogs: boolean
  notifyOnSwitch: boolean
  orcaCliPath: string
}

export function cooldownKey(provider: ManagedProvider, accountId: string): string {
  return `${provider}:${accountId}`
}

export function formatDurationShort(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const parts: string[] = []
  if (d) parts.push(`${d}d`)
  if (h) parts.push(`${h}h`)
  if (m) parts.push(`${m}m`)
  if (parts.length === 0) parts.push(`${s}s`)
  return parts.join('')
}

function emptyState(): PersistedState {
  return { cooldowns: {}, lastSwitchByProvider: {}, history: [] }
}

export async function readConfig(orca: OrcaWorkerApi): Promise<PluginConfig> {
  const all = await orca.settings.get()
  const enabled = typeof all.enabled === 'boolean' ? all.enabled : true
  const enabledProviders = parseEnabledProviders(all.providers)
  const debounceSec =
    typeof all.debounceSeconds === 'number' && Number.isFinite(all.debounceSeconds)
      ? Math.max(10, Math.min(3600, all.debounceSeconds))
      : 90
  const defaultCooldownMinutes =
    typeof all.defaultCooldownMinutes === 'number' && Number.isFinite(all.defaultCooldownMinutes)
      ? Math.max(5, Math.min(10080, all.defaultCooldownMinutes))
      : 30
  const watchAntigravityLogs =
    typeof all.watchAntigravityLogs === 'boolean' ? all.watchAntigravityLogs : true
  const notifyOnSwitch =
    typeof all.notifyOnSwitch === 'boolean' ? all.notifyOnSwitch : true
  const orcaCliPath = typeof all.orcaCliPath === 'string' ? all.orcaCliPath.trim() : ''

  return {
    enabled,
    enabledProviders,
    debounceMs: debounceSec * 1000,
    defaultCooldownMinutes,
    watchAntigravityLogs,
    notifyOnSwitch,
    orcaCliPath
  }
}

export async function loadPersistedState(orca: OrcaWorkerApi): Promise<PersistedState> {
  const raw = await orca.storage.get(STORAGE_KEY)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return emptyState()
  }
  const rec = raw as Record<string, unknown>
  const cooldowns =
    rec.cooldowns && typeof rec.cooldowns === 'object' && !Array.isArray(rec.cooldowns)
      ? (rec.cooldowns as Record<string, CooldownEntry>)
      : {}
  const lastSwitchByProvider =
    rec.lastSwitchByProvider &&
    typeof rec.lastSwitchByProvider === 'object' &&
    !Array.isArray(rec.lastSwitchByProvider)
      ? (rec.lastSwitchByProvider as Record<string, number>)
      : {}
  const history = Array.isArray(rec.history) ? (rec.history as SwitchRecord[]) : []
  return { cooldowns, lastSwitchByProvider, history }
}

export async function savePersistedState(
  orca: OrcaWorkerApi,
  state: PersistedState
): Promise<void> {
  const trimmed: PersistedState = {
    cooldowns: state.cooldowns,
    lastSwitchByProvider: state.lastSwitchByProvider,
    history: state.history.slice(-MAX_HISTORY)
  }
  await orca.storage.set(STORAGE_KEY, trimmed as unknown as JsonValue)
}

/** Pick next available account after `activeId`, skipping accounts in cooldown or visibly at 100%. */
export function pickNextCandidate(
  provider: ManagedProvider,
  accounts: BackendAccount[],
  activeId: string | null,
  cooldowns: Record<string, CooldownEntry>,
  nowMs: number
): { candidate: BackendAccount | null; earliestResetAt: number | null } {
  if (accounts.length < 2) {
    return { candidate: null, earliestResetAt: null }
  }
  const activeIdx = activeId ? accounts.findIndex((a) => a.id === activeId) : -1
  const start = activeIdx >= 0 ? (activeIdx + 1) % accounts.length : 0

  const ordered: BackendAccount[] = []
  for (let i = 0; i < accounts.length; i++) {
    const acc = accounts[(start + i) % accounts.length]
    if (acc.id !== activeId) ordered.push(acc)
  }

  let earliestResetAt: number | null = null
  const available: BackendAccount[] = []

  for (const acc of ordered) {
    const cd = cooldowns[cooldownKey(provider, acc.id)]
    if (cd && cd.until > nowMs) {
      if (earliestResetAt === null || cd.until < earliestResetAt) {
        earliestResetAt = cd.until
      }
      continue
    }
    available.push(acc)
  }

  if (available.length === 0) {
    return { candidate: null, earliestResetAt }
  }

  // For providers with rateLimits info (e.g. Claude/Codex), prefer an account not already at 100%
  const underCap = available.find((a) => a.usedPercent == null || a.usedPercent < 99)
  return { candidate: underCap ?? available[0], earliestResetAt: null }
}

export class FailoverEngine {
  private readonly orca: OrcaWorkerApi
  private readonly backend: AccountBackend
  private readonly now: () => number

  constructor(orca: OrcaWorkerApi, backend: AccountBackend, now: () => number = () => Date.now()) {
    this.orca = orca
    this.backend = backend
    this.now = now
  }

  async getSnapshot(): Promise<FailoverSnapshot> {
    const nowMs = this.now()
    const [config, state] = await Promise.all([
      readConfig(this.orca),
      loadPersistedState(this.orca)
    ])

    let allAccounts: Record<ManagedProvider, BackendProviderAccounts> | null = null
    let error: string | undefined
    try {
      allAccounts = await this.backend.listAllAccounts()
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
      this.orca.log(`Failed to list accounts: ${error}`)
    }

    const lingeringPtyAgy = await this.backend.findLingeringPtyAgy().catch(() => [])
    const enabledSet = new Set(config.enabledProviders)
    const providers: ProviderStatusView[] = []

    for (const provider of ALL_PROVIDERS) {
      const info = allAccounts?.[provider]
      const rawAccounts = info?.accounts ?? []
      const activeId = info?.activeAccountId ?? null
      let availableCount = 0
      let coolingCount = 0
      let nextResetAt: number | null = null
      let activeLabel: string | null = null

      const accounts: SavedAccountView[] = rawAccounts.map((acc) => {
        const cd = state.cooldowns[cooldownKey(provider, acc.id)]
        const isCooling = Boolean(cd && cd.until > nowMs)
        if (isCooling) {
          coolingCount += 1
          if (nextResetAt === null || cd.until < nextResetAt) {
            nextResetAt = cd.until
          }
        } else {
          availableCount += 1
        }
        const active = acc.id === activeId
        if (active) activeLabel = acc.label
        return {
          id: acc.id,
          label: acc.label,
          ...(acc.email !== undefined ? { email: acc.email } : {}),
          active,
          cooldownUntil: isCooling ? cd.until : null,
          ...(isCooling ? { cooldownReason: cd.reason } : {}),
          usedPercent: acc.usedPercent ?? null
        }
      })

      providers.push({
        provider,
        enabled: enabledSet.has(provider),
        activeAccountId: activeId,
        activeLabel,
        accounts,
        availableCount,
        coolingCount,
        nextResetAt
      })
    }

    const snapshot: FailoverSnapshot = {
      enabled: config.enabled,
      watchAntigravityLogs: config.watchAntigravityLogs,
      providers,
      history: state.history.slice(-MAX_HISTORY).reverse(),
      lingeringPtyAgy,
      updatedAt: nowMs,
      ...(error ? { error } : {})
    }

    await this.updateStatusBar(snapshot)
    return snapshot
  }

  async broadcastSnapshot(snapshot?: FailoverSnapshot): Promise<FailoverSnapshot> {
    const snap = snapshot ?? (await this.getSnapshot())
    this.orca.panels.post('failover.updated', snap)
    return snap
  }

  async updateStatusBar(snapshot: FailoverSnapshot): Promise<void> {
    if (!this.orca.host.has('statusBar.update')) return
    const totalCooling = snapshot.providers.reduce((sum, p) => sum + p.coolingCount, 0)
    const multiProviders = snapshot.providers.filter((p) => p.accounts.length >= 2)
    const anyExhausted = multiProviders.some((p) => p.enabled && p.availableCount === 0)

    let text = 'Failover'
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
    let tooltip = 'Account Failover'

    if (!snapshot.enabled) {
      text = 'Failover: Off'
      tone = 'neutral'
      tooltip = 'Account Failover is paused'
    } else if (anyExhausted) {
      text = 'Failover: Exhausted'
      tone = 'danger'
      tooltip = 'All saved accounts for an enabled provider are in cooldown'
    } else if (totalCooling > 0) {
      text = `Failover: ${totalCooling} cooling`
      tone = 'warning'
      tooltip = `${totalCooling} account(s) currently cooling down after quota hit`
    } else if (multiProviders.length > 0) {
      text = `Failover: ${multiProviders.length} ready`
      tone = 'success'
      tooltip = `Watching ${multiProviders.map((p) => p.provider).join(', ')} for quota limits`
    } else {
      text = 'Failover'
      tone = 'neutral'
      tooltip = 'Add 2+ accounts for any provider to enable automatic failover'
    }

    try {
      await this.orca.host.call('statusBar.update', { id: 'status', text, tone, tooltip })
    } catch {
      // Desktop-only or not supported in some mock hosts
    }
  }

  private async notify(title: string, body: string, enabled: boolean): Promise<void> {
    if (!enabled || !this.orca.host.has('notifications.show')) return
    try {
      await this.orca.host.call('notifications.show', { title, body })
    } catch {
      // Ignore notification refusal/unavailable
    }
  }

  async triggerFailover(opts: {
    provider: ManagedProvider
    reason: string
    resetMs: number | null
    source: string
    sourceEmail?: string | null
    force?: boolean
  }): Promise<RotateResult> {
    const nowMs = this.now()
    const [config, state] = await Promise.all([
      readConfig(this.orca),
      loadPersistedState(this.orca)
    ])

    if (!opts.force) {
      if (!config.enabled) {
        const snapshot = await this.getSnapshot()
        return {
          action: 'disabled',
          provider: opts.provider,
          message: 'Auto-failover is disabled.',
          snapshot
        }
      }
      if (!config.enabledProviders.includes(opts.provider)) {
        const snapshot = await this.getSnapshot()
        return {
          action: 'disabled',
          provider: opts.provider,
          message: `Auto-failover is not enabled for ${opts.provider}.`,
          snapshot
        }
      }
      const lastSwitch = state.lastSwitchByProvider[opts.provider] ?? 0
      if (nowMs - lastSwitch < config.debounceMs) {
        const snapshot = await this.getSnapshot()
        return {
          action: 'debounced',
          provider: opts.provider,
          message: `Debounced duplicate trigger for ${opts.provider}.`,
          snapshot
        }
      }
    }

    let allAccounts: Record<ManagedProvider, BackendProviderAccounts>
    try {
      allAccounts = await this.backend.listAllAccounts()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      const snapshot = await this.getSnapshot()
      return { action: 'error', provider: opts.provider, message: msg, snapshot }
    }

    const info = allAccounts[opts.provider]
    if (!info || info.accounts.length < 2) {
      const snapshot = await this.getSnapshot()
      return {
        action: 'noop',
        provider: opts.provider,
        message: `Need at least 2 saved ${opts.provider} accounts to rotate.`,
        snapshot
      }
    }

    // Stale-account protection: ignore quota errors emitted by an already-inactive account
    if (
      !opts.force &&
      opts.sourceEmail &&
      info.activeEmail &&
      opts.sourceEmail.toLowerCase() !== info.activeEmail.toLowerCase()
    ) {
      const msg = `Ignored stale quota error from ${opts.sourceEmail} (active is ${info.activeEmail}).`
      this.orca.log(msg)
      const snapshot = await this.getSnapshot()
      return {
        action: 'ignored_stale_account',
        provider: opts.provider,
        message: msg,
        snapshot
      }
    }

    const activeAccount = info.accounts.find((a) => a.id === info.activeAccountId) ?? null
    const fromId = activeAccount?.id ?? info.activeAccountId
    const fromLabel = activeAccount?.label ?? info.activeEmail ?? fromId ?? 'unknown'

    // Record cooldown on the exhausted account (only for real quota triggers, not manual rotate)
    let recordedUntil: number | null = null
    if (!opts.force && fromId) {
      const cdMs = clampCooldownMs(opts.resetMs, config.defaultCooldownMinutes)
      recordedUntil = nowMs + cdMs
      state.cooldowns[cooldownKey(opts.provider, fromId)] = {
        provider: opts.provider,
        accountId: fromId,
        label: fromLabel,
        until: recordedUntil,
        reason: opts.reason,
        recordedAt: nowMs
      }
    }

    const { candidate, earliestResetAt } = pickNextCandidate(
      opts.provider,
      info.accounts,
      fromId,
      state.cooldowns,
      nowMs
    )

    if (!candidate) {
      state.lastSwitchByProvider[opts.provider] = nowMs
      await savePersistedState(this.orca, state)
      const resetIn = formatDurationShort((earliestResetAt ?? recordedUntil ?? nowMs) - nowMs)
      const msg = `All ${info.accounts.length} ${opts.provider} accounts are in cooldown (earliest reset ~${resetIn}).`
      this.orca.log(msg)
      await this.notify(
        `Account Failover (${opts.provider})`,
        `All saved accounts hit quota. Earliest reset in ~${resetIn}.`,
        config.notifyOnSwitch
      )
      const snapshot = await this.broadcastSnapshot()
      return {
        action: 'all_exhausted',
        provider: opts.provider,
        fromLabel,
        cooldownUntil: earliestResetAt ?? recordedUntil,
        message: msg,
        snapshot
      }
    }

    try {
      await this.backend.selectAccount(opts.provider, candidate.id)
    } catch (e) {
      const msg = `Failed to switch ${opts.provider} to ${candidate.label}: ${
        e instanceof Error ? e.message : String(e)
      }`
      this.orca.log(msg)
      await savePersistedState(this.orca, state)
      const snapshot = await this.broadcastSnapshot()
      return { action: 'error', provider: opts.provider, message: msg, snapshot }
    }

    const lingeringPty =
      opts.provider === 'antigravity' ? await this.backend.findLingeringPtyAgy().catch(() => []) : []
    const warning =
      lingeringPty.length > 0
        ? `${lingeringPty.length} lingering terminal agy process(es) detected; close old terminals to prevent hourly Keychain overwrite.`
        : undefined

    state.lastSwitchByProvider[opts.provider] = nowMs
    state.history.push({
      at: nowMs,
      provider: opts.provider,
      fromId,
      fromLabel,
      toId: candidate.id,
      toLabel: candidate.label,
      reason: opts.reason,
      cooldownUntil: recordedUntil,
      source: opts.source,
      ...(warning ? { warning } : {})
    })
    await savePersistedState(this.orca, state)

    const cdText = recordedUntil ? ` (cooldown ${formatDurationShort(recordedUntil - nowMs)})` : ''
    const msg = `Switched ${opts.provider}: ${fromLabel} -> ${candidate.label}${cdText}`
    this.orca.log(warning ? `${msg} | Warning: ${warning}` : msg)

    await this.notify(
      `Account Failover: ${opts.provider}`,
      `${fromLabel} -> ${candidate.label}${cdText}${warning ? ` — ${warning}` : ''}`,
      config.notifyOnSwitch
    )

    const snapshot = await this.broadcastSnapshot()
    return {
      action: 'switched',
      provider: opts.provider,
      fromLabel,
      toLabel: candidate.label,
      cooldownUntil: recordedUntil,
      message: msg,
      snapshot
    }
  }

  async selectExplicit(provider: ManagedProvider, accountId: string): Promise<FailoverSnapshot> {
    const state = await loadPersistedState(this.orca)
    await this.backend.selectAccount(provider, accountId)
    delete state.cooldowns[cooldownKey(provider, accountId)]
    await savePersistedState(this.orca, state)
    this.orca.log(`Manually selected ${provider} account ${accountId}`)
    return this.broadcastSnapshot()
  }

  async clearCooldowns(provider?: ManagedProvider): Promise<FailoverSnapshot> {
    const state = await loadPersistedState(this.orca)
    if (!provider) {
      state.cooldowns = {}
      state.lastSwitchByProvider = {}
    } else {
      for (const k of Object.keys(state.cooldowns)) {
        if (k.startsWith(`${provider}:`)) {
          delete state.cooldowns[k]
        }
      }
      delete state.lastSwitchByProvider[provider]
    }
    await savePersistedState(this.orca, state)
    this.orca.log(`Cleared cooldowns (${provider ?? 'all providers'})`)
    return this.broadcastSnapshot()
  }

  async setEnabled(enabled: boolean): Promise<FailoverSnapshot> {
    await this.orca.settings.set('enabled', enabled)
    this.orca.log(`Auto-failover ${enabled ? 'enabled' : 'paused'}`)
    return this.broadcastSnapshot()
  }
}
