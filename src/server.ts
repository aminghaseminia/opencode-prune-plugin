import type { RpcHandlers } from "@opencode/plugin/promise/rpc"
import type { PruneRpcDefinition, PruneSessionApi, PruneSessionInfo } from "./rpc.js"
import type {
  DeletedSession,
  FailedSession,
  PreviewInput,
  PreviewResult,
  PruneInput,
  PruneResult,
  SessionSummary,
  SkippedSession,
} from "./types.js"
import { errorMessage } from "./shared.js"

const PAGE_LIMIT = 100
const MAX_PAGES = 10_000
const UNKNOWN_TITLE = "Unknown chat"

function displayTitle(session: Pick<PruneSessionInfo, "title">): string {
  const title = session.title?.trim()
  return title || "Untitled chat"
}

function toSummary(session: PruneSessionInfo): SessionSummary {
  return {
    id: session.id,
    title: displayTitle(session),
    directory: session.location?.directory ?? "",
    updated: session.time.updated,
    created: session.time.created,
    archived: typeof session.time.archived === "number",
  }
}

/** Collects every root session by following the server's list cursor. */
export async function listAllRootSessions(
  session: PruneSessionApi,
  signal?: AbortSignal,
): Promise<PruneSessionInfo[]> {
  const byID = new Map<string, PruneSessionInfo>()
  let cursor: string | undefined
  let pages = 0

  while (pages < MAX_PAGES) {
    const options = { signal }
    const page = cursor
      ? await session.list({ cursor, limit: PAGE_LIMIT }, options)
      : await session.list({ parentID: null, limit: PAGE_LIMIT }, options)
    for (const item of page.data) {
      // The server already filters with parentID=null; keep the guard so a
      // child never gets listed as a standalone chat.
      if (item.parentID) continue
      byID.set(item.id, item)
    }
    const next = page.cursor.next ?? undefined
    if (!next || next === cursor) break
    cursor = next
    pages += 1
  }

  return [...byID.values()]
}

/** Lists root chats whose latest update is strictly before `cutoff`. */
export async function buildPreview(
  session: PruneSessionApi,
  cutoff: number,
  generatedAt: number = Date.now(),
  signal?: AbortSignal,
): Promise<PreviewResult> {
  const root = await listAllRootSessions(session, signal)
  const sessions = root
    .filter((item) => item.time.updated < cutoff)
    .map(toSummary)
    .sort((left, right) => left.updated - right.updated || left.id.localeCompare(right.id))
  return { sessions, cutoff, generatedAt, scanned: root.length }
}

function errorText(error: unknown): string {
  if (error && typeof error === "object") {
    const fields = ["_tag", "name", "type", "code", "message"]
      .map((key) => Reflect.get(error, key))
      .filter((value): value is string => typeof value === "string")
    if (fields.length > 0) return fields.join(" ")
  }
  return errorMessage(error)
}

export function isNotFoundError(error: unknown): boolean {
  const text = errorText(error).toLowerCase()
  // Observed shapes include "Session.NotFoundError", "SessionNotFoundError"
  // and "session_not_found"; compare with separators removed.
  const compact = text.replace(/[^a-z0-9]/g, "")
  return (
    compact.includes("sessionnotfound") ||
    compact.includes("sessionnotfounderror") ||
    text.includes("session_not_found") ||
    text.includes("session not found") ||
    text.includes("not_found")
  )
}

/**
 * Deletes only the given sessions that still exist, are root chats, and whose
 * latest update is still before `cutoff`. A chat that was updated after the
 * preview is skipped, never deleted.
 */
export async function pruneSessions(
  session: PruneSessionApi,
  sessionIDs: readonly string[],
  cutoff: number,
  signal?: AbortSignal,
): Promise<PruneResult> {
  const deleted: DeletedSession[] = []
  const skipped: SkippedSession[] = []
  const failed: FailedSession[] = []
  const options = { signal }

  for (const id of new Set(sessionIDs)) {
    let current: PruneSessionInfo
    try {
      current = await session.get({ sessionID: id }, options)
    } catch (error) {
      if (isNotFoundError(error)) {
        skipped.push({ id, title: UNKNOWN_TITLE, reason: "not_found" })
      } else {
        failed.push({ id, title: UNKNOWN_TITLE, error: errorMessage(error) })
      }
      continue
    }

    const title = displayTitle(current)
    if (current.parentID) {
      skipped.push({ id, title, reason: "not_root" })
      continue
    }
    if (!(current.time.updated < cutoff)) {
      skipped.push({ id, title, reason: "updated" })
      continue
    }

    try {
      await session.remove({ sessionID: id }, options)
      deleted.push({ id, title, updated: current.time.updated })
    } catch (error) {
      if (isNotFoundError(error)) {
        skipped.push({ id, title, reason: "not_found" })
      } else {
        failed.push({ id, title, error: errorMessage(error) })
      }
    }
  }

  return { deleted, skipped, failed }
}

function validPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

/** RPC handlers registered by the server part. */
export function createPruneHandlers(session: PruneSessionApi): RpcHandlers<PruneRpcDefinition> {
  return {
    preview: async (input, context) => {
      const raw = input as PreviewInput
      const now = Date.now()
      let cutoff: number
      if (validPositive(raw?.cutoff)) cutoff = raw.cutoff
      else if (validPositive(raw?.olderThanMs)) cutoff = now - raw.olderThanMs
      else {
        const message = "Provide a positive olderThanMs or cutoff."
        return context.error("invalid_input", message, { message })
      }
      try {
        return await buildPreview(session, cutoff, Date.now(), context.signal)
      } catch (error) {
        throw new Error(errorMessage(error, "Could not list sessions"))
      }
    },

    prune: async (input, context) => {
      const raw = input as PruneInput
      if (!validPositive(raw?.cutoff)) {
        const message = "Provide a positive cutoff."
        return context.error("invalid_input", message, { message })
      }
      if (!Array.isArray(raw?.sessionIDs)) {
        const message = "Provide sessionIDs."
        return context.error("invalid_input", message, { message })
      }
      return pruneSessions(session, raw.sessionIDs, raw.cutoff, context.signal)
    },
  }
}
