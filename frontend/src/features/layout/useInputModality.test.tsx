import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useInputModality } from './useInputModality';

const root = document.documentElement;
const mode = () => root.dataset.input;

const key = (name: string) =>
  document.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
const pointer = () => document.dispatchEvent(new Event('pointerdown', { bubbles: true }));

describe('useInputModality', () => {
  afterEach(() => {
    delete root.dataset.input;
    vi.restoreAllMocks();
  });

  it('marks nothing before any input', () => {
    renderHook(() => useInputModality());
    expect(mode()).toBeUndefined();
  });

  it('says keyboard after a key and pointer after a press', () => {
    renderHook(() => useInputModality());

    key('Tab');
    expect(mode()).toBe('keyboard');
    pointer();
    expect(mode()).toBe('pointer');
    key('ArrowLeft');
    expect(mode()).toBe('keyboard');
  });

  it('ignores a modifier pressed alone', () => {
    renderHook(() => useInputModality());

    for (const name of ['Shift', 'Control', 'Alt', 'Meta']) key(name);
    expect(mode()).toBeUndefined();
    pointer();
    for (const name of ['Shift', 'Control', 'Alt', 'Meta']) key(name);
    expect(mode()).toBe('pointer');
  });

  it('writes the page only when the value changes', () => {
    renderHook(() => useInputModality());
    const writes: string[] = [];
    const watch = new MutationObserver((records) => {
      for (const record of records) writes.push(record.attributeName ?? '');
    });
    watch.observe(root, { attributes: true, attributeFilter: ['data-input'] });

    key('Tab');
    key('Tab');
    key('a');
    pointer();
    pointer();

    expect(watch.takeRecords().map((r) => r.attributeName)).toEqual(['data-input', 'data-input']);
    expect(mode()).toBe('pointer');
    watch.disconnect();
  });

  it('listens passively in the capture phase', () => {
    const add = vi.spyOn(document, 'addEventListener');
    renderHook(() => useInputModality());

    const mine = add.mock.calls.filter(([type]) => type === 'keydown' || type === 'pointerdown');
    expect(mine.map(([type]) => type).sort()).toEqual(['keydown', 'pointerdown']);
    for (const [, , options] of mine) expect(options).toEqual({ capture: true, passive: true });
  });

  it('stops listening and clears the mark when it unmounts', () => {
    const { unmount } = renderHook(() => useInputModality());
    key('Tab');
    expect(mode()).toBe('keyboard');

    unmount();

    expect(mode()).toBeUndefined();
    key('Tab');
    pointer();
    expect(mode()).toBeUndefined();
  });
});
