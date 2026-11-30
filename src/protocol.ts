// Panel <-> worker contract shared by src/panel.tsx and src/worker.ts.

export type ManagedProvider = 'antigravity' | 'claude' | 'codex' | 'opencode' | 'devin'

export const ALL_PROVIDERS: readonly ManagedProvider[] = [
  'antigravity',
  'claude',
  'codex',
  'opencode',
  'devin'
]

export interface SavedAccountView {
  id: string
  label: string
  email?: string
  active: boolean
  cooldownUntil: number | null
  cooldownReason?: string
  usedPercent?: number | null
}

export interface ProviderStatusView {
  provider: ManagedProvider
  enabled: boolean
  activeAccountId: string | null
  activeLabel: string | null
  accounts: SavedAccountView[]
  availableCount: number
  coolingCount: number
  nextResetAt: number | null
}

export interface SwitchRecord {
  at: number
  provider: ManagedProvider
  fromId: string | null
  fromLabel: string
  toId: string
  toLabel: string
  reason: string
  cooldownUntil: number | null
  source: string
  warning?: string
}

export interface FailoverSnapshot {
  enabled: boolean
  watchAntigravityLogs: boolean
  providers: ProviderStatusView[]
  history: SwitchRecord[]
  lingeringPtyAgy: string[]
  updatedAt: number
  error?: string
}

export interface RotateResult {
  action: 'switched' | 'all_exhausted' | 'noop' | 'debounced' | 'ignored_stale_account' | 'disabled' | 'error'
  provider: ManagedProvider
  fromLabel?: string
  toLabel?: string
  cooldownUntil?: number | null
  message: string
  snapshot: FailoverSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    'failover.snapshot': { input?: { refresh?: boolean }; output: FailoverSnapshot }
    'failover.rotate': { input: { provider: ManagedProvider }; output: RotateResult }
    'failover.select': {
      input: { provider: ManagedProvider; accountId: string }
      output: FailoverSnapshot
    }
    'failover.clearCooldowns': {
      input?: { provider?: ManagedProvider }
      output: FailoverSnapshot
    }
    'failover.setEnabled': { input: { enabled: boolean }; output: FailoverSnapshot }
  }

  interface PluginPanelEvents {
    'failover.updated': FailoverSnapshot
  }
}
