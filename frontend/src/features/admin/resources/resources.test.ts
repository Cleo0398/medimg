import { describe, expect, it } from 'vitest';
import { bytesToGb, GIB, gbToBytes, parseGb, workerState } from './resources';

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
