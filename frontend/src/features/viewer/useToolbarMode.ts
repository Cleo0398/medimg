import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  ladderFor,
  recordNeed,
  toolbarMode,
  type NeededWidths,
  type ToolbarLevel,
} from './toolbarMode';

/**
 * Layout of a toolbar from what fits (see `toolbarMode`). After every render, before the browser
 * paints, the toolbar is measured: if its content is wider than its box, the width that layout
 * needed is remembered and the next narrower layout is tried, until it fits. So the row never
 * shows a layout and then jumps to another, and the copy of any language finds its own limit.
 * A `ResizeObserver` repeats the check when the box changes; `resetKey` (the language) forgets
 * what was measured, because the copy has changed.
 *
 * It also keeps keyboard focus when the control that had it is replaced by a layout change: going
 * into the More menu, focus lands on the More button; coming back out, on the first button of the
 * group that returned. Attach `groupRef` to the group the More menu replaces and `moreRef` to the
 * More button.
 */
export function useToolbarMode(
  toolbarRef: RefObject<HTMLElement | null>,
  {
    hasPresets = false,
    resetKey = '',
    ladder: custom,
  }: { hasPresets?: boolean; resetKey?: string; ladder?: readonly ToolbarLevel[] } = {},
) {
  const ladder = custom ?? ladderFor(hasPresets);
  const [level, setLevel] = useState<ToolbarLevel>('inline');
  const current = useRef(level);
  const needed = useRef<NeededWidths>({});
  const seenKey = useRef(resetKey);
  /** The layout the DOM shows; it trails `current` until React has drawn a change. */
  const rendered = useRef(level);
  const groupRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const handOff = useRef<'more' | 'group' | null>(null);

  const change = useCallback((next: ToolbarLevel) => {
    const previous = current.current;
    if (next === previous) return;
    // Focus is still on the old control here; note where it goes before it is replaced.
    const active = document.activeElement;
    if (next === 'more' && previous !== 'more' && groupRef.current?.contains(active)) {
      handOff.current = 'more';
    } else if (previous === 'more' && next !== 'more' && moreRef.current?.contains(active)) {
      handOff.current = 'group';
    }
    current.current = next;
    setLevel(next);
  }, []);

  const measure = useCallback(() => {
    const el = toolbarRef.current;
    if (!el) return;
    if (seenKey.current !== resetKey) {
      seenKey.current = resetKey;
      needed.current = {};
      const first = ladder[0] ?? 'inline';
      // Another level is drawn and measured on the next render; at the first one the box and the
      // level stay as they are, so measure now: the new copy may already overflow.
      if (current.current !== first) {
        change(first);
        return;
      }
    }
    // A change is decided but not drawn yet: the row still shows the old layout, so its overflow
    // says nothing about the new one.
    if (rendered.current !== current.current) return;
    const width = el.clientWidth;
    if (width <= 0) return;
    if (el.scrollWidth > width && current.current !== 'wrap') {
      needed.current = recordNeed(needed.current, ladder, current.current, el.scrollWidth, width);
    }
    change(toolbarMode(width, needed.current, current.current, ladder));
  }, [toolbarRef, resetKey, ladder, change]);

  // After every render: a change of content can change what fits.
  useLayoutEffect(() => {
    rendered.current = level;
    measure();
  });

  // The toolbar's box and its children: content that grows by itself (a child's own state) changes
  // a child's size but not the box. Measuring is idempotent at a fixed size, so this cannot loop.
  const observer = useRef<ResizeObserver | null>(null);
  const watched = useRef(new Set<Element>());
  const measureRef = useRef(measure);
  useLayoutEffect(() => {
    measureRef.current = measure;
  });
  useLayoutEffect(() => {
    // Made even when the element mounts later; the sync below follows it and its children.
    const created = new ResizeObserver(() => measureRef.current());
    observer.current = created;
    const known = watched.current;
    return () => {
      created.disconnect();
      observer.current = null;
      known.clear();
    };
  }, []);
  // After every render, follow the box (which may be another element now) and its children.
  useLayoutEffect(() => {
    const el = toolbarRef.current;
    const active = observer.current;
    if (!el || !active) return;
    const now = new Set<Element>([el, ...Array.from(el.children)]);
    for (const child of Array.from(watched.current)) {
      if (!now.has(child)) {
        active.unobserve(child);
        watched.current.delete(child);
      }
    }
    for (const child of now) {
      if (!watched.current.has(child)) {
        active.observe(child);
        watched.current.add(child);
      }
    }
  });

  useLayoutEffect(() => {
    const target = handOff.current;
    handOff.current = null;
    if (target === 'more') moreRef.current?.focus();
    else if (target === 'group')
      groupRef.current
        ?.querySelector<HTMLElement>(
          'button:not([disabled]), input:not([type="hidden"]):not([disabled]), [role="combobox"]',
        )
        ?.focus();
  }, [level]);

  return {
    mode: level === 'compact' ? ('inline' as const) : level,
    level,
    // The wide switch is only for the widest layout; every narrower one has the Select.
    presetsSelect: hasPresets && level !== 'inline',
    groupRef,
    moreRef,
  };
}
