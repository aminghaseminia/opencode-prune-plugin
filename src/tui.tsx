/** @jsxImportSource @opentui/solid */
import type { ScrollBoxRenderable } from "@opentui/core"
import { TextAttributes } from "@opentui/core"
import type { Context, DialogSelectOption } from "@opencode/plugin/tui/context"
import { For, createSignal } from "solid-js"
import { PruneRpc } from "./rpc.js"
import type { Preset } from "./shared.js"
import {
  CUSTOM_THRESHOLD_HINT,
  PRESETS,
  describeCutoff,
  errorMessage,
  formatChatCount,
  formatDateTime,
  parseCustomThreshold,
  pruneResultDetails,
  pruneResultLine,
  pruneResultTitle,
  sessionRow,
  toPreviewInput,
} from "./shared.js"
import type { Threshold } from "./shared.js"
import type { PreviewInput, PreviewResult, PruneInput, PruneResult } from "./types.js"

interface PruneActions {
  readonly preview: (input: PreviewInput) => Promise<PreviewResult | undefined>
  readonly prune: (input: PruneInput) => Promise<PruneResult | undefined>
}

/**
 * RPC wrappers. Protocol and transport failures become an error toast and
 * resolve `undefined`, so callers can simply stop.
 */
export function createPruneActions(context: Context): PruneActions {
  const rpc = context.client.rpc(PruneRpc)

  async function guard<Value>(call: () => Promise<unknown>): Promise<Value | undefined> {
    try {
      return (await call()) as Value
    } catch (error) {
      context.ui.toast.show({
        title: "Prune old sessions",
        message: errorMessage(error),
        variant: "error",
      })
      return undefined
    }
  }

  return {
    preview: (input) => guard<PreviewResult>(() => rpc.preview(input)),
    prune: (input) => guard<PruneResult>(() => rpc.prune(input)),
  }
}

type ThresholdChoice =
  | { readonly type: "preset"; readonly preset: Preset }
  | { readonly type: "custom" }

export function thresholdOptions(now: number = Date.now()): DialogSelectOption<ThresholdChoice>[] {
  return [
    ...PRESETS.map((preset) => ({
      title: `Older than ${preset.label}`,
      description: `Last updated before ${formatDateTime(now - preset.olderThanMs)}`,
      value: { type: "preset" as const, preset },
    })),
    {
      title: "Custom cutoff…",
      description: CUSTOM_THRESHOLD_HINT,
      value: { type: "custom" as const },
    },
  ]
}

/** Asks for an age threshold, including a validated custom cutoff. */
export async function chooseThreshold(context: Context): Promise<Threshold | undefined> {
  const choice = await context.ui.dialog.select<ThresholdChoice>({
    title: "Prune old sessions",
    placeholder: "Choose how old a chat must be",
    options: thresholdOptions(),
  })
  if (!choice) return undefined
  if (choice.type === "preset") {
    return { olderThanMs: choice.preset.olderThanMs, label: choice.preset.label }
  }

  let value: string | undefined
  while (true) {
    const input = await context.ui.dialog.prompt({
      title: "Custom cutoff",
      description: CUSTOM_THRESHOLD_HINT,
      placeholder: "30d",
      value,
    })
    if (input === undefined) return undefined
    const parsed = parseCustomThreshold(input)
    if (parsed.ok) return parsed.threshold
    await context.ui.dialog.alert({ title: "Invalid cutoff", message: parsed.error })
    value = input
  }
}

type ReviewDialogProps = {
  readonly context: Context
  readonly preview: PreviewResult
  readonly onCancel: () => void
  readonly onConfirm: () => void
}

