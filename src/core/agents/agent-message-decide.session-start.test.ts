import { describe, it, expect } from 'vitest'
import {
  decideDelivery,
  decidePreProbe,
  SESSION_BOUNDARY_REASON,
  SESSION_START_QUIET_MS,
  type DeliveryFacts
} from './agent-message-decide'
import { MANAGED_SCRIPT_REVISION } from './hooks/managed-script'
import { reduceEntry, type MirrorEntry } from '../agent-status-mirror'
import type { NormalizedAgentEvent } from '../../shared/agents/normalize'
import type { PaneOwner } from '../../shared/agents/pane-owner-predicate'
import { deliverAgentMessage, type DeliveryDeps, type ReceiptEvent } from './agent-message'

const codexPane: PaneOwner = {
  panePid: 4242,
  tty: '/dev/pts/9',
  command: 'codex',
  paneId: '%7',
  argv: ['codex resume s-1'],
  pids: [5100]
}

// After an app restart the mirror holds what `loadPersisted` restored: the last state, forced
// unverified and marked `restored`. A resumed CLI then posts a verified SessionStart and sits at
// its prompt. Codex has no idle signal, so nothing else arrives until a turn.
const RESTORED: MirrorEntry = {
  state: 'done',
  agentId: 'codex',
  sessionId: 's-1',
  updatedAt: 1_000,
  restored: true,
  stateVerified: false
}

const START_AT = 100_000

const sessionStart = (over: Partial<NormalizedAgentEvent> = {}): NormalizedAgentEvent =>
  ({
    nodeId: 'n1',
    agentId: 'codex',
    sessionId: 's-1',
    kind: 'session',
    sessionPhase: 'start',
    verified: true,
    clientRevision: MANAGED_SCRIPT_REVISION,
    ...over
  }) as NormalizedAgentEvent

const resumed = (over: Partial<NormalizedAgentEvent> = {}, prev: MirrorEntry = RESTORED): MirrorEntry =>
  reduceEntry(prev, sessionStart(over), START_AT)

const facts = (target: MirrorEntry, now: number, over: Partial<DeliveryFacts> = {}): DeliveryFacts => ({
  targetLive: true,
  pane: 'agent',
  target,
  tokenFilePresent: true,
  pasteAware: true,
  now,
  ...over
})

describe('a resumed Codex idling at its prompt after an app restart', () => {
  it('is delivered once it has been quiet for the window after its verified session start', () => {
    expect(decideDelivery(facts(resumed(), START_AT + SESSION_START_QUIET_MS)).kind).toBe('proceed')
  })

  it('waits inside the window, as a session boundary (not as a stale identity)', () => {
    const o = decidePreProbe(facts(resumed(), START_AT + SESSION_START_QUIET_MS - 1))
    expect(o).toEqual({ kind: 'targetNotIdleUnknown', reason: SESSION_BOUNDARY_REASON })
  })

  it('without a clock the window is never shown to have passed', () => {
    const o = decidePreProbe(facts(resumed(), START_AT + SESSION_START_QUIET_MS, { now: undefined }))
    expect(o?.kind).toBe('targetNotIdleUnknown')
  })

  it('a turn after the start ends it: working is busy, done goes through the ordinary gate', () => {
    const working = reduceEntry(
      resumed(),
      { nodeId: 'n1', agentId: 'codex', sessionId: 's-1', kind: 'state', state: 'working', newTurn: true,
        verified: true, clientRevision: MANAGED_SCRIPT_REVISION } as NormalizedAgentEvent,
      START_AT + 1_000
    )
    expect(decidePreProbe(facts(working, START_AT + 60_000))).toEqual({ kind: 'targetBusy', state: 'working' })
  })

  it('an unverified session start proves nothing', () => {
    const o = decidePreProbe(facts(resumed({ verified: false }), START_AT + 60_000))
    expect(o?.kind).toBe('targetStatusStale')
  })

  it('a stale hook script is still refused as one', () => {
    const o = decidePreProbe(facts(resumed({ clientRevision: undefined }), START_AT + 60_000))
    expect(o?.kind).toBe('targetHookScriptStale')
  })

  it('a missing token file is still refused', () => {
    const o = decidePreProbe(facts(resumed(), START_AT + 60_000, { tokenFilePresent: false }))
    expect(o?.kind).toBe('targetStatusUnverified')
  })

  it('a pending question keeps it refused', () => {
    const target = { ...resumed(), awaitingInput: true }
    expect(decidePreProbe(facts(target, START_AT + 60_000))?.kind).toBe('targetNotIdleUnknown')
  })

  it('Claude keeps waiting for its own idle_prompt, which the mirror turns into a verified done', () => {
    const claude = resumed({ agentId: 'claude' }, { ...RESTORED, agentId: 'claude' })
    expect(decidePreProbe(facts(claude, START_AT + 60_000))).toEqual({
      kind: 'targetNotIdleUnknown',
      reason: SESSION_BOUNDARY_REASON
    })
  })

  it('the cheaper refusals still come first', () => {
    const now = START_AT + 60_000
    expect(decidePreProbe(facts(resumed(), now, { notPermitted: 'switch-off' }))?.kind).toBe('notPermitted')
    expect(decidePreProbe(facts(resumed(), now, { retryAfterMs: 500 }))?.kind).toBe('rateLimited')
    expect(decidePreProbe(facts(resumed(), now, { targetLive: false }))?.kind).toBe('targetGone')
  })

  it('deliverAgentMessage types it into the pane on the clock it is given', async () => {
    const sends: string[] = []
    const listeners = new Set<(e: ReceiptEvent) => void>()
    const target = resumed()
    const deps = (now: number): DeliveryDeps => ({
      paneOwner: async () => codexPane,
      bracketPasteRequested: async () => true,
      sendEnvelope: async (_id, payload) => {
        sends.push(payload)
        queueMicrotask(() => listeners.forEach((l) => l({ nodeId: 'n1', newTurn: true, verified: true })))
        return true
      },
      mirrorEntry: () => target,
      tokenFilePresent: () => true,
      lock: async (_id, fn) => fn(),
      now: () => now,
      nonce: () => 'NONCE0123456',
      trace: async () => ({ traceId: 't', traced: 'memory' }),
      subscribeEvents: (cb) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      }
    })
    const request = { targetNodeId: 'n1', sourceNodeId: 'n-src', sourceTitle: 'TRI', body: 'tarefa', targetAgentId: 'codex' }
    const early = await deliverAgentMessage(request, deps(START_AT + 1_000))
    expect(early.kind).toBe('targetNotIdleUnknown')
    expect(sends).toHaveLength(0)
    const settled = await deliverAgentMessage(request, deps(START_AT + SESSION_START_QUIET_MS))
    expect(settled.kind).toBe('delivered')
    expect(sends).toHaveLength(1)
  })

  it('the pane gates still run after it', () => {
    const now = START_AT + 60_000
    expect(decideDelivery(facts(resumed(), now, { pane: 'not-agent', paneObserved: 'pwsh' })).kind)
      .toBe('targetNotAgentPane')
    expect(decideDelivery(facts(resumed(), now, { pane: 'unknown' })).kind).toBe('targetPaneUnreadable')
  })
})
