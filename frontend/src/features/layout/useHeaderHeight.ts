import { useCallback, useLayoutEffect, useState } from 'react';

const PROPERTY = '--header-h';

/**
 * Publishes the height of the sticky header as `--header-h` on the document, for the scroll
 * padding that keeps a focused control clear of it. Below 576 px the header wraps to a height that
 * depends on the language and the length of the account name, so the height is measured, not
 * written per breakpoint. It is the border box (padding and border included) that covers the page,
 * so that is what is read, on every change of size. Put the returned ref on the header; the value
 * is removed when the header goes away.
 */
export function useHeaderHeight() {
  const [element, setElement] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!element) return;
    const root = document.documentElement;
    const measure = () =>
      root.style.setProperty(PROPERTY, `${Math.ceil(element.getBoundingClientRect().height)}px`);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return () => root.style.removeProperty(PROPERTY);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element, { box: 'border-box' });
    return () => {
      observer.disconnect();
      root.style.removeProperty(PROPERTY);
    };
  }, [element]);

  return useCallback((node: HTMLElement | null) => setElement(node), []);
}
