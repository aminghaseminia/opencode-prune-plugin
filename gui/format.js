"use strict"

// Pure helpers shared by the Desktop GUI half (Psychoscript/CommonJS, no Node
// or DOM APIs). The terminal half has its own TypeScript copy in src/shared.ts;
// keep the wording and rules in sync.

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const WEEK_MS = 7 * DAY_MS
const MONTH_MS = 30 * DAY_MS
const YEAR_MS = 365 * DAY_MS

const PRESETS = Object.freeze([
  Object.freeze({ id: "1h", label: "1 hour", olderThanMs: HOUR_MS }),
  Object.freeze({ id: "1d", label: "1 day", olderThanMs: DAY_MS }),
  Object.freeze({ id: "7d", label: "7 days", olderThanMs: 7 * DAY_MS }),
  Object.freeze({ id: "30d", label: "30 days", olderThanMs: 30 * DAY_MS }),
  Object.freeze({ id: "90d", label: "90 days", olderThanMs: 90 * DAY_MS }),
  Object.freeze({ id: "1y", label: "1 year", olderThanMs: YEAR_MS }),
])

const CUSTOM_THRESHOLD_HINT =
  "Duration like 12h, 7d, 2w, 6mo, 1y — or a date/time like 2026-01-01 or 2026-01-01 15:30."

const MONTHS = Object.freeze([
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
])

const UNIT_MS = Object.freeze({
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
})

function pad2(value) {
  return String(value).padStart(2, "0")
}

/** Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant). */
function daysFromCivil(year, month, day) {
  const y = year - (month <= 2 ? 1 : 0)
  const era = Math.floor(y / 400)
  const yoe = y - era * 400
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
}

/** Proleptic Gregorian date for a day number since 1970-01-01. */
function civilFromDays(days) {
  const z = days + 719468
  const era = Math.floor(z / 146097)
  const doe = z - era * 146097
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  )
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1
  const month = mp + (mp < 10 ? 3 : -9)
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0)
  return { year, month, day }
}

function daysInMonth(year, month) {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    return leap ? 29 : 28
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}

function validCalendarDate(year, month, day) {
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1) return false
  return day <= daysInMonth(year, month)
}

/**
 * Converts a local wall-clock time to epoch milliseconds. `offsetAt(ms)` returns
 * the local zone's offset east of UTC in seconds at that instant.
 */
function localToUtc(parts, offsetAt) {
  const localAsUtc =
    daysFromCivil(parts.year, parts.month, parts.day) * DAY_MS +
    ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000 +
    parts.ms
  if (typeof offsetAt !== "function") return localAsUtc
  let utc = localAsUtc - offsetAt(localAsUtc) * 1000
  utc = localAsUtc - offsetAt(utc) * 1000
  return utc
}

function cleanNumber(value) {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)))
}

/**
 * Parses a custom cutoff. Durations are relative to `now` (passed to the server
 * as `olderThanMs`); dates and date-times become an exact epoch `cutoff`.
 * "m" always means minutes; use "mo" for months.
 */
function parseCustomThreshold(input, now, offsetAt) {
  const text = String(input == null ? "" : input).trim()
  if (!text) return { ok: false, error: CUSTOM_THRESHOLD_HINT }

  const duration = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]+)$/.exec(text)
  if (duration) {
    const amount = Number(duration[1])
    const unitText = duration[2] || ""
    const entry = UNIT_MS[unitText.toLowerCase()]
    if (!entry) return { ok: false, error: `Unknown unit "${unitText}". ${CUSTOM_THRESHOLD_HINT}` }
    if (!Number.isFinite(amount) || amount <= 0) {
      return { ok: false, error: "Duration must be greater than zero." }
    }
    return {
      ok: true,
      threshold: {
        olderThanMs: amount * entry.ms,
        label: `${cleanNumber(amount)} ${entry.unit}${amount === 1 ? "" : "s"}`,
      },
    }
  }

  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (dateOnly) {
    const year = Number(dateOnly[1])
    const month = Number(dateOnly[2])
    const day = Number(dateOnly[3])
    if (!validCalendarDate(year, month, day)) {
      return { ok: false, error: `Invalid date "${text}". Use YYYY-MM-DD.` }
    }
    const cutoff = localToUtc({ year, month, day, hour: 0, minute: 0, second: 0, ms: 0 }, offsetAt)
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
    const second = Number(dateTime[6] || 0)
    if (!validCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      return { ok: false, error: `Invalid date/time "${text}".` }
    }
    const ms = dateTime[7] ? Number(dateTime[7].padEnd(3, "0")) : 0
    const zone = dateTime[8]
    let cutoff
    if (zone) {
      let zoneSeconds = 0
      if (zone !== "Z") {
        const sign = zone.charAt(0) === "-" ? -1 : 1
        const digits = zone.slice(1).replace(":", "")
        const zoneHour = Number(digits.slice(0, 2))
        const zoneMinute = Number(digits.slice(2, 4))
        if (zoneHour > 23 || zoneMinute > 59) {
          return { ok: false, error: `Invalid date/time "${text}".` }
        }
        zoneSeconds = sign * (zoneHour * 3600 + zoneMinute * 60)
      }
      cutoff =
        localToUtc({ year, month, day, hour, minute, second, ms }, null) - zoneSeconds * 1000
    } else {
      cutoff = localToUtc(
        { year, month, day, hour, minute, second, ms },
        typeof offsetAt === "function" ? offsetAt : null,
      )
    }
    if (!Number.isFinite(cutoff)) return { ok: false, error: `Invalid date/time "${text}".` }
    if (cutoff >= now) return { ok: false, error: "Cutoff must be in the past." }
    return { ok: true, threshold: { cutoff, label: `before ${text}` } }
  }

  return { ok: false, error: CUSTOM_THRESHOLD_HINT }
}

