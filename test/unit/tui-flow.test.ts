import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import tuiPlugin, {
  chooseThreshold,
  createPruneActions,
  openPruneFlow,
  showPruneResult,
  thresholdOptions,
} from "../../src/tui.js"
import type { Threshold } from "../../src/shared.js"
import type { PreviewInput, PreviewResult, PruneInput, PruneResult } from "../../src/types.js"

interface Recorded {
  readonly toasts: Array<Record<string, unknown>>
  readonly alerts: Array<Record<string, unknown>>
  readonly selects: Array<Record<string, unknown>>
  readonly prompts: Array<Record<string, unknown>>
  readonly confirms: Array<Record<string, unknown>>
  readonly layers: Array<{
    readonly mode?: string
    readonly commands?: ReadonlyArray<Record<string, unknown>>
  }>
}

interface Selection {
  readonly select?: (options: Record<string, unknown>) => unknown
  readonly prompt?: (options: Record<string, unknown>) => unknown
  readonly confirm?: (options: Record<string, unknown>) => unknown
  readonly rpc?: Record<string, (input: unknown) => Promise<unknown>>
}

function makeContext(selection: Selection = {}) {
  const recorded: Recorded = { toasts: [], alerts: [], selects: [], prompts: [], confirms: [], layers: [] }
  const rpc = selection.rpc ?? {}
  const context = {
    client: { rpc: () => rpc },
    ui: {
      toast: { show: (options: Record<string, unknown>) => recorded.toasts.push(options) },
      dialog: {
        select: async (options: Record<string, unknown>) => {
          recorded.selects.push(options)
          return selection.select ? await selection.select(options) : undefined
        },
        prompt: async (options: Record<string, unknown>) => {
          recorded.prompts.push(options)
          return selection.prompt ? await selection.prompt(options) : undefined
        },
        alert: async (options: Record<string, unknown>) => {
          recorded.alerts.push(options)
        },
        confirm: async (options: Record<string, unknown>) => {
          recorded.confirms.push(options)
          return selection.confirm ? await selection.confirm(options) : undefined
        },
        show: () => {},
        set: () => {},
        clear: () => {},
      },
    },
    keymap: {
      layer: (factory: () => Recorded["layers"][number]) => {
        recorded.layers.push(factory())
      },
    },
  } as unknown as Context
  return { context, recorded }
}

const cutoff = 1_750_000_000_000
const preview: PreviewResult = {
  cutoff,
  generatedAt: cutoff + 30 * 86_400_000,
  scanned: 12,
  sessions: [
    {
      id: "ses_a",
      title: "Old A",
      directory: "/projects/a",
      updated: cutoff - 1_000,
      created: cutoff - 2_000,
      archived: false,
    },
    {
      id: "ses_b",
      title: "Old B",
      directory: "/projects/b",
      updated: cutoff - 500,
      created: cutoff - 1_000,
      archived: true,
    },
  ],
}

function makeActions(input: {
  readonly previewResult?: PreviewResult
  readonly previewThrows?: boolean
  readonly pruneResult?: PruneResult
}) {
  const previewInputs: PreviewInput[] = []
  const pruneInputs: PruneInput[] = []
  return {
    previewInputs,
    pruneInputs,
    actions: {
      preview: async (value: PreviewInput) => {
        previewInputs.push(value)
        return input.previewResult
      },
      prune: async (value: PruneInput) => {
        pruneInputs.push(value)
        return input.pruneResult
      },
    },
  }
}

const threshold: Threshold = { olderThanMs: 30 * 86_400_000, label: "30 days" }

describe("thresholdOptions", () => {
  test("lists the presets and a custom entry with matching values", () => {
    const now = Date.UTC(2026, 11, 17, 12, 0)
    const options = thresholdOptions(now)
    expect(options.map((option) => option.title)).toEqual([
      "Older than 1 hour",
      "Older than 1 day",
      "Older than 7 days",
      "Older than 30 days",
      "Older than 90 days",
      "Older than 1 year",
      "Custom cutoff…",
    ])
    expect(options[0]?.description).toStartWith("Last updated before ")
    expect(options[6]?.value).toEqual({ type: "custom" })
  })
})

