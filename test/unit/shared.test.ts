import { describe, expect, test } from "bun:test"
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  MONTH_MS,
  PRESETS,
  WEEK_MS,
  YEAR_MS,
  confirmationMessage,
  describeCutoff,
  errorMessage,
  formatAge,
  formatChatCount,
  formatCount,
  formatDateTime,
  parseCustomThreshold,
  previewSummary,
  pruneResultDetails,
  pruneResultLine,
  pruneResultTitle,
  sessionDisplayTitle,
  sessionRow,
  shortenDirectory,
  skipReasonText,
  toPreviewInput,
  truncate,
} from "../../src/shared.js"
import type { PreviewResult, PruneResult, SessionSummary } from "../../src/types.js"

describe("parseCustomThreshold", () => {
  const now = new Date(2026, 6, 15, 12, 0, 0, 0).getTime()

  test("parses relative durations into olderThanMs", () => {
    const cases: Array<[string, number, string]> = [
      ["30m", 30 * MINUTE_MS, "30 minutes"],
      ["12h", 12 * HOUR_MS, "12 hours"],
      ["7d", 7 * DAY_MS, "7 days"],
      ["2w", 2 * WEEK_MS, "2 weeks"],
      ["6mo", 6 * MONTH_MS, "6 months"],
      ["1y", YEAR_MS, "1 year"],
      ["1 day", DAY_MS, "1 day"],
      ["1.5 days", 1.5 * DAY_MS, "1.5 days"],
      [" 3 HOURS ", 3 * HOUR_MS, "3 hours"],
    ]
    for (const [input, ms, label] of cases) {
      const parsed = parseCustomThreshold(input, now)
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) continue
      expect(parsed.threshold.olderThanMs).toBe(ms)
      expect(parsed.threshold.cutoff).toBeUndefined()
      expect(parsed.threshold.label).toBe(label)
      expect(toPreviewInput(parsed.threshold)).toEqual({ olderThanMs: ms })
    }
  })

  test("uses m for minutes and mo for months", () => {
    const minutes = parseCustomThreshold("15m", now)
    const months = parseCustomThreshold("15mo", now)
    expect(minutes.ok && minutes.threshold.olderThanMs).toBe(15 * MINUTE_MS)
    expect(months.ok && months.threshold.olderThanMs).toBe(15 * MONTH_MS)
  })

  test("parses a date as local midnight", () => {
    const parsed = parseCustomThreshold("2026-01-02", now)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.threshold.cutoff).toBe(new Date(2026, 0, 2).getTime())
    expect(parsed.threshold.olderThanMs).toBeUndefined()
    expect(parsed.threshold.label).toBe("before 2026-01-02")
    expect(toPreviewInput(parsed.threshold)).toEqual({ cutoff: new Date(2026, 0, 2).getTime() })
  })

  test("parses local and zoned date-times", () => {
    const local = parseCustomThreshold("2026-01-02 15:30", now)
    expect(local.ok).toBe(true)
    if (local.ok) expect(local.threshold.cutoff).toBe(new Date(2026, 0, 2, 15, 30).getTime())

    const utc = parseCustomThreshold("2026-01-02T15:30:00Z", now)
    expect(utc.ok).toBe(true)
    if (utc.ok) expect(utc.threshold.cutoff).toBe(Date.UTC(2026, 0, 2, 15, 30))

    const offset = parseCustomThreshold("2026-01-02T15:30:00+02:00", now)
    expect(offset.ok).toBe(true)
    if (offset.ok) expect(offset.threshold.cutoff).toBe(Date.UTC(2026, 0, 2, 13, 30))
  })

  test("rejects empty, malformed, zero, future and impossible cutoffs", () => {
    expect(parseCustomThreshold("", now).ok).toBe(false)
    expect(parseCustomThreshold("soon", now).ok).toBe(false)
    expect(parseCustomThreshold("0d", now).ok).toBe(false)
    expect(parseCustomThreshold("5 lightyears", now).ok).toBe(false)
    expect(parseCustomThreshold("2026-02-30", now).ok).toBe(false)
    expect(parseCustomThreshold("2026-13-01", now).ok).toBe(false)
    expect(parseCustomThreshold("2026-01-01 25:00", now).ok).toBe(false)
    expect(parseCustomThreshold("2026-07-16", now).ok).toBe(false)
    expect(parseCustomThreshold("2026-07-15 12:01", now).ok).toBe(false)
    expect(parseCustomThreshold("2026-07-15 11:59", now).ok).toBe(true)
  })
})