function toPreviewInput(threshold) {
  if (threshold.cutoff !== undefined) return { cutoff: threshold.cutoff }
  if (threshold.olderThanMs !== undefined) return { olderThanMs: threshold.olderThanMs }
  throw new Error("threshold needs olderThanMs or cutoff")
}

/** Local date and time, e.g. "Nov 17, 2026, 16:12". */
function formatDateTime(epochMs, offsetAt) {
  const offsetSeconds = typeof offsetAt === "function" ? offsetAt(epochMs) : 0
  const local = epochMs + offsetSeconds * 1000
  const days = Math.floor(local / DAY_MS)
  const msOfDay = local - days * DAY_MS
  const date = civilFromDays(days)
  const hour = Math.floor(msOfDay / HOUR_MS)
  const minute = Math.floor((msOfDay % HOUR_MS) / MINUTE_MS)
  return `${MONTHS[date.month - 1]} ${date.day}, ${date.year}, ${pad2(hour)}:${pad2(minute)}`
}

function formatCount(count, singular, plural) {
  const word = count === 1 ? singular : plural || `${singular}s`
  return `${count} ${word}`
}

function formatChatCount(count) {
  return formatCount(count, "chat")
}

/** Human-readable age of a past instant, in the largest whole unit. */
function formatAge(updated, now) {
  const delta = Math.max(0, now - updated)
  if (delta < MINUTE_MS) return "just now"
  if (delta < HOUR_MS) return `${formatCount(Math.floor(delta / MINUTE_MS), "minute")} ago`
  if (delta < DAY_MS) return `${formatCount(Math.floor(delta / HOUR_MS), "hour")} ago`
  if (delta < MONTH_MS) return `${formatCount(Math.floor(delta / DAY_MS), "day")} ago`
  if (delta < YEAR_MS) {
    return `${formatCount(Math.min(11, Math.floor(delta / MONTH_MS)), "month")} ago`
  }
  return `${formatCount(Math.floor(delta / YEAR_MS), "year")} ago`
}

/** Cutoff description shared by the review dialog copy. */
function describeCutoff(preview, offsetAt) {
  return `before ${formatDateTime(preview.cutoff, offsetAt)} (${formatAge(preview.cutoff, preview.generatedAt)})`
}

function truncate(text, max) {
  if (max <= 0) return ""
  if (text.length <= max) return text
  if (max === 1) return "…"
  return `${text.slice(0, max - 1)}…`
}

/** Keeps the trailing path segments, prefixed with an ellipsis when shortened. */
function shortenDirectory(directory, max) {
  const trimmed = String(directory == null ? "" : directory).trim()
  if (!trimmed) return ""
  if (trimmed.length <= max) return trimmed
  if (max < 2) return truncate(trimmed, max)
  const parts = trimmed.split(/[\\/]+/).filter(Boolean)
  const marker = "…/"
  let result = ""
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const candidate = result ? `${parts[index]}/${result}` : parts[index]
    if (marker.length + candidate.length > max) {
      if (!result) return truncate(trimmed, max)
      break
    }
    result = candidate
  }
  return result ? `${marker}${result}` : truncate(trimmed, max)
}

function sessionDisplayTitle(session) {
  const title = String(session && session.title != null ? session.title : "").trim()
  return title || "Untitled chat"
}

/** Two-line dialog row. */
function sessionRow(session, now, offsetAt) {
  const parts = []
  if (session.archived) parts.push("archived")
  parts.push(`updated ${formatAge(session.updated, now)}`, formatDateTime(session.updated, offsetAt))
  if (session.directory) parts.push(shortenDirectory(session.directory, 30))
  return {
    title: truncate(sessionDisplayTitle(session), 76),
    meta: truncate(parts.join(" · "), 82),
  }
}

function skipReasonText(reason) {
  if (reason === "updated") return "updated since preview"
  if (reason === "not_found") return "already deleted"
  if (reason === "not_root") return "not a root chat"
  return String(reason)
}

function pruneResultTitle(result) {
  const total = result.deleted.length + result.skipped.length + result.failed.length
  if (result.deleted.length === total) return `Deleted ${formatChatCount(result.deleted.length)}`
  return `Deleted ${result.deleted.length} of ${total} chats`
}

function pruneResultLine(result) {
  const parts = [`Deleted ${formatChatCount(result.deleted.length)}`]
  if (result.skipped.length > 0) parts.push(`${result.skipped.length} skipped`)
  if (result.failed.length > 0) parts.push(`${result.failed.length} failed`)
  return parts.join(" · ")
}

function errorMessage(error, fallback) {
  if (error && typeof error.message === "string" && error.message) return error.message
  if (typeof error === "string" && error) return error
  if (error && typeof error === "object") {
    if (typeof error.type === "string" && error.type) return error.type
    if (typeof error._tag === "string" && error._tag) return error._tag
  }
  return fallback || "Prune request failed"
}

module.exports = Object.freeze({
  MINUTE_MS,
  HOUR_MS,
  DAY_MS,
  WEEK_MS,
  MONTH_MS,
  YEAR_MS,
  PRESETS,
  CUSTOM_THRESHOLD_HINT,
  parseCustomThreshold,
  toPreviewInput,
  formatDateTime,
  formatCount,
  formatChatCount,
  formatAge,
  describeCutoff,
  truncate,
  shortenDirectory,
  sessionDisplayTitle,
  sessionRow,
  skipReasonText,
  pruneResultTitle,
  pruneResultLine,
  errorMessage,
  daysFromCivil,
  civilFromDays,
})
