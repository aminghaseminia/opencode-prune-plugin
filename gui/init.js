"use strict"

// Desktop GUI half (Psychoscript, contract 1.15+, OpenCode Desktop 2.6+).
// The terminal half registers /prune; this half registers the palette/slash
// command and a Settings page, then drives preview → review → confirm → prune
// through the server plugin's `prune` RPC.

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const format = require("./format")

const TEXT = {
  commandGroup: "Sessions",
  commandTitle: "Prune old sessions",
  commandDescription: "Review and delete chats whose latest update is older than a chosen time.",
  commandKeywords: "prune delete remove old sessions chats cleanup history storage",
  settingsTitle: "Session pruner",
  settingsDescription: "Delete old chats once their latest update is older than a cutoff you choose.",
  settingsSection: "Cleanup",
  settingsRunTitle: "Prune old sessions",
  settingsRunDescription: "Pick a cutoff, review the matching chats, then confirm before anything is deleted.",
  settingsRunButton: "Prune old sessions…",
  settingsRuleTitle: "How old is old?",
  settingsRuleDescription:
    "A chat matches when its last update is before the cutoff. Only root chats are listed; deleting one also removes its subagent sessions.",
  pickTitle: "Prune old sessions",
  pickBody: "Choose how old a chat must be.",
  pickPlaceholder: "Filter cutoffs",
  pickCustomTitle: "Custom cutoff…",
  promptCustomTitle: "Custom cutoff",
  promptCustomPlaceholder: "30d",
  invalidTitle: "Invalid cutoff",
  noOldTitle: "No old chats",
  errorTitle: "Prune old sessions",
  successTitle: "Old chats pruned",
}

const LABEL = Object.freeze({ size: 13, weight: "medium", color: "text-strong", wrap: true })
const MUTED = Object.freeze({ size: 12, weight: "regular", lineHeight: 18, color: "text-weak", wrap: true })
const BODY = Object.freeze({ size: 13, weight: "regular", lineHeight: 19, color: "text-base", wrap: true })
const ERROR = Object.freeze({
  size: 12,
  weight: "regular",
  lineHeight: 18,
  color: "status-danger",
  role: "alert",
  wrap: true,
})

