/**
 * SQLite's `datetime('now')` stores UTC time as a naive string,
 * e.g. "2026-10-30 06:00:00" (no timezone marker).
 *
 * `new Date("2026-10-30 06:00:00")` in JavaScript treats that string as
 * *local* time, which shifts the displayed value by the local UTC offset
 * (8 hours in zh-CN). Normalizing to ISO-8601 UTC with a trailing `Z`
 * makes the timezone explicit so every consumer parses it correctly.
 */
export function toIsoUtc(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value === '') return null;
  // Already ISO-8601 with timezone info (e.g. from `new Date().toISOString()`).
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(value)) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? value : d.toISOString();
  }
  // SQLite "YYYY-MM-DD HH:MM:SS" (or with ".SSS" / "T" separator) → treat as UTC.
  const normalized = value.includes('T') ? value : value.replace(' ', 'T');
  const d = new Date(`${normalized}Z`);
  return Number.isNaN(d.getTime()) ? value : d.toISOString();
}
