import crypto from 'crypto';
import prisma from '../config/prisma';
import { EmailService } from './emailService';
import { SchedulingGoogleService } from './schedulingGoogleService';
import {
    Busy, WeeklyHours, Override, generateSlots, dateInZone, addDays, slugify, isValidTimezone,
} from '../utils/schedulingSlots';

export const DEFAULT_WEEKLY: WeeklyHours = {
    '1': [{ start: '09:00', end: '17:00' }],
    '2': [{ start: '09:00', end: '17:00' }],
    '3': [{ start: '09:00', end: '17:00' }],
    '4': [{ start: '09:00', end: '17:00' }],
    '5': [{ start: '09:00', end: '17:00' }],
};

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function validateWeekly(w: any): WeeklyHours {
    if (!w || typeof w !== 'object') throw new Error('Invalid weekly hours');
    const out: WeeklyHours = {};
    for (const [k, v] of Object.entries(w)) {
        if (!/^[0-6]$/.test(k) || !Array.isArray(v)) throw new Error('Invalid weekly hours');
        out[k] = (v as any[]).map(iv => {
            if (!TIME_RE.test(iv?.start) || !TIME_RE.test(iv?.end) || iv.start >= iv.end) throw new Error('Invalid time range');
            return { start: iv.start, end: iv.end };
        });
    }
    return out;
}

export function validateOverrides(o: any): Override[] {
    if (o == null) return [];
    if (!Array.isArray(o)) throw new Error('Invalid date overrides');
    return o.map(x => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(x?.date)) throw new Error('Invalid override date');
        return { date: x.date, intervals: validateWeekly({ '0': x.intervals || [] })['0'] };
    });
}

