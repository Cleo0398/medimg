import { describe, expect, it } from 'vitest';
import type { WorkerDto } from '@/api/types';
import {
  bytesToGb,
  GIB,
  gbToBytes,
  parseGb,
  parseThreads,
  threadsMax,
  workerState,
} from './resources';

describe('parseGb', () => {
  it('accepts both decimal marks', () => {
    expect(parseGb('0,5')).toBe(0.5);
    expect(parseGb('0.5')).toBe(0.5);
    expect(parseGb(' 6 ')).toBe(6);
    expect(parseGb('64')).toBe(64);
  });

  it('reads an empty field as off', () => {
    expect(parseGb('')).toBeNull();
    expect(parseGb('   ')).toBeNull();
  });

  it('rejects values out of range, with more decimals, or not a number', () => {
    for (const bad of [
      '0.4',
      '64.1',
      '65',
      '1.25',
      '1,25',
      'abc',
      '-1',
      '0',
      '1e1',
      '1.',
      '.5',
      '1,2,3',
    ]) {
      expect(parseGb(bad), bad).toBe('invalid');
    }
  });
});

describe('gb and bytes', () => {
  it('converts with 1024^3 bytes per GB', () => {
    expect(GIB).toBe(1073741824);
    expect(gbToBytes(0.5)).toBe(536870912);
    expect(gbToBytes(6)).toBe(6442450944);
    expect(gbToBytes(64)).toBe(68719476736);
  });

  it('shows at most one decimal, in the decimal mark of the language', () => {
    expect(bytesToGb(6442450944, 'en')).toBe('6');
    expect(bytesToGb(6764573491, 'en')).toBe('6.3');
    expect(bytesToGb(536870912, 'en')).toBe('0.5');
    expect(bytesToGb(536870912, 'vi')).toBe('0,5');
  });

  it('the shown text parses back to the same bytes for a value typed in the form', () => {
    expect(gbToBytes(parseGb(bytesToGb(536870912, 'vi')) as number)).toBe(536870912);
  });
});

describe('workerState', () => {
  it('knows the waiting state', () => {
    expect(workerState('waitingForMemory')).toBe('waitingForMemory');
    expect(workerState('nope')).toBe('unknown');
  });
});

function worker(role: 'ai' | 'ingest', limitCores: number | null): WorkerDto {
  return { role, cpu: { usedCores: null, limitCores } } as WorkerDto;
}

describe('threadsMax', () => {
  it('takes the largest limit among AI workers, rounded up', () => {
    expect(threadsMax([worker('ai', 3), worker('ai', 2.5)])).toEqual({ max: 3, known: true });
    expect(threadsMax([worker('ai', 2.5)])).toEqual({ max: 3, known: true });
  });

  it('ignores ingest workers and workers without a limit', () => {
    expect(threadsMax([worker('ingest', 8), worker('ai', 2), worker('ai', null)])).toEqual({
      max: 2,
      known: true,
    });
  });

  it('falls back to 64 when no AI worker reports its cores', () => {
    expect(threadsMax([])).toEqual({ max: 64, known: false });
    expect(threadsMax([worker('ingest', 8), worker('ai', null)])).toEqual({
      max: 64,
      known: false,
    });
  });

  it('never goes above 64', () => {
    expect(threadsMax([worker('ai', 100)])).toEqual({ max: 64, known: true });
  });
});

describe('parseThreads', () => {
  it('reads whole numbers up to the max', () => {
    expect(parseThreads('2', 3)).toBe(2);
    expect(parseThreads(' 3 ', 3)).toBe(3);
  });

  it('reads an empty field as all cores', () => {
    expect(parseThreads('', 3)).toBeNull();
    expect(parseThreads('  ', 3)).toBeNull();
  });

  it('rejects anything else', () => {
    for (const bad of ['0', '-1', '1.5', '1,5', 'abc', '1e1']) {
      expect(parseThreads(bad, 3)).toBe('invalid');
    }
    expect(parseThreads('4', 3)).toBe('invalid');
  });
});
