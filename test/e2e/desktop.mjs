#!/usr/bin/env node
/**
 * Real end-to-end test of the Desktop (GUI) half of opencode-prune-plugin.
 *
 * Starts an isolated OpenCode 2.6+ server with this checkout's plugin, seeds
 * root/child chats and backdates them in the isolated database, then launches
 * the installed OpenCode Desktop app headlessly through its Drive (simulation)
 * endpoint (`OPENCODE_DRIVE`) with `--plugin-dir` pointing at this checkout.
 * The app loads `plugin.toml` + `gui/init.js` (Psychoscript) and the test drives
 * the actual UI:
 *
 *   /prune -> cutoff picker -> review list -> Cancel keeps everything
 *   /prune -> 30 days -> Delete 2 chats -> old chats + child removed, toast shown
 *   /prune -> Custom cutoff 5d -> review + delete the 10-day chat
 *   /prune -> custom invalid input -> alert, cancel leaves everything
 *   /prune -> 30 days -> "No old chats" toast
 *
 * Everything lives in a temp directory. The real OpenCode config, service,
 * sessions and Desktop profile are never touched (RUNE_DIRS_ROOT isolates the
 * app's data).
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
const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const PLUGIN_PATH = path.resolve(process.env.E2E_PLUGIN_PATH ?? REPO_ROOT)
const KEEP_ARTIFACTS = process.env.E2E_KEEP === "1"
const OPENCODE_BIN = process.env.OPENCODE_BIN ?? resolveOpenCode()
const APP_BIN = process.env.OPENCODE_DESKTOP_APP ?? "/Applications/OpenCode.app/Contents/MacOS/OpenCode"
const ACTIVE_CHILDREN = new Set()
let harness = null

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function resolveOpenCode() {
  const bundled = "/Applications/OpenCode.app/Contents/Resources/opencode-cli"
  try {
    execFileSync(bundled, ["--version"], { stdio: "ignore", env: { ...process.env, HOME: os.tmpdir() } })
    return bundled
  } catch {
    // fall through
  }
  return "opencode"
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

function tail(text, lines = 50) {
  return text.split(/\r?\n/).slice(-lines).join("\n")
}

async function exists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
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
    this.driveDir = path.join(base, "drive")
    this.runeRoot = path.join(base, "rune")
    this.server = null
    this.serverLog = ""
    this.serverExit = null
    this.serverUrl = ""
    this.app = null
    this.appLog = ""
    this.appExit = null
    this.wsPort = 0
    this.ids = new Map()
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
      this.driveDir,
      this.runeRoot,
    ]) {
      await fs.mkdir(dir, { recursive: true })
    }
    const config = { $schema: "https://opencode.ai/config.json", plugins: [PLUGIN_PATH] }
    await fs.writeFile(path.join(this.configHome, "opencode", "opencode.json"), JSON.stringify(config, null, 2) + "\n")
  }

  async startServer() {
    this.port = await freePort()
    this.serverUrl = `http://127.0.0.1:${this.port}`
    this.serverLog = ""
    this.serverExit = null
    const child = spawn(OPENCODE_BIN, ["serve", "--hostname", "127.0.0.1", "--port", String(this.port)], {
      cwd: this.workDir,
      env: this.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    })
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
    const deadline = Date.now() + 45_000
    let lastError = null
    while (Date.now() < deadline) {
      if (this.serverExit) {
        throw new Error(`opencode serve exited early (${JSON.stringify(this.serverExit)})\n${tail(this.serverLog, 30)}`)
      }
      try {
        const response = await fetch(`${this.serverUrl}/api/info`, {
          headers: { authorization: AUTH },
          signal: AbortSignal.timeout(2000),
        })
        if (response.ok) break
        lastError = `HTTP ${response.status}`
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      await sleep(100)
    }
    if (Date.now() >= deadline) {
      throw new Error(`opencode serve did not become ready: ${lastError}\n${tail(this.serverLog, 30)}`)
    }
    await this.waitForPlugin()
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

  async api(method, pathname, body) {
    const response = await fetch(`${this.serverUrl}${pathname}`, {
      method,
      headers: {
        authorization: AUTH,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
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
    return { status: response.status, body: parsed }
  }

  async waitForPlugin() {
    const deadline = Date.now() + 30_000
    let last = null
    while (Date.now() < deadline) {
      const response = await this.api("GET", "/api/plugin")
      last = response.body
      const info = response.body?.data?.find((item) => item.id === "prune")
      if (info?.state?.status === "failed") {
        throw new Error(`plugin 'prune' failed to load: ${JSON.stringify(info.state)}`)
      }
      if (info?.state?.status === "active") return info
      await sleep(200)
    }
    throw new Error(`plugin 'prune' did not become active: ${JSON.stringify(last).slice(0, 1500)}`)
  }

  async createSession(title, directory, parentID) {
    const payload = { title, location: { directory } }
    if (parentID) payload.parentID = parentID
    const response = await this.api("POST", "/api/session", payload)
    checkEqual(response.status, 200, `create session ${title}`)
    const id = response.body.data.id
    this.ids.set(title, id)
    return id
  }

  async seed() {
    await this.createSession("Desktop Old 400d", this.otherDir)
    await this.createSession("Desktop Old 40d", this.workDir)
    const parent = this.ids.get("Desktop Old 40d")
    await this.createSession("Desktop Old 40d Child", this.workDir, parent)
    await this.createSession("Desktop Old 10d", this.workDir)
    await this.createSession("Desktop Fresh", this.workDir)
  }

  async backdate() {
    await this.stopServer()
    const now = Date.now()
    const updates = [
      ["Desktop Old 400d", now - 400 * DAY, now],
      ["Desktop Old 40d", now - 40 * DAY, now],
      ["Desktop Old 40d Child", now - 40 * DAY + 1, now],
      ["Desktop Old 10d", now - 10 * DAY, now],
      ["Desktop Fresh", now - 60_000, now],
    ]
    const statements = ["BEGIN;"]
    for (const [title, updated, created] of updates) {
      const id = this.ids.get(title)
      statements.push(
        `UPDATE session_v2 SET time_updated=${updated}, time_created=${created}, time_archived=NULL WHERE id=${sqlString(id)};`,
      )
    }
    statements.push("COMMIT;")
    const output = execFileSync("sqlite3", [this.dbPath, statements.join("\n")], { encoding: "utf8" })
    check(output.trim() === "", `sqlite3 reported: ${output}`)
    const fresh = execFileSync("sqlite3", [this.dbPath, `SELECT COUNT(*) FROM session_v2`], { encoding: "utf8" }).trim()
    checkEqual(Number(fresh), 5, "seeded session rows")
    await this.startServer()
  }

  async roots() {
    const response = await this.api("GET", "/api/session?parentID=null&limit=500")
    checkEqual(response.status, 200, "list root sessions")
    return response.body.data.map((item) => item.title).sort()
  }

  async waitRoots(expected, timeout = 10_000) {
    const sorted = [...expected].sort()
    const deadline = Date.now() + timeout
    let roots = []
    while (Date.now() < deadline) {
      roots = await this.roots()
      if (JSON.stringify(roots) === JSON.stringify(sorted)) return
      await sleep(150)
    }
    throw new Error(`timed out waiting for roots ${JSON.stringify(sorted)}, got ${JSON.stringify(roots)}`)
  }

  async sessionStatus(title) {
    const id = this.ids.get(title)
    const response = await this.api("GET", `/api/session/${id}`)
    return response.status
  }

  async startApp() {
    this.wsPort = await freePort()
    const instance = "e2e"
    await fs.writeFile(
      path.join(this.driveDir, `${instance}.json`),
      JSON.stringify({
        endpoints: { ui: `ws://127.0.0.1:${this.wsPort}` },
        viewport: { cols: 1280, rows: 800 },
        display: { scale: 2, theme: "dark" },
      }) + "\n",
    )
    this.appLog = ""
    this.appExit = null
    const child = spawn(
      APP_BIN,
      ["--server", this.serverUrl, "--directory", this.workDir, "--plugin-dir", PLUGIN_PATH],
      {
        cwd: this.workDir,
        env: {
          ...process.env,
          OPENCODE_DRIVE: instance,
          DRIVE_REGISTRY_DIR: this.driveDir,
          RUNE_DIRS_ROOT: this.runeRoot,
          OPENCODE_SERVER_PASSWORD: PASSWORD,
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      },
    )
    this.app = child
    ACTIVE_CHILDREN.add(child)
    const onData = (chunk) => {
      this.appLog = (this.appLog + chunk.toString()).slice(-200_000)
    }
    child.stdout.on("data", onData)
    child.stderr.on("data", onData)
    child.once("exit", (code, signal) => {
      this.appExit = { code, signal }
      ACTIVE_CHILDREN.delete(child)
    })
    const deadline = Date.now() + 45_000
    let ready = false
    while (Date.now() < deadline) {
      if (this.appExit) {
        throw new Error(`Desktop app exited early (${JSON.stringify(this.appExit)})\n${tail(this.appLog, 40)}`)
      }
      try {
        const socket = net.connect(this.wsPort, "127.0.0.1")
        await new Promise((resolve, reject) => {
          socket.once("connect", resolve)
          socket.once("error", reject)
        })
        socket.destroy()
        ready = true
        break
      } catch {
        await sleep(200)
      }
    }
    if (!ready) throw new Error(`Desktop Drive endpoint did not open on ${this.wsPort}\n${tail(this.appLog, 40)}`)
  }

  async stopApp() {
    const child = this.app
    this.app = null
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    killGroup(child, "SIGTERM")
    await Promise.race([once(child, "exit"), sleep(5000)])
    if (child.exitCode === null && child.signalCode === null) {
      killGroup(child, "SIGKILL")
      await Promise.race([once(child, "exit"), sleep(2000)])
    }
  }

  async logTail() {
    try {
      const text = await fs.readFile(path.join(this.dataHome, "opencode", "log", "opencode.log"), "utf8")
      return tail(text, 80)
    } catch (error) {
      return `<no opencode.log: ${error instanceof Error ? error.message : String(error)}>`
    }
  }

  async cleanup() {
    await this.stopApp()
    await this.stopServer()
    if (!KEEP_ARTIFACTS) await fs.rm(this.base, { recursive: true, force: true }).catch(() => {})
  }
}

/** Minimal client for OpenCode Drive's simulation JSON-RPC endpoint. */
class DriveClient {
  constructor(url) {
    this.url = url
    this.nextId = 1
    this.pending = new Map()
    this.ws = new WebSocket(url)
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true })
      this.ws.addEventListener("error", () => reject(new Error(`could not connect to ${this.url}`)), { once: true })
    })
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data)
      if (message.id == null || !this.pending.has(message.id)) return
      const { resolve, reject, timer } = this.pending.get(message.id)
      clearTimeout(timer)
      this.pending.delete(message.id)
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    })
    const handshake = await this.call("simulation.handshake", {
      client: { name: "opencode-prune-plugin-e2e", version: "1.0.0" },
      expectedRole: "ui",
      offeredVersions: [1],
      requiredCapabilities: [],
      optionalCapabilities: [],
    })
    checkEqual(handshake.role, "ui", "Drive handshake role")
    checkEqual(handshake.protocolVersion, 1, "Drive protocol version")
    return handshake
  }

  call(method, params, timeoutMs = 15_000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Drive call ${method} timed out`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
    })
  }

  close() {
    try {
      this.ws.close()
    } catch {
      // already closed
    }
  }

  async snapshot() {
    return (await this.call("ui.snapshot", {})).nodes
  }

  async labels() {
    return (await this.snapshot()).filter((node) => typeof node.label === "string" && node.label).map((node) => node.label)
  }

  async type(text) {
    await this.call("ui.type", { text })
  }

  async enter() {
    await this.call("ui.enter", {})
  }

  async press(key, modifiers) {
    await this.call("ui.press", modifiers ? { key, modifiers } : { key })
  }

  async waitFor(predicate, description, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs
    let last
    while (Date.now() < deadline) {
      last = await this.snapshot()
      if (predicate(last)) return last
      await sleep(120)
    }
    const seen = last
      ?.filter((node) => node.label)
      .map((node) => `${node.role}: ${node.label}`)
      .join("\n")
    throw new Error(`timed out waiting for ${description}\n--- visible labels ---\n${seen}`)
  }

  async waitLabel(text, { exact = true, timeout = 15_000 } = {}) {
    return this.waitFor(
      (nodes) => nodes.some((node) => node.label && (exact ? node.label === text : node.label.includes(text))),
      `label ${JSON.stringify(text)}`,
      timeout,
    )
  }

  async waitNoLabel(text, { exact = true, timeout = 10_000 } = {}) {
    return this.waitFor(
      (nodes) => !nodes.some((node) => node.label && (exact ? node.label === text : node.label.includes(text))),
      `label ${JSON.stringify(text)} to disappear`,
      timeout,
    )
  }

  async waitGone(predicate, description, timeout = 10_000) {
    return this.waitFor((nodes) => !predicate(nodes), description, timeout)
  }

  async clickWhere(predicate, description, { timeout = 15_000 } = {}) {
    const nodes = await this.waitFor((all) => all.some(predicate), description, timeout)
    const node = nodes.find(predicate)
    await this.call("ui.click", {
      target: node.element,
      x: 0,
      y: 0,
      semantic: { id: node.id, element: node.element },
    })
    await sleep(250)
    return node
  }

  async clickLabel(text, { exact = true, timeout = 15_000 } = {}) {
    return this.clickWhere(
      (node) => typeof node.label === "string" && (exact ? node.label === text : node.label.includes(text)),
      `clickable label ${JSON.stringify(text)}`,
      { timeout },
    )
  }
}

function hasLabel(nodes, text, { exact = true } = {}) {
  return nodes.some((node) => node.label && (exact ? node.label === text : node.label.includes(text)))
}

async function runFlow(harness, drive) {
  const composerReady = async (nodes) =>
    nodes.some((node) => node.role === "textbox" && node.id === "prompt")
  await drive.waitFor(composerReady, "the Home composer", 45_000)
  await sleep(300)

  // ------------------------------------------------------- cancel flow
  await drive.type("/prune")
  await drive.waitLabel("Review and delete chats whose latest update is older than a chosen time.", {
    exact: false,
  })
  const slashNodes = await drive.snapshot()
  check(
    slashNodes.some((node) => node.role === "option" && node.label === "/prune"),
    "the /prune slash option should be listed",
  )
  await drive.enter()
  await drive.waitLabel("Prune old sessions")
  await drive.waitLabel("Choose how old a chat must be.")
  await drive.waitLabel("Older than 30 days")
  await drive.clickLabel("Older than 30 days")
  await drive.waitLabel("Delete 2 chats?")
  await drive.waitLabel("This also deletes their", { exact: false })
  await drive.waitLabel("Desktop Old 400d")
  await drive.waitLabel("Desktop Old 40d")
  const reviewLabels = await drive.labels()
  check(!reviewLabels.includes("Desktop Old 10d"), "10-day chat must not be listed for a 30-day cutoff")
  check(!reviewLabels.includes("Desktop Fresh"), "fresh chat must not be listed")
  check(!reviewLabels.includes("Desktop Old 40d Child"), "child chat must not be listed")
  await drive.clickLabel("Cancel")
  await drive.waitNoLabel("Delete 2 chats?")
  checkEqual(JSON.stringify(await harness.roots()), JSON.stringify([
    "Desktop Fresh",
    "Desktop Old 10d",
    "Desktop Old 400d",
    "Desktop Old 40d",
  ]), "roots after Cancel")
  console.log("[desktop-e2e] picker + review        shows 2 matching chats, excludes child/fresh/10d; Cancel keeps all")

  // ------------------------------------------------------- delete flow
  await drive.type("/prune")
  await drive.waitLabel("Review and delete chats whose latest update is older than a chosen time.", {
    exact: false,
  })
  await drive.enter()
  await drive.waitLabel("Older than 30 days")
  await drive.clickLabel("Older than 30 days")
  await drive.waitLabel("Delete 2 chats?")
  await drive.waitLabel("Desktop Old 400d")
  await drive.waitLabel("Desktop Old 40d")
  await drive.clickLabel("Delete 2 chats")
  await harness.waitRoots(["Desktop Fresh", "Desktop Old 10d"])
  await drive.waitLabel("Old chats pruned")
  await drive.waitLabel("Deleted 2 chats")
  await drive.waitNoLabel("Delete 2 chats?")
  checkEqual(await harness.sessionStatus("Desktop Old 40d"), 404, "deleted 40-day chat status")
  checkEqual(await harness.sessionStatus("Desktop Old 40d Child"), 404, "deleted child status")
  checkEqual(await harness.sessionStatus("Desktop Old 400d"), 404, "deleted 400-day chat status")
  console.log("[desktop-e2e] confirm + delete       deleted 2 old chats, cascaded the child, kept 10-day and fresh chats")

  // ------------------------------------------------------- custom flow
  await drive.type("/prune")
  await drive.waitLabel("Review and delete chats whose latest update is older than a chosen time.", {
    exact: false,
  })
  await drive.enter()
  await drive.waitLabel("Older than 30 days")
  await drive.type("custom")
  await drive.waitLabel("Custom cutoff…")
  await drive.clickLabel("Custom cutoff…")
  await drive.waitLabel("Custom cutoff")
  await drive.waitLabel("Duration like 12h", { exact: false })
  await drive.type("5d")
  await drive.clickLabel("Continue")
  await drive.waitLabel("Delete 1 chat?")
  await drive.waitLabel("Desktop Old 10d")
  await drive.clickLabel("Delete 1 chat")
  await harness.waitRoots(["Desktop Fresh"])
  await drive.waitLabel("Deleted 1 chat")
  await drive.waitNoLabel("Delete 1 chat?")
  checkEqual(await harness.sessionStatus("Desktop Old 10d"), 404, "deleted 10-day chat status")
  console.log("[desktop-e2e] custom cutoff         5d matched and deleted the 10-day chat")

  // ------------------------------------------------------- invalid custom cutoff
  await drive.type("/prune")
  await drive.waitLabel("Review and delete chats whose latest update is older than a chosen time.", {
    exact: false,
  })
  await drive.enter()
  await drive.waitLabel("Older than 30 days")
  await drive.type("custom")
  await drive.waitLabel("Custom cutoff…")
  await drive.clickLabel("Custom cutoff…")
  await drive.waitLabel("Custom cutoff")
  await drive.type("someday")
  await drive.clickLabel("Continue")
  await drive.waitLabel("Invalid cutoff")
  await drive.waitLabel("Duration like 12h", { exact: false })
  const alertLabels = await drive.labels()
  const ok = alertLabels.includes("OK") ? "OK" : alertLabels.includes("Continue") ? "Continue" : null
  check(ok !== null, `alert dialog should have a confirm button, saw: ${JSON.stringify(alertLabels)}`)
  await drive.clickLabel(ok)
  await drive.waitLabel("Custom cutoff")
  await drive.clickLabel("Cancel")
  await drive.waitNoLabel("Custom cutoff")
  checkEqual(JSON.stringify(await harness.roots()), JSON.stringify(["Desktop Fresh"]), "roots after invalid custom cutoff")
  console.log("[desktop-e2e] invalid cutoff        rejected 'someday' with an alert; cancel kept chats")

  // ------------------------------------------------------- no matches
  await drive.type("/prune")
  await drive.waitLabel("Review and delete chats whose latest update is older than a chosen time.", {
    exact: false,
  })
  await drive.enter()
  await drive.waitLabel("Older than 30 days")
  await drive.clickLabel("Older than 30 days")
  await drive.waitLabel("No old chats")
  await drive.waitLabel("No chats last updated before", { exact: false })
  const finalLabels = await drive.labels()
  check(!finalLabels.some((label) => label.startsWith("Delete ")), "no review dialog should open when nothing matches")
  checkEqual(JSON.stringify(await harness.roots()), JSON.stringify(["Desktop Fresh"]), "roots after no-match run")
  console.log("[desktop-e2e] no matches            showed 'No old chats' and kept the fresh chat")

  // ------------------------------------------------------- settings page
  await drive.clickLabel("Home")
  await drive.clickWhere((node) => node.id === "home-settings", "Home settings button")
  await drive.clickWhere(
    (node) => node.role === "tab" && node.label === "Session pruner",
    "Session pruner settings tab",
  )
  await drive.waitLabel("Prune old sessions…")
  await drive.waitLabel("How old is old?")
  console.log("[desktop-e2e] settings page         rendered Session pruner with the prune action")
}

async function main() {
  if (process.platform !== "darwin") {
    console.log("[desktop-e2e] SKIP: the Desktop app automation driver is macOS-only")
    return
  }
  if (!(await exists(APP_BIN))) {
    console.log(`[desktop-e2e] SKIP: OpenCode Desktop app not found at ${APP_BIN} (set OPENCODE_DESKTOP_APP)`)
    return
  }
  if (typeof WebSocket !== "function") {
    throw new Error("Node 22+ is required for the Desktop e2e (global WebSocket)")
  }
  const startedAt = Date.now()
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-prune-desktop-e2e-"))
  harness = new Harness(base)
  let drive = null
  try {
    await harness.setup()
    console.log(`[desktop-e2e] plugin         ${PLUGIN_PATH}`)
    console.log(`[desktop-e2e] app            ${APP_BIN}`)
    console.log(`[desktop-e2e] server         ${OPENCODE_BIN}`)
    console.log(`[desktop-e2e] isolated dir   ${base}`)
    await harness.startServer()
    console.log(`[desktop-e2e] serve          ${harness.serverUrl} (pid ${harness.server.pid})`)

    const info = await harness.waitForPlugin()
    checkEqual(info.features.server, true, "server feature")
    checkEqual(info.features.tui, true, "tui feature")
    checkEqual(info.features.rpc, true, "rpc feature")
    checkEqual(info.features.gui, true, "gui feature (requires OpenCode 2.6+)")
    const gui = await harness.api("GET", "/api/plugin/gui?id=prune")
    checkEqual(gui.status, 200, "GUI manifest endpoint status")
    checkEqual(gui.body?.data?.directory, PLUGIN_PATH, "GUI plugin directory")
    checkEqual(gui.body?.data?.manifest, path.join(PLUGIN_PATH, "plugin.toml"), "GUI manifest path")
    await fs.access(path.join(PLUGIN_PATH, "gui/init.js"))

    await harness.seed()
    await harness.backdate()
    console.log("[desktop-e2e] seeded+backdated 5 sessions (400d, 40d + child, 10d, fresh)")

    await harness.startApp()
    drive = new DriveClient(`ws://127.0.0.1:${harness.wsPort}`)
    const handshake = await drive.open()
    console.log(`[desktop-e2e] desktop        ${handshake.server.name} ${handshake.server.version} (Drive headless, surface ${handshake.surface})`)

    await runFlow(harness, drive)
    console.log(`[desktop-e2e] PASS in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
  } catch (error) {
    console.error(`\n[desktop-e2e] FAIL: ${error instanceof Error ? error.message : String(error)}`)
    if (error?.details !== undefined) console.error(JSON.stringify(error.details, null, 2))
    if (harness?.appLog) {
      console.error("--- Desktop app log tail ---")
      console.error(tail(harness.appLog, 60))
    }
    if (harness?.serverLog) {
      console.error("--- serve output tail ---")
      console.error(tail(harness.serverLog, 30))
    }
    if (harness) {
      console.error("--- opencode.log tail ---")
      console.error(await harness.logTail())
    }
    process.exitCode = 1
  } finally {
    drive?.close()
    if (KEEP_ARTIFACTS) console.error(`[desktop-e2e] artifacts kept at ${base}`)
    await harness.cleanup()
    harness = null
  }
}

main().catch((error) => {
  console.error(error)
  if (harness) void harness.cleanup()
  process.exitCode = 1
})
