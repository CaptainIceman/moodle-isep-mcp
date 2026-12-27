/**
 * Date helpers. Moodle returns Unix timestamps (seconds); everything shown to
 * the user is in Europe/Lisbon, including the DST switch.
 */

export const TIME_ZONE = 'Europe/Lisbon';

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  offset: string;
}

const partsFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'longOffset',
});

// Fixed table so output does not depend on the ICU data bundled with Node.
const WEEKDAYS = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'] as const;

export function lisbonParts(date: Date): Parts {
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    partsFormatter.formatToParts(date).find((p) => p.type === type)?.value ?? '';
  // "GMT" (winter) or "GMT+01:00" (summer)
  const tz = get('timeZoneName').replace('GMT', '');
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    second: Number(get('second')),
    offset: tz === '' ? '+00:00' : tz,
  };
}

const pad = (n: number): string => String(n).padStart(2, '0');
const hhmm = (p: Parts): string => `${pad(p.hour)}:${pad(p.minute)}`;

export const fromUnix = (seconds: number): Date => new Date(seconds * 1000);
export const toUnix = (date: Date): number => Math.floor(date.getTime() / 1000);

/** ISO 8601 with the Lisbon offset, e.g. 2026-11-24T23:59:00+00:00. */
export function toLisbonIso(date: Date): string {
  const p = lisbonParts(date);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${hhmm(p)}:${pad(p.second)}${p.offset}`;
}

/** Human date, e.g. "ter, 24/11/2026 às 23:59". */
export function formatLisbon(date: Date): string {
  const p = lisbonParts(date);
  const weekday = WEEKDAYS[new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()];
  return `${weekday}, ${pad(p.day)}/${pad(p.month)}/${p.year} às ${hhmm(p)}`;
}

/** Whole calendar days between two instants, as seen on a Lisbon calendar. */
function calendarDayDiff(from: Date, to: Date): number {
  const a = lisbonParts(from);
  const b = lisbonParts(to);
  return Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000,
  );
}

/**
 * Plain-language time left: "em 25 minutos", "hoje às 18:00",
 * "amanhã às 23:59", "em 3 dias", or "já passou".
 */
export function timeLeft(target: Date, now: Date): string {
  const ms = target.getTime() - now.getTime();
  if (ms < 0) return 'já passou';
  if (ms < 3_600_000) {
    const min = Math.max(1, Math.round(ms / 60_000));
    return min === 1 ? 'em 1 minuto' : `em ${min} minutos`;
  }
  const days = calendarDayDiff(now, target);
  const at = hhmm(lisbonParts(target));
  if (days === 0) return `hoje às ${at}`;
  if (days === 1) return `amanhã às ${at}`;
  return `em ${days} dias`;
}

export type Period =
  'hoje' | 'amanha' | 'esta_semana' | 'proxima_semana' | 'este_mes' | 'intervalo';
export function lisbonRange(now: Date, period: Period, start?: string, end?: string) {
  const { year, month, day } = lisbonParts(now);
  const today = Date.UTC(year, month - 1, day);
  const unit = 86400000;
  let first = today,
    last = today;
  if (period === 'amanha') first = last = today + unit;
  if (period === 'esta_semana' || period === 'proxima_semana') {
    const weekday = (new Date(today).getUTCDay() + 6) % 7;
    first = today + (period === 'esta_semana' ? -weekday : 7 - weekday) * unit;
    last = first + 6 * unit;
  }
  if (period === 'este_mes') {
    first = Date.UTC(year, month - 1, 1);
    last = Date.UTC(year, month, 0);
  }
  if (period === 'intervalo') {
    if (!start || !end || start > end)
      throw new Error('Indica inicio e fim por ordem cronológica.');
    first = Date.parse(start);
    last = Date.parse(end);
    if (last - first >= 90 * unit) throw new Error('O intervalo máximo é de 90 dias.');
  }
  // UTC dates above are civil labels. Convert each boundary independently.
  function midnight(label: number) {
    const offset = lisbonParts(new Date(label)).offset;
    return Date.parse(new Date(label).toISOString().slice(0, 10) + 'T00:00:00' + offset) / 1000;
  }
  return { from: midnight(first), to: midnight(last + unit) - 1 };
}
