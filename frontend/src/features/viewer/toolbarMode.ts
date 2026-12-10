/**
 * How the viewer toolbar lays out. The widest layout that fits is used, and what fits is measured,
 * not guessed: the copy is longer in some languages, so no fixed width is right for all of them.
 * - `inline`: every group on the row.
 * - `compact`: as `inline`, with the CT window presets in a small Select (CT only).
 * - `more`: the view actions move into a "More tools" menu.
 * - `wrap`: phones; the groups wrap onto more rows and there is no menu.
 *
 * The toolbar reports the width a layout needed when it overflowed (`needed`); this decides which
 * layout the current width allows. `wrap` always fits, so it has no entry.
 */
export type ToolbarLevel = 'inline' | 'compact' | 'more' | 'wrap';

export type NeededWidths = Partial<Record<ToolbarLevel, number>>;

/**
 * A layout already left is only returned to once the width is this far past what it needs, so a
 * row sitting on a boundary does not flip between two layouts on every pixel.
 */
export const HYSTERESIS = 16;

const PLAIN: readonly ToolbarLevel[] = ['inline', 'more', 'wrap'];
const WITH_PRESETS: readonly ToolbarLevel[] = ['inline', 'compact', 'more', 'wrap'];

/**
 * The layouts of the bar above the image: the report actions with their names (`inline`), as icons
 * (`compact`), then the whole bar wrapping onto a second row as the last resort.
 */
export const BAR_LADDER: readonly ToolbarLevel[] = ['inline', 'compact', 'wrap'];

/** The layouts from the widest to the narrowest. */
export function ladderFor(hasPresets: boolean): readonly ToolbarLevel[] {
  return hasPresets ? WITH_PRESETS : PLAIN;
}

export function toolbarMode(
  width: number,
  needed: NeededWidths,
  previous: ToolbarLevel,
  ladder: readonly ToolbarLevel[],
): ToolbarLevel {
  const first = ladder[0] ?? 'inline';
  if (width <= 0) return first;
  let index = Math.max(0, ladder.indexOf(previous));
  // Down: leave a layout that needs more than the width.
  for (;;) {
    const level = ladder[index];
    const need = level ? needed[level] : undefined;
    if (level === undefined || level === 'wrap' || need === undefined || width >= need) break;
    index += 1;
  }
  // Up: return to a wider layout whose need is known and met with room to spare.
  for (let up = 0; up < index; up += 1) {
    const level = ladder[up];
    const need = level ? needed[level] : undefined;
    if (need !== undefined && width >= need + HYSTERESIS) {
      index = up;
      break;
    }
  }
  return ladder[index] ?? first;
}

/**
 * Notes the width `level` needed, read as `scrollWidth` while the box was `clientWidth` wide (so
 * it did not fit: the need is more than `clientWidth`). A layout never needs more than the one
 * above it, so a wider reading than that is held to the upper one's need and the ladder cannot
 * send the toolbar up and down between two rungs, but never below `clientWidth + 1`: a layout that
 * overflowed must step down.
 */
export function recordNeed(
  needed: NeededWidths,
  ladder: readonly ToolbarLevel[],
  level: ToolbarLevel,
  scrollWidth: number,
  clientWidth: number,
): NeededWidths {
  const above = ladder[ladder.indexOf(level) - 1];
  const cap = above ? needed[above] : undefined;
  const capped = cap === undefined ? scrollWidth : Math.min(scrollWidth, cap);
  return { ...needed, [level]: Math.max(clientWidth + 1, capped) };
}
