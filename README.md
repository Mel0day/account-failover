# Account Failover (Orca Plugin)

Automatic **zero-polling** subscription account failover for [Orca](https://onorca.dev) when an AI coding agent hits its **5-hour** or **weekly** quota limit.

Supports all Orca-managed subscription providers:
- **Antigravity (Gemini)**
- **Claude Code**
- **Codex**
- **OpenCode**
- **Devin**

---

## Why Zero-Polling?

Polling `agy -p /usage` in the background outside ACP can trigger Google account flags (see `stablyai/orca#50137`). **Account Failover never polls provider usage APIs or runs `agy -p /usage`.** Instead, it reacts passively only when a real quota exhaustion happens:

1. **Universal Terminal / Event Detection (`agent.status.changed` + `terminal.read`)**: When any managed agent terminal becomes `blocked`, `waiting`, or stops on a real 5-hour/weekly usage limit, the worker inspects recent lines, parses the exact reset time (e.g. `Resets in 1h41m54s` or `resets 3pm`), puts the exhausted account into cooldown, and calls `orca account select` to rotate to the next available saved account.
2. **Passive Antigravity Log Tailing**: For Antigravity ACP chat sessions without a PTY terminal, the worker passively tails newly appended lines in `~/.gemini/antigravity-cli/log/{acp-server,cli}-*.log` (seeded at EOF on startup so historical logs never false-trigger), verifies the log file's email matches the currently active account (preventing stale-account loops), and warns if lingering terminal PTY `agy` processes exist (which can overwrite the shared macOS Keychain entry after ~1 hour).
3. **Smart Guardrails**:
   - Ignores short `< 5 min` transient per-minute capacity retries (`retry in 25s`).
   - Per-provider debounce window (default `90s`) and per-account cooldown tracking stored in `orca.storage`.
   - For providers exposing rate-limit headroom in `orca account list --json` (e.g. Claude / Codex), prefers accounts below 99% usage.
   - Never thrashes when all saved accounts are exhausted — notifies you once with the earliest reset time.

---

## Features

- **Sidebar Panel (`Account Failover`)**: View all managed providers, active account, cooldown countdowns, lingering PTY warnings, recent switch history, one-click **Rotate**, explicit account selection, and **Clear Cooldowns**.
- **Live Status Bar Indicator**: Shows failover state (`ready`, `cooling`, `Exhausted`, or `Off`).
- **Command Palette Actions**:
  - `Account Failover: Rotate Active Account`
  - `Account Failover: Show Status`
  - `Account Failover: Clear All Cooldowns`
  - `Account Failover: Toggle Auto-Failover`
- **Configurable Settings** (Orca Settings -> Plugins -> Account Failover):
  - `enabled`, `providers`, `debounceSeconds`, `defaultCooldownMinutes`, `watchAntigravityLogs`, `notifyOnSwitch`, `orcaCliPath`.

---

## Install

Add 2 or more accounts for any provider under **Orca Settings -> AI Provider Accounts**, then install from the Orca Community Plugins catalog or directly via CLI:

```bash
orca plugin install https://github.com/Mel0day/account-failover.git
```

## Notes on In-Flight Sessions

- `orca account select` applies to **newly launched or resumed sessions** (and Orca releases idle Antigravity chat sessions automatically so your next message picks up the new account without losing conversation history).
- Running sessions keep their in-memory credentials until idle/restarted.
- On macOS/Windows, because upstream `agy` uses a single shared OS keyring entry, close any lingering terminal PTY `agy` processes after switching Antigravity accounts so hourly OAuth refreshes do not rewrite the keyring back to the old account.

## License

MIT
