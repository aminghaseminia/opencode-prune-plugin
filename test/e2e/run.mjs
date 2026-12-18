#!/usr/bin/env node
/**
 * Real end-to-end test for opencode-prune-plugin on OpenCode v2.2.0.
 *
 * Starts an isolated `opencode serve` with this checkout configured as a
 * plugin, seeds chats through the public API, backdates them in the isolated
 * database while the server is stopped, then exercises the real plugin RPC:
 *
 *   plugin metadata -> preview (pagination, strict cutoff, root chats only)
 *   -> a chat updated after preview is skipped -> prune -> cascade removal
 *   -> idempotent second prune.
 *
 * Everything lives in a temp directory. The real OpenCode config, service and
 * session database are never touched.
 */

import { spawn, execFileSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import process from "node:process"

const PASSWORD = "testpass"
const AUTH = "Basic " + Buffer.from(`opencode:${PASSWORD}`).toString("base64")
const DAY = 86_400_000
const SERVER_START_TIMEOUT_MS = 45_000
const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const PLUGIN_PATH = path.resolve(process.env.E2E_PLUGIN_PATH ?? REPO_ROOT)
const OPENCODE_BIN = process.env.OPENCODE_BIN ?? resolveOpenCode()
const KEEP_ARTIFACTS = process.env.E2E_KEEP === "1"
const ACTIVE_CHILDREN = new Set()
let interrupted = false
let currentHarness = null

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function resolveOpenCode() {
  try {
    const found = execFileSync("which", ["opencode"], { encoding: "utf8" }).trim()
    if (found) return found
  } catch {
    // fall through
  }
  return "/opt/homebrew/bin/opencode"
}

function killGroup(child, signal = "SIGTERM") {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  try {
    if (child.pid) process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {
      // already gone
    }
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    if (interrupted) return
    interrupted = true
    for (const child of [...ACTIVE_CHILDREN]) killGroup(child, "SIGKILL")
    process.exit(signal === "SIGINT" ? 130 : 143)
  })
}

function check(condition, message, details) {
  if (condition) return
  const error = new Error(message)
  if (details !== undefined) error.details = details
  throw error
}

