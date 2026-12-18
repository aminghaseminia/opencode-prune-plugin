/** Shared data shapes for the server, TUI and GUI parts. */

export interface SessionSummary {
  readonly id: string
  readonly title: string
  /** Directory the chat belongs to. */
  readonly directory: string
  /** Epoch milliseconds of the session's last update (`time.updated`). */
  readonly updated: number
  /** Epoch milliseconds when the session was created (`time.created`). */
  readonly created: number
  readonly archived: boolean
}

export interface PreviewResult {
  /** Sessions with `updated < cutoff`, oldest update first. */
  readonly sessions: readonly SessionSummary[]
  /** Epoch milliseconds; a chat is old when its latest update is before this instant. */
  readonly cutoff: number
  /** Server time when the preview was computed. */
  readonly generatedAt: number
  /** Number of root sessions inspected. */
  readonly scanned: number
}

export interface PreviewInput {
  /** Delete chats whose latest update is older than this many milliseconds. */
  readonly olderThanMs?: number
  /** Exact cutoff in epoch milliseconds. Takes precedence over `olderThanMs`. */
  readonly cutoff?: number
}

export interface PruneInput {
  /** Usually the cutoff returned by `preview`. */
  readonly cutoff: number
  /** Session IDs from the preview the user confirmed. */
  readonly sessionIDs: readonly string[]
}

export type SkipReason = "updated" | "not_found" | "not_root"

export interface DeletedSession {
  readonly id: string
  readonly title: string
  readonly updated: number
}

export interface SkippedSession {
  readonly id: string
  readonly title: string
  readonly reason: SkipReason
}

export interface FailedSession {
  readonly id: string
  readonly title: string
  readonly error: string
}

export interface PruneResult {
  readonly deleted: readonly DeletedSession[]
  readonly skipped: readonly SkippedSession[]
  readonly failed: readonly FailedSession[]
}
