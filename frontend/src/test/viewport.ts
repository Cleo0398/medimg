import { act } from '@testing-library/react';

/**
 * Makes `window.matchMedia` answer for a window `width` px wide: every `min-width` and `max-width`
 * part of a query is compared with the width, any other part is false. The `change` listeners are
 * kept, so `resize` can tell them about a new width. Call `restore` after the test.
 */
export function windowOf(initialWidth: number) {
  const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  let width = initialWidth;
  type Listener = (event: { matches: boolean; media: string }) => void;
  const known = new Map<string, { listeners: Set<Listener>; was: boolean }>();

  const answer = (query: string) =>
    query.split(/\s+and\s+/).every((part) => {
      const found = /^\(\s*(min|max)-width:\s*([\d.]+)px\s*\)$/.exec(part.trim());
      if (!found) return false;
      const limit = Number(found[2]);
      return found[1] === 'min' ? width >= limit : width <= limit;
    });

  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => {
      let entry = known.get(query);
      if (!entry) {
        entry = { listeners: new Set(), was: answer(query) };
        known.set(query, entry);
      }
      const { listeners } = entry;
      return {
        get matches() {
          return answer(query);
        },
        media: query,
        onchange: null,
        addEventListener: (_type: string, listener: Listener) => listeners.add(listener),
        removeEventListener: (_type: string, listener: Listener) => listeners.delete(listener),
        addListener: (listener: Listener) => listeners.add(listener),
        removeListener: (listener: Listener) => listeners.delete(listener),
        dispatchEvent: () => false,
      };
    },
  });

  return {
    /** Sets a new width and tells the listeners of every query whose answer changed. */
    resize(next: number) {
      width = next;
      act(() => {
        for (const [query, entry] of known) {
          const now = answer(query);
          if (now === entry.was) continue;
          entry.was = now;
          entry.listeners.forEach((listener) => listener({ matches: now, media: query }));
        }
      });
    },
    restore() {
      if (original) Object.defineProperty(window, 'matchMedia', original);
    },
  };
}
