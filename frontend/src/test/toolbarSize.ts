import { act } from '@testing-library/react';

type Level = 'inline' | 'compact' | 'more' | 'wrap';

/**
 * Gives every `role="toolbar"` a box in jsdom, which has no layout: `clientWidth` is `width`, and
 * `scrollWidth` is the width the toolbar's current layout needs (`needs[level]`, or `barNeeds` for
 * a `.viewer-bar`) when that is more,
 * as a row that overflows reports. The layout is read from the `viewer-toolbar--<level>` class.
 * Returns `resize` to change the width and notify the observers, `setNeeds`, and `restore`.
 */
export function stubToolbarSize(
  width: number,
  initialNeeds: Partial<Record<Level, number>>,
  initialBarNeeds: Partial<Record<Level, number>> = {},
) {
  let current = width;
  let needs = initialNeeds;
  const barNeeds = initialBarNeeds;
  const isBar = (el: Element) => el.classList.contains('viewer-bar');
  const isToolbar = (el: Element) => el.getAttribute('role') === 'toolbar' || isBar(el);
  const levelOf = (el: Element) =>
    (['inline', 'compact', 'more', 'wrap'] as const).find((l) =>
      el.classList.contains(`${isBar(el) ? 'viewer-bar' : 'viewer-toolbar'}--${l}`),
    );
  const proto = HTMLElement.prototype;
  const client = Object.getOwnPropertyDescriptor(proto, 'clientWidth');
  const scroll = Object.getOwnPropertyDescriptor(proto, 'scrollWidth');
  Object.defineProperty(proto, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return isToolbar(this) ? current : 0;
    },
  });
  Object.defineProperty(proto, 'scrollWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (!isToolbar(this)) return 0;
      const level = levelOf(this);
      return Math.max(current, (level && (isBar(this) ? barNeeds : needs)[level]) || 0);
    },
  });

  const original = globalThis.ResizeObserver;
  const observers = new Set<{ targets: Set<Element>; callback: ResizeObserverCallback }>();
  globalThis.ResizeObserver = class {
    private readonly entry: { targets: Set<Element>; callback: ResizeObserverCallback };
    constructor(callback: ResizeObserverCallback) {
      this.entry = { targets: new Set(), callback };
    }
    observe(target: Element): void {
      if (!isToolbar(target)) return;
      this.entry.targets.add(target);
      observers.add(this.entry);
    }
    unobserve(target: Element): void {
      this.entry.targets.delete(target);
    }
    disconnect(): void {
      observers.delete(this.entry);
    }
  };

  return {
    /** `times` > 1 notifies again before React has drawn the first change. */
    resize(next: number, times = 1) {
      current = next;
      act(() => {
        for (let i = 0; i < times; i += 1) {
          for (const { targets, callback } of observers) {
            // A browser reports only boxes that are still in the page.
            if (Array.from(targets).some((target) => target.isConnected)) {
              callback([], {} as ResizeObserver);
            }
          }
        }
      });
    },
    /** Changes what each layout needs, as another language's copy would. */
    setNeeds(next: Partial<Record<Level, number>>) {
      needs = next;
    },
    restore() {
      if (client) Object.defineProperty(proto, 'clientWidth', client);
      else delete (proto as unknown as Record<string, unknown>).clientWidth;
      if (scroll) Object.defineProperty(proto, 'scrollWidth', scroll);
      else delete (proto as unknown as Record<string, unknown>).scrollWidth;
      globalThis.ResizeObserver = original;
    },
  };
}
