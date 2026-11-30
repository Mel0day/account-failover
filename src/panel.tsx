// Native Orca TSX components sidebar panel for Account Failover.
// No build step: Orca transpiles this module directly.

import {
  atom,
  Badge,
  Button,
  Card,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import type {
  FailoverSnapshot,
  ManagedProvider,
  ProviderStatusView,
  SwitchRecord
} from './protocol'

const PROVIDER_TITLES: Record<ManagedProvider, string> = {
  antigravity: 'Antigravity (Gemini)',
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  devin: 'Devin'
}

const snapshotAtom = atom<FailoverSnapshot | null>(null)
const busyAtom = atom<boolean>(false)
const bannerAtom = atom<string | null>(null)

async function refreshSnapshot(): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('failover.snapshot', { refresh: true })
    set(snapshotAtom, snap)
    set(bannerAtom, snap.error ?? null)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function rotateProvider(provider: ManagedProvider): Promise<void> {
  set(busyAtom, true)
  try {
    const res = await plugin.request('failover.rotate', { provider })
    set(snapshotAtom, res.snapshot)
    set(bannerAtom, res.message)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function selectAccount(provider: ManagedProvider, accountId: string): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('failover.select', { provider, accountId })
    set(snapshotAtom, snap)
    set(bannerAtom, null)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function clearCooldowns(provider?: ManagedProvider): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('failover.clearCooldowns', provider ? { provider } : {})
    set(snapshotAtom, snap)
    set(bannerAtom, 'Cooldowns cleared.')
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

async function toggleEnabled(enabled: boolean): Promise<void> {
  set(busyAtom, true)
  try {
    const snap = await plugin.request('failover.setEnabled', { enabled })
    set(snapshotAtom, snap)
    set(bannerAtom, null)
  } catch (e) {
    set(bannerAtom, e instanceof Error ? e.message : String(e))
  } finally {
    set(busyAtom, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('failover.updated', (snap) => {
      set(snapshotAtom, snap)
    })
  )
  void refreshSnapshot()
}

function ProviderCard(props: { info: ProviderStatusView; busy: boolean }) {
  const { info, busy } = props
  const title = PROVIDER_TITLES[info.provider]
  const canRotate = info.accounts.length >= 2 && !busy

  const badgeTone =
    info.accounts.length < 2
      ? 'neutral'
      : info.availableCount === 0
        ? 'danger'
        : info.coolingCount > 0
          ? 'warning'
          : 'success'

  const badgeLabel =
    info.accounts.length < 2
      ? '1 account'
      : info.availableCount === 0
        ? 'All cooling'
        : `${info.availableCount}/${info.accounts.length} ready`

  return (
    <Card title={title}>
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Row gap="xs" align="center">
            <Badge tone={badgeTone}>{badgeLabel}</Badge>
            {!info.enabled ? <Badge tone="neutral">Excluded</Badge> : null}
          </Row>
          <Row gap="xs">
            {info.coolingCount > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onPress={() => clearCooldowns(info.provider)}
              >
                Reset
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              icon="next"
              disabled={!canRotate}
              onPress={() => rotateProvider(info.provider)}
            >
              Rotate
            </Button>
          </Row>
        </Row>

        <List label={`${title} accounts`}>
          {info.accounts.map((acc) => {
            const cooling = acc.cooldownUntil !== null
            const desc = cooling
              ? `Cooling (${acc.cooldownReason ?? 'quota'})`
              : acc.usedPercent != null
                ? `Peak usage ${Math.round(acc.usedPercent)}%`
                : acc.active
                  ? 'Active for new launches'
                  : 'Ready'
            return (
              <ListItem
                key={acc.id}
                title={acc.label}
                description={desc}
                icon={acc.active ? 'check' : cooling ? 'warning' : 'agent'}
                current={acc.active}
                disabled={busy || acc.active}
                onPress={() => selectAccount(info.provider, acc.id)}
              >
                {cooling && acc.cooldownUntil ? (
                  <Text size="xs" tone="warning">
                    Resets <RelativeTime at={acc.cooldownUntil} />
                  </Text>
                ) : acc.active ? (
                  <Badge tone="accent">Active</Badge>
                ) : (
                  <Badge tone="success">Ready</Badge>
                )}
              </ListItem>
            )
          })}
        </List>
      </Stack>
    </Card>
  )
}

function HistorySection(props: { history: SwitchRecord[]; busy: boolean }) {
  const { history, busy } = props
  if (history.length === 0) return null
  return (
    <Collapsible title={`Recent switches (${history.length})`} defaultOpen={false}>
      <Stack gap="xs">
        <List label="Recent account switches">
          {history.slice(0, 10).map((item, idx) => (
            <ListItem
              key={`${item.at}-${idx}`}
              title={`${item.provider}: ${item.fromLabel} -> ${item.toLabel}`}
              description={`${item.reason} (${item.source})`}
              icon="refresh"
            >
              <Text size="xs" muted>
                <RelativeTime at={item.at} />
              </Text>
            </ListItem>
          ))}
        </List>
        <Row justify="end">
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => clearCooldowns()}>
            Clear all cooldowns
          </Button>
        </Row>
      </Stack>
    </Collapsible>
  )
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const busy = read(busyAtom)
  const banner = read(bannerAtom)

  if (!snap) {
    if (banner) {
      return (
        <Stack gap="md">
          <Heading level={2}>Account Failover</Heading>
          <Card>
            <Text size="xs" tone="danger">
              {banner}
            </Text>
          </Card>
        </Stack>
      )
    }
    return (
      <Stack gap="md" align="center">
        <Spinner label="Loading managed accounts..." />
      </Stack>
    )
  }

  const configuredProviders = snap.providers.filter((p) => p.accounts.length > 0)
  const totalCooldowns = snap.providers.reduce((sum, p) => sum + p.coolingCount, 0)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>Account Failover</Heading>
          <Badge tone={snap.enabled ? 'success' : 'neutral'}>
            {snap.enabled ? 'Active' : 'Paused'}
          </Badge>
        </Row>
        <IconButton
          icon="refresh"
          label="Refresh accounts"
          tooltip="Refresh managed accounts"
          size="sm"
          variant="ghost"
          disabled={busy}
          onPress={refreshSnapshot}
        />
      </Row>

      <Row justify="between" align="center">
        <Switch
          label="Auto-switch on 5h / weekly limit"
          checked={snap.enabled}
          disabled={busy}
          onChange={toggleEnabled}
        />
        {totalCooldowns > 0 ? (
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => clearCooldowns()}>
            Clear ({totalCooldowns})
          </Button>
        ) : null}
      </Row>

      {banner ? (
        <Card>
          <Text size="xs" tone={snap.error ? 'danger' : 'accent'}>
            {banner}
          </Text>
        </Card>
      ) : null}

      {snap.lingeringPtyAgy.length > 0 ? (
        <Card title="Antigravity Keychain Notice">
          <Text size="xs" tone="warning">
            Detected {snap.lingeringPtyAgy.length} terminal agy process(es) ({snap.lingeringPtyAgy.slice(0, 3).join(', ')}). Close old PTY agy terminals after switching to prevent hourly macOS Keychain overwrite.
          </Text>
        </Card>
      ) : null}

      {configuredProviders.length === 0 ? (
        <EmptyState
          icon="agent"
          title="No managed subscription accounts"
          description="Add 2 or more accounts under Settings -> AI Provider Accounts (Antigravity, Claude, Codex, OpenCode, or Devin) to enable automatic failover."
        />
      ) : (
        <Stack gap="sm">
          {configuredProviders.map((info) => (
            <ProviderCard key={info.provider} info={info} busy={busy} />
          ))}
        </Stack>
      )}

      <Separator />

      <HistorySection history={snap.history} busy={busy} />

      <Text muted size="xs">
        Zero-polling design: reacts only to real quota errors from agent sessions and local Antigravity logs. Never polls agy -p /usage.
      </Text>
    </Stack>
  )
}
