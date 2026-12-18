import { describe, expect, test } from "bun:test"
import * as gui from "../../gui/format.js"
import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  MONTH_MS,
  WEEK_MS,
  YEAR_MS,
  formatAge,
  formatChatCount,
  formatCount,
  parseCustomThreshold,
  pruneResultLine,
  pruneResultTitle,
  shortenDirectory,
  skipReasonText,
  truncate,
} from "../../src/shared.js"
import type { Threshold } from "../../src/shared.js"
import type { PruneResult, SessionSummary } from "../../src/types.js"

const now = new Date(2026, 6, 15, 12, 0, 0).getTime()
// 2026-07-15 12:00 at the fixed EST offset used by the GUI parser tests.
const guiNow = Date.UTC(2026, 6, 15, 17, 0, 0)
const EST = () => -5 * 3600

describe("GUI format helpers match the terminal helpers", () => {
  test("exposes the same presets", () => {
    expect(gui.PRESETS.map((preset) => preset.label)).toEqual([
      "1 hour",
      "1 day",
      "7 days",
      "30 days",
      "90 days",
      "1 year",
    ])
    expect(gui.PRESETS.find((preset) => preset.id === "30d")?.olderThanMs).toBe(30 * DAY_MS)
    expect(gui.CUSTOM_THRESHOLD_HINT).toContain("2026-01-01 15:30")
  })

  test("parses durations identically", () => {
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
      const terminal = parseCustomThreshold(input, now)
      const desktop = gui.parseCustomThreshold(input, now, EST)
      expect(terminal.ok).toBe(true)
      expect(desktop).toEqual(terminal)
      if (desktop.ok) {
        expect(desktop.threshold).toEqual({ olderThanMs: ms, label })
        expect(gui.toPreviewInput(desktop.threshold)).toEqual({ olderThanMs: ms })
      }
    }
  })

  test("parses local dates and date-times with the supplied zone offset", () => {
    const date = gui.parseCustomThreshold("2026-01-02", now, EST)
    expect(date.ok).toBe(true)
    if (date.ok) {
      // 2026-01-02 00:00 EST is 05:00 UTC.
      expect(date.threshold.cutoff).toBe(Date.UTC(2026, 0, 2, 5, 0))
      expect(date.threshold.olderThanMs).toBeUndefined()
      expect(date.threshold.label).toBe("before 2026-01-02")
      expect(gui.toPreviewInput(date.threshold)).toEqual({ cutoff: Date.UTC(2026, 0, 2, 5, 0) })
    }

    const local = gui.parseCustomThreshold("2026-01-02 15:30", now, EST)
    expect(local.ok && local.threshold.cutoff).toBe(Date.UTC(2026, 0, 2, 20, 30))

    const zero = gui.parseCustomThreshold("2026-01-02", now, () => 0)
    expect(zero.ok && zero.threshold.cutoff).toBe(Date.UTC(2026, 0, 2))

    const zoned = gui.parseCustomThreshold("2026-01-02T15:30:00Z", now, EST)
    expect(zoned.ok && zoned.threshold.cutoff).toBe(Date.UTC(2026, 0, 2, 15, 30))

    const offset = gui.parseCustomThreshold("2026-01-02T15:30:00+02:00", now, EST)
    expect(offset.ok && offset.threshold.cutoff).toBe(Date.UTC(2026, 0, 2, 13, 30))

    const withMs = gui.parseCustomThreshold("2026-01-02T15:30:00.250Z", now, EST)
    expect(withMs.ok && withMs.threshold.cutoff).toBe(Date.UTC(2026, 0, 2, 15, 30, 0, 250))
  })

  test("rejects invalid cutoffs with the same cases as the terminal parser", () => {
    for (const input of [
      "",
      "soon",
      "0d",
      "5 lightyears",
      "2026-02-30",
      "2026-13-01",
      "2026-01-01 25:00",
      "2026-07-16",
      "2026-07-15 12:01",
    ]) {
      expect(parseCustomThreshold(input, now).ok).toBe(false)
      expect(gui.parseCustomThreshold(input, guiNow, EST).ok).toBe(false)
    }
    expect(gui.parseCustomThreshold("2026-07-15 11:59", guiNow, EST).ok).toBe(true)
    const unknownUnit = gui.parseCustomThreshold("5 lightyears", guiNow, EST)
    expect(unknownUnit.ok).toBe(false)
    if (!unknownUnit.ok) expect(unknownUnit.error).toContain('Unknown unit "lightyears"')
  })

  test("formats dates and ages", () => {
    const epoch = Date.UTC(2026, 10, 17, 16, 12)
    expect(gui.formatDateTime(epoch, () => 0)).toBe("Nov 17, 2026, 16:12")
    expect(gui.formatDateTime(epoch, EST)).toBe("Nov 17, 2026, 11:12")
    const reference = Date.UTC(2026, 11, 17, 12, 0, 0)
    for (const delta of [5_000, 30_000, 5 * MINUTE_MS, 3 * HOUR_MS, 2 * DAY_MS, 29 * DAY_MS, 30 * DAY_MS, 364 * DAY_MS, 365 * DAY_MS]) {
      expect(gui.formatAge(reference - delta, reference)).toBe(formatAge(reference - delta, reference))
    }
    expect(gui.formatCount(1, "chat")).toBe(formatCount(1, "chat"))
    expect(gui.formatCount(2, "chat")).toBe(formatCount(2, "chat"))
    expect(gui.formatChatCount(0)).toBe(formatChatCount(0))
  })

  test("matches directories, truncation, skip reasons and result copy", () => {
    const dirs = ["/Users/amin/Projects/app", "/Users/amin/Projects/very/long/path/app", "/a/b/c", "", "/onlyaveryverylongsegment"]
    for (const dir of dirs) {
      for (const max of [5, 8, 10, 14, 18, 40]) {
        expect(gui.shortenDirectory(dir, max)).toBe(shortenDirectory(dir, max))
      }
    }
    for (const [text, max] of [["abcdef", 4], ["abc", 3], ["abc", 1], ["abc", 0]] as const) {
      expect(gui.truncate(text, max)).toBe(truncate(text, max))
    }
    for (const reason of ["updated", "not_found", "not_root"] as const) {
      expect(gui.skipReasonText(reason)).toBe(skipReasonText(reason))
    }

    const allDeleted: PruneResult = {
      deleted: [{ id: "a", title: "A", updated: 1 }],
      skipped: [],
      failed: [],
    }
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
    for (const result of [allDeleted, partial]) {
      expect(gui.pruneResultTitle(result)).toBe(pruneResultTitle(result))
      expect(gui.pruneResultLine(result)).toBe(pruneResultLine(result))
    }
  })

  test("builds session rows with the title fallback and archived marker", () => {
    const cutoff = Date.UTC(2026, 10, 17, 16, 12)
    const session: SessionSummary = {
      id: "ses_a",
      title: "  ",
      directory: "/Users/amin/Projects/very/long/path/for/a/project/that/needs/shortening",
      updated: cutoff,
      created: cutoff,
      archived: true,
    }
    expect(gui.sessionDisplayTitle(session)).toBe("Untitled chat")
    const row = gui.sessionRow(session, cutoff + 45 * DAY_MS, () => 0)
    expect(row.title).toBe("Untitled chat")
    expect(row.meta).toContain("archived")
    expect(row.meta).toContain("updated 1 month ago")
    expect(row.meta).toContain("Nov 17, 2026, 16:12")
    expect(row.meta).toContain("…/")
    const described = gui.describeCutoff({ cutoff, generatedAt: cutoff + 30 * DAY_MS }, () => 0)
    expect(described).toBe("before Nov 17, 2026, 16:12 (1 month ago)")
  })

  test("extracts error messages and handles calendar conversions", () => {
    expect(gui.errorMessage(new Error("boom"))).toBe("boom")
    expect(gui.errorMessage("nope")).toBe("nope")
    expect(gui.errorMessage({ type: "rpc.invalid_output" })).toBe("rpc.invalid_output")
    expect(gui.errorMessage({ _tag: "InvalidInput" })).toBe("InvalidInput")
    expect(gui.errorMessage(null, "fallback")).toBe("fallback")
    expect(gui.daysFromCivil(1970, 1, 1)).toBe(0)
    expect(gui.daysFromCivil(2026, 11, 17)).toBe(20774)
    expect(gui.civilFromDays(20774)).toEqual({ year: 2026, month: 11, day: 17 })
    expect(gui.civilFromDays(gui.daysFromCivil(2024, 2, 29))).toEqual({ year: 2024, month: 2, day: 29 })
    const threshold: Threshold = { cutoff: 123, label: "before x" }
    expect(gui.toPreviewInput(threshold)).toEqual({ cutoff: 123 })
  })
})
