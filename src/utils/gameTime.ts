import { formatLocalISODate, scheduledDateFromOption } from './gameDate.ts';

/** Existing Create Game quick-select times. Custom times use the same label format. */
export const PRESET_GAME_TIMES = [
  '4:00 PM',
  '5:00 PM',
  '6:00 PM',
  '7:00 PM',
  '8:00 PM',
  '9:00 PM',
] as const;

export type PresetGameTime = (typeof PRESET_GAME_TIMES)[number];
export type DateOption = 'Today' | 'Tomorrow' | 'This Weekend';

export const GAME_TIME_MINUTE_STEP = 5;
export const DEFAULT_GAME_TIME_LABEL = '6:00 PM';

const TIME_LABEL = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i;

export function isPresetGameTime(label: string): label is PresetGameTime {
  return (PRESET_GAME_TIMES as readonly string[]).includes(label);
}

/** Format a local Date as the stored game time label, e.g. `6:00 PM`. */
export function formatGameTimeLabel(date: Date): string {
  const hours24 = date.getHours();
  const minutes = date.getMinutes();
  const period = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  return `${hours12}:${String(minutes).padStart(2, '0')} ${period}`;
}

/** Parse `h:mm AM/PM` into 24-hour clock parts. */
export function parseGameTimeLabel(
  label: string
): { hours24: number; minutes: number } | null {
  const match = TIME_LABEL.exec(label.trim());
  if (!match) return null;

  const hours12 = Number(match[1]);
  const minutes = Number(match[2]);
  const period = match[3].toUpperCase();
  if (!Number.isInteger(hours12) || hours12 < 1 || hours12 > 12) return null;
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 59) return null;

  let hours24 = hours12 % 12;
  if (period === 'PM') hours24 += 12;
  return { hours24, minutes };
}

/** Snap a picker value to the nearest five-minute increment. */
export function snapDateToFiveMinutes(date: Date): Date {
  const snapped = new Date(date.getTime());
  const nearest = Math.round(snapped.getMinutes() / GAME_TIME_MINUTE_STEP) * GAME_TIME_MINUTE_STEP;
  if (nearest === 60) {
    snapped.setHours(snapped.getHours() + 1, 0, 0, 0);
  } else {
    snapped.setMinutes(nearest, 0, 0);
  }
  return snapped;
}

export function timeLabelToDateOnDay(isoDate: string, timeLabel: string): Date | null {
  const parsed = parseGameTimeLabel(timeLabel);
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!parsed || !day) return null;
  return new Date(
    Number(day[1]),
    Number(day[2]) - 1,
    Number(day[3]),
    parsed.hours24,
    parsed.minutes,
    0,
    0
  );
}

export function scheduledDateTime(
  dateOption: DateOption,
  timeLabel: string,
  now: Date = new Date()
): Date | null {
  return timeLabelToDateOnDay(scheduledDateFromOption(dateOption, now), timeLabel);
}

/** True when the scheduled local date and time is not strictly in the future. */
export function isScheduledGameInPast(
  dateOption: DateOption,
  timeLabel: string,
  now: Date = new Date()
): boolean {
  const scheduled = scheduledDateTime(dateOption, timeLabel, now);
  if (!scheduled) return true;
  return scheduled.getTime() <= now.getTime();
}

/** Next five-minute slot strictly after `now`. May roll into the next day. */
export function nextFiveMinuteFutureTime(now: Date = new Date()): Date {
  const next = new Date(now.getTime());
  next.setSeconds(0, 0);
  const minutes = next.getMinutes();
  const remainder = minutes % GAME_TIME_MINUTE_STEP;
  const add = remainder === 0 ? GAME_TIME_MINUTE_STEP : GAME_TIME_MINUTE_STEP - remainder;
  next.setMinutes(minutes + add);
  return next;
}

/**
 * Keep the existing 6:00 PM default when it is still in the future.
 * Otherwise use the next five-minute future time on the selected day.
 */
export function defaultGameTimeLabel(
  dateOption: DateOption,
  now: Date = new Date()
): string {
  if (!isScheduledGameInPast(dateOption, DEFAULT_GAME_TIME_LABEL, now)) {
    return DEFAULT_GAME_TIME_LABEL;
  }

  const next = nextFiveMinuteFutureTime(now);
  const selectedDay = scheduledDateFromOption(dateOption, now);
  if (formatLocalISODate(next) === selectedDay) {
    return formatGameTimeLabel(next);
  }

  // No five-minute slot remains on this day. Create Game still rejects a past time.
  return formatGameTimeLabel(now);
}

/** Clamp a chosen label forward when Today would otherwise be in the past. */
export function clampGameTimeLabel(
  dateOption: DateOption,
  timeLabel: string,
  now: Date = new Date()
): string {
  if (!isScheduledGameInPast(dateOption, timeLabel, now)) return timeLabel;
  const fallback = defaultGameTimeLabel(dateOption, now);
  return isScheduledGameInPast(dateOption, fallback, now) ? timeLabel : fallback;
}
