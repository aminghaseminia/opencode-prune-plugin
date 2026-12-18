import type { Rpc } from "@opencode/plugin/rpc"
import type {
  DeletedSession,
  FailedSession,
  PreviewInput,
  PreviewResult,
  PruneInput,
  PruneResult,
  SessionSummary,
  SkippedSession,
  SkipReason,
} from "./types.js"

export type {
  DeletedSession,
  FailedSession,
  PreviewInput,
  PreviewResult,
  PruneInput,
  PruneResult,
  SessionSummary,
  SkippedSession,
  SkipReason,
}

const SessionSummarySchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    directory: { type: "string" },
    updated: { type: "number" },
    created: { type: "number" },
    archived: { type: "boolean" },
  },
  required: ["id", "title", "directory", "updated", "created", "archived"],
  additionalProperties: false,
} as const

const PreviewInputSchema = {
  type: "object",
  properties: {
    olderThanMs: { type: "number", exclusiveMinimum: 0 },
    cutoff: { type: "number", exclusiveMinimum: 0 },
  },
  additionalProperties: false,
} as const

const PreviewOutputSchema = {
  type: "object",
  properties: {
    sessions: { type: "array", items: SessionSummarySchema },
    cutoff: { type: "number" },
    generatedAt: { type: "number" },
    scanned: { type: "integer" },
  },
  required: ["sessions", "cutoff", "generatedAt", "scanned"],
  additionalProperties: false,
} as const

const PruneInputSchema = {
  type: "object",
  properties: {
    cutoff: { type: "number", exclusiveMinimum: 0 },
    sessionIDs: {
      type: "array",
      items: { type: "string", minLength: 1 },
      maxItems: 100_000,
    },
  },
  required: ["cutoff", "sessionIDs"],
  additionalProperties: false,
} as const

const DeletedSessionSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    updated: { type: "number" },
  },
  required: ["id", "title", "updated"],
  additionalProperties: false,
} as const

const SkippedSessionSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    reason: { type: "string", enum: ["updated", "not_found", "not_root"] },
  },
  required: ["id", "title", "reason"],
  additionalProperties: false,
} as const

const FailedSessionSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    error: { type: "string" },
  },
  required: ["id", "title", "error"],
  additionalProperties: false,
} as const

const PruneOutputSchema = {
  type: "object",
  properties: {
    deleted: { type: "array", items: DeletedSessionSchema },
    skipped: { type: "array", items: SkippedSessionSchema },
    failed: { type: "array", items: FailedSessionSchema },
  },
  required: ["deleted", "skipped", "failed"],
  additionalProperties: false,
} as const

/**
 * Contract between the server part (which owns session access) and the TUI and
 * GUI parts. `preview` never deletes anything; `prune` re-checks every session
 * against the cutoff before removing it.
 */
export const PruneRpc = {
  id: "prune",
  methods: {
    preview: {
      input: PreviewInputSchema,
      output: PreviewOutputSchema,
      errors: {
        invalid_input: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false,
        },
      },
    },
    prune: {
      input: PruneInputSchema,
      output: PruneOutputSchema,
      errors: {
        invalid_input: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
          additionalProperties: false,
        },
      },
    },
  },
  events: {},
} satisfies Rpc.PortableDefinition

export type PruneRpcDefinition = typeof PruneRpc

export interface PruneRequestOptions {
  readonly signal?: AbortSignal
}

/** The subset of the server plugin context the RPC handlers need. */
export interface PruneSessionApi {
  list(
    input?: {
      readonly limit?: number
      readonly order?: "asc" | "desc"
      readonly parentID?: string | null
      readonly cursor?: string
    },
    requestOptions?: PruneRequestOptions,
  ): Promise<{
    readonly data: readonly PruneSessionInfo[]
    readonly cursor: { readonly next?: string | null }
  }>
  get(input: { readonly sessionID: string }, requestOptions?: PruneRequestOptions): Promise<PruneSessionInfo>
  remove(input: { readonly sessionID: string }, requestOptions?: PruneRequestOptions): Promise<void>
}

/** The fields of `Session.Info` used by the pruner. */
export interface PruneSessionInfo {
  readonly id: string
  readonly parentID?: string
  readonly title?: string
  readonly location?: { readonly directory?: string }
  readonly time: {
    readonly created: number
    readonly updated: number
    readonly archived?: number
  }
}
