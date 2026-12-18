import type { PreviewInput, PreviewResult, PruneResult, SessionSummary, SkipReason } from "./types.js"

export const MINUTE_MS = 60_000
export const HOUR_MS = 60 * MINUTE_MS
export const DAY_MS = 24 * HOUR_MS
export const WEEK_MS = 7 * DAY_MS
export const MONTH_MS = 30 * DAY_MS
export const YEAR_MS = 365 * DAY_MS

export interface Preset {
  readonly id: string
  readonly label: string
  readonly olderThanMs: number
}

/** Presets offered by both the TUI and Desktop pickers. */
export const PRESETS: readonly Preset[] = [
  { id: "1h", label: "1 hour", olderThanMs: HOUR_MS },
  { id: "1d", label: "1 day", olderThanMs: DAY_MS },
  { id: "7d", label: "7 days", olderThanMs: 7 * DAY_MS },
  { id: "30d", label: "30 days", olderThanMs: 30 * DAY_MS },
  { id: "90d", label: "90 days", olderThanMs: 90 * DAY_MS },
  { id: "1y", label: "1 year", olderThanMs: YEAR_MS },
]

/** A cutoff chosen by the user: either relative to now or an exact instant. */
export interface Threshold {
  readonly olderThanMs?: number
  readonly cutoff?: number
  readonly label: string
}

export type ParsedThreshold =
  | { readonly ok: true; readonly threshold: Threshold }
  | { readonly ok: false; readonly error: string }

export const CUSTOM_THRESHOLD_HINT =
  "Duration like 12h, 7d, 2w, 6mo, 1y — or a date/time like 2026-01-01 or 2026-01-01 15:30."

export function toPreviewInput(threshold: Threshold): PreviewInput {
  if (threshold.cutoff !== undefined) return { cutoff: threshold.cutoff }
  if (threshold.olderThanMs !== undefined) return { olderThanMs: threshold.olderThanMs }
  throw new Error("threshold needs olderThanMs or cutoff")
}

const UNIT_MS: Readonly<Record<string, { ms: number; unit: string }>> = {
  m: { ms: MINUTE_MS, unit: "minute" },
  min: { ms: MINUTE_MS, unit: "minute" },
  mins: { ms: MINUTE_MS, unit: "minute" },
  minute: { ms: MINUTE_MS, unit: "minute" },
  minutes: { ms: MINUTE_MS, unit: "minute" },
  h: { ms: HOUR_MS, unit: "hour" },
  hr: { ms: HOUR_MS, unit: "hour" },
  hrs: { ms: HOUR_MS, unit: "hour" },
  hour: { ms: HOUR_MS, unit: "hour" },
  hours: { ms: HOUR_MS, unit: "hour" },
  d: { ms: DAY_MS, unit: "day" },
  day: { ms: DAY_MS, unit: "day" },
  days: { ms: DAY_MS, unit: "day" },
  w: { ms: WEEK_MS, unit: "week" },
  wk: { ms: WEEK_MS, unit: "week" },
  wks: { ms: WEEK_MS, unit: "week" },
  week: { ms: WEEK_MS, unit: "week" },
  weeks: { ms: WEEK_MS, unit: "week" },
  mo: { ms: MONTH_MS, unit: "month" },
  mos: { ms: MONTH_MS, unit: "month" },
  mon: { ms: MONTH_MS, unit: "month" },
  mons: { ms: MONTH_MS, unit: "month" },
  month: { ms: MONTH_MS, unit: "month" },
  months: { ms: MONTH_MS, unit: "month" },
  y: { ms: YEAR_MS, unit: "year" },
  yr: { ms: YEAR_MS, unit: "year" },
  yrs: { ms: YEAR_MS, unit: "year" },
  year: { ms: YEAR_MS, unit: "year" },
  years: { ms: YEAR_MS, unit: "year" },
}

function validCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

function cleanNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)))
}

/**
 * Parses a custom cutoff. Durations are relative to `now` and passed to the
 * server as `olderThanMs`; dates and date-times become an exact `cutoff`.
 * "m" always means minutes; use "mo" for months.
 */
