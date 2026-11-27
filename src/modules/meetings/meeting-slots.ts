import type { MeetingWindowDto } from "./meetings.dto";

export const DAY = 86_400_000;
export const MINUTE = 60_000;
export const HORIZON = 90 * DAY;
export const BOLIVIA = "America/La_Paz";

const dayFormatter = new Intl.DateTimeFormat("en-CA", { timeZone: BOLIVIA, year: "numeric", month: "2-digit", day: "2-digit" });
const dateTimeFormatter = new Intl.DateTimeFormat("es-BO", { timeZone: BOLIVIA, dateStyle: "long", timeStyle: "short" });

export const meetingDay = (date: Date) => dayFormatter.format(date);
export const meetingTimeLabel = (date: Date) => `${dateTimeFormatter.format(date)} (Bolivia)`;
export const dayStart = (date: string) => new Date(`${date}T00:00:00-04:00`).getTime();
export const clockMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

export function availableSlots(
  date: string,
  duration: number,
  windows: MeetingWindowDto[],
  blocked: string[],
  busy: { startsAt: Date; endsAt: Date }[],
  now: number,
) {
  const midnight = dayStart(date);
  if (midnight + DAY <= now || midnight > now + HORIZON || blocked.includes(date)) return [];
  const weekday = new Date(midnight).getUTCDay();
  const slots: { startsAt: Date; endsAt: Date }[] = [];
  for (const { day, start, end } of windows) {
    if (day !== weekday) continue;
    for (let minute = clockMinutes(start); minute + duration <= clockMinutes(end); minute += duration) {
      const startsAt = new Date(midnight + minute * MINUTE);
      const endsAt = new Date(startsAt.getTime() + duration * MINUTE);
      if (startsAt.getTime() <= now || startsAt.getTime() > now + HORIZON) continue;
      if (!busy.some(item => item.startsAt < endsAt && item.endsAt > startsAt)) slots.push({ startsAt, endsAt });
    }
  }
  return slots.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

/** Horario que se ofrece mientras el anunciante no configure el suyo: lunes a viernes y sábado por la mañana (hora de Bolivia). */
export const DEFAULT_SCHEDULE = {
  duration: 30,
  blockedDates: [] as string[],
  windows: [
    ...[1, 2, 3, 4, 5].flatMap((day) => [{ day, start: "09:00", end: "13:00" }, { day, start: "15:00", end: "18:00" }]),
    { day: 6, start: "09:00", end: "13:00" },
  ] as MeetingWindowDto[],
};
