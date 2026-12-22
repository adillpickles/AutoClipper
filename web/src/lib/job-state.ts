// Shared per-job browser state (remembered export IDs and per-candidate trims) so edits in
// the clip editor carry back to the results screen and the highlights dialog.

import type { CaptionOptions } from "@/lib/api/types";

export interface SavedTrim {
  start_s: number;
  end_s: number;
}

/** The highlights picker's state across a trip to the clip editor. Lists keep their order. */
export interface HighlightsDraft {
  /** The ticked moments' candidate IDs, in play order (entries may repeat). */
  picked: string[];
  order: "chronological" | "rank" | "custom";
  /** The user's custom play order, as a list: duplicates and their positions are kept. */
  customOrder: string[];
  /** The captions switch when the user touched it; null follows the job's automatic renders. */
  captionsChoice: boolean | null;
  /** Whether the caption options were explicitly chosen (a reset to null counts). */
  optionsSet: boolean;
  optionsChoice: CaptionOptions | null;
}

interface ResetMarker {
  reset: true;
}

type StoredTrimEntry = SavedTrim | ResetMarker;

const exportsKey = (jobId: string) => `autoclipper.exports.${jobId}`;
const trimsKey = (jobId: string) => `autoclipper.trims.${jobId}`;
const HIGHLIGHTS_DRAFT_PREFIX = "autoclipper.highlights-draft.";
const HIGHLIGHTS_EDITING_PREFIX = "autoclipper.highlights-editing.";
const highlightsDraftKey = (jobId: string) =>
  `${HIGHLIGHTS_DRAFT_PREFIX}${jobId}`;
const highlightsEditingKey = (jobId: string) =>
  `${HIGHLIGHTS_EDITING_PREFIX}${jobId}`;

function isValidTrim(value: unknown): value is SavedTrim {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.start_s === "number" &&
    typeof candidate.end_s === "number" &&
    Number.isFinite(candidate.start_s) &&
    Number.isFinite(candidate.end_s) &&
    candidate.start_s >= 0 &&
    candidate.start_s < candidate.end_s
  );
}

function isResetMarker(value: unknown): value is ResetMarker {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>).reset === true
  );
}

