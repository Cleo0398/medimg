import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { stubToolbarSize } from '@/test/toolbarSize';
import { BAR_LADDER } from './toolbarMode';
import { useToolbarMode } from './useToolbarMode';

/** A bar whose element is replaced when `swapped` changes, as the CT bar is across 576 px. */
function Probe() {
  const ref = useRef<HTMLDivElement>(null);
  const [swapped, setSwapped] = useState(false);
  const { level } = useToolbarMode(ref, { ladder: BAR_LADDER });
  const className = `viewer-bar viewer-bar--${level}`;
  return (
    <>
      <button type="button" onClick={() => setSwapped(true)}>
        swap
      </button>
      {swapped ? (
        <div key="b" ref={ref} className={className} data-testid="bar" />
      ) : (
        <div key="a" ref={ref} className={className} data-testid="bar" />
      )}
    </>
  );
}

describe('useToolbarMode', () => {
  let size: ReturnType<typeof stubToolbarSize> | null = null;
  afterEach(() => {
    size?.restore();
    size = null;
  });

  it('follows the box when its element is replaced', async () => {
    size = stubToolbarSize(900, {}, { inline: 700, compact: 500 });
    render(<Probe />);
    expect(screen.getByTestId('bar')).toHaveClass('viewer-bar--inline');

    await userEvent.click(screen.getByRole('button', { name: 'swap' }));
    act(() => undefined);
    size.resize(600);

    expect(screen.getByTestId('bar')).toHaveClass('viewer-bar--compact');
  });
});
