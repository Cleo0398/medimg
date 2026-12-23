import { useEffect } from 'react';

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta']);

/**
 * Keeps `data-input` on the document element: `keyboard` after a key (a modifier pressed alone does
 * not count) and `pointer` after a press, a tap or a pen. A slider handle is focused by script after
 * a tap or a press on its rail, which the browser can count as keyboard focus, so the style that
 * lights a handle for the keyboard also asks for this mark. It is set only when it changes, from
 * passive capture listeners that run before the page's own handlers, and it is removed when the
 * layout goes away.
 */
export function useInputModality() {
  useEffect(() => {
    const root = document.documentElement;
    const mark = (value: 'keyboard' | 'pointer') => {
      if (root.dataset.input !== value) root.dataset.input = value;
    };
    const onKey = (event: KeyboardEvent) => {
      if (!MODIFIERS.has(event.key)) mark('keyboard');
    };
    const onPointer = () => mark('pointer');
    const options = { capture: true, passive: true } as const;
    document.addEventListener('keydown', onKey, options);
    document.addEventListener('pointerdown', onPointer, options);
    return () => {
      document.removeEventListener('keydown', onKey, options);
      document.removeEventListener('pointerdown', onPointer, options);
      delete root.dataset.input;
    };
  }, []);
}
