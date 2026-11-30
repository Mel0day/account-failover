// Unit & integration tests for quota detection, multi-provider rotation, and worker events.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { detectQuotaExhaustion, inferProvider, parseResetMs } from './quota'
import { parseAccountListJson } from './orca-cli'
import * as main from './worker'

test('parses compound reset durations and ignores transient retries', () => {
  assert.equal(parseResetMs('Individual quota reached. Resets in 1h41m54s.'), 6_114_000)
  assert.equal(parseResetMs('Weekly limit reached. Resets in 4d 3h.'), 356_400_000)
  assert.equal(parseResetMs('Please retry in 3 hours and 5 minutes'), 11_100_000)

  const agy = detectQuotaExhaustion(
    'E1130 06:20:46.185 1044 errorreport.go:282] transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h41m54s.'
  )
  assert.equal(agy.matched, true)
  assert.equal(agy.providerHint, 'antigravity')
  assert.equal(agy.resetMs, 6_114_000)

  const claude = detectQuotaExhaustion(
    "You've hit your limit · resets in 2h 15m",
    'claude'
  )
  assert.equal(claude.matched, true)
  assert.equal(claude.providerHint, 'claude')
  assert.equal(claude.resetMs, 8_100_000)

  const codex = detectQuotaExhaustion(
    "You've hit your usage limit. Try again in 3h 30m.",
    'codex'
  )
  assert.equal(codex.matched, true)
  assert.equal(codex.providerHint, 'codex')
  assert.equal(codex.resetMs, 12_600_000)

  const transient = detectQuotaExhaustion(
    'W1130 06:20:46.185 1044 errorreport.go:282] HTTP 429 rate_limit_exceeded: try again in 25s',
    'codex'
  )
  assert.equal(transient.matched, false)

  const noise = detectQuotaExhaustion(
    'W1128 23:48:54.737 189 cache.go:169] Cache(retrieveUserQuotaSummary): Singleflight refresh failed'
  )
  assert.equal(noise.matched, false)
})

test('infers managed providers and normalizes orca account list JSON', () => {
  assert.equal(inferProvider('Claude Code'), 'claude')
  assert.equal(inferProvider('codex'), 'codex')
  assert.equal(inferProvider('agy'), 'antigravity')
  assert.equal(inferProvider('OpenCode'), 'opencode')
  assert.equal(inferProvider('Devin CLI'), 'devin')

  const parsed = parseAccountListJson({
    ok: true,
    result: {
      antigravity: {
        activeAccountId: 'a1',
        currentAccount: { email: 'one@gmail.com' },
        accounts: [
          { id: 'a1', email: 'one@gmail.com' },
          { id: 'a2', email: 'two@gmail.com' }
        ]
      },
      claude: {
        activeAccountId: 'c1',
        accounts: [
          { id: 'c1', email: 'work@example.com', label: 'Work' },
          { id: 'c2', email: 'home@example.com', label: 'Home' }
        ]
      },
      rateLimits: {
        claude: { session: { usedPercent: 85 }, weekly: { usedPercent: 40 } },
        inactiveClaudeAccounts: [
          { accountId: 'c2', rateLimit: { session: { usedPercent: 12 } } }
        ]
      }
    }
  })

  assert.equal(parsed.antigravity.accounts.length, 2)
  assert.equal(parsed.antigravity.activeEmail, 'one@gmail.com')
  assert.equal(parsed.claude.accounts[0].usedPercent, 85)
  assert.equal(parsed.claude.accounts[1].usedPercent, 12)
})

