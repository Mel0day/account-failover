// Panel UI tests using Orca's native component test harness.
import { assert, mockHost, mount, test } from 'orca/testing'
import type { FailoverSnapshot } from './protocol'
import * as panel from './panel'

function makeSnapshot(overrides: Partial<FailoverSnapshot> = {}): FailoverSnapshot {
  return {
    enabled: true,
    watchAntigravityLogs: true,
    providers: [
      {
        provider: 'antigravity',
        enabled: true,
        activeAccountId: 'ag-1',
        activeLabel: 'first@gmail.com',
        availableCount: 2,
        coolingCount: 0,
        nextResetAt: null,
        accounts: [
          {
            id: 'ag-1',
            label: 'first@gmail.com',
            email: 'first@gmail.com',
            active: true,
            cooldownUntil: null
          },
          {
            id: 'ag-2',
            label: 'second@gmail.com',
            email: 'second@gmail.com',
            active: false,
            cooldownUntil: null
          }
        ]
      }
    ],
    history: [],
    lingeringPtyAgy: [],
    updatedAt: Date.now(),
    ...overrides
  }
}

test('renders providers, rotates accounts, and handles worker updates', async () => {
  let current = makeSnapshot()
  const host = mockHost({
    requests: {
      'failover.snapshot': () => current,
      'failover.rotate': ({ provider }) => {
        current = makeSnapshot({
          providers: [
            {
              ...current.providers[0],
              activeAccountId: 'ag-2',
              activeLabel: 'second@gmail.com',
              accounts: [
                { ...current.providers[0].accounts[0], active: false },
                { ...current.providers[0].accounts[1], active: true }
              ]
            }
          ]
        })
        return {
          action: 'switched',
          provider,
          fromLabel: 'first@gmail.com',
          toLabel: 'second@gmail.com',
          message: 'Switched antigravity: first@gmail.com -> second@gmail.com',
          snapshot: current
        }
      },
      'failover.setEnabled': ({ enabled }) => {
        current = { ...current, enabled }
        return current
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Account Failover' }))
  assert.ok(view.find({ label: 'Antigravity (Gemini)' }))
  assert.ok(view.find({ label: 'first@gmail.com' }))

  await view.press({ text: 'Rotate' })
  assert.ok(view.find({ text: 'Switched antigravity: first@gmail.com -> second@gmail.com' }))

  // Worker pushes paused state update
  await view.post('failover.updated', makeSnapshot({ enabled: false }))
  assert.ok(view.find({ text: 'Paused' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('renders empty state when no managed accounts exist', async () => {
  const host = mockHost({
    requests: {
      'failover.snapshot': () => makeSnapshot({ providers: [] })
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ label: 'No managed subscription accounts' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