describe("chooseThreshold", () => {
  test("returns the chosen preset", async () => {
    const { context, recorded } = makeContext({ select: (options) => (options.options as Array<{ value: unknown }>)[3]?.value })
    expect(await chooseThreshold(context)).toEqual({ olderThanMs: 30 * 86_400_000, label: "30 days" })
    expect(recorded.selects[0]?.title).toBe("Prune old sessions")
    expect(recorded.prompts).toHaveLength(0)
  })

  test("returns undefined when the picker is dismissed", async () => {
    const { context } = makeContext()
    expect(await chooseThreshold(context)).toBeUndefined()
  })

  test("re-prompts after an invalid custom cutoff", async () => {
    const answers = ["someday", "2026-02-30", "2w"]
    const { context, recorded } = makeContext({
      select: () => ({ type: "custom" }),
      prompt: () => answers.shift(),
    })
    const result = await chooseThreshold(context)
    expect(result).toEqual({ olderThanMs: 2 * 7 * 86_400_000, label: "2 weeks" })
    expect(recorded.prompts).toHaveLength(3)
    expect(recorded.alerts.map((alert) => alert.title)).toEqual(["Invalid cutoff", "Invalid cutoff"])
    expect(recorded.prompts[2]?.value).toBe("2026-02-30")
  })

  test("returns undefined when the custom prompt is cancelled", async () => {
    const { context, recorded } = makeContext({ select: () => ({ type: "custom" }) })
    expect(await chooseThreshold(context)).toBeUndefined()
    expect(recorded.prompts).toHaveLength(1)
  })
})

describe("createPruneActions", () => {
  test("calls the RPC methods and unwraps results", async () => {
    const result: PruneResult = { deleted: [], skipped: [], failed: [] }
    const { context, recorded } = makeContext({
      rpc: {
        preview: async (input) => ({ input }),
        prune: async (input) => ({ input }),
      },
    })
    const actions = createPruneActions(context)
    expect(await actions.preview({ cutoff: 123 })).toEqual({ input: { cutoff: 123 } })
    expect(await actions.prune({ cutoff: 123, sessionIDs: ["a"] })).toEqual({ input: { cutoff: 123, sessionIDs: ["a"] } })
    expect(result.deleted).toEqual([])
    expect(recorded.toasts).toHaveLength(0)
  })

  test("shows an error toast and resolves undefined when the RPC rejects", async () => {
    const { context, recorded } = makeContext({
      rpc: {
        preview: async () => {
          throw new Error("RPC unavailable")
        },
        prune: async () => {
          throw { type: "rpc.invalid_output" }
        },
      },
    })
    const actions = createPruneActions(context)
    expect(await actions.preview({ cutoff: 123 })).toBeUndefined()
    expect(await actions.prune({ cutoff: 123, sessionIDs: ["a"] })).toBeUndefined()
    expect(recorded.toasts).toEqual([
      { title: "Prune old sessions", message: "RPC unavailable", variant: "error" },
      { title: "Prune old sessions", message: "rpc.invalid_output", variant: "error" },
    ])
  })
})

