/**
 * How the viewer toolbar lays out, from the width of its own row.
 * - `inline`: every group on the row.
 * - `more`: the view actions move into a "More tools" menu.
 * - `wrap`: phones, the groups wrap onto more rows and there is no menu.
 *
 * The thresholds are widths of the toolbar, not of the window: the row has to fit its groups with
 * a little room to spare. A width of 0 (not measured yet, or no layout) counts as `inline`.
 */
export type ToolbarMode = 'inline' | 'more' | 'wrap';

/** At this width and above every group is inline. */
export const INLINE_MIN = 660;
/** At this width and above the More menu is enough; below it the toolbar wraps. */
export const MORE_MIN = 420;
/** At this width and above the CT window presets fit as a segmented switch. */
export const CT_PRESET_SEGMENTED_MIN = 760;
/**
 * A boundary already crossed is held until the width is this far back past it, so a row sitting
 * on a boundary does not flip between two layouts on every pixel.
 */
export const HYSTERESIS = 16;

const rank: Record<ToolbarMode, number> = { wrap: 0, more: 1, inline: 2 };

function plain(width: number): ToolbarMode {
  if (width >= INLINE_MIN) return 'inline';
  return width >= MORE_MIN ? 'more' : 'wrap';
}

/** The mode for `width`; with the `previous` mode, a boundary needs HYSTERESIS to be crossed. */
export function toolbarMode(width: number, previous?: ToolbarMode): ToolbarMode {
  if (width <= 0) return 'inline';
  const now = plain(width);
  if (!previous || now === previous) return now;
  if (rank[now] > rank[previous]) {
    const grown = plain(width - HYSTERESIS);
    return rank[grown] > rank[previous] ? grown : previous;
  }
  const shrunk = plain(width + HYSTERESIS);
  return rank[shrunk] < rank[previous] ? shrunk : previous;
}

/** The CT window presets are a compact Select below `CT_PRESET_SEGMENTED_MIN`, never a wrap. */
export function presetsAsSelect(width: number, previous?: boolean): boolean {
  if (width <= 0) return false;
  if (previous === undefined) return width < CT_PRESET_SEGMENTED_MIN;
  return previous
    ? width < CT_PRESET_SEGMENTED_MIN + HYSTERESIS
    : width < CT_PRESET_SEGMENTED_MIN - HYSTERESIS;
}