function readRawTrimEntries(jobId: string): Record<string, StoredTrimEntry> {
  try {
    const raw: unknown = JSON.parse(
      window.localStorage.getItem(trimsKey(jobId)) ?? "{}",
    );
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return {};
    }
    const entries: Array<[string, StoredTrimEntry]> = [];
    for (const [candidateId, value] of Object.entries(raw)) {
      if (isValidTrim(value)) {
        entries.push([
          candidateId,
          { start_s: value.start_s, end_s: value.end_s },
        ]);
      } else if (isResetMarker(value)) {
        entries.push([candidateId, { reset: true }]);
      }
    }
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

export function rememberedExport(
  jobId: string,
  candidateId: string,
): string | null {
  try {
    const saved = JSON.parse(
      window.localStorage.getItem(exportsKey(jobId)) ?? "{}",
    ) as Record<string, unknown>;
    const value = saved[candidateId];
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function rememberExport(
  jobId: string,
  candidateId: string,
  exportId: string,
): void {
  try {
    const saved = JSON.parse(
      window.localStorage.getItem(exportsKey(jobId)) ?? "{}",
    ) as Record<string, string>;
    window.localStorage.setItem(
      exportsKey(jobId),
      JSON.stringify({ ...saved, [candidateId]: exportId }),
    );
  } catch {
    // Storage is optional; nothing breaks without it.
  }
}

export function rememberedTrims(jobId: string): Record<string, SavedTrim> {
  const entries = readRawTrimEntries(jobId);
  const trims: Array<[string, SavedTrim]> = [];
  for (const [candidateId, entry] of Object.entries(entries)) {
    if (isValidTrim(entry)) {
      trims.push([candidateId, entry]);
    }
  }
  return Object.fromEntries(trims);
}

export function rememberedTrim(
  jobId: string,
  candidateId: string,
): SavedTrim | null {
  const trims = rememberedTrims(jobId);
  return Object.hasOwn(trims, candidateId)
    ? (trims[candidateId] ?? null)
    : null;
}

/** Whether the user explicitly reset this candidate's trim back to its original bounds. */
export function isTrimReset(jobId: string, candidateId: string): boolean {
  const entries = readRawTrimEntries(jobId);
  return (
    Object.hasOwn(entries, candidateId) && isResetMarker(entries[candidateId])
  );
}

export function rememberTrim(
  jobId: string,
  candidateId: string,
  trim: SavedTrim,
): void {
  if (!isValidTrim(trim)) return;
  try {
    const saved = readRawTrimEntries(jobId);
    window.localStorage.setItem(
      trimsKey(jobId),
      JSON.stringify({
        ...saved,
        [candidateId]: { start_s: trim.start_s, end_s: trim.end_s },
      }),
    );
  } catch {
    // Storage is optional; nothing breaks without it.
  }
}

/**
 * Clear a saved trim. Pass `recordReset: true` when the user explicitly clicked Reset so
 * callers (like the highlights dialog) do not fall back to an earlier remembered export's trim.
 */
export function clearRememberedTrim(
  jobId: string,
  candidateId: string,
  options?: { recordReset?: boolean },
): void {
  try {
    const saved = readRawTrimEntries(jobId);
    if (options?.recordReset) {
      window.localStorage.setItem(
        trimsKey(jobId),
        JSON.stringify({ ...saved, [candidateId]: { reset: true } }),
      );
      return;
    }
    if (!Object.hasOwn(saved, candidateId)) return;
    delete saved[candidateId];
    if (Object.keys(saved).length === 0) {
      window.localStorage.removeItem(trimsKey(jobId));
    } else {
      window.localStorage.setItem(trimsKey(jobId), JSON.stringify(saved));
    }
  } catch {
    // Storage is optional; nothing breaks without it.
  }
}

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isDraftCaptionOptions(value: unknown): value is CaptionOptions {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every(
    (item) =>
      item === null || typeof item === "string" || typeof item === "number",
  );
}

function readHighlightsDraft(jobId: string): HighlightsDraft | null {
  try {
    const raw: unknown = JSON.parse(
      window.sessionStorage.getItem(highlightsDraftKey(jobId)) ?? "null",
    );
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return null;
    }
    const draft = raw as Record<string, unknown>;
    if (
      !isStringList(draft.picked) ||
      (draft.order !== "chronological" &&
        draft.order !== "rank" &&
        draft.order !== "custom") ||
      !isStringList(draft.customOrder) ||
      (draft.captionsChoice !== null &&
        typeof draft.captionsChoice !== "boolean") ||
      typeof draft.optionsSet !== "boolean" ||
      (draft.optionsChoice !== null &&
        !isDraftCaptionOptions(draft.optionsChoice))
    ) {
      return null;
    }
    return {
      // New lists, keeping every entry and its position (duplicates included).
      picked: [...draft.picked],
      order: draft.order,
      customOrder: [...draft.customOrder],
      captionsChoice: draft.captionsChoice,
      optionsSet: draft.optionsSet,
      optionsChoice: draft.optionsChoice,
    };
  } catch {
    return null;
  }
}

/** Save the highlights picker before opening the clip editor; clears any earlier draft. */
export function rememberHighlightsDraft(
  jobId: string,
  draft: HighlightsDraft,
): void {
  try {
    window.sessionStorage.setItem(
      highlightsDraftKey(jobId),
      JSON.stringify({
        picked: [...draft.picked],
        order: draft.order,
        customOrder: [...draft.customOrder],
        captionsChoice: draft.captionsChoice,
        optionsSet: draft.optionsSet,
        optionsChoice: draft.optionsChoice,
      }),
    );
  } catch {
    // Storage is optional; the picker still opens the editor.
  }
}

/** The highlights picker draft saved before going to the clip editor, if any. */
export function highlightsDraft(jobId: string): HighlightsDraft | null {
  return readHighlightsDraft(jobId);
}

export function clearHighlightsDraft(jobId: string): void {
  try {
    window.sessionStorage.removeItem(highlightsDraftKey(jobId));
  } catch {
    // Storage is optional; nothing breaks without it.
  }
}

/** Mark that the picker is on its way to the clip editor (so the results don't reopen it yet). */
export function markHighlightsEditing(jobId: string): void {
  try {
    window.sessionStorage.setItem(highlightsEditingKey(jobId), "1");
  } catch {
    // Storage is optional; nothing breaks without it.
  }
}

/** Whether the picker's trip to the clip editor has started and not reached the editor yet. */
export function highlightsEditingLeft(jobId: string): boolean {
  try {
    return window.sessionStorage.getItem(highlightsEditingKey(jobId)) === "1";
  } catch {
    return false;
  }
}

/** The clip editor opened for the picker: the results may reopen the dialog when shown. */
export function clearHighlightsEditing(jobId: string): void {
  try {
    window.sessionStorage.removeItem(highlightsEditingKey(jobId));
  } catch {
    // Storage is optional; nothing breaks without it.
  }
}

/**
 * Forget every picker's trip to the clip editor except the one of the job `pathname` is about
 * (its results or its editor). Leaving the editor for any other page ends the trip, so the
 * highlights window doesn't open by itself when that job's results are next shown.
 */
export function endHighlightsTrips(pathname: string): void {
  try {
    const storage = window.sessionStorage;
    for (const key of Object.keys(storage)) {
      const prefix = [HIGHLIGHTS_DRAFT_PREFIX, HIGHLIGHTS_EDITING_PREFIX].find(
        (start) => key.startsWith(start),
      );
      if (prefix === undefined) continue;
      const results = `/jobs/${encodeURIComponent(key.slice(prefix.length))}/results`;
      if (pathname !== results && !pathname.startsWith(`${results}/`)) {
        storage.removeItem(key);
      }
    }
  } catch {
    // Storage is optional; nothing breaks without it.
  }
}
