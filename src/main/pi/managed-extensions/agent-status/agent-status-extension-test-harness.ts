/* eslint-disable max-lines -- Why: upstream-owned and at 292 of its 300-line budget; the fork's agent-status extension wiring rides inside it, and splitting costs a permanent sync hunk. */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createContext, runInContext } from 'node:vm'
// TypeScript 7 is a native CLI; transpile tests still need the legacy JavaScript API.
import ts from 'typescript-api'
import { assert, vi } from 'vitest'

import {
  createTrackedPiEventBus,
  type PiEventBus
} from '../../agent-status-extension-test-event-bus'
import { getPiAgentStatusExtensionSource } from './agent-status-extension-source'
import { AGENT_STATUS_EXTENSION_BASE_ENV } from '../../agent-status-extension-test-env'

export type HookContext = {
  hasUI?: boolean
  ui?: {
    setEditorText?: (text: string) => void
    getEditorText?: () => string
    notify?: (message: string, level: string) => void
    setStatus?: (key: string, text: string | undefined) => void
    onTerminalInput?: (handler: (data: string) => { consume?: boolean } | undefined) => () => void
  }
  isIdle?: () => boolean
  getAsyncJobSnapshot?: () => { running: { type: string; agentId?: string; label: string }[] }
  resolvePlanReview?: (reviewId: string, choice: string) => boolean
  model?: { provider?: unknown; id?: unknown } | null
  modelRegistry?: { getAvailable: () => { provider: string; id: string }[] }
  sessionManager?: {
    getSessionId?: () => unknown
    getSessionFile?: () => unknown
    getHeader?: () => unknown
  }
}

export type HookHandler = (event?: unknown, context?: HookContext) => Promise<void> | void

type FakeCurlChild = {
  kill: ReturnType<typeof vi.fn>
  emit: (event: string, ...args: unknown[]) => boolean
  on: ReturnType<typeof vi.fn>
  stdin: { on: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> }
}

export type AgentStatusExtensionHarness = {
  setModelMock: ReturnType<typeof vi.fn>
  commands: Record<string, { handler: (args: string, context: HookContext) => Promise<void> }>
  killMock: ReturnType<typeof vi.fn>
  fetchMock: ReturnType<typeof vi.fn>
  spawnMock: ReturnType<typeof vi.fn>
  spawnedChildren: FakeCurlChild[]
  fsMock: {
    existsSync: ReturnType<typeof vi.fn>
    readFileSync: ReturnType<typeof vi.fn>
    statSync: ReturnType<typeof vi.fn>
    mkdtempSync: ReturnType<typeof vi.fn>
    writeFileSync: ReturnType<typeof vi.fn>
    chmodSync: ReturnType<typeof vi.fn>
    rmSync: ReturnType<typeof vi.fn>
  }
  /** Every file the extension wrote through the mocked fs (a WSL curl config carries its token). */
  writtenFiles: { path: string; text: string }[]
  handlers: Record<string, HookHandler>
  processEnv: Record<string, string | undefined>
  callHook: (name: string, event?: unknown, context?: HookContext) => Promise<void>
  emitPiEvent: (name: string, event: unknown) => void
  piEventListenerCount: (name: string) => number
  reload: () => void
  // /new, resume and fork replace registration and bus while retaining module state.
  replacePiSession: (reason: 'new' | 'resume' | 'fork', targetSessionFile?: string) => Promise<void>
  // /reload also reevaluates the module, preserving globalThis.
  reloadPi: (sources?: string[], afterShutdown?: () => void) => Promise<void>
  rosterSizes: () => number[]
  rosterActive: (key?: 'active' | 'nativeCandidates') => Set<string> | undefined
  rosterDetails: () => Map<string, unknown> | undefined
  registerTaskChild: () => {
    emitPiEvent: (name: string, event: unknown) => void
    callHook: (name: string, event?: unknown, context?: HookContext) => Promise<void>
    piEventListenerCount: (name: string) => number
  }
}

// Why: ownership keys on process.pid, so reload and child-process tests need
// stable, distinct identities.
export const AGENT_STATUS_EXTENSION_SELF_PID = 4242

const transpiledExtensionSources = new Map<string, string>()

function transpileExtensionSource(source: string): string {
  const cached = transpiledExtensionSources.get(source)
  if (cached !== undefined) {
    return cached
  }
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
  }).outputText
  transpiledExtensionSources.set(source, output)
  return output
}

type HookAnswer = { ok: boolean; headers?: Headers }