export function parseCustomThreshold(input: string, now: number = Date.now()): ParsedThreshold {
  const text = input.trim()
  if (!text) return { ok: false, error: CUSTOM_THRESHOLD_HINT }

  const duration = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]+)$/.exec(text)
  if (duration) {
    const amount = Number(duration[1])
    const entry = UNIT_MS[(duration[2] ?? "").toLowerCase()]
    if (!entry) return { ok: false, error: `Unknown unit "${duration[2]}". ${CUSTOM_THRESHOLD_HINT}` }
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, error: "Duration must be greater than zero." }
    }
    const olderThanMs = amount * entry.ms
    const label = `${cleanNumber(amount)} ${entry.unit}${amount === 1 ? "" : "s"}`
    return { ok: true, threshold: { olderThanMs, label } }
  }

  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (dateOnly) {
    const year = Number(dateOnly[1])
    const month = Number(dateOnly[2])
    const day = Number(dateOnly[3])
    if (!validCalendarDate(year, month, day)) {
      return { ok: false, error: `Invalid date "${text}". Use YYYY-MM-DD.` }
    }
    const cutoff = new Date(year, month - 1, day).getTime()
    if (cutoff >= now) return { ok: false, error: "Cutoff must be in the past." }
    return { ok: true, threshold: { cutoff, label: `before ${text}` } }
  }

  const dateTime =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text)
  if (dateTime) {
    const year = Number(dateTime[1])
    const month = Number(dateTime[2])
    const day = Number(dateTime[3])
    const hour = Number(dateTime[4])
    const minute = Number(dateTime[5])
    const second = Number(dateTime[6] ?? 0)
    if (
      !validCalendarDate(year, month, day) ||
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      return { ok: false, error: `Invalid date/time "${text}".` }
    }
    const fraction = dateTime[7] ? Number(dateTime[7].padEnd(3, "0")) : 0
    const zone = dateTime[8]
    let cutoff: number
    if (zone) {
      const iso = `${dateTime[1]}-${dateTime[2]}-${dateTime[3]}T${dateTime[4]}:${dateTime[5]}:${dateTime[6] ?? "00"}.${String(fraction).padStart(3, "0")}${zone === "Z" ? "Z" : zone.includes(":") ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`}`
      cutoff = Date.parse(iso)
    } else {
      cutoff = new Date(year, month - 1, day, hour, minute, second, fraction).getTime()
    }
    if (!Number.isFinite(cutoff)) return { ok: false, error: `Invalid date/time "${text}".` }
    if (cutoff >= now) return { ok: false, error: "Cutoff must be in the past." }
    return { ok: true, threshold: { cutoff, label: `before ${text}` } }
  }

  return { ok: false, error: CUSTOM_THRESHOLD_HINT }
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

/** Local date and time, e.g. "Nov 17, 2026, 16:12". */
export function formatDateTime(epochMs: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).formatToParts(new Date(epochMs))
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? ""
  return `${part("month")} ${part("day")}, ${part("year")}, ${pad2(Number(part("hour")) % 24)}:${part("minute")}`
}

export function formatCount(count: number, singular: string, plural: string = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`
}

export function formatChatCount(count: number): string {
  return formatCount(count, "chat")
}

/** Human-readable age of a past instant, in the largest whole unit. */
export function formatAge(updated: number, now: number = Date.now()): string {
  const delta = Math.max(0, now - updated)
  if (delta < MINUTE_MS) return "just now"
  if (delta < HOUR_MS) return `${formatCount(Math.floor(delta / MINUTE_MS), "minute")} ago`
  if (delta < DAY_MS) return `${formatCount(Math.floor(delta / HOUR_MS), "hour")} ago`
  if (delta < MONTH_MS) return `${formatCount(Math.floor(delta / DAY_MS), "day")} ago`
  if (delta < YEAR_MS) return `${formatCount(Math.min(11, Math.floor(delta / MONTH_MS)), "month")} ago`
  return `${formatCount(Math.floor(delta / YEAR_MS), "year")} ago`
}

/** Cutoff description shared by the TUI and GUI dialogs. */
export function describeCutoff(preview: Pick<PreviewResult, "cutoff" | "generatedAt">): string {
  return `before ${formatDateTime(preview.cutoff)} (${formatAge(preview.cutoff, preview.generatedAt)})`
}

