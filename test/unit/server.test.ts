import { describe, expect, test } from "bun:test"
import { DAY_MS } from "../../src/shared.js"
import type { PruneSessionApi, PruneSessionInfo } from "../../src/rpc.js"
import {
  buildPreview,
  createPruneHandlers,
  isNotFoundError,
  listAllRootSessions,
  pruneSessions,
} from "../../src/server.js"

class NotFoundError extends Error {
  readonly _tag = "SessionNotFoundError"
  constructor(id: string) {
    super(`Session not found: ${id}`)
    this.name = "SessionNotFoundError"
  }
}

class FakeSessions implements PruneSessionApi {
  readonly sessions = new Map<string, PruneSessionInfo>()
  readonly listCalls: Array<Record<string, unknown> | undefined> = []
  readonly removeCalls: string[] = []
  listError: Error | undefined
  removeFailures = new Map<string, Error>()
  removeAsNotFound = new Set<string>()
  missingGet = false

  add(session: Partial<PruneSessionInfo> & { id: string; updated: number }): PruneSessionInfo {
    const full: PruneSessionInfo = {
      id: session.id,
      parentID: session.parentID,
      title: session.title,
      location: session.location ?? { directory: "/projects/demo" },
      time: {
        created: session.time?.created ?? session.updated,
        updated: session.time?.updated ?? session.updated,
        archived: session.time?.archived,
      },
    }
    this.sessions.set(full.id, full)
    return full
  }

  async list(input?: { limit?: number; cursor?: string; parentID?: string | null }) {
    this.listCalls.push(input as Record<string, unknown> | undefined)
    if (this.listError) throw this.listError
    const roots = [...this.sessions.values()].filter((session) => !session.parentID)
    const start = input?.cursor ? Number(input.cursor) : 0
    const limit = input?.limit ?? 50
    const page = roots.slice(start, start + limit)
    const nextStart = start + limit
    return {
      data: page,
      cursor: { next: nextStart < roots.length ? String(nextStart) : null },
    }
  }

  async get(input: { sessionID: string }) {
    if (this.missingGet) throw new NotFoundError(input.sessionID)
    const found = this.sessions.get(input.sessionID)
    if (!found) throw new NotFoundError(input.sessionID)
    return found
  }

  async remove(input: { sessionID: string }) {
    this.removeCalls.push(input.sessionID)
    const failure = this.removeFailures.get(input.sessionID)
    if (failure) throw failure
    if (this.removeAsNotFound.has(input.sessionID) || !this.sessions.has(input.sessionID)) {
      throw new NotFoundError(input.sessionID)
    }
    this.sessions.delete(input.sessionID)
  }
}

const signal = new AbortController().signal

describe("listAllRootSessions", () => {
  test("follows the cursor past the 50-session page limit and ignores children", async () => {
    const fake = new FakeSessions()
    for (let index = 0; index < 230; index += 1) {
      fake.add({ id: `root_${String(index).padStart(3, "0")}`, title: `Root ${index}`, updated: 1_000 + index })
    }
    for (let index = 0; index < 5; index += 1) {
      fake.add({ id: `child_${index}`, parentID: "root_000", title: `Child ${index}`, updated: 10_000 })
    }

    const roots = await listAllRootSessions(fake)
    expect(roots).toHaveLength(230)
    expect(new Set(roots.map((session) => session.id)).size).toBe(230)
    expect(roots.some((session) => session.parentID)).toBe(false)
    expect(fake.listCalls).toEqual([
      { parentID: null, limit: 100 },
      { cursor: "100", limit: 100 },
      { cursor: "200", limit: 100 },
    ])
  })

  test("stops when a cursor repeats or is absent", async () => {
    const fake = new FakeSessions()
    fake.add({ id: "one", updated: 1 })
    let calls = 0
    fake.list = async (input) => {
      calls += 1
      if (calls === 1) return { data: [{ id: "one", title: "One", location: { directory: "/x" }, time: { created: 1, updated: 1 } }], cursor: { next: "same" } }
      return { data: [], cursor: { next: input?.cursor === "same" ? "same" : null } }
    }
    const roots = await listAllRootSessions(fake)
    // Second call gets cursor "same", then the repeated cursor stops the loop.
    expect(calls).toBe(2)
    expect(roots.map((session) => session.id)).toEqual(["one"])
  })
})

