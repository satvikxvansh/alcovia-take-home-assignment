const { TIMEZONE } = require('../config');

const TZ_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|([+-])(\d{2}):(\d{2}))$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DMY_DATE_RE = /^(\d{2})\/(\d{2})\/(\d{4})$/;

function isValidCalendarDate(year, month, day) {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Parse a timezone-aware ISO-8601 datetime string into epoch milliseconds.
 * Rejects naive datetimes (without Z or ±HH:MM), invalid calendar dates/times,
 * and out-of-range timezone offsets.
 */
function parseTimestamp(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = TZ_DATETIME_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;

  if (!isValidCalendarDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  if (match[7] !== 'Z') {
    const offH = Number(match[9]);
    const offM = Number(match[10]);
    if (offM > 59) return null;
    if (offH > 14 || (offH === 14 && offM > 0)) return null;
  }

  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Parse a date string in YYYY-MM-DD or DD/MM/YYYY format into UTC midnight ms.
 */
function parseProgressDate(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();

  let year, month, day;
  let match = ISO_DATE_RE.exec(trimmed);
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else {
    match = DMY_DATE_RE.exec(trimmed);
    if (!match) return null;
    day = Number(match[1]);
    month = Number(match[2]);
    year = Number(match[3]);
  }

  if (!isValidCalendarDate(year, month, day)) return null;
  return Date.UTC(year, month - 1, day);
}

const istFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Extract { year, month, day } in Asia/Kolkata for an epoch ms timestamp.
 */
function getIstDateParts(ms) {
  const parts = istFormatter.formatToParts(new Date(ms));
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  return { year: map.year, month: map.month, day: map.day };
}

/**
 * Winter break is December 30 through January 3, inclusive (in Asia/Kolkata).
 */
function isWinterBreak(ms) {
  const { month, day } = getIstDateParts(ms);
  return (month === 12 && day >= 30) || (month === 1 && day <= 3);
}

/**
 * Check whether the half-open interval [startMs, endMs) overlaps any winter-break
 * interval [YYYY-12-30T00:00:00+05:30, (YYYY+1)-01-04T00:00:00+05:30) in Asia/Kolkata.
 */
function overlapsWinterBreak(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return false;
  }
  const startYear = getIstDateParts(startMs).year;
  const endYear = getIstDateParts(endMs).year;
  for (let year = startYear - 1; year <= endYear; year += 1) {
    const breakStartMs = Date.parse(`${year}-12-30T00:00:00+05:30`);
    const breakEndMs = Date.parse(`${year + 1}-01-04T00:00:00+05:30`);
    if (startMs < breakEndMs && breakStartMs < endMs) {
      return true;
    }
  }
  return false;
}

function getIstYearMonth(ms) {
  const { year, month } = getIstDateParts(ms);
  return `${year}-${String(month).padStart(2, '0')}`;
}

module.exports = {
  parseTimestamp,
  parseProgressDate,
  getIstDateParts,
  isWinterBreak,
  overlapsWinterBreak,
  getIstYearMonth,
};
