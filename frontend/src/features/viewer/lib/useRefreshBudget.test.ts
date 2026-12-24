import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useRefreshBudget } from './useRefreshBudget';

describe('useRefreshBudget', () => {
  it('returns what the refetch returned three times, then nothing without calling it', () => {
    const { result } = renderHook(() => useRefreshBudget());
    const refetch = vi.fn(() => 'fresh');
    expect(result.current.spend(refetch)).toBe('fresh');
    expect(result.current.spend(refetch)).toBe('fresh');
    expect(result.current.spend(refetch)).toBe('fresh');
    expect(result.current.spend(refetch)).toBeUndefined();
    expect(refetch).toHaveBeenCalledTimes(3);
  });

  it('gives three more after a reset', () => {
    const { result } = renderHook(() => useRefreshBudget());
    const refetch = vi.fn(() => 1);
    for (let n = 0; n < 4; n += 1) result.current.spend(refetch);
    result.current.reset();
    expect(result.current.spend(refetch)).toBe(1);
    expect(refetch).toHaveBeenCalledTimes(4);
  });
});
