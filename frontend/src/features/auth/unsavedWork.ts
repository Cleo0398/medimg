/**
 * Editors that hold work the server may not have yet, so that a sign-out can save it first. The
 * list holds functions and flags in memory, never the work itself.
 *
 * - `isUnsaved`: the editor holds something the server does not have.
 * - `save`: saves it and answers `true` when the server has it, `false` when it could not be saved.
 * - `silent`: work of a page that was already left. It is waited for, but nobody can go back to it,
 *   so a failure does not hold the sign-out.
 */
export interface UnsavedWork {
  isUnsaved: () => boolean;
  save: () => Promise<boolean>;
  silent?: boolean;
}

const entries = new Set<UnsavedWork>();

/** Adds an editor to the list; the returned function takes it out again. */
export function registerUnsavedWork(entry: UnsavedWork): () => void {
  entries.add(entry);
  return () => {
    entries.delete(entry);
  };
}

/** Whether a sign-out has anything to wait for. */
export function hasUnsavedWork(): boolean {
  return [...entries].some((entry) => entry.isUnsaved());
}

/** Whether something is unsaved that the user could still go back to. */
export function hasBlockingWork(): boolean {
  return [...entries].some((entry) => !entry.silent && entry.isUnsaved());
}

/**
 * Saves every editor that has unsaved work, and again what was typed meanwhile. Answers `true`
 * once nothing a user could go back to is unsaved, and `false` as soon as a save fails or
 * `stop` aborts. It sets no time limit: the caller decides how long to wait.
 */
export async function saveUnsavedWork(stop?: AbortSignal): Promise<boolean> {
  const waited = new Set<UnsavedWork>();
  for (;;) {
    if (stop?.aborted) return false;
    const round = [...entries].filter(
      (entry) => entry.isUnsaved() && (!entry.silent || !waited.has(entry)),
    );
    if (round.length === 0) return true;
    for (const entry of round) waited.add(entry);
    const results = await Promise.all(round.map((entry) => entry.save().catch(() => false)));
    // An editor that went away meanwhile has nothing left to go back to.
    const failed = round.some((entry, i) => !entry.silent && !results[i] && entries.has(entry));
    if (failed) return false;
  }
}
