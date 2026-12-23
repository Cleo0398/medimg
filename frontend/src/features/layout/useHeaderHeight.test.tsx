import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useHeaderHeight } from './useHeaderHeight';

type Callback = (entries: ResizeObserverEntry[], observer: ResizeObserver) => void;

const root = document.documentElement;
const value = () => root.style.getPropertyValue('--header-h');

function Header({ height }: { height: number }) {
  const ref = useHeaderHeight();
  return (
    <header
      ref={(el) => {
        if (el) el.getBoundingClientRect = () => ({ height }) as DOMRect;
        ref(el);
      }}
    />
  );
}

describe('useHeaderHeight', () => {
  const original = globalThis.ResizeObserver;
  let callbacks: Callback[];
  let options: Array<ResizeObserverOptions | undefined>;
  let disconnected: number;

  beforeEach(() => {
    callbacks = [];
    options = [];
    disconnected = 0;
    globalThis.ResizeObserver = class {
      constructor(callback: Callback) {
        callbacks.push(callback);
      }
      observe(_target: Element, option?: ResizeObserverOptions) {
        options.push(option);
      }
      unobserve() {}
      disconnect() {
        disconnected += 1;
      }
    };
  });

  afterEach(() => {
    globalThis.ResizeObserver = original;
    root.style.removeProperty('--header-h');
  });

  it('writes the header height, rounded up, on the document when it mounts', () => {
    render(<Header height={88.4} />);
    expect(value()).toBe('89px');
  });

  it('measures again when the header changes size', () => {
    render(<Header height={88.4} />);
    act(() => {
      const header = document.querySelector('header');
      if (header) header.getBoundingClientRect = () => ({ height: 129 }) as DOMRect;
      callbacks[0]?.([], {} as ResizeObserver);
    });
    expect(value()).toBe('129px');
  });

  it('reads the border box, not the content box that the entry reports', () => {
    render(<Header height={129} />);
    act(() => {
      const entry = { contentRect: { height: 116 } } as ResizeObserverEntry;
      callbacks[0]?.([entry], {} as ResizeObserver);
    });
    expect(value()).toBe('129px');
    expect(options).toEqual([{ box: 'border-box' }]);
  });

  it('removes the value and stops observing when the header goes away', () => {
    const { unmount } = render(<Header height={64} />);
    expect(value()).toBe('64px');
    unmount();
    expect(value()).toBe('');
    expect(disconnected).toBe(1);
  });
});