describe("buildPreview", () => {
  test("matches strictly before the cutoff, sorts oldest first and counts root sessions", async () => {
    const cutoff = 5_000
    const fake = new FakeSessions()
    fake.add({ id: "old_b", title: "Old B", updated: cutoff - 10, location: { directory: "/b" } })
    fake.add({ id: "old_a", title: "Old A", updated: cutoff - 10, location: { directory: "/a" } })
    fake.add({ id: "older", title: "  ", updated: cutoff - 500, location: {} })
    fake.add({ id: "equal", title: "Equal", updated: cutoff })
    fake.add({ id: "fresh", title: "Fresh", updated: cutoff + 1 })
    fake.add({
      id: "archived",
      title: "Archived old",
      updated: cutoff - 100,
      time: { created: 1, updated: cutoff - 100, archived: 4_900 },
    } as Partial<PruneSessionInfo> & { id: string; updated: number })
    fake.add({ id: "child_old", parentID: "fresh", title: "Old child", updated: cutoff - 1_000 })

    const preview = await buildPreview(fake, cutoff, 6_000)
    expect(preview.cutoff).toBe(cutoff)
    expect(preview.generatedAt).toBe(6_000)
    expect(preview.scanned).toBe(6)
    expect(preview.sessions.map((session) => session.id)).toEqual(["older", "archived", "old_a", "old_b"])
    expect(preview.sessions[0]).toEqual({
      id: "older",
      title: "Untitled chat",
      directory: "",
      updated: cutoff - 500,
      created: cutoff - 500,
      archived: false,
    })
    expect(preview.sessions[1]?.archived).toBe(true)
    expect(preview.sessions[3]?.directory).toBe("/b")
  })

  test("preview with no matches is empty", async () => {
    const fake = new FakeSessions()
    fake.add({ id: "new", title: "New", updated: 10_000 })
    const preview = await buildPreview(fake, 1_000, 20_000)
    expect(preview.sessions).toEqual([])
    expect(preview.scanned).toBe(1)
  })
})

describe("isNotFoundError", () => {
  test("recognizes tagged errors and ignores unrelated failures", () => {
    expect(isNotFoundError(new NotFoundError("ses_x"))).toBe(true)
    expect(isNotFoundError(new Error("Session.NotFoundError"))).toBe(true)
    expect(isNotFoundError({ type: "session_not_found" })).toBe(true)
    expect(isNotFoundError(new Error("Session not found"))).toBe(true)
    expect(isNotFoundError(new Error("database is locked"))).toBe(false)
    expect(isNotFoundError(null)).toBe(false)
  })
})

describe("pruneSessions", () => {
  function scenario() {
    const cutoff = 1_000_000
    const fake = new FakeSessions()
    fake.add({ id: "old_root", title: "Old root", updated: cutoff - 10 })
    fake.add({ id: "empty_title", title: " ", updated: cutoff - 20 })
    fake.add({ id: "equal_root", title: "Equal root", updated: cutoff })
    fake.add({ id: "fresh_root", title: "Fresh root", updated: cutoff + 1 })
    fake.add({ id: "child_old", parentID: "old_root", title: "Old child", updated: cutoff - 30 })
    fake.add({ id: "failing_root", title: "Failing root", updated: cutoff - 5 })
    fake.removeFailures.set("failing_root", new Error("disk is full"))
    fake.add({ id: "racing_root", title: "Racing root", updated: cutoff - 5 })
    fake.removeAsNotFound.add("racing_root")
    return { fake, cutoff }
  }

  test("deletes only old root chats and reports every other outcome", async () => {
    const { fake, cutoff } = scenario()
    const result = await pruneSessions(
      fake,
      [
        "old_root",
        "old_root",
        "child_old",
        "equal_root",
        "fresh_root",
        "missing_id",
        "failing_root",
        "racing_root",
        "empty_title",
      ],
      cutoff,
      signal,
    )

    expect(result.deleted).toEqual([
      { id: "old_root", title: "Old root", updated: cutoff - 10 },
      { id: "empty_title", title: "Untitled chat", updated: cutoff - 20 },
    ])
    expect(result.skipped).toEqual([
      { id: "child_old", title: "Old child", reason: "not_root" },
      { id: "equal_root", title: "Equal root", reason: "updated" },
      { id: "fresh_root", title: "Fresh root", reason: "updated" },
      { id: "missing_id", title: "Unknown chat", reason: "not_found" },
      { id: "racing_root", title: "Racing root", reason: "not_found" },
    ])
    expect(result.failed).toEqual([{ id: "failing_root", title: "Failing root", error: "disk is full" }])
    expect(fake.removeCalls).toEqual(["old_root", "failing_root", "racing_root", "empty_title"])
    expect([...fake.sessions.keys()].sort()).toEqual(
      ["child_old", "equal_root", "failing_root", "fresh_root", "racing_root"].sort(),
    )
  })

  test("does not delete a chat that was updated to the cutoff or later", async () => {
    const { fake, cutoff } = scenario()
    const before = await fake.get({ sessionID: "old_root" })
    expect(before.time.updated < cutoff).toBe(true)
    fake.sessions.set("old_root", { ...before, time: { ...before.time, updated: cutoff } })

    const result = await pruneSessions(fake, ["old_root"], cutoff)
    expect(result.deleted).toEqual([])
    expect(result.skipped).toEqual([{ id: "old_root", title: "Old root", reason: "updated" }])
    expect(fake.sessions.has("old_root")).toBe(true)
  })

  test("empty input is a no-op", async () => {
    const { fake, cutoff } = scenario()
    expect(await pruneSessions(fake, [], cutoff)).toEqual({ deleted: [], skipped: [], failed: [] })
    expect(fake.removeCalls).toEqual([])
  })
})

