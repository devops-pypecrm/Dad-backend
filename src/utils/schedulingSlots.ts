/**
 * Pure slot-generation helpers for the Scheduling module (no DB access).
 * All timezone math uses Intl, so no extra dependency is needed.
 */

export interface Interval { start: string; end: string } // "HH:MM"
export type WeeklyHours = Record<string, Interval[]>;
export interface Override { date: string; intervals: Interval[] }
export interface Busy { start: Date; end: Date; counts?: boolean } // counts=false: blocks time but not the daily limit

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function dtf(tz: string): Intl.DateTimeFormat {
    let f = dtfCache.get(tz);
    if (!f) {
        f = new Intl.DateTimeFormat('en-US', {
            timeZone: tz, hourCycle: 'h23',
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit',
        });
        dtfCache.set(tz, f);
    }
    return f;
}

export function isValidTimezone(tz: string): boolean {
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** Offset (ms) of `tz` from UTC at the given instant. */
function tzOffsetMs(tz: string, at: Date): number {
    const parts = dtf(tz).formatToParts(at);
    const get = (t: string) => Number(parts.find(p => p.type === t)!.value);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** Convert a wall-clock time in `tz` ("YYYY-MM-DD", "HH:MM") to a UTC Date. */
export function zonedToUtc(date: string, time: string, tz: string): Date {
    const [y, m, d] = date.split('-').map(Number);
    const [hh, mm] = time.split(':').map(Number);
    const guess = Date.UTC(y, m - 1, d, hh, mm, 0);
    let t = guess - tzOffsetMs(tz, new Date(guess));
    // second pass handles DST boundaries
    t = guess - tzOffsetMs(tz, new Date(t));
    return new Date(t);
}

/** "YYYY-MM-DD" of an instant as seen in `tz`. */
export function dateInZone(at: Date, tz: string): string {
    const p = dtf(tz).formatToParts(at);
    const g = (t: string) => p.find(x => x.type === t)!.value;
    return `${g('year')}-${g('month')}-${g('day')}`;
}

export function addDays(date: string, n: number): string {
    const [y, m, d] = date.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + n));
    return dt.toISOString().slice(0, 10);
}

function weekday(date: string): number {
    const [y, m, d] = date.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function intervalsForDate(date: string, weekly: WeeklyHours, overrides: Override[] = []): Interval[] {
    const o = overrides.find(x => x.date === date);
    if (o) return o.intervals || [];
    return weekly[String(weekday(date))] || [];
}

export interface SlotOptions {
    from: string;            // "YYYY-MM-DD" in host timezone
    to: string;              // inclusive
    hostTimezone: string;
    weekly: WeeklyHours;
    overrides?: Override[];
    durationMin: number;
    stepMin?: number;        // defaults to duration, capped to [5, 120]
    bufferBeforeMin?: number;
    bufferAfterMin?: number;
    minNoticeMin?: number;
    maxDaysAhead?: number;
    dailyLimit?: number | null;
    busy: Busy[];            // existing bookings/events, UTC
    now?: Date;
}

/** Returns start instants (UTC) of bookable slots, ascending. */
export function generateSlots(o: SlotOptions): Date[] {
    const now = o.now ?? new Date();
    const step = Math.min(120, Math.max(5, o.stepMin ?? o.durationMin));
    const bb = (o.bufferBeforeMin ?? 0) * 60000;
    const ba = (o.bufferAfterMin ?? 0) * 60000;
    const dur = o.durationMin * 60000;
    const earliest = now.getTime() + (o.minNoticeMin ?? 0) * 60000;
    const latest = o.maxDaysAhead != null ? now.getTime() + o.maxDaysAhead * 86400000 : Infinity;
    const out: Date[] = [];

    let day = o.from;
    let guard = 0;
    while (day <= o.to && guard++ < 62) {
        const dayStart = zonedToUtc(day, '00:00', o.hostTimezone).getTime();
        const dayEnd = zonedToUtc(addDays(day, 1), '00:00', o.hostTimezone).getTime();
        const busyToday = o.busy.filter(b => b.start.getTime() < dayEnd && b.end.getTime() > dayStart);
        const countToday = o.dailyLimit ? busyToday.filter(b => b.start.getTime() >= dayStart && b.start.getTime() < dayEnd && b.counts !== false).length : 0;
        if (!o.dailyLimit || countToday < o.dailyLimit) {
            for (const iv of intervalsForDate(day, o.weekly, o.overrides)) {
                const s = zonedToUtc(day, iv.start, o.hostTimezone).getTime();
                const e = zonedToUtc(day, iv.end, o.hostTimezone).getTime();
                for (let t = s; t + dur <= e; t += step * 60000) {
                    if (t < earliest || t > latest) continue;
                    const blockStart = t - bb;
                    const blockEnd = t + dur + ba;
                    const clash = o.busy.some(b => b.start.getTime() < blockEnd && b.end.getTime() > blockStart);
                    if (!clash) out.push(new Date(t));
                }
            }
        }
        day = addDays(day, 1);
    }
    return out;
}

export function slugify(s: string): string {
    return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'meeting';
}
