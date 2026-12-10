import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { presetsAsSelect, toolbarMode, type ToolbarMode } from './toolbarMode';

interface Layout {
  mode: ToolbarMode;
  /** The CT window presets are a compact Select instead of a segmented switch. */
  presetsSelect: boolean;
}

/**
 * Layout of a toolbar from its own measured width (see `toolbarMode`). It is measured before the
 * first paint, so the toolbar never shows one layout and then jumps to another, and it follows a
 * `ResizeObserver` after that.
 *
 * It also keeps keyboard focus when the control that had it is replaced by a layout change: going
 * into the More menu, focus lands on the More button; coming back out, on the first button of the
 * group that returned. Attach `groupRef` to the group the More menu replaces and `moreRef` to the
 * More button.
 */
export function useToolbarMode(toolbarRef: RefObject<HTMLElement | null>) {
  const [layout, setLayout] = useState<Layout>({ mode: 'inline', presetsSelect: false });
  const current = useRef(layout);
  const groupRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const handOff = useRef<'more' | 'group' | null>(null);

  const apply = useCallback((width: number) => {
    const previous = current.current;
    const next: Layout = {
      mode: toolbarMode(width, previous.mode),
      presetsSelect: presetsAsSelect(width, previous.presetsSelect),
    };
    if (next.mode === previous.mode && next.presetsSelect === previous.presetsSelect) return;
    // Focus is still on the old control here; note where it goes before it is replaced.
    const active = document.activeElement;
    if (next.mode === 'more' && previous.mode !== 'more' && groupRef.current?.contains(active)) {
      handOff.current = 'more';
    } else if (next.mode === 'inline' && moreRef.current?.contains(active)) {
      handOff.current = 'group';
    }
    current.current = next;
    setLayout(next);
  }, []);

  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    apply(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      apply(entry?.borderBoxSize?.[0]?.inlineSize ?? entry?.contentRect.width ?? 0);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [toolbarRef, apply]);

  useLayoutEffect(() => {
    const target = handOff.current;
    handOff.current = null;
    if (target === 'more') moreRef.current?.focus();
    else if (target === 'group') groupRef.current?.querySelector<HTMLElement>('button')?.focus();
  }, [layout.mode]);

  return { ...layout, groupRef, moreRef };
}

export type { ToolbarMode };
