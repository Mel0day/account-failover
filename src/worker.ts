// Orca trusted-worker entry for Account Failover.
// Reacts passively to Orca `agent.status.changed` events (all 5 providers) and
// local Antigravity CLI log appends (zero polling of `agy -p /usage`).

import { existsSync, openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { FailoverEngine, readConfig } from './engine'
import {
  createCliAccountBackend,
  type AccountBackend,
  type BackendProviderAccounts
} from './orca-cli'
import { ALL_PROVIDERS, type ManagedProvider } from './protocol'
import { detectQuotaExhaustion, inferProvider } from './quota'

const AGY_LOG_POLL_MS = 2500
const ACTIVE_LOG_MAX_AGE_MS = 30 * 60_000
const EMAIL_RE_1 = /applyAuthResult:\s+email=([^\s,]+)/
const EMAIL_RE_2 = /authenticated successfully as\s+([^\s,]+)/

let activeCleanup: (() => void) | null = null

function getAgyLogDir(): string {
  const custom = process.env.ANTIGRAVITY_APP_DATA_DIR
  if (custom) return join(custom, 'log')
  return join(homedir(), '.gemini', 'antigravity-cli', 'log')
}

function readChunk(filePath: string, offset: number, length: number): string {
  if (length <= 0) return ''
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(Math.min(length, 512 * 1024))
    const bytesRead = readSync(fd, buf, 0, buf.length, offset)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function extractEmail(text: string): string | null {
  const m1 = EMAIL_RE_1.exec(text)
  if (m1) return m1[1].trim().toLowerCase()
  const m2 = EMAIL_RE_2.exec(text)
  if (m2) return m2[1].trim().toLowerCase()
  return null
}

function createPreviewBackend(
  previewAccounts: Record<string, BackendProviderAccounts>,
  lingeringPty: string[] = []
): AccountBackend {
  const state: Record<ManagedProvider, BackendProviderAccounts> = {} as Record<
    ManagedProvider,
    BackendProviderAccounts
  >
  for (const p of ALL_PROVIDERS) {
    const src = previewAccounts[p]
    state[p] = src
      ? {
          provider: p,
          activeAccountId: src.activeAccountId ?? null,
          activeEmail: src.activeEmail ?? null,
          accounts: Array.isArray(src.accounts) ? src.accounts.map((a) => ({ ...a })) : []
        }
      : { provider: p, activeAccountId: null, activeEmail: null, accounts: [] }
  }

  return {
    async listAllAccounts() {
      return state
    },
    async selectAccount(provider, accountId) {
      const entry = state[provider]
      const target = entry.accounts.find((a) => a.id === accountId)
      if (!target) throw new Error(`Account ${accountId} not found`)
      entry.activeAccountId = target.id
      entry.activeEmail = target.email ?? target.label
    },
    async findLingeringPtyAgy() {
      return lingeringPty
    }
  }
}

export interface WorkerRuntimeOptions {
  backend?: AccountBackend
  enableLogWatcher?: boolean
  now?: () => number
}

export function createWorkerRuntime(
  orca: OrcaWorkerApi,
  options: WorkerRuntimeOptions = {}
): { engine: FailoverEngine; dispose: () => void } {
  let cachedCliPath = ''
  let previewBackend: AccountBackend | null = null

  const dynamicBackend: AccountBackend = {
    async listAllAccounts() {
      if (options.backend) return options.backend.listAllAccounts()
      if (!previewBackend) {
        const preview = await orca.storage.get('__previewAccounts')
        if (preview && typeof preview === 'object' && !Array.isArray(preview)) {
          const pty = await orca.storage.get('__previewLingeringPty')
          previewBackend = createPreviewBackend(
            preview as unknown as Record<string, BackendProviderAccounts>,
            Array.isArray(pty) ? pty.filter((x): x is string => typeof x === 'string') : []
          )
        }
      }
      if (previewBackend) return previewBackend.listAllAccounts()
      return createCliAccountBackend(() => cachedCliPath).listAllAccounts()
    },
    async selectAccount(provider, accountId) {
      if (options.backend) return options.backend.selectAccount(provider, accountId)
      if (previewBackend) return previewBackend.selectAccount(provider, accountId)
      return createCliAccountBackend(() => cachedCliPath).selectAccount(provider, accountId)
    },
    async findLingeringPtyAgy() {
      if (options.backend) return options.backend.findLingeringPtyAgy()
      if (previewBackend) return previewBackend.findLingeringPtyAgy()
      return createCliAccountBackend(() => cachedCliPath).findLingeringPtyAgy()
    }
  }

  const engine = new FailoverEngine(orca, dynamicBackend, options.now)
  const disposables: { dispose(): void }[] = []

  // Sync settings cache & status bar on startup
  void readConfig(orca)
    .then(async (cfg) => {
      cachedCliPath = cfg.orcaCliPath
      await engine.getSnapshot()
    })
    .catch((e) => {
      orca.log(`Startup snapshot skipped: ${e instanceof Error ? e.message : String(e)}`)
    })

  // Listen to settings changes
  disposables.push(
    orca.settings.onDidChange(() => {
      void readConfig(orca)
        .then(async (cfg) => {
          cachedCliPath = cfg.orcaCliPath
          await engine.broadcastSnapshot()
        })
        .catch(() => {})
    })
  )

  // Panel RPC handlers
  orca.panels.handle('failover.snapshot', async () => {
    const cfg = await readConfig(orca)
    cachedCliPath = cfg.orcaCliPath
    return engine.getSnapshot()
  })

  orca.panels.handle('failover.rotate', async ({ provider }) => {
    return engine.triggerFailover({
      provider,
      reason: 'manual_rotate',
      resetMs: null,
      source: 'panel',
      force: true
    })
  })

  orca.panels.handle('failover.select', async ({ provider, accountId }) => {
    return engine.selectExplicit(provider, accountId)
  })

  orca.panels.handle('failover.clearCooldowns', async (input) => {
    return engine.clearCooldowns(input?.provider)
  })

  orca.panels.handle('failover.setEnabled', async ({ enabled }) => {
    return engine.setEnabled(enabled)
  })

  // Command palette commands
  orca.commands.register('account-failover.status', async () => {
    const snap = await engine.broadcastSnapshot()
    const summary = snap.providers
      .filter((p) => p.accounts.length > 0)
      .map(
        (p) =>
          `${p.provider}: ${p.activeLabel ?? 'none'} (${p.availableCount}/${p.accounts.length} available)`
      )
    return summary.length > 0
      ? `Account Failover (${snap.enabled ? 'ON' : 'OFF'})\n${summary.join('\n')}`
      : 'Account Failover: no managed accounts found. Add accounts in Settings -> AI Provider Accounts.'
  })

  orca.commands.register('account-failover.rotate', async (args) => {
    const requested =
      args && typeof args === 'object' && typeof (args as Record<string, unknown>).provider === 'string'
        ? ((args as Record<string, unknown>).provider as ManagedProvider)
        : null
    let target = requested
    if (!target) {
      const snap = await engine.getSnapshot()
      const firstMulti = snap.providers.find((p) => p.enabled && p.accounts.length >= 2)
      target = firstMulti?.provider ?? 'antigravity'
    }
    const res = await engine.triggerFailover({
      provider: target,
      reason: 'command_rotate',
      resetMs: null,
      source: 'command',
      force: true
    })
    return res.message
  })

  orca.commands.register('account-failover.clearCooldowns', async () => {
    await engine.clearCooldowns()
    return 'Cleared all account failover cooldowns.'
  })

  orca.commands.register('account-failover.toggle', async () => {
    const cfg = await readConfig(orca)
    const next = !cfg.enabled
    await engine.setEnabled(next)
    return `Account Failover is now ${next ? 'enabled' : 'paused'}.`
  })

  // Universal Event Watcher: reacts to `agent.status.changed` for ALL 5 managed providers
  disposables.push(
    orca.events.on('agent.status.changed', async (payload) => {
      if (payload.state === 'working') return
      if (!payload.terminalId) return
      if (!orca.host.has('terminal.read')) return

      const cfg = await readConfig(orca)
      if (!cfg.enabled) return

      let providerHint = inferProvider(payload.title)
      if (!providerHint && orca.host.has('agents.list')) {
        try {
          const list = await orca.host.call('agents.list')
          const match = list.agents.find((a) => a.terminalId === payload.terminalId)
          providerHint = inferProvider(match?.agent) ?? inferProvider(match?.title)
        } catch {
          // Best-effort inference
        }
      }

      let lines: string[] = []
      try {
        const res = await orca.host.call('terminal.read', {
          terminalId: payload.terminalId,
          maxLines: 40
        })
        lines = res.lines
      } catch {
        return
      }

      // Scan newest terminal lines first for real quota exhaustion errors
      for (let i = lines.length - 1; i >= 0; i--) {
        const match = detectQuotaExhaustion(lines[i], providerHint)
        if (match.matched && match.providerHint) {
          await engine.triggerFailover({
            provider: match.providerHint,
            reason: match.reason,
            resetMs: match.resetMs,
            source: `terminal:${payload.terminalId}`
          })
          return
        }
      }
    })
  )

  // Passive Antigravity local log tailer (catches ACP chat sessions with ZERO `agy -p /usage` polling)
  let logTimer: ReturnType<typeof setInterval> | null = null
  const shouldWatchLogs =
    options.enableLogWatcher !== undefined
      ? options.enableLogWatcher
      : !options.backend

  if (shouldWatchLogs) {
    const offsets = new Map<string, number>()
    const fileEmails = new Map<string, string | null>()
    const logDir = getAgyLogDir()

    const seedExistingLogs = () => {
      if (!existsSync(logDir)) return
      const nowMs = Date.now()
      try {
        for (const name of readdirSync(logDir)) {
          if (!(name.startsWith('acp-server-') || name.startsWith('cli-')) || !name.endsWith('.log')) {
            continue
          }
          const full = join(logDir, name)
          try {
            const st = statSync(full)
            if (nowMs - st.mtimeMs <= ACTIVE_LOG_MAX_AGE_MS) {
              offsets.set(full, st.size)
              const head = readChunk(full, 0, Math.min(st.size, 65536))
              fileEmails.set(full, extractEmail(head))
            }
          } catch {
            // Ignore transient file vanish
          }
        }
      } catch {
        // Ignore directory permission errors
      }
    }

    seedExistingLogs()

    let tickBusy = false
    logTimer = setInterval(() => {
      if (tickBusy) return
      tickBusy = true
      void (async () => {
        try {
          if (previewBackend) return
          const cfg = await readConfig(orca)
          if (!cfg.enabled || !cfg.watchAntigravityLogs) return
          if (!cfg.enabledProviders.includes('antigravity')) return
          if (!existsSync(logDir)) return

          const nowMs = Date.now()
          for (const name of readdirSync(logDir)) {
            if (!(name.startsWith('acp-server-') || name.startsWith('cli-')) || !name.endsWith('.log')) {
              continue
            }
            const full = join(logDir, name)
            let st
            try {
              st = statSync(full)
            } catch {
              continue
            }
            if (nowMs - st.mtimeMs > ACTIVE_LOG_MAX_AGE_MS) {
              offsets.delete(full)
              fileEmails.delete(full)
              continue
            }
            let prevOffset = offsets.get(full)
            if (prevOffset === undefined) {
              prevOffset = 0
              fileEmails.set(full, null)
            }
            if (st.size < prevOffset) prevOffset = 0
            if (st.size === prevOffset) continue

            const chunk = readChunk(full, prevOffset, st.size - prevOffset)
            offsets.set(full, st.size)

            if (!fileEmails.get(full)) {
              const found = extractEmail(chunk) ?? extractEmail(readChunk(full, 0, Math.min(st.size, 65536)))
              fileEmails.set(full, found)
            }

            for (const line of chunk.split('\n')) {
              if (!/^[EW]\d{4}\s/.test(line)) continue
              const match = detectQuotaExhaustion(line, 'antigravity', nowMs)
              if (match.matched) {
                await engine.triggerFailover({
                  provider: 'antigravity',
                  reason: match.reason,
                  resetMs: match.resetMs,
                  source: `log:${name}`,
                  sourceEmail: fileEmails.get(full) ?? null
                })
                break
              }
            }
          }
        } catch (e) {
          orca.log(`Antigravity log watcher tick error: ${e instanceof Error ? e.message : String(e)}`)
        } finally {
          tickBusy = false
        }
      })()
    }, AGY_LOG_POLL_MS)

    // Never keep test/check Node processes alive unnecessarily
    if (typeof logTimer.unref === 'function') {
      logTimer.unref()
    }
  }

  const dispose = () => {
    if (logTimer) {
      clearInterval(logTimer)
      logTimer = null
    }
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  return { engine, dispose }
}

export default function activate(orca: OrcaWorkerApi): void {
  const runtime = createWorkerRuntime(orca)
  activeCleanup = runtime.dispose
}

export function deactivate(): void {
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
}