function checkEqual(actual, expected, label) {
  check(
    Object.is(actual, expected),
    `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  )
}

function sameSet(actual, expected, label) {
  const left = [...actual].sort()
  const right = [...expected].sort()
  check(
    JSON.stringify(left) === JSON.stringify(right),
    `${label}: sets differ`,
    { missing: right.filter((item) => !left.includes(item)), extra: left.filter((item) => !right.includes(item)) },
  )
}

function tail(text, lines = 80) {
  const all = text.split(/\r?\n/)
  return all.slice(Math.max(0, all.length - lines)).join("\n")
}

async function freePort() {
  const server = net.createServer()
  server.unref()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  await new Promise((resolve) => server.close(resolve))
  return port
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

class Harness {
  constructor(base) {
    this.base = base
    this.workDir = path.join(base, "work")
    this.otherDir = path.join(base, "other-project")
    this.home = path.join(base, "home")
    this.configHome = path.join(base, "config")
    this.dataHome = path.join(base, "data")
    this.cacheHome = path.join(base, "cache")
    this.stateHome = path.join(base, "state")
    this.tmp = path.join(base, "tmp")
    this.logs = path.join(base, "logs")
    this.server = null
    this.serverLog = ""
    this.serverExit = null
    this.serverUrl = ""
    this.port = 0
    this.rpcCalls = []
  }

  get env() {
    return {
      HOME: this.home,
      PATH: `${path.dirname(OPENCODE_BIN)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      TMPDIR: this.tmp,
      XDG_CONFIG_HOME: this.configHome,
      XDG_DATA_HOME: this.dataHome,
      XDG_CACHE_HOME: this.cacheHome,
      XDG_STATE_HOME: this.stateHome,
      OPENCODE_PASSWORD: PASSWORD,
      NO_COLOR: "1",
      CI: "1",
    }
  }

  get dbPath() {
    return path.join(this.dataHome, "opencode", "opencode.db")
  }

  async setup() {
    for (const dir of [
      this.workDir,
      this.otherDir,
      this.home,
      path.join(this.configHome, "opencode"),
      this.dataHome,
      this.cacheHome,
      this.stateHome,
      this.tmp,
      this.logs,
    ]) {
      await fs.mkdir(dir, { recursive: true })
    }
    const config = {
      $schema: "https://opencode.ai/config.json",
      plugins: [PLUGIN_PATH],
    }
    await fs.writeFile(path.join(this.configHome, "opencode", "opencode.json"), JSON.stringify(config, null, 2) + "\n")
  }

  async startServer() {
    this.port = await freePort()
    this.serverUrl = `http://127.0.0.1:${this.port}`
    this.serverLog = ""
    this.serverExit = null
    const child = spawn(
      OPENCODE_BIN,
      ["serve", "--hostname", "127.0.0.1", "--port", String(this.port)],
      { cwd: this.workDir, env: this.env, stdio: ["ignore", "pipe", "pipe"], detached: true },
    )
    this.server = child
    ACTIVE_CHILDREN.add(child)
    const onData = (chunk) => {
      this.serverLog = (this.serverLog + chunk.toString()).slice(-200_000)
    }
    child.stdout.on("data", onData)
    child.stderr.on("data", onData)
    child.once("exit", (code, signal) => {
      this.serverExit = { code, signal }
      ACTIVE_CHILDREN.delete(child)
    })
    await this.waitForServer()
  }

  async waitForServer() {
    const deadline = Date.now() + SERVER_START_TIMEOUT_MS
    let lastError = null
    while (Date.now() < deadline) {
      if (this.serverExit) {
        throw new Error(
          `opencode serve exited before becoming ready (${JSON.stringify(this.serverExit)})\n${tail(this.serverLog, 40)}`,
        )
      }
      try {
        const response = await fetch(`${this.serverUrl}/api/info`, {
          headers: { authorization: AUTH },
          signal: AbortSignal.timeout(2000),
        })
        if (response.ok) return
        lastError = `HTTP ${response.status}`
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      await sleep(100)
    }
    throw new Error(`opencode serve did not become ready: ${lastError}\n${tail(this.serverLog, 40)}`)
  }

  async stopServer() {
    const child = this.server
    this.server = null
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    killGroup(child, "SIGTERM")
    await Promise.race([once(child, "exit"), sleep(5000)])
    if (child.exitCode === null && child.signalCode === null) {
      killGroup(child, "SIGKILL")
      await Promise.race([once(child, "exit"), sleep(2000)])
    }
  }

  async api(method, pathname, body, { allowError = false } = {}) {
    const response = await fetch(`${this.serverUrl}${pathname}`, {
      method,
      headers: {
        authorization: AUTH,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    let parsed = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = { raw: text.slice(0, 2000) }
      }
    }
    if (!allowError && !response.ok) {
      throw new Error(`${method} ${pathname} failed: HTTP ${response.status} ${text.slice(0, 2000)}`)
    }
    return { status: response.status, body: parsed }
  }

  async waitForPlugin() {
    const deadline = Date.now() + 30_000
    let last = null
    while (Date.now() < deadline) {
      const response = await this.api("GET", "/api/plugin", undefined, { allowError: true })
      last = response.body
      const info = response.body?.data?.find((item) => item.id === "prune")
      if (info && info.state?.status === "failed") {
        throw new Error(`plugin 'prune' failed to load: ${JSON.stringify(info.state)}`, { cause: last })
      }
      if (info && info.state?.status === "active") return info
      await sleep(200)
    }
    throw new Error(
      `plugin 'prune' did not become active: HTTP ${last?.status ?? "?"} ${JSON.stringify(last).slice(0, 1500)}\n${tail(this.serverLog, 40)}`,
    )
  }

  async rpc(method, input = {}, { allowError = false } = {}) {
    const response = await fetch(`${this.serverUrl}/api/rpc/prune/${method}`, {
      method: "POST",
      headers: { authorization: AUTH, "content-type": "application/json" },
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(60_000),
    })
    const text = await response.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = { parseError: text.slice(0, 2000) }
    }
    const call = { method, input, status: response.status, body }
    this.rpcCalls.push(call)
    if (allowError) return call
    if (!response.ok) {
      throw new Error(`RPC ${method} failed: HTTP ${response.status} ${text.slice(0, 3000)}`)
    }
    if (!body || typeof body !== "object" || body.output === undefined) {
      throw new Error(`RPC ${method} returned no output: ${text.slice(0, 3000)}`)
    }
    return body.output
  }

  async logTail() {
    try {
      const text = await fs.readFile(path.join(this.dataHome, "opencode", "log", "opencode.log"), "utf8")
      return tail(text, 120)
    } catch (error) {
      return `<no opencode.log: ${error instanceof Error ? error.message : String(error)}>`
    }
  }

  async cleanup() {
    await this.stopServer()
    if (!KEEP_ARTIFACTS) await fs.rm(this.base, { recursive: true, force: true }).catch(() => {})
  }
}

/** Stops the server, rewrites session timestamps, and checks the edit landed. */
async function backdate(harness, updates, checks = []) {
  await harness.stopServer()
  const statements = ["BEGIN;"]
  for (const item of updates) {
    check(/^[A-Za-z0-9_]+$/.test(item.id), `unsafe session id ${item.id}`)
    const archived = item.archived === undefined ? "NULL" : String(item.archived)
    const created = item.created ?? item.updated
    statements.push(
      `UPDATE session_v2 SET time_updated=${Number(item.updated)}, time_created=${Number(created)}, time_archived=${archived} WHERE id=${sqlString(item.id)};`,
    )
  }
  statements.push("COMMIT;")
  const output = execFileSync("sqlite3", [harness.dbPath, statements.join("\n")], { encoding: "utf8" })
  check(output.trim() === "", `sqlite3 reported: ${output}`)
  for (const item of checks) {
    const row = execFileSync(
      "sqlite3",
      [harness.dbPath, `SELECT time_updated, IFNULL(time_archived, 'NULL') FROM session_v2 WHERE id=${sqlString(item.id)};`],
      { encoding: "utf8" },
    ).trim()
    checkEqual(row, `${item.updated}|${item.archived ?? "NULL"}`, `backdated row ${item.id}`)
  }
  await harness.startServer()
  await harness.waitForPlugin()
}

async function main() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-prune-e2e-"))
  const harness = new Harness(base)
  currentHarness = harness
  const startedAt = Date.now()
  try {
    await harness.setup()
    console.log(`[e2e] plugin         ${PLUGIN_PATH}`)
    console.log(`[e2e] opencode       ${OPENCODE_BIN}`)
    console.log(`[e2e] isolated dir   ${base}`)
    await harness.startServer()
    console.log(`[e2e] serve          ${harness.serverUrl} (pid ${harness.server.pid})`)

    // ---------------------------------------------------------------- plugin
    // `/api/info` can answer while location plugins are still starting, so poll
    // `/api/plugin` until the server reports our plugin's final state.
    const info = await harness.waitForPlugin()
    checkEqual(info.state.status, "active", "plugin state")
    checkEqual(info.features.server, true, "plugin server feature")
    checkEqual(info.features.tui, true, "plugin tui feature")
    checkEqual(info.features.rpc, true, "plugin rpc feature")
    if (info.features.gui === true) {
      const gui = (await harness.api("GET", "/api/plugin/gui?id=prune")).body
      check(gui && typeof gui.data === "object" && gui.data !== null, "GUI manifest response is missing", gui)
      checkEqual(gui.data.directory, PLUGIN_PATH, "GUI plugin directory")
      checkEqual(gui.data.manifest, path.join(PLUGIN_PATH, "plugin.toml"), "GUI manifest path")
      const manifest = await fs.readFile(gui.data.manifest, "utf8")
      check(manifest.includes('id = "prune"'), "plugin.toml does not declare the prune plugin")
      check(manifest.includes('entry = "gui/init.js"'), "plugin.toml does not point at gui/init.js")
      await fs.access(path.join(gui.data.directory, "gui/init.js"))
      await fs.access(path.join(gui.data.directory, "gui/format.js"))
      console.log(
        `[e2e] plugin active  server/tui/rpc/gui; GUI manifest plugin.toml revision ${String(gui.data.revision).slice(0, 12)}`,
      )
    } else {
      console.log(
        "[e2e] plugin active  server/tui/rpc; GUI skipped on this server version (Psychoscript plugin.toml needs OpenCode Desktop 2.6+)",
      )
    }

    // ------------------------------------------------------------------ seed
    const ids = new Map()
    const titles = []
    async function create(title, directory, parentID) {
      const body = { title, location: { directory } }
      if (parentID) body.parentID = parentID
      const created = (await harness.api("POST", "/api/session", body)).body.data
      ids.set(title, created.id)
      titles.push(title)
      return created
    }
    await create("RootOldA", harness.workDir)
    await create("RootOldB", harness.otherDir)
    await create("BoundaryEq", harness.workDir)
    await create("BoundaryBefore", harness.workDir)
    await create("RootMid", harness.workDir)
    const fresh = await create("RootFresh", harness.workDir)
    const parentOld = await create("ParentOld", harness.workDir)
    await create("ChildOfParentOld1", harness.workDir, parentOld.id)
    await create("ChildOfParentOld2", harness.workDir, parentOld.id)
    await create("ChildOnlyOld", harness.workDir, fresh.id)
    for (let index = 0; index < 55; index += 1) {
      const label = `Extra${String(index).padStart(2, "0")}`
      await create(label, index % 2 === 0 ? harness.workDir : harness.otherDir)
    }
    checkEqual(titles.length, 65, "seeded session count (62 roots + 3 children)")
    console.log(`[e2e] seeded          ${titles.length} sessions (65 > default 50/page limit)`)

    // ------------------------------------------------------------- backdate
    const T0 = Date.now()
    const BOUNDARY = T0 - 30 * DAY
    const when = new Map()
    when.set("RootOldA", { updated: T0 - 400 * DAY })
    // RootOldB is both old and archived, so archived chats are covered.
    when.set("RootOldB", { updated: T0 - 45 * DAY, created: T0 - 500 * DAY, archived: T0 - 40 * DAY })
    when.set("BoundaryEq", { updated: BOUNDARY })
    when.set("BoundaryBefore", { updated: BOUNDARY - 1 })
    when.set("RootMid", { updated: T0 - 10 * DAY })
    when.set("RootFresh", { updated: T0 - 60_000 })
    when.set("ParentOld", { updated: T0 - 200 * DAY })
    when.set("ChildOfParentOld1", { updated: T0 - 200 * DAY })
    when.set("ChildOfParentOld2", { updated: T0 - 200 * DAY })
    when.set("ChildOnlyOld", { updated: T0 - 150 * DAY })
    for (let index = 0; index < 55; index += 1) {
      const title = `Extra${String(index).padStart(2, "0")}`
      when.set(title, {
        updated: T0 - (31 + index) * DAY,
        archived: index === 7 ? T0 - 5 * DAY : undefined,
      })
    }

    const updates = []
    for (const [title, timing] of when) {
      updates.push({ id: ids.get(title), updated: timing.updated, created: timing.created, archived: timing.archived })
    }
    await backdate(harness, updates, updates)
    console.log(`[e2e] backdated       ${updates.length} sessions; cutoff boundary ${new Date(BOUNDARY).toISOString()}`)

    // -------------------------------------------------------------- preview
    const expectedOldTitles = [
      "RootOldA",
      "RootOldB",
      "BoundaryBefore",
      "ParentOld",
      ...Array.from({ length: 55 }, (_, index) => `Extra${String(index).padStart(2, "0")}`),
    ]
    const expectedOldIDs = expectedOldTitles.map((title) => ids.get(title))
    const preview = await harness.rpc("preview", { cutoff: BOUNDARY })
    checkEqual(preview.cutoff, BOUNDARY, "preview cutoff")
    checkEqual(preview.scanned, 62, "preview scanned root sessions")
    checkEqual(preview.sessions.length, 59, "preview matched old chats (strict, paginated, children excluded)")
    sameSet(preview.sessions.map((item) => item.id), expectedOldIDs, "preview ids")
    check(!preview.sessions.some((item) => item.id === ids.get("BoundaryEq")), "BoundaryEq at cutoff must not match")
    check(!preview.sessions.some((item) => item.id === ids.get("ChildOnlyOld")), "old child must not be listed")
    for (const item of preview.sessions) {
      check(item.updated < BOUNDARY, `matched session ${item.title} is not older than cutoff`)
      check(typeof item.title === "string" && item.title.length > 0, "summary title missing")
      check(item.directory === harness.workDir || item.directory === harness.otherDir, `unexpected directory ${item.directory}`)
    }
    for (let index = 1; index < preview.sessions.length; index += 1) {
      check(
        preview.sessions[index - 1].updated <= preview.sessions[index].updated,
        "preview sessions are not sorted oldest first",
      )
    }
    const archived = preview.sessions.find((item) => item.id === ids.get("RootOldB"))
    check(archived?.archived === true, "RootOldB should be flagged archived")
    check(archived?.title === "RootOldB", "archived chat title changed")
    check(archived?.updated === T0 - 45 * DAY, "archived chat updated timestamp")
    const rootOldA = preview.sessions.find((item) => item.id === ids.get("RootOldA"))
    check(rootOldA?.archived === false, "RootOldA should not be flagged archived")
    checkEqual(rootOldA?.directory, harness.workDir, "RootOldA directory")
    check(
      preview.sessions.some((item) => item.directory === harness.otherDir),
      "preview did not include chats from another project directory",
    )
    checkEqual(preview.sessions.at(-1)?.id, ids.get("BoundaryBefore"), "newest matching chat")
    console.log(
      `[e2e] preview         scanned=${preview.scanned} matched=${preview.sessions.length}; ` +
        `excluded BoundaryEq, RootMid, RootFresh and all children; archived + cross-project included`,
    )

    // Relative threshold mode computes cutoff on the server.
    const beforeRelative = Date.now()
    const relative = await harness.rpc("preview", { olderThanMs: 30 * DAY })
    const afterRelative = Date.now()
    check(relative.cutoff >= beforeRelative - 30 * DAY && relative.cutoff <= afterRelative - 30 * DAY, "relative cutoff not based on server now")
    checkEqual(relative.sessions.length, 60, "relative preview now includes BoundaryEq")
    check(relative.sessions.some((item) => item.id === ids.get("BoundaryEq")), "BoundaryEq should be older than a fresh 30-day cutoff")
    console.log(`[e2e] relative        olderThanMs=30d -> cutoff ${new Date(relative.cutoff).toISOString()} matched=${relative.sessions.length}`)

    // Invalid RPC input is rejected.
    const invalid = await harness.rpc("preview", {}, { allowError: true })
    check(invalid.status >= 400, `invalid preview input should fail, got HTTP ${invalid.status}`, invalid.body)
    console.log(`[e2e] validation      empty preview input -> HTTP ${invalid.status}`)
    const invalidPrune = await harness.rpc("prune", { cutoff: -5, sessionIDs: [] }, { allowError: true })
    check(invalidPrune.status >= 400, `invalid prune cutoff should fail, got HTTP ${invalidPrune.status}`, invalidPrune.body)

    // -------------------------------------- update one chat, then prune all
    const updatedRootOldB = { id: ids.get("RootOldB"), updated: Date.now() + 60_000, created: T0 - 500 * DAY, archived: undefined }
    await backdate(harness, [updatedRootOldB], [updatedRootOldB])

    const pruneIDs = [...preview.sessions.map((item) => item.id), "ses_does_not_exist_000000000000", ids.get("ChildOnlyOld")]
    const first = await harness.rpc("prune", { cutoff: BOUNDARY, sessionIDs: pruneIDs })
    checkEqual(first.deleted.length, 58, "first prune deleted count")
    sameSet(
      first.deleted.map((item) => item.id),
      expectedOldIDs.filter((id) => id !== ids.get("RootOldB")),
      "first prune deleted ids",
    )
    checkEqual(
      first.failed.length,
      0,
      `first prune failed count (${JSON.stringify(first.failed)}; skipped=${JSON.stringify(first.skipped.map((item) => [item.title, item.reason]))})`,
    )
    checkEqual(first.skipped.length, 3, "first prune skipped count")
    const skippedByID = new Map(first.skipped.map((item) => [item.id, item]))
    checkEqual(skippedByID.get(ids.get("RootOldB"))?.reason, "updated", "updated-after-preview skip reason")
    checkEqual(skippedByID.get("ses_does_not_exist_000000000000")?.reason, "not_found", "missing session skip reason")
    checkEqual(skippedByID.get(ids.get("ChildOnlyOld"))?.reason, "not_root", "child session skip reason")
    check(skippedByID.get(ids.get("RootOldB"))?.title === "RootOldB", "skipped title should come from the live session")
    console.log(
      `[e2e] prune           deleted=${first.deleted.length} skipped=${first.skipped.length} failed=${first.failed.length} ` +
        `(skipped: updated, not_found, not_root)`,
    )

    // Verify via the public API what remains.
    for (const title of ["RootOldA", "BoundaryBefore", "ParentOld", "Extra00", "Extra54"]) {
      const response = await harness.api("GET", `/api/session/${ids.get(title)}`, undefined, { allowError: true })
      checkEqual(response.status, 404, `deleted session ${title} should be gone`)
    }
    for (const title of ["ChildOfParentOld1", "ChildOfParentOld2"]) {
      const response = await harness.api("GET", `/api/session/${ids.get(title)}`, undefined, { allowError: true })
      checkEqual(response.status, 404, `child ${title} should be removed with its parent`)
    }
    const stillThere = ["RootOldB", "BoundaryEq", "RootMid", "RootFresh", "ChildOnlyOld"]
    for (const title of stillThere) {
      const response = await harness.api("GET", `/api/session/${ids.get(title)}`, undefined, { allowError: true })
      checkEqual(response.status, 200, `session ${title} should still exist`)
      if (title === "RootOldB") checkEqual(response.body.data.time.updated, updatedRootOldB.updated, "RootOldB updated timestamp")
    }
    const remainingRoots = (await harness.api("GET", "/api/session?parentID=null&limit=500")).body.data
    sameSet(
      remainingRoots.map((item) => item.title),
      ["RootOldB", "BoundaryEq", "RootMid", "RootFresh"],
      "remaining root sessions",
    )
    const childOnly = (await harness.api("GET", `/api/session/${ids.get("ChildOnlyOld")}`)).body.data
    checkEqual(childOnly.parentID, ids.get("RootFresh"), "ChildOnlyOld keeps its parent")
    console.log("[e2e] cascade         deleted roots gone, children removed, updated/fresh/child-only chats kept")

    // Second prune with the same input is safe and changes nothing.
    const second = await harness.rpc("prune", { cutoff: BOUNDARY, sessionIDs: pruneIDs })
    checkEqual(second.deleted.length, 0, "second prune deleted count")
    checkEqual(second.failed.length, 0, "second prune failed count")
    checkEqual(second.skipped.length, pruneIDs.length, "second prune skipped count")
    const secondSkipped = new Map(second.skipped.map((item) => [item.id, item]))
    checkEqual(secondSkipped.get(ids.get("RootOldB"))?.reason, "updated", "second prune RootOldB reason")
    checkEqual(secondSkipped.get(ids.get("ChildOnlyOld"))?.reason, "not_root", "second prune child reason")
    checkEqual(secondSkipped.get(ids.get("RootOldA"))?.reason, "not_found", "second prune deleted root reason")
    const finalRoots = (await harness.api("GET", "/api/session?parentID=null&limit=500")).body.data
    checkEqual(finalRoots.length, 4, "second prune should not remove anything")
    console.log(`[e2e] idempotent      second prune deleted=0 skipped=${second.skipped.length} failed=0`)

    // Empty prune input is a no-op.
    const empty = await harness.rpc("prune", { cutoff: BOUNDARY, sessionIDs: [] })
    checkEqual(empty.deleted.length + empty.skipped.length + empty.failed.length, 0, "empty prune output")

    console.log(`[e2e] PASS in ${((Date.now() - startedAt) / 1000).toFixed(1)}s (${harness.rpcCalls.length} RPC calls)`)
  } catch (error) {
    console.error(`\n[e2e] FAIL: ${error instanceof Error ? error.message : String(error)}`)
    if (error?.details !== undefined) console.error(JSON.stringify(error.details, null, 2))
    if (harness.rpcCalls.length > 0) {
      console.error("--- last RPC calls ---")
      console.error(JSON.stringify(harness.rpcCalls.slice(-4), null, 2).slice(0, 6000))
    }
    if (harness.serverLog) {
      console.error("--- serve output tail ---")
      console.error(tail(harness.serverLog, 60))
    }
    console.error("--- opencode.log tail ---")
    console.error(await harness.logTail())
    process.exitCode = 1
  } finally {
    if (KEEP_ARTIFACTS) console.error(`[e2e] artifacts kept at ${base}`)
    await harness.cleanup()
    currentHarness = null
  }
}

main().catch((error) => {
  console.error(error)
  if (currentHarness) void currentHarness.cleanup()
  process.exitCode = 1
})
