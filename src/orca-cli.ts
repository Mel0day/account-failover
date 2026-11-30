// Cross-platform Orca CLI account backend (uses official `orca account list/select --json`).
// Never invokes `agy -p /usage` or polls provider APIs directly.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import { ALL_PROVIDERS, type ManagedProvider } from './protocol'

const execFileAsync = promisify(execFile)

export interface BackendAccount {
  id: string
  label: string
  email?: string
  usedPercent?: number | null
}

export interface BackendProviderAccounts {
  provider: ManagedProvider
  activeAccountId: string | null
  activeEmail: string | null
  accounts: BackendAccount[]
}

export interface AccountBackend {
  listAllAccounts(): Promise<Record<ManagedProvider, BackendProviderAccounts>>
  selectAccount(provider: ManagedProvider, accountId: string): Promise<void>
  findLingeringPtyAgy(): Promise<string[]>
}

export function resolveOrcaCliPath(customPath?: string): string {
  const trimmed = customPath?.trim()
  if (trimmed) return trimmed
  if (process.env.ORCA_CLI_COMMAND) return process.env.ORCA_CLI_COMMAND
  if (process.platform === 'darwin') {
    const macApp = '/Applications/Orca.app/Contents/Resources/bin/orca'
    if (existsSync(macApp)) return macApp
  }
  return 'orca'
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function extractMaxUsedPercent(rateObj: unknown): number | null {
  if (!rateObj || typeof rateObj !== 'object') return null
  const r = rateObj as Record<string, unknown>
  const vals: number[] = []
  for (const key of ['session', 'weekly', 'monthly']) {
    const bucket = r[key]
    if (bucket && typeof bucket === 'object') {
      const pct = (bucket as Record<string, unknown>).usedPercent
      if (typeof pct === 'number' && Number.isFinite(pct)) {
        vals.push(pct)
      }
    }
  }
  return vals.length > 0 ? Math.max(...vals) : null
}

/** Normalize `orca account list --json` payload across all 5 managed providers. */
export function parseAccountListJson(
  raw: unknown
): Record<ManagedProvider, BackendProviderAccounts> {
  const result = ((raw as Record<string, unknown>)?.result ?? raw ?? {}) as Record<string, unknown>
  const rateLimits = (result.rateLimits ?? {}) as Record<string, unknown>
  const out = {} as Record<ManagedProvider, BackendProviderAccounts>

  for (const provider of ALL_PROVIDERS) {
    const section = (result[provider] ?? {}) as Record<string, unknown>
    const rawAccounts = Array.isArray(section.accounts) ? section.accounts : []
    const activeId =
      asString(section.activeAccountId) ??
      asString(section.selectedAccountId) ??
      null
    const currentObj = (section.currentAccount ?? null) as Record<string, unknown> | null
    let activeEmail = asString(currentObj?.email) ?? null

    // Optional usage hints for non-Antigravity providers already present in Orca's snapshot
    const providerRate = provider !== 'antigravity' ? rateLimits[provider] : null
    const activeUsedPct = extractMaxUsedPercent(providerRate)

    const inactiveKey =
      provider === 'claude'
        ? 'inactiveClaudeAccounts'
        : provider === 'codex'
          ? 'inactiveCodexAccounts'
          : null
    const inactiveList =
      inactiveKey && Array.isArray(rateLimits[inactiveKey])
        ? (rateLimits[inactiveKey] as Record<string, unknown>[])
        : []
    const inactivePctById = new Map<string, number | null>()
    for (const entry of inactiveList) {
      const id = asString(entry.accountId) ?? asString(entry.id)
      if (id) {
        inactivePctById.set(id, extractMaxUsedPercent(entry.rateLimit ?? entry))
      }
    }

    const accounts: BackendAccount[] = []
    for (const item of rawAccounts) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const id = asString(rec.id)
      if (!id) continue
      const email = asString(rec.email)
      const label = asString(rec.label) ?? email ?? id
      const usedPercent =
        id === activeId ? activeUsedPct : (inactivePctById.get(id) ?? null)
      accounts.push({ id, label, email, usedPercent })
      if (id === activeId && !activeEmail && email) {
        activeEmail = email
      }
    }

    out[provider] = {
      provider,
      activeAccountId: activeId,
      activeEmail,
      accounts
    }
  }

  return out
}

export function createCliAccountBackend(getCustomCliPath: () => string): AccountBackend {
  return {
    async listAllAccounts() {
      const bin = resolveOrcaCliPath(getCustomCliPath())
      const { stdout } = await execFileAsync(bin, ['account', 'list', '--json'], {
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024
      })
      const parsed = JSON.parse(stdout)
      if (parsed && parsed.ok === false) {
        throw new Error(parsed.error?.message || 'orca account list failed')
      }
      return parseAccountListJson(parsed)
    },

    async selectAccount(provider, accountId) {
      const bin = resolveOrcaCliPath(getCustomCliPath())
      const { stdout } = await execFileAsync(
        bin,
        ['account', 'select', '--agent', provider, '--account', accountId, '--json'],
        { timeout: 15_000, maxBuffer: 1024 * 1024 }
      )
      const parsed = JSON.parse(stdout)
      if (parsed && parsed.ok === false) {
        throw new Error(parsed.error?.message || `orca account select ${provider} failed`)
      }
    },

    async findLingeringPtyAgy() {
      if (process.platform === 'win32') return []
      try {
        const { stdout } = await execFileAsync('ps', ['-eo', 'pid,tty,args'], {
          timeout: 5_000,
          maxBuffer: 1024 * 1024
        })
        const hits: string[] = []
        for (const line of stdout.split('\n').slice(1)) {
          const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/)
          if (!m) continue
          const [, pid, tty, args] = m
          if (tty === '??' || tty === '?') continue
          if (/(^|\/|\s)agy(\s|$)/.test(args) && !args.includes(' acp') && !args.includes('agy-failover')) {
            hits.push(`PID ${pid} (${tty})`)
          }
        }
        return hits
      } catch {
        return []
      }
    }
  }
}