describe("formatting helpers", () => {
  test("formats date-time deterministically in a chosen zone", () => {
    const epoch = Date.UTC(2026, 10, 17, 16, 12)
    expect(formatDateTime(epoch, "UTC")).toBe("Nov 17, 2026, 16:12")
    expect(formatDateTime(epoch, "Asia/Tehran")).toBe("Nov 17, 2026, 19:42")
  })

  test("formats ages in the largest whole unit", () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    expect(formatAge(now + 5_000, now)).toBe("just now")
    expect(formatAge(now - 30_000, now)).toBe("just now")
    expect(formatAge(now - 5 * MINUTE_MS, now)).toBe("5 minutes ago")
    expect(formatAge(now - 3 * HOUR_MS, now)).toBe("3 hours ago")
    expect(formatAge(now - 2 * DAY_MS, now)).toBe("2 days ago")
    expect(formatAge(now - 29 * DAY_MS, now)).toBe("29 days ago")
    expect(formatAge(now - 30 * DAY_MS, now)).toBe("1 month ago")
    expect(formatAge(now - 364 * DAY_MS, now)).toBe("11 months ago")
    expect(formatAge(now - 365 * DAY_MS, now)).toBe("1 year ago")
  })

  test("counts and truncates text", () => {
    expect(formatCount(1, "chat")).toBe("1 chat")
    expect(formatCount(2, "chat")).toBe("2 chats")
    expect(formatChatCount(0)).toBe("0 chats")
    expect(truncate("abcdef", 4)).toBe("abc…")
    expect(truncate("abc", 3)).toBe("abc")
    expect(truncate("abc", 1)).toBe("…")
    expect(truncate("abc", 0)).toBe("")
  })

  test("shortens directories from the front", () => {
    expect(shortenDirectory("/Users/amin/Projects/app", 40)).toBe("/Users/amin/Projects/app")
    expect(shortenDirectory("/Users/amin/Projects/very/long/path/app", 18)).toBe("…/long/path/app")
    expect(shortenDirectory("/a/b/c", 5)).toBe("…/b/c")
    expect(shortenDirectory("relative/very/long/path", 14)).toBe("…/long/path")
    expect(shortenDirectory("/onlyaveryverylongsegment", 8)).toBe("/onlyav…")
    expect(shortenDirectory("", 10)).toBe("")
  })
})

describe("preview and result copy", () => {
  const cutoff = Date.UTC(2026, 10, 17, 16, 12)
  const generatedAt = cutoff + 30 * DAY_MS
  const preview: PreviewResult = {
    cutoff,
    generatedAt,
    scanned: 10,
    sessions: [
      {
        id: "ses_old",
        title: "Old chat",
        directory: "/Users/amin/Projects/app",
        updated: cutoff - 1000,
        created: cutoff - DAY_MS,
        archived: false,
      },
    ],
  }

  test("describes the cutoff and confirmation in UTC-independent terms", () => {
    const described = describeCutoff(preview)
    expect(described).toStartWith("before ")
    expect(described).toContain("(1 month ago)")
    expect(previewSummary(preview)).toStartWith("1 chat last updated before ")
    expect(confirmationMessage(preview)).toContain("Permanently delete 1 chat last updated before ")
    expect(confirmationMessage(preview)).toContain("cannot be undone")
  })

  test("builds session rows with a title fallback and archived marker", () => {
    const now = cutoff + 45 * DAY_MS
    const session: SessionSummary = {
      id: "ses_a",
      title: "  ",
      directory: "/Users/amin/Projects/very/long/path/for/a/project/that/needs/shortening",
      updated: cutoff,
      created: cutoff,
      archived: true,
    }
    expect(sessionDisplayTitle(session)).toBe("Untitled chat")
    const row = sessionRow(session, now)
    expect(row.title).toBe("Untitled chat")
    expect(row.meta).toContain("updated 1 month ago")
    expect(row.meta).toContain("archived")
    expect(row.meta).toContain("…/")
  })

  test("summarizes complete and partial prune results", () => {
    const allDeleted: PruneResult = {
      deleted: [{ id: "a", title: "A", updated: 1 }],
      skipped: [],
      failed: [],
    }
    expect(pruneResultTitle(allDeleted)).toBe("Deleted 1 chat")
    expect(pruneResultLine(allDeleted)).toBe("Deleted 1 chat")

    const partial: PruneResult = {
      deleted: [
        { id: "a", title: "A", updated: 1 },
        { id: "b", title: "B", updated: 2 },
      ],
      skipped: [
        { id: "c", title: "C", reason: "updated" },
        { id: "d", title: "Unknown chat", reason: "not_found" },
      ],
      failed: [{ id: "e", title: "E", error: "disk error" }],
    }
    expect(pruneResultTitle(partial)).toBe("Deleted 2 of 5 chats")
    expect(pruneResultLine(partial)).toBe("Deleted 2 chats · 2 skipped · 1 failed")
    expect(pruneResultDetails(partial)).toContain("Deleted 2 of 5 chats.")
    expect(pruneResultDetails(partial)).toContain("C — updated since preview")
    expect(pruneResultDetails(partial)).toContain("Unknown chat — already deleted")
    expect(pruneResultDetails(partial)).toContain("E — disk error")
    expect(skipReasonText("updated")).toBe("updated since preview")
    expect(skipReasonText("not_found")).toBe("already deleted")
    expect(skipReasonText("not_root")).toBe("not a root chat")
  })

  test("extracts errors from Errors, strings and tagged objects", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom")
    expect(errorMessage("nope")).toBe("nope")
    expect(errorMessage({ type: "rpc.invalid_output" })).toBe("rpc.invalid_output")
    expect(errorMessage({ _tag: "InvalidInput" })).toBe("InvalidInput")
    expect(errorMessage(null, "fallback")).toBe("fallback")
  })

  test("exposes the documented presets", () => {
    expect(PRESETS.map((preset) => preset.label)).toEqual(["1 hour", "1 day", "7 days", "30 days", "90 days", "1 year"])
    expect(PRESETS.find((preset) => preset.id === "30d")?.olderThanMs).toBe(30 * DAY_MS)
  })
})
