import { expect, it } from 'vitest'
import type { AiVaultSession } from '../../../../shared/ai-vault/contracts/ai-vault-types'
import { aiVaultSessionKeyScopePaths } from '@/lib/agent-session/history/ai-vault-session-limit'
import {
  cacheAiVaultSessionList,
  readCachedAiVaultSessionList
} from '@/lib/agent-session/history/ai-vault-session-list-request'
import { aiVaultSessionResultCacheKey } from '@/lib/agent-session/history/ai-vault-session-result-cache'

function session(sessionId: string): AiVaultSession {
  return {
    id: `local:codex:${sessionId}:/tmp/${sessionId}.jsonl`,
    executionHostId: 'local',
    agent: 'codex',
    sessionId,
    title: sessionId,
    cwd: '/repo/app',
    branch: null,
    model: null,
    filePath: `/tmp/${sessionId}.jsonl`,
    codexHome: null,
    createdAt: null,
    updatedAt: '2026-07-04T01:00:00.000Z',
    modifiedAt: '2026-07-04T00:00:00.000Z',
    messageCount: 1,
    totalTokens: 0,
    previewMessages: [],
    queuedMessageCount: 0,
    subagentTranscriptCount: 0,
    resumeCommand: `codex resume ${sessionId}`,
    subagent: null
  }
}

function request(scopePath: string, sessionLimit: 'unlimited' | number) {
  return { executionHostScope: 'local' as const, scopePaths: [scopePath], sessionLimit }
}

// The result cache is module state with no reset hook, so each case claims its own project paths.
// Why: at Unlimited every scope's rows are already in the answer, so a key that still
// names one splits an identical list per project — and refetches it on every switch.
it('drops the scope at Unlimited and keeps it at a finite depth', () => {
  expect(aiVaultSessionKeyScopePaths(['/repo/app'], 'unlimited')).toEqual([])
  expect(aiVaultSessionKeyScopePaths(['/repo/app'], 250)).toEqual(['/repo/app'])
})

it('serves a second project from the Unlimited listing already cached', () => {
  const loaded = { sessions: [session('a')], issues: [], scannedAt: '2026-07-04T01:00:00.000Z' }
  cacheAiVaultSessionList(request('/repo/unlimited-app', 'unlimited'), loaded, {
    replaceHostEntries: false
  })

  expect(readCachedAiVaultSessionList(request('/repo/unlimited-other', 'unlimited'))).not.toBeNull()
  // Why not a preset too: a scoped scan budgets in-scope rows per source, so a deeper (or
  // unbounded) scan holds rows a 250 scan would not have kept. Only an equal depth answers a
  // scoped request; an unscoped preset still rides the unbounded entry.
  expect(readCachedAiVaultSessionList(request('/repo/unlimited-app', 250))).toBeNull()
  expect(
    readCachedAiVaultSessionList({
      executionHostScope: 'local',
      scopePaths: [],
      sessionLimit: 250
    })
  ).not.toBeNull()
})

it('still stores a fresher bounded list beside the unbounded entry', () => {
  const loaded = { sessions: [session('old')], issues: [], scannedAt: '2026-08-01T00:00:00.000Z' }
  cacheAiVaultSessionList(request('/repo/bounded-app', 'unlimited'), loaded, {
    replaceHostEntries: false
  })
  // A scoped preset must not be answered (or shadowed) by the unbounded entry, so the bounded
  // write lands on its own key and the unbounded copy is still there for an unbounded read.
  expect(readCachedAiVaultSessionList(request('/repo/bounded-app', 250))).toBeNull()

  const fresh = { sessions: [session('new')], issues: [], scannedAt: '2026-08-01T00:00:09.000Z' }
  cacheAiVaultSessionList(request('/repo/bounded-app', 250), fresh, {
    replaceHostEntries: false
  })

  expect(readCachedAiVaultSessionList(request('/repo/bounded-app', 250))?.scannedAt).toBe(
    '2026-08-01T00:00:09.000Z'
  )
  expect(readCachedAiVaultSessionList(request('/repo/bounded-app', 'unlimited'))?.scannedAt).toBe(
    '2026-08-01T00:00:00.000Z'
  )
})

it('keeps one project apart from another at a finite depth', () => {
  const loaded = { sessions: [session('a')], issues: [], scannedAt: '2026-07-04T01:00:00.000Z' }
  cacheAiVaultSessionList(request('/repo/scoped-app', 250), loaded, { replaceHostEntries: false })

  expect(aiVaultSessionResultCacheKey('local', ['/repo/scoped-app'], 250)).not.toBe(
    aiVaultSessionResultCacheKey('local', ['/repo/scoped-other'], 250)
  )
  // A bounded listing is its own answer, so another project must not inherit it.
  expect(readCachedAiVaultSessionList(request('/repo/scoped-other', 250))).toBeNull()
})
