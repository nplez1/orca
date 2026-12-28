import { fileListingCancellationError } from '../../shared/file-listing/file-listing-cancellation'
import {
  normalizeQuickOpenRgLine,
  shouldExcludeQuickOpenRelPath,
  shouldIncludeQuickOpenPath
} from '../../shared/quick-open/quick-open-filter'
import { getQuickOpenRgOutputMode } from '../../shared/quick-open/quick-open-ripgrep-output-mode'
import { RipgrepFilenameDecoder } from '../../shared/file-listing/ripgrep-filename-decoder'
import {
  absorbPendingRipgrepSpawnError,
  classifySynchronousRipgrepSpawnFailure,
  isRipgrepMissingCwdExit,
  isRipgrepSpawnCwdUsable,
  isRipgrepUnavailableExit,
  isTransientRipgrepSpawnError,
  killSpawnedRipgrepProcess,
  ripgrepMissingCwdError,
  RipgrepLaunchFailureError,
  RipgrepUnavailableError
} from '../../shared/ripgrep/ripgrep-process-availability'
import { spawnBundledRipgrep } from '../ripgrep/bundled-ripgrep-spawn'
import { QuickOpenSubprocessPathAccumulator } from '../../shared/quick-open/quick-open-subprocess-path-accumulator'
import { toWindowsWslPath } from '../../shared/file-access/wsl-paths'

/**
 * One bounded ripgrep `--files` walk, streaming each surviving path into `onPath`.
 * Shared by the query-scoped search (a matcher consumes paths) and the path inventory
 * (a collector stores them), so the WSL translation, blocklist, cancellation, timeout, and
 * transient-launch retry rules cannot drift between the two.
 *
 * `onPath` returns false to stop the walk early; the inventory uses that to enforce its budget.
 */