describe("createPruneHandlers", () => {
  type Handler = (input: unknown, context: unknown) => Promise<unknown>
  const errors: Array<{ type: string; message: string; data: unknown }> = []
  const context = {
    signal,
    error(type: string, message: string, data: unknown) {
      errors.push({ type, message, data })
      return { __rpcError: true, type, message, data }
    },
  }
  const call = (handler: unknown, input: unknown) => (handler as Handler)(input, context)

  test("preview accepts an exact cutoff and a relative olderThanMs", async () => {
    const fake = new FakeSessions()
    const now = Date.now()
    fake.add({ id: "old", title: "Old", updated: now - 10 * DAY_MS })
    fake.add({ id: "new", title: "New", updated: now })
    const handlers = createPruneHandlers(fake)

    const exact = (await call(handlers.preview, { cutoff: now - 5 * DAY_MS })) as {
      cutoff: number
      sessions: Array<{ id: string }>
      scanned: number
    }
    expect(exact.cutoff).toBe(now - 5 * DAY_MS)
    expect(exact.sessions.map((session) => session.id)).toEqual(["old"])
    expect(exact.scanned).toBe(2)

    const relative = (await call(handlers.preview, { olderThanMs: DAY_MS })) as {
      cutoff: number
      generatedAt: number
      sessions: Array<{ id: string }>
    }
    expect(relative.cutoff).toBeGreaterThanOrEqual(now - DAY_MS)
    expect(relative.cutoff).toBeLessThanOrEqual(Date.now() - DAY_MS)
    expect(relative.generatedAt).toBeGreaterThanOrEqual(relative.cutoff + DAY_MS)
    expect(relative.sessions.map((session) => session.id)).toEqual(["old"])
  })

  test("preview rejects missing or invalid thresholds", async () => {
    const handlers = createPruneHandlers(new FakeSessions())
    for (const input of [{}, { olderThanMs: 0 }, { olderThanMs: -1 }, { cutoff: 0 }, { cutoff: "x" }]) {
      const result = (await call(handlers.preview, input)) as { __rpcError?: boolean; type?: string }
      expect(result.__rpcError).toBe(true)
      expect(result.type).toBe("invalid_input")
    }
    expect(errors.length).toBe(5)
  })

  test("preview surfaces list failures as RPC errors", async () => {
    const fake = new FakeSessions()
    fake.listError = new Error("session store unavailable")
    const handlers = createPruneHandlers(fake)
    let message = ""
    try {
      await call(handlers.preview, { cutoff: 100 })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toBe("session store unavailable")
  })

  test("prune validates input and delegates to pruneSessions", async () => {
    const fake = new FakeSessions()
    fake.add({ id: "old", title: "Old", updated: 500 })
    fake.add({ id: "new", title: "New", updated: 2_000 })
    const handlers = createPruneHandlers(fake)

    const badCutoff = (await call(handlers.prune, { cutoff: 0, sessionIDs: ["old"] })) as { type?: string }
    expect(badCutoff.type).toBe("invalid_input")
    const badIDs = (await call(handlers.prune, { cutoff: 1_000, sessionIDs: "old" })) as { type?: string }
    expect(badIDs.type).toBe("invalid_input")

    const output = (await call(handlers.prune, { cutoff: 1_000, sessionIDs: ["old", "new"] })) as {
      deleted: Array<{ id: string }>
      skipped: Array<{ id: string; reason: string }>
      failed: unknown[]
    }
    expect(output.deleted.map((item) => item.id)).toEqual(["old"])
    expect(output.skipped).toEqual([{ id: "new", title: "New", reason: "updated" }])
    expect(output.failed).toEqual([])
    expect(fake.sessions.has("old")).toBe(false)
  })
})
