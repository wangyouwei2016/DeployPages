import { describe, it, expect } from 'vitest';
import { toIsoUtc } from './time.js';

describe('toIsoUtc', () => {
  it('treats SQLite datetime (UTC, no marker) as UTC', () => {
    // 06:00:00 UTC must stay 06:00:00Z, not be shifted by the local offset.
    expect(toIsoUtc('2026-10-30 06:00:00')).toBe('2026-10-30T06:00:00.000Z');
  });

  it('normalizes existing ISO strings with Z', () => {
    expect(toIsoUtc('2026-10-30T06:00:00.000Z')).toBe('2026-10-30T06:00:00.000Z');
  });

  it('normalizes ISO strings with a numeric offset', () => {
    expect(toIsoUtc('2026-10-30T14:00:00+08:00')).toBe('2026-10-30T06:00:00.000Z');
  });

  it('handles SQLite datetime with milliseconds', () => {
    expect(toIsoUtc('2026-10-30 06:00:00.123')).toBe('2026-10-30T06:00:00.123Z');
  });

  it('returns null for empty values', () => {
    expect(toIsoUtc(null)).toBeNull();
    expect(toIsoUtc(undefined)).toBeNull();
    expect(toIsoUtc('')).toBeNull();
  });

  it('returns the original value when unparseable', () => {
    expect(toIsoUtc('not-a-date')).toBe('not-a-date');
  });

  it('never throws for non-string input (defensive)', () => {
    // Regression: passing a SQLite row object must not throw inside a request handler.
    expect(toIsoUtc({ created_at: '2026-10-30 06:00:00' } as any)).toBeNull();
    expect(toIsoUtc(123 as any)).toBeNull();
  });
});
