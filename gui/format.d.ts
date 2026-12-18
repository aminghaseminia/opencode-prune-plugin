import type { Threshold } from "../src/shared.js"
import type { PreviewResult, PruneResult, SessionSummary, SkipReason } from "../src/types.js"

export type OffsetAt = (epochMs: number) => number

export interface Preset {
  readonly id: string
  readonly label: string
  readonly olderThanMs: number
}

export type ParsedThreshold =
  | { readonly ok: true; readonly threshold: Threshold }
  | { readonly ok: false; readonly error: string }

export const MINUTE_MS: number
export const HOUR_MS: number
export const DAY_MS: number
export const WEEK_MS: number
export const MONTH_MS: number
export const YEAR_MS: number
export const PRESETS: readonly Preset[]
export const CUSTOM_THRESHOLD_HINT: string

export function parseCustomThreshold(
  input: string,
  now: number,
  offsetAt?: OffsetAt | null,
): ParsedThreshold
export function toPreviewInput(threshold: Threshold): { readonly cutoff?: number; readonly olderThanMs?: number }
export function formatDateTime(epochMs: number, offsetAt?: OffsetAt | null): string
export function formatCount(count: number, singular: string, plural?: string): string
export function formatChatCount(count: number): string
export function formatAge(updated: number, now: number): string
export function describeCutoff(
  preview: Pick<PreviewResult, "cutoff" | "generatedAt">,
  offsetAt?: OffsetAt | null,
): string
export function truncate(text: string, max: number): string
export function shortenDirectory(directory: string, max: number): string
export function sessionDisplayTitle(session: Pick<SessionSummary, "title">): string
export function sessionRow(
  session: SessionSummary,
  now: number,
  offsetAt?: OffsetAt | null,
): { readonly title: string; readonly meta: string }
export function skipReasonText(reason: SkipReason): string
export function pruneResultTitle(result: PruneResult): string
export function pruneResultLine(result: PruneResult): string
export function errorMessage(error: unknown, fallback?: string): string
export function daysFromCivil(year: number, month: number, day: number): number
export function civilFromDays(days: number): { readonly year: number; readonly month: number; readonly day: number }
