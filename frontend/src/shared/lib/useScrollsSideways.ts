import { useEffect, useState } from 'react';

/**
 * Whether the content of an element is wider than the element, so that it scrolls sideways. Put
 * the returned `ref` on the scrolling box. It is measured when the box appears, and again when the
 * box or a table inside it changes size (new rows, a font that arrives late, a tablet that is
 * turned) or its elements are replaced, with a tolerance of one pixel for rounding.
 */
export function useScrollsSideways() {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [scrolls, setScrolls] = useState(false);

  useEffect(() => {
    if (!element) return;
    const measure = () => setScrolls(element.scrollWidth > element.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    const watch = () => {
      observer.observe(element);
      for (const table of element.querySelectorAll('table')) observer.observe(table);
    };
    watch();
    const rewatch = new MutationObserver(() => {
      watch();
      measure();
    });
    rewatch.observe(element, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      rewatch.disconnect();
    };
  }, [element]);

  return { ref: setElement, scrolls };
}