export function scanRipgrepPaths(args: {
  args: string[]
  authorizedRootPath: string
  excludePathPrefixes: readonly string[]
  localGitOptions: { wslDistro?: string }
  onPath?: (path: string) => boolean
  onPathBatch?: (paths: readonly string[]) => Promise<boolean>
  batchSize?: number
  batchByteLimit?: number
  timeoutMilliseconds?: number
  signal?: AbortSignal
  wslDistroForOutput?: string
}): Promise<void> {
  if (!args.onPath && !args.onPathBatch) {
    return Promise.reject(new TypeError('Path scan requires a consumer'))
  }
  if (args.onPath && args.onPathBatch) {
    return Promise.reject(new TypeError('Path scan accepts only one consumer'))
  }
  if (args.signal?.aborted) {
    return Promise.reject(fileListingCancellationError(args.signal))
  }
  return new Promise((resolve, reject) => {
    const filenameDecoder = new RipgrepFilenameDecoder((error) => {
      killSpawnedRipgrepProcess(child)
      finish(error)
    }, Boolean(args.wslDistroForOutput))
    const pathAccumulator = new QuickOpenSubprocessPathAccumulator(0)
    const batchSize = Math.max(1, Math.floor(args.batchSize ?? 256))
    const batchByteLimit = Math.max(1, Math.floor(args.batchByteLimit ?? 512 * 1024))
    const pendingBatch: string[] = []
    let pendingBatchBytes = 0
    let batchFlush: Promise<void> | null = null
    let done = false
    let stopRequested = false
    let parseablePathCount = 0
    let processErrorObserved = false
    let unavailableExitObserved = false
    let child: ReturnType<typeof spawnBundledRipgrep>
    try {
      child = spawnBundledRipgrep(args.args, {
        cwd: args.authorizedRootPath,
        wslDistro: args.localGitOptions.wslDistro,
        wslDistroForOutput: args.wslDistroForOutput,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      // Why route through the classifier: a sync throw skips the 'error' handler, and ENOTDIR --
      // a search root that is a file -- should read the same here as it does there.
      void classifySynchronousRipgrepSpawnFailure(error, args.authorizedRootPath).then(
        reject,
        reject
      )
      return
    }
    let timer: ReturnType<typeof setTimeout>
    const timeoutMilliseconds = Math.max(1, args.timeoutMilliseconds ?? 10_000)

    const processLine = (rawLine: string): void => {
      const translated =
        args.wslDistroForOutput && rawLine.startsWith('/')
          ? toWindowsWslPath(rawLine, args.wslDistroForOutput)
          : rawLine
      const relPath = normalizeQuickOpenRgLine(
        translated,
        getQuickOpenRgOutputMode(rawLine, translated, args.authorizedRootPath)
      )
      if (relPath === null) {
        return
      }
      parseablePathCount++
      if (args.onPathBatch) {
        const pathBytes = Buffer.byteLength(relPath, 'utf8')
        if (pendingBatch.length > 0 && pendingBatchBytes + pathBytes > batchByteLimit) {
          startBatchFlush()
        }
        pendingBatch.push(relPath)
        pendingBatchBytes += pathBytes
        if (pendingBatch.length >= batchSize || pendingBatchBytes >= batchByteLimit) {
          startBatchFlush()
        }
      } else if (
        shouldIncludeQuickOpenPath(relPath) &&
        !shouldExcludeQuickOpenRelPath(relPath, args.excludePathPrefixes) &&
        args.onPath
      ) {
        noteProgress()
        if (!args.onPath(relPath)) {
          stopRequested = true
        }
      }
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      child.stdout?.off('data', handleStdoutData)
      child.stderr?.off('data', handleStderrData)
      child.off('error', handleError)
      child.off('close', handleClose)
      args.signal?.removeEventListener('abort', handleAbort)
      absorbPendingRipgrepSpawnError(child, {
        errorObserved: processErrorObserved,
        unavailableExitObserved
      })
    }
    const finish = (error?: Error): void => {
      if (done) {
        return
      }
      done = true
      cleanup()
      if (error) {
        reject(error)
      } else {
        resolve()
      }
    }
    // Why shared: an accumulator verdict settles the walk, so the streaming chunk and the trailing
    // name the decoder holds back both go through it.
    const pushPathChunk = (chunk: string): boolean => {
      const verdict = pathAccumulator.push(chunk, (path) => {
        processLine(path)
        return !stopRequested
      })
      if (verdict === 'continue') {
        return true
      }
      killSpawnedRipgrepProcess(child)
      finish(
        verdict === 'path-too-large'
          ? new Error('Quick Open file path exceeds the listing limit')
          : undefined
      )
      return false
    }
    const flushPendingBatch = async (): Promise<void> => {
      while (pendingBatch.length > 0 && !done) {
        const batch = pendingBatch.splice(0, batchSize)
        pendingBatchBytes -= batch.reduce((sum, path) => sum + Buffer.byteLength(path, 'utf8'), 0)
        if (args.onPathBatch && !(await args.onPathBatch(batch))) {
          stopRequested = true
          killSpawnedRipgrepProcess(child)
          finish()
          return
        }
      }
    }
    const startBatchFlush = (): void => {
      if (!args.onPathBatch || batchFlush || done) {
        return
      }
      child.stdout!.pause()
      const flush = flushPendingBatch()
      batchFlush = flush
      void flush
        .catch((error: unknown) => {
          killSpawnedRipgrepProcess(child)
          finish(toScanError(error))
        })
        .finally(() => {
          if (batchFlush === flush) {
            batchFlush = null
          }
          if (!done && !stopRequested) {
            // Why always: a flushed batch is proof the walk is still making progress, so the deadline
            // measures a stall rather than a big tree. Re-arming only when a caller passed a timeout
            // made the default 10s a whole-walk budget, which dropped a large subtree mid-scan.
            armTimeout()
            child.stdout!.resume()
          }
        })
    }
    const finishClosedScan = async (
      code: number | null,
      signal: NodeJS.Signals | null
    ): Promise<void> => {
      if (batchFlush) {
        await batchFlush
      }
      if (done) {
        return
      }
      // Why before the unavailable check: classifyNativeLauncherExit treats any code above 2 as a
      // broken install, and this code is 97 -- so checking second makes this branch dead.
      if (isRipgrepMissingCwdExit(code)) {
        pathAccumulator.clear()
        finish(ripgrepMissingCwdError(args.authorizedRootPath))
        return
      }
      if (
        isRipgrepUnavailableExit(child, code, signal, {
          classifyNativeLauncherExit: true
        })
      ) {
        unavailableExitObserved = true
        finish(new RipgrepUnavailableError())
        return
      }
      if (signal) {
        finish(new Error(`rg killed by ${signal}`))
        return
      }
      // Why not a bare falsy check: the decoder returns its final unterminated name ('' when none),
      // so treating '' as a failure left the scan unsettled until the stall timer killed it.
      const trailingName = filenameDecoder.finish()
      if (trailingName && !pushPathChunk(trailingName)) {
        return
      }
      const trailingPath = pathAccumulator.finish()
      if (trailingPath) {
        processLine(trailingPath)
      }
      await flushPendingBatch()
      if (!done) {
        finish(
          code === 0 || code === 1 || (code === 2 && parseablePathCount > 0)
            ? undefined
            : new Error(`rg exited with code ${code}`)
        )
      }
    }
    const handleStdoutData = (chunk: Buffer | string): void => {
      const decoded = filenameDecoder.decode(chunk)
      if (decoded !== null) {
        pushPathChunk(decoded)
      }
    }
    const handleStderrData = (): void => {
      /* drain */
    }
    const handleError = (error: NodeJS.ErrnoException): void => {
      processErrorObserved = true
      if (isTransientRipgrepSpawnError(error)) {
        finish(new RipgrepLaunchFailureError(`rg failed to start (${error.code})`))
        return
      }
      if (!isRipgrepUnavailableExit(child, null, null)) {
        finish(new Error(`rg failed to start${error.code ? ` (${error.code})` : ''}`))
        return
      }
      // Why the cwd check: spawn reports a missing cwd as ENOENT too, and blaming the binary
      // for it tells the user to reinstall Orca over a workspace that simply moved.
      // Why detach close first: a failed spawn emits error THEN close(code < 0), and close settles
      // synchronously, so this probe would otherwise race it on a sub-millisecond margin -- two
      // measurements disagreed on which wins. Detaching makes the verdict deterministic.
      child.off('close', handleClose)
      // Why catch: a failed probe must not strand the search; fall back to the prior verdict.
      void isRipgrepSpawnCwdUsable(args.authorizedRootPath)
        .catch(() => true)
        .then((usable) => {
          finish(
            usable ? new RipgrepUnavailableError() : ripgrepMissingCwdError(args.authorizedRootPath)
          )
        })
    }
    const handleClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      void finishClosedScan(code, signal).catch((error: unknown) => finish(toScanError(error)))
    }
    const handleAbort = (): void => {
      pathAccumulator.clear()
      pendingBatch.length = 0
      pendingBatchBytes = 0
      killSpawnedRipgrepProcess(child)
      finish(fileListingCancellationError(args.signal))
    }

    child.stdout?.on('data', handleStdoutData)
    child.stderr?.on('data', handleStderrData)
    child.once('error', handleError)
    child.once('close', handleClose)
    args.signal?.addEventListener('abort', handleAbort, { once: true })
    let armedAt = Date.now()
    const armTimeout = (): void => {
      armedAt = Date.now()
      clearTimeout(timer)
      timer = setTimeout(() => {
        pathAccumulator.clear()
        killSpawnedRipgrepProcess(child)
        finish(new Error('rg file-path search timed out'))
      }, timeoutMilliseconds)
    }
    // Why a streaming path re-arms too: the query-scoped search delivers through `onPath`, so a
    // deadline that only a flushed batch re-armed made the default a whole-walk budget there and
    // dropped a large subtree mid-scan. Throttled because a reset per path is two timer ops per file
    // on a walk that can emit a million.
    const noteProgress = (): void => {
      if (Date.now() - armedAt >= 1000) {
        armTimeout()
      }
    }
    armTimeout()
    if (args.signal?.aborted) {
      handleAbort()
    }
  })
}

function toScanError(error: unknown): Error {
  return error instanceof Error ? error : new Error('Path batch consumer failed')
}