export const SchedulingService = {
    async ensureProfile(user: { id: string; firstName: string; lastName: string; organisationId: string }) {
        const existing = await prisma.schedulingProfile.findUnique({ where: { userId: user.id } });
        if (existing) return existing;
        const base = slugify(`${user.firstName}-${user.lastName}`);
        let slug = base;
        for (let i = 0; i < 20; i++) {
            const taken = await prisma.schedulingProfile.findUnique({ where: { slug } });
            if (!taken) break;
            slug = `${base}-${crypto.randomBytes(2).toString('hex')}`;
        }
        return prisma.schedulingProfile.create({
            data: { userId: user.id, organisationId: user.organisationId, slug, weekly: DEFAULT_WEEKLY as any, overrides: [] },
        });
    },

    /** Busy ranges for a host: confirmed bookings (count toward daily limit) + CRM calendar events + Google busy. */
    async busyFor(hostId: string, from: Date, to: Date): Promise<Busy[]> {
        const [bookings, events, google] = await Promise.all([
            prisma.schedulingBooking.findMany({
                where: { hostId, status: 'confirmed', startTime: { lt: to }, endTime: { gt: from } },
                select: { startTime: true, endTime: true, calendarEventId: true },
            }),
            prisma.calendarEvent.findMany({
                where: {
                    createdById: hostId, isDeleted: false, allDay: false,
                    status: { notIn: ['cancelled'] }, startTime: { lt: to }, endTime: { gt: from },
                },
                select: { id: true, startTime: true, endTime: true },
            }),
            SchedulingGoogleService.getBusy(hostId, from, to),
        ]);
        // Bookings create a linked CalendarEvent; don't double count it
        const linked = new Set(bookings.map(b => b.calendarEventId).filter(Boolean) as string[]);
        return [
            ...bookings.map(b => ({ start: b.startTime, end: b.endTime, counts: true })),
            ...events.filter(e => !linked.has(e.id)).map(e => ({ start: e.startTime, end: e.endTime, counts: false })),
            ...google.map(g => ({ ...g, counts: false })),
        ];
    },

    async slotsFor(profile: any, et: any, from: string, to: string): Promise<Date[]> {
        const tz = profile.timezone;
        const rangeStart = new Date(Date.parse(`${addDays(from, -1)}T00:00:00Z`));
        const rangeEnd = new Date(Date.parse(`${addDays(to, 2)}T00:00:00Z`));
        const busy = await this.busyFor(profile.userId, rangeStart, rangeEnd);
        return generateSlots({
            from, to, hostTimezone: tz,
            weekly: profile.weekly as WeeklyHours,
            overrides: (profile.overrides as Override[]) || [],
            durationMin: et.durationMin,
            stepMin: et.slotStepMin ?? undefined,
            bufferBeforeMin: et.bufferBeforeMin, bufferAfterMin: et.bufferAfterMin,
            minNoticeMin: et.minNoticeMin, maxDaysAhead: et.maxDaysAhead,
            dailyLimit: et.dailyLimit, busy,
        });
    },

    /**
     * Books a slot. Re-validates the slot against fresh data and inserts inside a
     * serializable transaction so two simultaneous requests cannot take the same time.
     */
    async book(profile: any, et: any, host: any, p: {
        start: Date; name: string; email: string; phone?: string; notes?: string; timezone: string;
    }) {
        const tz = profile.timezone;
        const day = dateInZone(p.start, tz);
        const valid = await this.slotsFor(profile, et, day, day);
        if (!valid.some(s => s.getTime() === p.start.getTime())) {
            const err: any = new Error('That time is no longer available. Please pick another slot.');
            err.status = 409;
            throw err;
        }
        const end = new Date(p.start.getTime() + et.durationMin * 60000);
        const bb = et.bufferBeforeMin * 60000, ba = et.bufferAfterMin * 60000;

        const booking = await prisma.$transaction(async (tx) => {
            const clash = await tx.schedulingBooking.findFirst({
                where: {
                    hostId: host.id, status: 'confirmed',
                    startTime: { lt: new Date(end.getTime() + ba) }, endTime: { gt: new Date(p.start.getTime() - bb) },
                },
            });
            if (clash) {
                const err: any = new Error('That time was just booked. Please pick another slot.');
                err.status = 409;
                throw err;
            }
            return tx.schedulingBooking.create({
                data: {
                    eventTypeId: et.id, organisationId: et.organisationId, hostId: host.id,
                    inviteeName: p.name, inviteeEmail: p.email, inviteePhone: p.phone || null,
                    notes: p.notes || null, inviteeTimezone: p.timezone,
                    startTime: p.start, endTime: end, token: crypto.randomBytes(24).toString('hex'),
                },
            });
        }, { isolationLevel: 'Serializable' });

        // Best-effort extras: none of these may fail the booking itself.
        let meetUrl: string | null = null;
        let googleEventId: string | null = null;
        if (et.locationType === 'google_meet') {
            try {
                const r = await SchedulingGoogleService.createMeetEvent(host.id, {
                    summary: `${et.title}: ${p.name}`,
                    description: p.notes || undefined,
                    start: p.start, end, attendeeEmail: p.email, attendeeName: p.name,
                });
                if (r) { meetUrl = r.meetUrl; googleEventId = r.eventId; }
            } catch (e) {
                console.warn('[Scheduling] Meet link creation failed', e);
            }
        }

        // Link to an existing lead/contact by email (does not create new CRM records)
        let leadId: string | null = null, contactId: string | null = null;
        try {
            const lead = await prisma.lead.findFirst({
                where: { organisationId: et.organisationId, email: { equals: p.email, mode: 'insensitive' } },
                select: { id: true },
            });
            leadId = lead?.id || null;
            if (!leadId) {
                const contact = await prisma.contact.findFirst({
                    where: { organisationId: et.organisationId, email: { equals: p.email, mode: 'insensitive' } },
                    select: { id: true },
                });
                contactId = contact?.id || null;
            }
        } catch (e) {
            console.warn('[Scheduling] lead/contact lookup failed', e);
        }

        let calendarEventId: string | null = null;
        try {
            const ev = await prisma.calendarEvent.create({
                data: {
                    title: `${et.title}: ${p.name}`,
                    description: p.notes || null,
                    type: 'meeting',
                    externalSync: { source: 'scheduling' },
                    startTime: p.start, endTime: end, timezone: tz,
                    location: et.locationType === 'google_meet' ? (meetUrl || 'Google Meet') : (et.locationDetail || et.locationType),
                    virtualMeeting: meetUrl ? { provider: 'google_meet', url: meetUrl } : undefined,
                    attendees: [{ name: p.name, email: p.email }],
                    leadId, contactId,
                    createdById: host.id, organisationId: et.organisationId,
                },
            });
            calendarEventId = ev.id;
        } catch (e) {
            console.warn('[Scheduling] CRM calendar event creation failed', e);
        }

        const updated = await prisma.schedulingBooking.update({
            where: { id: booking.id },
            data: { meetUrl, googleEventId, leadId, contactId, calendarEventId },
        });

        this.sendConfirmation(updated, et, host).catch(e => console.warn('[Scheduling] confirmation email failed', e));
        return updated;
    },

    whereText(et: any, b: { meetUrl: string | null }): string {
        if (et.locationType === 'google_meet') return b.meetUrl ? `Google Meet: ${b.meetUrl}` : 'Google Meet (link will be shared by your host)';
        if (et.locationType === 'phone') return `Phone call${et.locationDetail ? `: ${et.locationDetail}` : ''}`;
        if (et.locationType === 'in_person') return `In person${et.locationDetail ? `: ${et.locationDetail}` : ''}`;
        return et.locationDetail || 'To be confirmed';
    },

    fmt(d: Date, tz: string): string {
        return new Intl.DateTimeFormat('en-GB', { timeZone: tz, dateStyle: 'full', timeStyle: 'short' }).format(d) + ` (${tz})`;
    },

    manageUrl(token: string): string {
        const base = (process.env.FRONTEND_URL || process.env.CLIENT_URL || '').replace(/\/$/, '');
        return `${base}/booking/${token}`;
    },

    async sendConfirmation(b: any, et: any, host: any) {
        const where = this.whereText(et, b);
        const manage = this.manageUrl(b.token);
        const inviteeHtml = `<p>Hi ${esc(b.inviteeName)},</p>
<p>Your <b>${esc(et.title)}</b> with ${esc(host.firstName)} ${esc(host.lastName)} is confirmed.</p>
<p><b>When:</b> ${esc(this.fmt(b.startTime, b.inviteeTimezone))}<br/><b>Where:</b> ${esc(where)}</p>
<p>Need to change it? <a href="${esc(manage)}">Reschedule or cancel</a>.</p>`;
        await EmailService.sendEmail(b.inviteeEmail, `Confirmed: ${et.title}`, inviteeHtml, b.organisationId, host.id);
        if (host.email) {
            const hostHtml = `<p><b>${esc(b.inviteeName)}</b> (${esc(b.inviteeEmail)}) booked <b>${esc(et.title)}</b>.</p>
<p><b>When:</b> ${esc(this.fmt(b.startTime, 'Asia/Kolkata'))}<br/><b>Where:</b> ${esc(where)}</p>${b.notes ? `<p>Notes: ${esc(b.notes)}</p>` : ''}`;
            await EmailService.sendEmail(host.email, `New booking: ${et.title} with ${b.inviteeName}`, hostHtml, b.organisationId, host.id);
        }
    },

    async cancel(booking: any, reason: string | null, by: 'host' | 'invitee') {
        if (booking.status === 'cancelled') return booking;
        const updated = await prisma.schedulingBooking.update({
            where: { id: booking.id },
            data: { status: 'cancelled', cancelledAt: new Date(), cancelReason: reason },
        });
        if (booking.calendarEventId) {
            await prisma.calendarEvent.update({ where: { id: booking.calendarEventId }, data: { status: 'cancelled' } }).catch(() => undefined);
        }
        if (booking.googleEventId) {
            await SchedulingGoogleService.deleteEvent(booking.hostId, booking.googleEventId).catch(e => console.warn('[Scheduling] google delete failed', e));
        }
        try {
            const [et, host] = await Promise.all([
                prisma.schedulingEventType.findUnique({ where: { id: booking.eventTypeId } }),
                prisma.user.findUnique({ where: { id: booking.hostId }, select: { id: true, email: true, firstName: true, lastName: true } }),
            ]);
            if (et && host) {
                const when = this.fmt(booking.startTime, booking.inviteeTimezone);
                const html = `<p>The <b>${esc(et.title)}</b> scheduled for ${esc(when)} was cancelled by the ${by === 'host' ? 'host' : 'invitee'}.</p>${reason ? `<p>Reason: ${esc(reason)}</p>` : ''}`;
                const to = by === 'host' ? booking.inviteeEmail : host.email;
                if (to) await EmailService.sendEmail(to, `Cancelled: ${et.title}`, html, booking.organisationId, host.id);
            }
        } catch (e) {
            console.warn('[Scheduling] cancel email failed', e);
        }
        return updated;
    },

    /** Cron: email invitees ~24h before the meeting, once. */
    async sendDueReminders() {
        const now = new Date();
        const due = await prisma.schedulingBooking.findMany({
            where: {
                status: 'confirmed', reminderSent: false,
                startTime: { gt: now, lte: new Date(now.getTime() + 24 * 3600000) },
            },
            include: { eventType: true },
            take: 100,
        });
        for (const b of due) {
            const claimed = await prisma.schedulingBooking.updateMany({ where: { id: b.id, reminderSent: false }, data: { reminderSent: true } });
            if (claimed.count === 0) continue;
            try {
                const host = await prisma.user.findUnique({ where: { id: b.hostId }, select: { id: true, firstName: true, lastName: true, email: true } });
                if (!host) continue;
                const html = `<p>Reminder: your <b>${esc(b.eventType.title)}</b> with ${esc(host.firstName)} ${esc(host.lastName)} is coming up.</p>
<p><b>When:</b> ${esc(this.fmt(b.startTime, b.inviteeTimezone))}<br/><b>Where:</b> ${esc(this.whereText(b.eventType, b))}</p>
<p><a href="${esc(this.manageUrl(b.token))}">Reschedule or cancel</a></p>`;
                await EmailService.sendEmail(b.inviteeEmail, `Reminder: ${b.eventType.title}`, html, b.organisationId, host.id);
            } catch (e) {
                console.warn('[Scheduling] reminder failed for', b.id, e);
            }
        }
    },
};
export { isValidTimezone, slugify };
