import { describe, expect, it } from 'vitest';
import { HYSTERESIS, ladderFor, recordNeed, toolbarMode, type ToolbarLevel } from './toolbarMode';

const PLAIN = ladderFor(false);
const WITH_PRESETS = ladderFor(true);

describe('ladderFor', () => {
  it('has a compact step only for a toolbar with window presets', () => {
    expect(PLAIN).toEqual(['inline', 'more', 'wrap']);
    expect(WITH_PRESETS).toEqual(['inline', 'compact', 'more', 'wrap']);
  });
});

describe('toolbarMode', () => {
  it('shows every group inline while the width is unknown or nothing overflowed yet', () => {
    expect(toolbarMode(0, { inline: 700 }, 'more', PLAIN)).toBe('inline');
    expect(toolbarMode(300, {}, 'inline', PLAIN)).toBe('inline');
  });

  it('steps down when the width is under what the current layout needs', () => {
    const needed = { inline: 700, more: 480 };
    expect(toolbarMode(700, needed, 'inline', PLAIN)).toBe('inline');
    expect(toolbarMode(699, needed, 'inline', PLAIN)).toBe('more');
    expect(toolbarMode(480, needed, 'more', PLAIN)).toBe('more');
    expect(toolbarMode(479, needed, 'more', PLAIN)).toBe('wrap');
  });

  it('can step down more than one layout at once', () => {
    expect(toolbarMode(300, { inline: 700, more: 480 }, 'inline', PLAIN)).toBe('wrap');
  });

  it('steps through the compact presets before the More menu', () => {
    const needed = { inline: 760, compact: 690, more: 480 };
    expect(toolbarMode(759, needed, 'inline', WITH_PRESETS)).toBe('compact');
    expect(toolbarMode(689, needed, 'compact', WITH_PRESETS)).toBe('more');
    expect(toolbarMode(479, needed, 'more', WITH_PRESETS)).toBe('wrap');
  });

  it('steps up only HYSTERESIS past the width the upper layout needs', () => {
    const needed = { inline: 700, more: 480 };
    expect(toolbarMode(700, needed, 'more', PLAIN)).toBe('more');
    expect(toolbarMode(700 + HYSTERESIS - 1, needed, 'more', PLAIN)).toBe('more');
    expect(toolbarMode(700 + HYSTERESIS, needed, 'more', PLAIN)).toBe('inline');
    expect(toolbarMode(480 + HYSTERESIS - 1, needed, 'wrap', PLAIN)).toBe('wrap');
    expect(toolbarMode(480 + HYSTERESIS, needed, 'wrap', PLAIN)).toBe('more');
  });

  it('does not flip at a boundary it just crossed', () => {
    const needed = { inline: 700, more: 480 };
    let level: ToolbarLevel = 'inline';
    // Sweep across the 700 boundary and back: one change each way, not one per pixel.
    const changes: ToolbarLevel[] = [];
    for (const width of [705, 701, 700, 699, 698, 700, 705, 710, 715, 716, 720, 710, 702]) {
      const next = toolbarMode(width, needed, level, PLAIN);
      if (next !== level) changes.push(next);
      level = next;
    }
    expect(changes).toEqual(['more', 'inline']);
  });

  it('jumps straight to the widest layout when the room is there', () => {
    expect(toolbarMode(1200, { inline: 700, more: 480 }, 'wrap', PLAIN)).toBe('inline');
  });

  it('stays put when a layout above has never been measured', () => {
    expect(toolbarMode(1200, { more: 480 }, 'more', PLAIN)).toBe('more');
  });
});

describe('recordNeed', () => {
  it('remembers the width a layout needed', () => {
    expect(recordNeed({}, PLAIN, 'inline', 800, 600)).toEqual({ inline: 800 });
  });

  it('never lets a layout need more than the one above it, so the ladder only narrows', () => {
    expect(recordNeed({ inline: 700 }, PLAIN, 'more', 900, 500)).toEqual({
      inline: 700,
      more: 700,
    });
    const needed = recordNeed({ inline: 760, compact: 650 }, WITH_PRESETS, 'more', 800, 500);
    expect(needed.more).toBeLessThanOrEqual(needed.compact ?? Infinity);
  });

  it('always needs more than the width it overflowed at, so the toolbar steps down', () => {
    // Overflowing at 705 while the layout above needs 700: held to 700 it would "fit" 705 and
    // stay overflowing, and 705 is under 700 + HYSTERESIS so it would not step up either.
    const needed = recordNeed({ inline: 700 }, PLAIN, 'more', 900, 705);
    expect(needed.more).toBe(706);
    expect(toolbarMode(705, needed, 'more', PLAIN)).toBe('wrap');
  });
});