test('rotates Claude accounts automatically when agent.status.changed reveals quota limit in terminal', async () => {
  const host = mockHost({
    capabilities: [
      'storage:own',
      'settings:own',
      'notifications:show',
      'agent:read',
      'terminal:read'
    ],
    storage: {
      __previewAccounts: {
        claude: {
          provider: 'claude',
          activeAccountId: 'c1',
          activeEmail: 'work@example.com',
          accounts: [
            { id: 'c1', label: 'work@example.com', email: 'work@example.com', usedPercent: 100 },
            { id: 'c2', label: 'backup@example.com', email: 'backup@example.com', usedPercent: 15 }
          ]
        }
      }
    },
    results: {
      'terminal.read': {
        lines: [
          'Running tests...',
          "Error: Claude usage limit reached. Resets in 2h 30m."
        ],
        truncated: false
      },
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(main, {
    host,
    events: ['agent.status.changed'],
    commands: [
      'account-failover.rotate',
      'account-failover.status',
      'account-failover.clearCooldowns',
      'account-failover.toggle'
    ]
  })

  // Emit blocked status for a Claude terminal
  await worker.emit('agent.status.changed', {
    workspaceId: 'ws-1',
    paneKey: 'pane-1',
    terminalId: 'term-claude-1',
    title: 'Claude Code',
    state: 'blocked',
    receivedAt: Date.now()
  })

  const snap = await worker.request('failover.snapshot')
  const claude = snap.providers.find((p) => p.provider === 'claude')
  assert.equal(claude?.activeAccountId, 'c2')
  assert.equal(claude?.coolingCount, 1)
  assert.equal(snap.history.length, 1)
  assert.equal(snap.history[0].fromLabel, 'work@example.com')
  assert.equal(snap.history[0].toLabel, 'backup@example.com')
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.deepEqual(worker.refusals, [])

  // Clear cooldowns and toggle via commands
  const clearedMsg = await worker.command('account-failover.clearCooldowns')
  assert.equal(typeof clearedMsg, 'string')
  const afterClear = await worker.request('failover.snapshot')
  assert.equal(
    afterClear.providers.find((p) => p.provider === 'claude')?.coolingCount,
    0
  )

  await worker.command('account-failover.toggle')
  const afterToggle = await worker.request('failover.snapshot')
  assert.equal(afterToggle.enabled, false)

  await worker.deactivate()
})

test('supports manual rotation and explicit account selection across multiple accounts', async () => {
  const host = mockHost({
    capabilities: [
      'storage:own',
      'settings:own',
      'notifications:show',
      'agent:read',
      'terminal:read'
    ],
    storage: {
      __previewAccounts: {
        antigravity: {
          provider: 'antigravity',
          activeAccountId: 'ag-1',
          activeEmail: 'first@gmail.com',
          accounts: [
            { id: 'ag-1', label: 'first@gmail.com', email: 'first@gmail.com' },
            { id: 'ag-2', label: 'second@gmail.com', email: 'second@gmail.com' },
            { id: 'ag-3', label: 'third@gmail.com', email: 'third@gmail.com' }
          ]
        }
      }
    },
    results: {
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(main, { host })

  const r1 = await worker.request('failover.rotate', { provider: 'antigravity' })
  assert.equal(r1.action, 'switched')
  assert.equal(r1.toLabel, 'second@gmail.com')

  const r2 = await worker.request('failover.rotate', { provider: 'antigravity' })
  assert.equal(r2.action, 'switched')
  assert.equal(r2.toLabel, 'third@gmail.com')

  const s3 = await worker.request('failover.select', {
    provider: 'antigravity',
    accountId: 'ag-1'
  })
  assert.equal(
    s3.providers.find((p) => p.provider === 'antigravity')?.activeAccountId,
    'ag-1'
  )
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('guards against stale accounts, debounces duplicate triggers, and handles all-exhausted pools', async () => {
  let now = 1_750_000_000_000
  const host = mockHost({
    capabilities: [
      'storage:own',
      'settings:own',
      'notifications:show',
      'agent:read',
      'terminal:read'
    ],
    storage: {
      __previewAccounts: {
        antigravity: {
          provider: 'antigravity',
          activeAccountId: 'ag-1',
          activeEmail: 'first@gmail.com',
          accounts: [
            { id: 'ag-1', label: 'first@gmail.com', email: 'first@gmail.com' },
            { id: 'ag-2', label: 'second@gmail.com', email: 'second@gmail.com' }
          ]
        }
      }
    },
    results: {
      'notifications.show': { delivered: true },
      'statusBar.update': { ok: true }
    }
  })

  let runtime: ReturnType<typeof main.createWorkerRuntime> | null = null
  const worker = await mountWorker(
    {
      default(orca) {
        runtime = main.createWorkerRuntime(orca, {
          enableLogWatcher: false,
          now: () => now
        })
      },
      deactivate() {
        runtime?.dispose()
      }
    },
    { host }
  )

  assert.ok(runtime)
  const engine = runtime!.engine

  // 1. Stale account error (from inactive account) must be ignored
  const stale = await engine.triggerFailover({
    provider: 'antigravity',
    reason: 'antigravity_quota_reached',
    resetMs: 60 * 60_000,
    source: 'log:old-session.log',
    sourceEmail: 'second@gmail.com'
  })
  assert.equal(stale.action, 'ignored_stale_account')

  // 2. Real quota hit on active account rotates ag-1 -> ag-2
  const firstSwitch = await engine.triggerFailover({
    provider: 'antigravity',
    reason: 'antigravity_quota_reached',
    resetMs: 60 * 60_000,
    source: 'log:acp-server.log',
    sourceEmail: 'first@gmail.com'
  })
  assert.equal(firstSwitch.action, 'switched')
  assert.equal(firstSwitch.toLabel, 'second@gmail.com')

  // 3. Duplicate trigger within debounce window (90s default) is debounced
  now += 15_000
  const dup = await engine.triggerFailover({
    provider: 'antigravity',
    reason: 'antigravity_quota_reached',
    resetMs: 60 * 60_000,
    source: 'log:acp-server.log',
    sourceEmail: 'second@gmail.com'
  })
  assert.equal(dup.action, 'debounced')

  // 4. After debounce passes, second account also hits quota -> all_exhausted
  now += 120_000
  const exhausted = await engine.triggerFailover({
    provider: 'antigravity',
    reason: 'antigravity_quota_reached',
    resetMs: 90 * 60_000,
    source: 'log:acp-server.log',
    sourceEmail: 'second@gmail.com'
  })
  assert.equal(exhausted.action, 'all_exhausted')
  assert.ok(exhausted.message.includes('All 2 antigravity accounts are in cooldown'))

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
