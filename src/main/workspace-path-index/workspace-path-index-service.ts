import { WorkspacePathIndexServiceDelta } from './workspace-path-index-service-delta'

/** Execution-host owner for leases, authorization, byte admission, and worker scheduling. */
export class WorkspacePathIndexService extends WorkspacePathIndexServiceDelta {
  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.searcher.dispose()
    this.buildLane.dispose()
    this.retention.dispose()
    for (const entry of this.entries.values()) {
      this.disposeEntry(entry)
    }
    this.leases.clear()
    this.options.shutdownWorker?.()
  }
}
