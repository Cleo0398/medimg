import { describe, expect, it } from 'vitest';
import { presetsAsSelect, toolbarMode } from './toolbarMode';

describe('toolbarMode', () => {
  it('shows every group inline while the width is unknown', () => {
    expect(toolbarMode(0)).toBe('inline');
  });

  it('switches to the More menu below 660 px and wraps below 420 px', () => {
    expect(toolbarMode(660)).toBe('inline');
    expect(toolbarMode(659)).toBe('more');
    expect(toolbarMode(420)).toBe('more');
    expect(toolbarMode(419)).toBe('wrap');
  });

  it('does not flip back at the boundary it just crossed', () => {
    // Inline stays inline a little below 660, and the menu stays a menu a little above it.
    expect(toolbarMode(650, 'inline')).toBe('inline');
    expect(toolbarMode(640, 'inline')).toBe('more');
    expect(toolbarMode(670, 'more')).toBe('more');
    expect(toolbarMode(676, 'more')).toBe('inline');
    // The same around 420.
    expect(toolbarMode(410, 'more')).toBe('more');
    expect(toolbarMode(400, 'more')).toBe('wrap');
    expect(toolbarMode(430, 'wrap')).toBe('wrap');
    expect(toolbarMode(436, 'wrap')).toBe('more');
  });

  it('can jump two modes when the width does', () => {
    expect(toolbarMode(900, 'wrap')).toBe('inline');
    expect(toolbarMode(300, 'inline')).toBe('wrap');
  });
});

describe('presetsAsSelect', () => {
  it('uses the compact Select below 760 px', () => {
    expect(presetsAsSelect(759)).toBe(true);
    expect(presetsAsSelect(760)).toBe(false);
  });

  it('does not flip back at the boundary it just crossed', () => {
    expect(presetsAsSelect(750, false)).toBe(false);
    expect(presetsAsSelect(740, false)).toBe(true);
    expect(presetsAsSelect(770, true)).toBe(true);
    expect(presetsAsSelect(776, true)).toBe(false);
  });
});