export function previewSummary(preview: Pick<PreviewResult, "sessions" | "cutoff" | "generatedAt">): string {
  return `${formatChatCount(preview.sessions.length)} last updated ${describeCutoff(preview)}`
}

export function confirmationMessage(preview: Pick<PreviewResult, "sessions" | "cutoff" | "generatedAt">): string {
  return `Permanently delete ${formatChatCount(preview.sessions.length)} last updated ${describeCutoff(preview)}? This also deletes their subagent sessions and cannot be undone.`
}

export function truncate(text: string, max: number): string {
  if (max <= 0) return ""
  if (text.length <= max) return text
  if (max === 1) return "…"
  return `${text.slice(0, max - 1)}…`
}

/** Keeps the trailing path segments, prefixed with an ellipsis when shortened. */
export function shortenDirectory(directory: string, max: number): string {
  const trimmed = directory.trim()
  if (!trimmed) return ""
  if (trimmed.length <= max) return trimmed
  if (max < 2) return truncate(trimmed, max)
  const parts = trimmed.split(/[\\/]+/).filter(Boolean)
  const marker = "…/"
  let result = ""
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const candidate = result ? `${parts[index]}/${result}` : (parts[index] ?? "")
    if (marker.length + candidate.length > max) {
      if (!result) return truncate(trimmed, max)
      break
    }
    result = candidate
  }
  return result ? `${marker}${result}` : truncate(trimmed, max)
}

export function sessionDisplayTitle(session: Pick<SessionSummary, "title">): string {
  const title = session.title.trim()
  return title || "Untitled chat"
}

/** Two-line TUI row and the GUI row metadata. */
export function sessionRow(
  session: SessionSummary,
  now: number,
): { readonly title: string; readonly meta: string } {
  const parts: string[] = []
  if (session.archived) parts.push("archived")
  parts.push(`updated ${formatAge(session.updated, now)}`, formatDateTime(session.updated))
  if (session.directory) parts.push(shortenDirectory(session.directory, 30))
  return { title: truncate(sessionDisplayTitle(session), 76), meta: truncate(parts.join(" · "), 82) }
}

export function skipReasonText(reason: SkipReason): string {
  switch (reason) {
    case "updated":
      return "updated since preview"
    case "not_found":
      return "already deleted"
    case "not_root":
      return "not a root chat"
  }
}

export function pruneResultTitle(result: PruneResult): string {
  const total = result.deleted.length + result.skipped.length + result.failed.length
  if (result.deleted.length === total) return `Deleted ${formatChatCount(result.deleted.length)}`
  return `Deleted ${result.deleted.length} of ${total} chats`
}

/** Short one-line outcome for toasts. */
export function pruneResultLine(result: PruneResult): string {
  const parts = [`Deleted ${formatChatCount(result.deleted.length)}`]
  if (result.skipped.length > 0) parts.push(`${result.skipped.length} skipped`)
  if (result.failed.length > 0) parts.push(`${result.failed.length} failed`)
  return parts.join(" · ")
}

/** Detailed outcome shown when some confirmed chats were not deleted. */
export function pruneResultDetails(result: PruneResult): string {
  const lines: string[] = [`Deleted ${result.deleted.length} of ${result.deleted.length + result.skipped.length + result.failed.length} chats.`]
  if (result.skipped.length > 0) {
    lines.push("", "Skipped:")
    for (const item of result.skipped) {
      lines.push(`• ${truncate(sessionDisplayTitle(item), 54)} — ${skipReasonText(item.reason)}`)
    }
  }
  if (result.failed.length > 0) {
    lines.push("", "Failed:")
    for (const item of result.failed) {
      lines.push(`• ${truncate(sessionDisplayTitle(item), 40)} — ${truncate(item.error, 120)}`)
    }
  }
  return lines.join("\n")
}

export function errorMessage(error: unknown, fallback = "Prune request failed"): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  if (error && typeof error === "object") {
    const message = Reflect.get(error, "message")
    if (typeof message === "string" && message) return message
    const type = Reflect.get(error, "type")
    if (typeof type === "string" && type) return type
    const tag = Reflect.get(error, "_tag")
    if (typeof tag === "string" && tag) return tag
  }
  return fallback
}