describe("openPruneFlow", () => {
  test("previews, reviews, prunes the confirmed ids and reports success", async () => {
    const fake = makeActions({
      previewResult: preview,
      pruneResult: {
        deleted: preview.sessions.map((session) => ({ id: session.id, title: session.title, updated: session.updated })),
        skipped: [],
        failed: [],
      },
    })
    const { context, recorded } = makeContext()
    let reviewed: PreviewResult | undefined
    await openPruneFlow(context, {
      actions: fake.actions,
      chooseThreshold: async () => threshold,
      review: async (_ctx, value) => {
        reviewed = value
        return true
      },
    })

    expect(fake.previewInputs).toEqual([{ olderThanMs: 30 * 86_400_000 }])
    expect(reviewed).toBe(preview)
    expect(fake.pruneInputs).toEqual([{ cutoff, sessionIDs: ["ses_a", "ses_b"] }])
    expect(recorded.toasts).toEqual([
      { title: "Old chats pruned", message: "Deleted 2 chats", variant: "success" },
    ])
    expect(recorded.alerts).toHaveLength(0)
  })

  test("does not prune when the review is cancelled", async () => {
    const fake = makeActions({ previewResult: preview })
    const { context, recorded } = makeContext()
    await openPruneFlow(context, {
      actions: fake.actions,
      chooseThreshold: async () => threshold,
      review: async () => false,
    })
    expect(fake.pruneInputs).toEqual([])
    expect(recorded.toasts).toHaveLength(0)
    expect(recorded.alerts).toHaveLength(0)
  })

  test("stops without a toast when threshold selection or preview fails", async () => {
    const cancelled = makeContext()
    await openPruneFlow(cancelled.context, {
      actions: makeActions({ previewResult: preview }).actions,
      chooseThreshold: async () => undefined,
      review: async () => true,
    })
    expect(cancelled.recorded.toasts).toHaveLength(0)

    const fake = makeActions({ previewResult: undefined })
    const { context } = makeContext()
    await openPruneFlow(context, {
      actions: fake.actions,
      chooseThreshold: async () => threshold,
      review: async () => true,
    })
    expect(fake.pruneInputs).toEqual([])
  })

  test("shows an info toast and does not review when no chats match", async () => {
    const fake = makeActions({ previewResult: { ...preview, sessions: [] } })
    const { context, recorded } = makeContext()
    let reviewed = false
    await openPruneFlow(context, {
      actions: fake.actions,
      chooseThreshold: async () => threshold,
      review: async () => {
        reviewed = true
        return true
      },
    })
    expect(reviewed).toBe(false)
    expect(fake.pruneInputs).toEqual([])
    expect(recorded.toasts).toHaveLength(1)
    expect(recorded.toasts[0]?.title).toBe("No old chats")
    expect(String(recorded.toasts[0]?.message)).toStartWith("No chats last updated before ")
    expect(recorded.toasts[0]?.variant).toBe("info")
  })

  test("reports skipped and failed chats in an alert instead of a success toast", async () => {
    const result: PruneResult = {
      deleted: [{ id: "ses_a", title: "Old A", updated: 1 }],
      skipped: [{ id: "ses_b", title: "Old B", reason: "updated" }],
      failed: [{ id: "ses_c", title: "Old C", error: "permission denied" }],
    }
    const fake = makeActions({ previewResult: preview, pruneResult: result })
    const { context, recorded } = makeContext()
    await openPruneFlow(context, {
      actions: fake.actions,
      chooseThreshold: async () => threshold,
      review: async () => true,
    })
    expect(recorded.toasts).toHaveLength(0)
    expect(recorded.alerts).toHaveLength(1)
    expect(recorded.alerts[0]?.title).toBe("Deleted 1 of 3 chats")
    const message = String(recorded.alerts[0]?.message)
    expect(message).toContain("Old B — updated since preview")
    expect(message).toContain("Old C — permission denied")
  })
})

describe("showPruneResult", () => {
  test("uses a success toast when everything was deleted", async () => {
    const { context, recorded } = makeContext()
    await showPruneResult(context, {
      deleted: [{ id: "a", title: "A", updated: 1 }],
      skipped: [],
      failed: [],
    })
    expect(recorded.toasts).toEqual([{ title: "Old chats pruned", message: "Deleted 1 chat", variant: "success" }])
    expect(recorded.alerts).toHaveLength(0)
  })

  test("alerts with details when any chat was skipped", async () => {
    const { context, recorded } = makeContext()
    await showPruneResult(context, {
      deleted: [],
      skipped: [{ id: "a", title: "A", reason: "not_found" }],
      failed: [],
    })
    expect(recorded.toasts).toHaveLength(0)
    expect(recorded.alerts[0]?.title).toBe("Deleted 0 of 1 chats")
    expect(String(recorded.alerts[0]?.message)).toContain("A — already deleted")
  })
})

describe("TUI plugin registration", () => {
  test("registers the /prune slash command and palette command", () => {
    const { context, recorded } = makeContext()
    tuiPlugin.setup(context)
    expect(tuiPlugin.id).toBe("prune.tui")
    expect(recorded.layers).toHaveLength(1)
    const layer = recorded.layers[0]
    expect(layer?.mode).toBe("global")
    const command = layer?.commands?.[0]
    expect(command?.id).toBe("prune.sessions")
    expect(command?.title).toBe("Prune old sessions")
    expect(command?.group).toBe("Sessions")
    expect(command?.palette).toBe(true)
    expect(command?.slash).toEqual({ name: "prune", aliases: ["prune-sessions", "old-sessions"] })
    expect(typeof command?.run).toBe("function")
  })
})