module.exports = plugin.defineWindow((ctx) => {
  const Dialog = ctx.GetService("Dialog")
  const Server = ctx.GetService("Server")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")

  // Fires whenever our own dialog state changes, so the host redraws it.
  const changed = ctx.CreateSignal()

  // { preview, status: "confirm" | "busy" | "done", error, result } while the
  // review dialog is open.
  let reviewState = null

  function offsetAt(ms) {
    return System.UtcOffset(ms)
  }

  function rpcError(response) {
    if (response && response.json && typeof response.json === "object") {
      if (typeof response.json.message === "string" && response.json.message) return response.json.message
      if (typeof response.json.type === "string" && response.json.type) return response.json.type
      if (typeof response.json._tag === "string" && response.json._tag) return response.json._tag
    }
    if (response && typeof response.error === "string" && response.error) return response.error
    if (response && typeof response.text === "string" && response.text) return response.text
    if (response && response.status) return `Request failed (HTTP ${response.status})`
    return "Prune request failed"
  }

  async function rpcCall(method, input) {
    if (!Server || typeof Server.RpcAsync !== "function") {
      throw new Error("This OpenCode version cannot call plugin RPC methods.")
    }
    let response
    try {
      response = await Server.RpcAsync("prune", method, input)
    } catch (error) {
      throw new Error(format.errorMessage(error, "Prune request failed"))
    }
    if (!response || !response.ok) {
      throw new Error(rpcError(response))
    }
    const body = response.json
    if (!body || typeof body !== "object" || body.output === undefined) {
      throw new Error("The server returned no prune result.")
    }
    return body.output
  }

  function closeReview() {
    reviewState = null
    Dialog.Close()
    changed.Fire()
  }

  async function chooseThreshold() {
    const now = System.Now()
    const options = format.PRESETS.map((preset) => ({
      value: preset.id,
      label: `Older than ${preset.label}`,
      description: `Last updated before ${format.formatDateTime(now - preset.olderThanMs, offsetAt)}`,
    }))
    options.push({
      value: "custom",
      label: TEXT.pickCustomTitle,
      description: format.CUSTOM_THRESHOLD_HINT,
    })
    const picked = await Dialog.SelectAsync({
      title: TEXT.pickTitle,
      body: TEXT.pickBody,
      options,
      placeholder: TEXT.pickPlaceholder,
    })
    if (picked == null) return undefined
    const preset = format.PRESETS.find((item) => item.id === picked)
    if (preset) return { olderThanMs: preset.olderThanMs, label: preset.label }

    let initial
    while (true) {
      const input = await Dialog.PromptAsync({
        title: TEXT.promptCustomTitle,
        body: format.CUSTOM_THRESHOLD_HINT,
        placeholder: TEXT.promptCustomPlaceholder,
        initial,
        confirmLabel: "Continue",
      })
      if (input == null) return undefined
      const parsed = format.parseCustomThreshold(input, System.Now(), offsetAt)
      if (parsed.ok) return parsed.threshold
      await Dialog.AlertAsync({ title: TEXT.invalidTitle, body: parsed.error })
      initial = input
    }
  }

  function openReview(preview) {
    reviewState = { preview, status: "confirm", error: null, result: null }
    Dialog.Open("review", { openedAt: System.Now() })
    changed.Fire()
  }

  async function openPruneFlow() {
    const threshold = await chooseThreshold()
    if (!threshold) return

    let preview
    try {
      preview = await rpcCall("preview", format.toPreviewInput(threshold))
    } catch (error) {
      Toast.Error(TEXT.errorTitle, format.errorMessage(error))
      return
    }
    if (!preview || !Array.isArray(preview.sessions)) {
      Toast.Error(TEXT.errorTitle, "The server returned an invalid preview.")
      return
    }
    if (preview.sessions.length === 0) {
      Toast.Info(TEXT.noOldTitle, `No chats last updated ${format.describeCutoff(preview, offsetAt)}.`)
      return
    }
    openReview(preview)
  }

  async function deleteConfirmed() {
    const current = reviewState
    if (!current || current.status === "busy") return
    reviewState = { preview: current.preview, status: "busy", error: null, result: null }
    changed.Fire()
    try {
      const outcome = await rpcCall("prune", {
        cutoff: current.preview.cutoff,
        sessionIDs: current.preview.sessions.map((session) => session.id),
      })
      const result = {
        deleted: Array.isArray(outcome.deleted) ? outcome.deleted : [],
        skipped: Array.isArray(outcome.skipped) ? outcome.skipped : [],
        failed: Array.isArray(outcome.failed) ? outcome.failed : [],
      }
      if (result.skipped.length === 0 && result.failed.length === 0) {
        reviewState = null
        Dialog.Close()
        Toast.Success(TEXT.successTitle, `Deleted ${format.formatChatCount(result.deleted.length)}`)
        return
      }
      reviewState = { preview: current.preview, status: "done", error: null, result }
      changed.Fire()
    } catch (error) {
      reviewState = {
        preview: current.preview,
        status: "confirm",
        error: format.errorMessage(error),
        result: null,
      }
      changed.Fire()
    }
  }

  function footer(buttons) {
    return ui.row(
      { key: "prune-footer", w: "full", pad: 16, gap: 8, justify: "end", align: "center" },
      buttons,
    )
  }

  function renderResult(result) {
    const total = result.deleted.length + result.skipped.length + result.failed.length
    const children = [
      ui.text(`Deleted ${result.deleted.length} of ${total} chats.`, { key: "prune-result-count", size: 13, weight: "medium", color: "text-strong", wrap: true }),
    ]
    if (result.skipped.length > 0) {
      children.push(ui.text("Skipped", { key: "prune-skipped-title", ...BODY, weight: "medium" }))
      for (const item of result.skipped) {
        children.push(
          ui.text(
            `• ${format.truncate(format.sessionDisplayTitle(item), 60)} — ${format.skipReasonText(item.reason)}`,
            { key: `prune-skipped-${item.id}`, ...MUTED },
          ),
        )
      }
    }
    if (result.failed.length > 0) {
      children.push(ui.text("Failed", { key: "prune-failed-title", ...BODY, weight: "medium" }))
      for (const item of result.failed) {
        children.push(
          ui.text(
            `• ${format.truncate(format.sessionDisplayTitle(item), 48)} — ${format.truncate(item.error, 160)}`,
            { key: `prune-failed-${item.id}`, ...MUTED },
          ),
        )
      }
    }
    return ui.col({ key: "prune-result", w: "full" }, [
      ui.dialogHeader({
        title: format.pruneResultTitle(result),
        description: "Some chats were left alone because they changed or could not be removed.",
      }),
      ui.col(
        { key: "prune-result-body", w: "full", gap: 6, px: 16, pt: 12, maxH: 280, scrollY: true, clip: true },
        children,
      ),
      footer([
        ui.button({
          key: "prune-done",
          text: "Done",
          variant: "contrast",
          autofocus: true,
          onPress: closeReview,
        }),
      ]),
    ])
  }

  function renderConfirm(view, state) {
    const preview = state.preview
    const count = preview.sessions.length
    const now = System.Now()
    const rows = preview.sessions.map((session) => {
      const info = format.sessionRow(session, now, offsetAt)
      return ui.col(
        {
          key: `prune-row-${session.id}`,
          w: "full",
          gap: 2,
          py: 6,
          px: 8,
          radius: 6,
          fill: "surface-1",
        },
        [ui.text(info.title, LABEL), ui.text(info.meta, MUTED)],
      )
    })
    const body = []
    if (state.error) {
      body.push(ui.text(state.error, { key: "prune-error", ...ERROR }))
    }
    body.push(
      ui.col(
        { key: "prune-list", w: "full", gap: 6, px: 16, pb: 8, maxH: 280, scrollY: true, clip: true },
        rows,
      ),
    )
    const busy = state.status === "busy"
    return ui.col({ key: "prune-review", w: "full" }, [
      ui.dialogHeader({
        title: `Delete ${format.formatChatCount(count)}?`,
        description: `Last updated ${format.describeCutoff(preview, offsetAt)}. This also deletes their subagent sessions and cannot be undone.`,
      }),
      ui.col({ key: "prune-review-body", w: "full", gap: 8, pt: 12 }, body),
      footer([
        ui.button({
          key: "prune-cancel",
          text: "Cancel",
          variant: "neutral",
          disabled: busy,
          autofocus: true,
          onPress: closeReview,
        }),
        ui.button({
          key: "prune-delete",
          text: `Delete ${format.formatChatCount(count)}`,
          variant: "danger",
          icon: "trash",
          loading: busy,
          disabled: busy,
          onPress: deleteConfirmed,
        }),
      ]),
    ])
  }

  function renderReview(view) {
    const state = reviewState
    if (!state) return null
    if (state.status === "done" && state.result) return renderResult(state.result)
    return renderConfirm(view, state)
  }

  function renderSettings() {
    return ui.col({ key: "prune-settings-page", w: "full", gap: 16 }, [
      ui.settingsList({ key: "prune-cleanup-list", title: TEXT.settingsSection }, [
        ui.settingsRow(
          { id: "prune-run", title: TEXT.settingsRunTitle, description: TEXT.settingsRunDescription },
          ui.button({
            key: "prune-run-button",
            text: TEXT.settingsRunButton,
            variant: "neutral",
            icon: "trash",
            onPress: () => {
              task.spawn(async () => {
                await openPruneFlow()
              })
            },
          }),
        ),
        ui.settingsRow({
          id: "prune-rule",
          title: TEXT.settingsRuleTitle,
          description: TEXT.settingsRuleDescription,
        }),
      ]),
    ])
  }

  ctx.AddCommand({
    id: "sessions",
    title: TEXT.commandTitle,
    description: TEXT.commandDescription,
    keywords: TEXT.commandKeywords,
    group: TEXT.commandGroup,
    slash: { name: "prune" },
    run: () => {
      task.spawn(async () => {
        await openPruneFlow()
      })
    },
  })

  ctx.AddSettingsPage({
    id: "pruner",
    icon: "trash",
    title: TEXT.settingsTitle,
    description: TEXT.settingsDescription,
    entries: [
      {
        id: "prune-run",
        title: TEXT.settingsRunTitle,
        description: TEXT.settingsRunDescription,
        keywords: "prune delete remove old sessions chats cleanup",
      },
      {
        id: "prune-rule",
        title: TEXT.settingsRuleTitle,
        description: TEXT.settingsRuleDescription,
      },
    ],
    render: (view) => view.Memo("prune-settings", 1, () => renderSettings(view)),
  })

  ctx.AddDialog({
    id: "review",
    title: TEXT.pickTitle,
    size: "normal",
    render: (view) => view.Memo("prune-review-dialog", changed.Version(), () => renderReview(view)),
    onDismiss: () => {
      reviewState = null
    },
  })
})