export function createAgentStatusExtensionHarness(args: {
  kind: 'pi' | 'omp' | 'prime-agent'
  extensionSources?: string[]
  killImpl?: (pid: number, signal: number) => void
  env?: Record<string, string | undefined>
  pid?: number
  title?: string
  argv?: readonly string[]
  existsSync?: (path: string) => boolean
  readFileSync?: (path: string, encoding: string) => string
  statSync?: (path: string) => { mtimeMs: number; size: number; ino: number }
  curlExitCode?: number | null
  fetchImpl?: (...params: Parameters<typeof fetch>) => Promise<HookAnswer>
  seedEventBus?: (bus: EventEmitter) => void
  // OMP hands extensions its package exports as `pi.pi`.
  ompModule?: unknown
  // Pi versions before 0.84 shared one event bus across registrations.
  sharedEventBus?: boolean
}): AgentStatusExtensionHarness {
  const fetchMock = vi.fn(args.fetchImpl ?? (async (): Promise<HookAnswer> => ({ ok: true })))
  // The extension posts over a plain socket; each post is read and answered here as a fetch call.
  const connectMock = (port: number, hostname: string) => {
    const socket = new EventEmitter()
    const write = (request: string): void => {
      const [head = '', body = ''] = request.split('\r\n\r\n')
      const [requestLine = '', ...headerLines] = head.split('\r\n')
      const [method, pathname] = requestLine.split(' ')
      const headers = Object.fromEntries(headerLines.map((line) => line.split(': ')))
      void fetchMock(`http://${hostname}:${port}${pathname}`, { method, headers, body }).then(
        ({ ok, headers: answered }) => {
          const lines = [...(answered ?? [])].map(([name, value]) => `${name}: ${value}\r\n`)
          socket.emit('data', Buffer.from(`HTTP/1.1 ${ok ? 200 : 500}\r\n${lines.join('')}\r\n`))
        },
        (error) => socket.emit('error', error)
      )
    }
    return Object.assign(socket, { write, destroy: () => {} })
  }

  const spawnedChildren: FakeCurlChild[] = []
  const spawnMock = vi.fn(() => {
    const emitter = new EventEmitter()
    const child: FakeCurlChild = {
      emit: emitter.emit.bind(emitter),
      kill: vi.fn(() => emitter.emit('close', null)),
      on: vi.fn(emitter.on.bind(emitter)),
      stdin: {
        on: vi.fn(),
        end: vi.fn()
      }
    }
    spawnedChildren.push(child)
    if (args.curlExitCode !== null) {
      void Promise.resolve().then(() => emitter.emit('close', args.curlExitCode ?? 0))
    }
    return child
  })

  const writtenFiles: { path: string; text: string }[] = []
  // Why the real tmpdir: the extension makes a directory under it and writes a config there, so the
  // layout stays faithful while the mocked write records the text instead of touching disk.
  const fsMock = {
    existsSync: vi.fn(args.existsSync ?? (() => false)),
    statSync: vi.fn(
      args.statSync ??
        ((path: string) => {
          throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        })
    ),
    readFileSync: vi.fn(
      args.readFileSync ??
        ((path: string) => {
          throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
        })
    ),
    mkdtempSync: vi.fn((prefix: string) => mkdtempSync(prefix)),
    writeFileSync: vi.fn((path: string, text: string) => {
      writtenFiles.push({ path, text })
    }),
    chmodSync: vi.fn(),
    rmSync: vi.fn((path: string) => rmSync(path, { recursive: true, force: true }))
  }

  const module: {
    exports: {
      default?: (pi: {
        on: (name: string, handler: HookHandler) => void
        registerCommand: (
          name: string,
          command: { handler: (args: string, context: HookContext) => Promise<void> }
        ) => void
        setModel: (model: unknown) => Promise<boolean>
        events?: PiEventBus
        pi?: unknown
      }) => void
    }
  } = { exports: {} }
  const requireMock = vi.fn((specifier: string) => {
    if (specifier === 'fs') {
      return fsMock
    }
    if (specifier === 'child_process') {
      return { spawn: spawnMock }
    }
    if (specifier === 'node:net') {
      return { connect: connectMock }
    }
    if (specifier === 'os') {
      return { tmpdir: () => tmpdir() }
    }
    if (specifier === 'path') {
      return { dirname, join }
    }
    throw new Error(`unexpected require(${specifier})`)
  })

  const killMock = vi.fn(args.killImpl ?? (() => undefined))
  const processMock = {
    kill: killMock,
    env: {
      ...AGENT_STATUS_EXTENSION_BASE_ENV,
      ...(args.kind === 'prime-agent' ? { PRIME_AGENT_INTERNAL_DAEMON_WORKER: '1' } : {}),
      ...args.env
    },
    pid: args.pid ?? AGENT_STATUS_EXTENSION_SELF_PID,
    title: args.title ?? 'node',
    argv: args.argv ?? ['node', '/usr/bin/orca']
  }

  const context: Record<string, unknown> & {
    __orcaPiSubagents?: {
      active: Set<string>
      nativeCandidates?: Set<string>
      details?: Map<string, unknown>
      exited?: Set<string>
    }
  } = {
    module,
    exports: module.exports,
    require: requireMock,
    process: processMock,
    console: { warn: vi.fn(), error: vi.fn(), log: vi.fn() },
    Promise,
    Buffer,
    URL,
    AbortController,
    // Why the host's Date: the VM realm has its own, so a faked clock would leave the extension on the
    // real one — and a scheduled hold is entirely a comparison between the two.
    Date,
    setTimeout,
    clearTimeout
  }
  context.globalThis = context

  const sources = args.extensionSources ?? [getPiAgentStatusExtensionSource(args.kind)]
  const outputs = sources.map(transpileExtensionSource)
  createContext(context)
  // Wrap evaluations so reload can reuse the same VM realm.
  const evaluateModule = (output: string): NonNullable<typeof module.exports.default> => {
    runInContext(`(function () {\n${output}\n})()`, context)
    const factory = module.exports.default
    if (!factory) {
      throw new Error('expected default export from generated source')
    }
    return factory
  }
  let extensions = outputs.map(evaluateModule)

  const handlers: Record<string, HookHandler> = {}
  // Pi invokes handlers in registration order.
  let handlerLists: Record<string, HookHandler[]> = {}
  let piEvents = new EventEmitter()
  let busSubscriptions: [string, (event: unknown) => void][] = []
  // Why: the object Pi handed the extension as `pi.events` for this bus. Pi re-runs the factory
  // when it replaces the registration's handlers but not its bus, so that re-run has to see the
  // SAME object — an extension that carries bus identity must read one bus, not two.
  let piEventsObject: PiEventBus | null = null
  const commands: AgentStatusExtensionHarness['commands'] = {}
  const setModelMock = vi.fn(async (_model: unknown) => true)
  const registerInto = (
    target: Record<string, HookHandler>,
    events: () => PiEventBus = () => piEvents
  ): void => {
    for (const key of Object.keys(target)) {
      delete target[key]
    }
    handlerLists = {}
    for (const register of extensions) {
      register({
        registerCommand: (name, command) => {
          commands[name] = command
        },
        setModel: setModelMock,
        events: events(),
        pi: args.ompModule,
        on(name: string, handler: HookHandler) {
          ;(handlerLists[name] ??= []).push(handler)
        }
      })
    }
    // Each handler list is the registration's own: a later registration must not retarget an
    // earlier handler object a test saved before reload.
    for (const [name, list] of Object.entries(handlerLists)) {
      target[name] = async (event, context) => {
        for (const handler of list) {
          await handler(event, context)
        }
      }
    }
  }
  const callHook: AgentStatusExtensionHarness['callHook'] = async (name, event, hookContext) => {
    for (const handler of handlerLists[name] ?? []) {
      await handler(event, hookContext)
    }
  }
  // Replacing a registration removes its subscriptions and per-bus stored state.
  const registerLikePi = (): void => {
    for (const [name, listener] of busSubscriptions) {
      piEvents.off(name, listener)
    }
    busSubscriptions = []
    piEventsObject = createTrackedPiEventBus(piEvents, busSubscriptions)
    registerInto(handlers, () => piEventsObject ?? piEvents)
  }
  args.seedEventBus?.(piEvents)
  if (args.kind === 'pi' && !args.sharedEventBus) {
    registerLikePi()
  } else {
    registerInto(handlers)
  }

  return {
    setModelMock,
    commands,
    fetchMock,
    killMock,
    spawnMock,
    spawnedChildren,
    fsMock,
    writtenFiles,
    handlers,
    processEnv: processMock.env,
    callHook,
    emitPiEvent: (name, event) => piEvents.emit(name, event),
    piEventListenerCount: (name) => piEvents.listenerCount(name),
    // Why: re-running the factory does not replace the registration, so it is handed the bus
    // object it already has — only a new session (`replacePiSession`) gets a new one.
    reload: () => registerInto(handlers, () => piEventsObject ?? piEvents),
    replacePiSession: async (reason, targetSessionFile) => {
      await callHook('session_shutdown', { reason, targetSessionFile })
      piEvents = new EventEmitter()
      registerLikePi()
    },
    registerTaskChild: () => {
      const leadHandlerLists = handlerLists
      const childBus = new EventEmitter()
      registerInto({}, () => childBus)
      const childHandlerLists = handlerLists
      handlerLists = leadHandlerLists
      return {
        emitPiEvent: (name: string, event: unknown) => {
          childBus.emit(name, event)
        },
        callHook: async (name: string, event?: unknown, context?: HookContext) => {
          for (const handler of childHandlerLists[name] ?? []) {
            await handler(event, context)
          }
        },
        piEventListenerCount: (name: string) => childBus.listenerCount(name)
      }
    },
    rosterActive: (key = 'active') => context.__orcaPiSubagents?.[key],
    rosterDetails: () => context.__orcaPiSubagents?.details,
    rosterSizes: () => {
      const roster = context.__orcaPiSubagents
      assert.isDefined(roster, 'Missing Pi roster')
      return [roster.active.size, roster.details?.size ?? 0, roster.exited?.size ?? 0]
    },
    reloadPi: async (sources, afterShutdown) => {
      await callHook('session_shutdown', { reason: 'reload' })
      afterShutdown?.()
      extensions = (sources?.map(transpileExtensionSource) ?? outputs).map(evaluateModule)
      registerLikePi()
    }
  }
}