function ReviewDialog(props: ReviewDialogProps) {
  const theme = props.context.theme.surface("dialog")
  const [active, setActive] = createSignal<"cancel" | "delete">("cancel")
  let scroll: ScrollBoxRenderable | undefined
  const now = Date.now()
  const visibleRows = Math.min(props.preview.sessions.length * 2, 10)

  const toggle = () => setActive((current) => (current === "cancel" ? "delete" : "cancel"))
  const activate = () => {
    if (active() === "delete") props.onConfirm()
    else props.onCancel()
  }
  const scrollBy = (lines: number) => {
    scroll?.scrollBy(lines)
  }
  const scrollTo = (position: number) => {
    if (scroll) scroll.scrollTop = position
  }

  props.context.keymap.layer(() => ({
    mode: "modal",
    priority: 100,
    commands: [
      { id: "prune.review.confirm", title: "Confirm", bind: "return", run: activate },
      { id: "prune.review.left", title: "Previous option", bind: "left", run: toggle },
      { id: "prune.review.right", title: "Next option", bind: "right", run: toggle },
      { id: "prune.review.toggle", title: "Toggle option", bind: "tab", run: toggle },
      { id: "prune.review.cancel", title: "Cancel", bind: "escape", run: () => props.onCancel() },
      { id: "prune.review.up", title: "Scroll up", bind: "up", run: () => scrollBy(-1) },
      { id: "prune.review.down", title: "Scroll down", bind: "down", run: () => scrollBy(1) },
      { id: "prune.review.pageup", title: "Page up", bind: "pageup", run: () => scrollBy(-5) },
      { id: "prune.review.pagedown", title: "Page down", bind: "pagedown", run: () => scrollBy(5) },
      { id: "prune.review.home", title: "First", bind: "home", run: () => scrollTo(0) },
      { id: "prune.review.end", title: "Last", bind: "end", run: () => scrollTo(Number.MAX_SAFE_INTEGER) },
    ],
  }))

  return (
    <box paddingLeft={3} paddingRight={3} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text attributes={TextAttributes.BOLD} fg={theme.text.base}>
          Delete {formatChatCount(props.preview.sessions.length)}?
        </text>
        <text fg={theme.text.muted}>esc</text>
      </box>

      <text fg={theme.text.muted} wrapMode="word">
        Last updated {describeCutoff(props.preview)}. This also deletes their subagent sessions and cannot be undone.
      </text>

      <scrollbox
        ref={(element: ScrollBoxRenderable) => (scroll = element)}
        height={visibleRows}
        scrollY
        scrollbarOptions={{ visible: props.preview.sessions.length > 5 }}
      >
        <For each={props.preview.sessions}>
          {(session) => {
            const row = sessionRow(session, now)
            return (
              <box flexDirection="column">
                <text fg={theme.text.base}>{row.title}</text>
                <text fg={theme.text.muted}>{row.meta}</text>
              </box>
            )
          }}
        </For>
      </scrollbox>

      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text fg={theme.text.faint}>←/→ select · ↑/↓ scroll</text>
        <box flexDirection="row" gap={2}>
          <box
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={active() === "cancel" ? theme.background.action.secondary.focused : undefined}
            onMouseUp={props.onCancel}
          >
            <text fg={active() === "cancel" ? theme.text.action.secondary.focused : theme.text.muted}>Cancel</text>
          </box>
          <box
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={active() === "delete" ? theme.background.action.destructive.focused : undefined}
            onMouseUp={() => {
              setActive("delete")
              props.onConfirm()
            }}
          >
            <text fg={active() === "delete" ? theme.text.action.destructive.focused : theme.text.muted}>
              Delete {formatChatCount(props.preview.sessions.length)}
            </text>
          </box>
        </box>
      </box>
    </box>
  )
}

/** Shows the matched chats and resolves true only when the user confirms. */
export function reviewSessions(context: Context, preview: PreviewResult): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (value: boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    context.ui.dialog.show(
      () => (
        <ReviewDialog
          context={context}
          preview={preview}
          onCancel={() => {
            settle(false)
            context.ui.dialog.clear()
          }}
          onConfirm={() => {
            settle(true)
            context.ui.dialog.clear()
          }}
        />
      ),
      () => settle(false),
    )
    context.ui.dialog.set({ size: "large", centered: true })
  })
}

export async function showPruneResult(context: Context, result: PruneResult): Promise<void> {
  if (result.skipped.length === 0 && result.failed.length === 0) {
    context.ui.toast.show({
      title: "Old chats pruned",
      message: pruneResultLine(result),
      variant: "success",
    })
    return
  }
  await context.ui.dialog.alert({
    title: pruneResultTitle(result),
    message: pruneResultDetails(result),
  })
}

export interface PruneFlowDeps {
  readonly actions?: PruneActions
  readonly chooseThreshold?: (context: Context) => Promise<Threshold | undefined>
  readonly review?: (context: Context, preview: PreviewResult) => Promise<boolean>
}

/** Full interactive flow: threshold → preview → review & confirm → prune. */
export async function openPruneFlow(context: Context, deps: PruneFlowDeps = {}): Promise<void> {
  const actions = deps.actions ?? createPruneActions(context)
  const threshold = await (deps.chooseThreshold ?? chooseThreshold)(context)
  if (!threshold) return

  const preview = await actions.preview(toPreviewInput(threshold))
  if (!preview) return

  if (preview.sessions.length === 0) {
    context.ui.toast.show({
      title: "No old chats",
      message: `No chats last updated ${describeCutoff(preview)}.`,
      variant: "info",
    })
    return
  }

  const confirmed = await (deps.review ?? reviewSessions)(context, preview)
  if (!confirmed) return

  const result = await actions.prune({
    cutoff: preview.cutoff,
    sessionIDs: preview.sessions.map((session) => session.id),
  })
  if (!result) return
  await showPruneResult(context, result)
}

const plugin = {
  id: "prune.tui",
  setup(context: Context): void {
    // The factory is pure and contains no awaits; async work starts in `run`.
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "prune.sessions",
          title: "Prune old sessions",
          description: "Review and delete chats whose latest update is older than a chosen time.",
          group: "Sessions",
          palette: true,
          slash: { name: "prune", aliases: ["prune-sessions", "old-sessions"] },
          run: async () => {
            await openPruneFlow(context)
          },
        },
      ],
    }))
  },
}

export default plugin
