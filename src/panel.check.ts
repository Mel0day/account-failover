// `orca plugin check` renders the panel across scenarios using preview storage so
// check runs deterministically without touching real Orca accounts on the host.
import { defineCheck } from 'orca/testing'
import { STORAGE_KEY } from './engine'

const NOW = Date.now()

export default defineCheck({
  empty: {
    storage: {
      __previewAccounts: {}
    }
  },
  multiProviderReady: {
    storage: {
      __previewAccounts: {
        antigravity: {
          provider: 'antigravity',
          activeAccountId: 'ag-1',
          activeEmail: 'ultra-1@example.com',
          accounts: [
            { id: 'ag-1', label: 'ultra-1@example.com', email: 'ultra-1@example.com' },
            { id: 'ag-2', label: 'ultra-2@example.com', email: 'ultra-2@example.com' }
          ]
        },
        claude: {
          provider: 'claude',
          activeAccountId: 'cl-1',
          activeEmail: 'work@example.com',
          accounts: [
            { id: 'cl-1', label: 'work@example.com', email: 'work@example.com', usedPercent: 42 },
            { id: 'cl-2', label: 'personal@example.com', email: 'personal@example.com', usedPercent: 10 }
          ]
        }
      }
    }
  },
  coolingAndHistory: {
    storage: {
      __previewAccounts: {
        antigravity: {
          provider: 'antigravity',
          activeAccountId: 'ag-2',
          activeEmail: 'ultra-2@example.com',
          accounts: [
            { id: 'ag-1', label: 'ultra-1@example.com', email: 'ultra-1@example.com' },
            { id: 'ag-2', label: 'ultra-2@example.com', email: 'ultra-2@example.com' }
          ]
        }
      },
      __previewLingeringPty: ['PID 12345 (ttys001)'],
      [STORAGE_KEY]: {
        cooldowns: {
          'antigravity:ag-1': {
            provider: 'antigravity',
            accountId: 'ag-1',
            label: 'ultra-1@example.com',
            until: NOW + 90 * 60_000,
            reason: 'antigravity_quota_reached',
            recordedAt: NOW - 60_000
          }
        },
        lastSwitchByProvider: { antigravity: NOW - 60_000 },
        history: [
          {
            at: NOW - 60_000,
            provider: 'antigravity',
            fromId: 'ag-1',
            fromLabel: 'ultra-1@example.com',
            toId: 'ag-2',
            toLabel: 'ultra-2@example.com',
            reason: 'antigravity_quota_reached',
            cooldownUntil: NOW + 90 * 60_000,
            source: 'log:acp-server.log'
          }
        ]
      }
    }
  }
})
