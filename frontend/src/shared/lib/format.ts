/** Formatting helpers shared by features. Locale follows the active UI language. */
import { dayInZone } from './appToday';
import {
  DURATION_WORDS,
  listSeparator,
  localeTag,
  MILLISECONDS,
  usesExplicitDateFields,
} from './locale';

const NO_BREAK_SPACE = '\u00a0';
const WORD_JOINER = '\u2060';
const DATE_FIELDS: ReadonlySet<string> = new Set(['year', 'month', 'day']);

/**
 * The text of a formatted date with the spaces inside the date made no-break: a space between two
 * date fields (Korean writes "2026. 12. 21.") must not be a place to break the line. The space
 * between the date and the time stays ordinary, so that is the one place a line may break.
 */
function joinParts(parts: Intl.DateTimeFormatPart[]): string {
  return parts
    .map((part, i) => {
      if (part.type !== 'literal') return part.value;
      const between =
        DATE_FIELDS.has(parts[i - 1]?.type ?? '') && DATE_FIELDS.has(parts[i + 1]?.type ?? '');
      return between ? part.value.replaceAll(' ', NO_BREAK_SPACE) : part.value;
    })
    .join('');
}

export function formatDateTime(iso: string | null | undefined, locale: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return joinParts(
    new Intl.DateTimeFormat(localeTag(locale), {
      ...(usesExplicitDateFields(locale) ? EXPLICIT_DATE_TIME : SHORT_DATE_TIME),
      hourCycle: 'h23',
    }).formatToParts(date),
  );
}

/** Japanese and Korean read the short date style with a two-digit year, so they spell the fields. */
const EXPLICIT_DATE_TIME: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
};
const SHORT_DATE_TIME: Intl.DateTimeFormatOptions = { dateStyle: 'short', timeStyle: 'short' };

/** The time of day with seconds, on a 24-hour clock whatever the language. */
export function formatClockTime(epochMs: number, language: string): string {
  return new Intl.DateTimeFormat(localeTag(language), {
    timeStyle: 'medium',
    hourCycle: 'h23',
  }).format(epochMs);
}

/** RFC 4122 v4 UUID (used for Idempotency-Key). */
export function newUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback for non-secure contexts (e.g. plain http on a LAN IP).
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Triggers a browser download of `blob`. */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * A model score from 0 to 1 with two decimals, cut toward zero (0.4999 reads "0.49", never "0.50")
 * and written with the decimal sign of the language ("0.87", "0,87").
 */
export function formatScore(value: number, language: string): string {
  const cut = Math.floor(value * 100 + 1e-9) / 100;
  return new Intl.NumberFormat(localeTag(language), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cut);
}

/** A voxel or pixel spacing in millimetres, with the decimal sign of the language ("1,50 × 1,50 mm"). */
export function formatSpacing(values: readonly number[], digits: number, language: string): string {
  const format = new Intl.NumberFormat(localeTag(language), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return `${values.map((v) => format.format(v)).join(' × ')} mm`;
}

/** Volume in millilitres: one decimal under 10 ml, whole millilitres above ("1,520 ml"). */
export function formatVolumeMl(ml: number, language: string): string {
  const digits = Math.abs(ml) < 10 ? 1 : 0;
  const value = new Intl.NumberFormat(localeTag(language), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(ml);
  return `${value} ml`;
}

/** LPS millimetres, one decimal: "12.3, -4.0, 101.5". */
export function formatPoint(point: readonly number[], language: string): string {
  const format = new Intl.NumberFormat(localeTag(language), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return point.map((v) => format.format(Math.abs(v) < 0.05 ? 0 : v)).join(listSeparator(language));
}

/** Integer or decimal count in the UI language ("1.234" in Vietnamese, "1,234" in English). */
export function formatNumber(
  value: number,
  language: string,
  maximumFractionDigits = 0,
  minimumFractionDigits = 0,
): string {
  return new Intl.NumberFormat(localeTag(language), {
    minimumFractionDigits,
    maximumFractionDigits,
  }).format(value);
}

/** Bytes in binary units: "512 MB", "4.7 GB" ("4,7 GB" in Vietnamese); null gives a dash. */
export function formatBytes(bytes: number | null | undefined, language: string): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${formatNumber(value, language, unit >= 3 ? 1 : 0)} ${units[unit]}`;
}

/** 0..1 → "87.3%" / "87,3%"; null → "—". */
export function formatRate(fraction: number | null | undefined, language: string): string {
  if (fraction === null || fraction === undefined || Number.isNaN(fraction)) return '—';
  return new Intl.NumberFormat(localeTag(language), {
    style: 'percent',
    maximumFractionDigits: 1,
  }).format(fraction);
}

/**
 * A run time: "812 ms" under a second, seconds with one decimal under a minute ("2.2 s"), minutes
 * and whole seconds under an hour ("1 min 35 s"), then hours and whole minutes. The value is
 * rounded before the unit is chosen, so 999.6 ms is "1.0 s" and 59.96 s is "1 min". A part that is
 * zero is left out; null gives "—".
 */
export function formatDurationMs(ms: number | null | undefined, language: string): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—';
  const words = DURATION_WORDS[language] ?? DURATION_WORDS['en']!;
  const whole = (n: number) => formatNumber(n, language);
  const unit = (n: number, word: string) => `${whole(n)}${words.gap}${word}`;
  const join = (parts: string[]) => parts.join(words.partGap);

  if (Math.round(ms) < 1000) return `${whole(Math.max(0, Math.round(ms)))}${MILLISECONDS}`;
  const tenths = Math.round(ms / 100);
  if (tenths < 600) {
    return `${formatNumber(tenths / 10, language, 1, 1)}${words.gap}${words.s}`;
  }
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return join([unit(minutes, words.min), ...(seconds > 0 ? [unit(seconds, words.s)] : [])]);
  }
  const totalMinutes = Math.round(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return join([unit(hours, words.h), ...(minutes > 0 ? [unit(minutes, words.min)] : [])]);
}

/**
 * A calendar day `YYYY-MM-DD` (no time zone: the server already counted it in its zone), read as
 * a local date so it never shifts by a day in a time zone west of UTC.
 */
export function formatDay(
  day: string,
  language: string,
  style: 'short' | 'medium' = 'short',
): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return joinParts(
    new Intl.DateTimeFormat(localeTag(language), {
      day: '2-digit',
      month: '2-digit',
      ...(style === 'medium' ? { year: 'numeric' } : {}),
    }).formatToParts(date),
  );
}

/**
 * When something started, read in `zone` (the server's `APP_ZONE`): the time alone when that day
 * in the zone is today there, else the short date and the time ("01/12, 14:05" in Vietnamese,
 * "1 Dec, 14:05" in English). The date and time are joined by hand because Vietnamese puts the
 * time first.
 */
export function formatSinceInZone(
  iso: string | null | undefined,
  zone: string,
  language: string,
  now: Date = new Date(),
): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const locale = localeTag(language);
  const time = new Intl.DateTimeFormat(locale, {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  if (dayInZone(zone, date) === dayInZone(zone, now)) return time;
  const day =
    language === 'vi'
      ? new Intl.DateTimeFormat(localeTag('en'), {
          timeZone: zone,
          day: '2-digit',
          month: '2-digit',
        }).format(date)
      : shortDay(date, zone, language);
  return `${day}, ${time}`;
}

/**
 * "1 Dec", "12월 1일" or "12月1日", whole: the spaces are no-break, and Japanese, which has none to
 * hold, gets a word joiner between its characters.
 */
function shortDay(date: Date, zone: string, language: string): string {
  const text = joinParts(
    new Intl.DateTimeFormat(localeTag(language), {
      timeZone: zone,
      day: 'numeric',
      month: 'short',
    }).formatToParts(date),
  );
  return language === 'ja' ? Array.from(text).join(WORD_JOINER) : text;
}
