import { Request, Response } from 'express';
import prisma from '../config/prisma';
import { SchedulingService } from '../services/schedulingService';
import { isValidTimezone, dateInZone, addDays } from '../utils/schedulingSlots';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function fail(res: Response, e: any, fallback: string) {
    if (e?.status) return res.status(e.status).json({ message: e.message });
    console.error('[SchedulingPublic]', e);
    return res.status(500).json({ message: fallback });
}

async function resolve(hostSlug: string, eventSlug?: string) {
    const profile = await prisma.schedulingProfile.findUnique({ where: { slug: hostSlug } });
    if (!profile) return null;
    const host = await prisma.user.findFirst({
        where: { id: profile.userId, isActive: true },
        select: { id: true, firstName: true, lastName: true, email: true, profileImage: true },
    });
    if (!host) return null;
    if (!eventSlug) return { profile, host, et: null as any };
    const et = await prisma.schedulingEventType.findFirst({ where: { userId: host.id, slug: eventSlug, isActive: true } });
    if (!et) return null;
    return { profile, host, et };
}

const publicEt = (et: any) => ({
    title: et.title, slug: et.slug, description: et.description, durationMin: et.durationMin,
    locationType: et.locationType, color: et.color, maxDaysAhead: et.maxDaysAhead,
});

export const getHost = async (req: Request, res: Response) => {
    try {
        const r = await resolve(req.params.hostSlug);
        if (!r) return res.status(404).json({ message: 'Not found' });
        const ets = await prisma.schedulingEventType.findMany({ where: { userId: r.host.id, isActive: true }, orderBy: { createdAt: 'asc' } });
        res.json({ host: { name: `${r.host.firstName} ${r.host.lastName}`, image: r.host.profileImage }, timezone: r.profile.timezone, eventTypes: ets.map(publicEt) });
    } catch (e) { fail(res, e, 'Failed to load'); }
};

export const getEventType = async (req: Request, res: Response) => {
    try {
        const r = await resolve(req.params.hostSlug, req.params.eventSlug);
        if (!r) return res.status(404).json({ message: 'Not found' });
        res.json({ host: { name: `${r.host.firstName} ${r.host.lastName}`, image: r.host.profileImage }, hostTimezone: r.profile.timezone, eventType: publicEt(r.et) });
    } catch (e) { fail(res, e, 'Failed to load'); }
};

export const getSlots = async (req: Request, res: Response) => {
    try {
        const r = await resolve(req.params.hostSlug, req.params.eventSlug);
        if (!r) return res.status(404).json({ message: 'Not found' });
        const today = dateInZone(new Date(), r.profile.timezone);
        let from = String(req.query.from || today);
        let to = String(req.query.to || addDays(from, 30));
        if (!DATE_RE.test(from) || !DATE_RE.test(to)) return res.status(400).json({ message: 'from/to must be YYYY-MM-DD' });
        if (from < today) from = today;
        const maxTo = addDays(from, 45);
        if (to > maxTo) to = maxTo;
        if (to < from) return res.json({ slots: [] });
        const slots = await SchedulingService.slotsFor(r.profile, r.et, from, to);
        res.json({ slots: slots.map(s => s.toISOString()), hostTimezone: r.profile.timezone });
    } catch (e) { fail(res, e, 'Failed to load slots'); }
};

export const book = async (req: Request, res: Response) => {
    try {
        const r = await resolve(req.params.hostSlug, req.params.eventSlug);
        if (!r) return res.status(404).json({ message: 'Not found' });
        const { name, email, phone, notes, start, timezone } = req.body || {};
        const cleanName = String(name || '').trim().slice(0, 120);
        const cleanEmail = String(email || '').trim().toLowerCase().slice(0, 200);
        if (!cleanName) return res.status(400).json({ message: 'Name is required' });
        if (!EMAIL_RE.test(cleanEmail)) return res.status(400).json({ message: 'A valid email is required' });
        const startDate = new Date(String(start));
        if (isNaN(startDate.getTime())) return res.status(400).json({ message: 'Invalid start time' });
        const tz = timezone && isValidTimezone(String(timezone)) ? String(timezone) : 'UTC';
        const b = await SchedulingService.book(r.profile, r.et, r.host, {
            start: startDate, name: cleanName, email: cleanEmail,
            phone: phone ? String(phone).slice(0, 40) : undefined,
            notes: notes ? String(notes).slice(0, 2000) : undefined, timezone: tz,
        });
        res.status(201).json({ token: b.token, startTime: b.startTime, endTime: b.endTime, meetUrl: b.meetUrl });
    } catch (e: any) {
        // Serializable-transaction conflicts surface as P2034
        if (e?.code === 'P2034') return res.status(409).json({ message: 'That time was just booked. Please pick another slot.' });
        fail(res, e, 'Could not complete the booking');
    }
};

async function byToken(token: string) {
    if (!/^[a-f0-9]{48}$/.test(token)) return null;
    const b = await prisma.schedulingBooking.findUnique({ where: { token }, include: { eventType: true } });
    if (!b) return null;
    const host = await prisma.user.findUnique({ where: { id: b.hostId }, select: { id: true, firstName: true, lastName: true, email: true } });
    const profile = await prisma.schedulingProfile.findUnique({ where: { userId: b.hostId } });
    if (!host || !profile) return null;
    return { b, host, profile };
}

export const getBooking = async (req: Request, res: Response) => {
    try {
        const r = await byToken(req.params.token);
        if (!r) return res.status(404).json({ message: 'Booking not found' });
        const { b, host, profile } = r;
        res.json({
            status: b.status, startTime: b.startTime, endTime: b.endTime, meetUrl: b.meetUrl,
            inviteeName: b.inviteeName, inviteeTimezone: b.inviteeTimezone,
            host: { name: `${host.firstName} ${host.lastName}` },
            eventType: { ...publicEt(b.eventType), locationDetail: b.eventType.locationDetail },
            hostSlug: profile.slug,
        });
    } catch (e) { fail(res, e, 'Failed to load booking'); }
};

export const cancelByToken = async (req: Request, res: Response) => {
    try {
        const r = await byToken(req.params.token);
        if (!r) return res.status(404).json({ message: 'Booking not found' });
        await SchedulingService.cancel(r.b, req.body?.reason ? String(req.body.reason).slice(0, 500) : null, 'invitee');
        res.json({ success: true });
    } catch (e) { fail(res, e, 'Failed to cancel'); }
};

export const rescheduleByToken = async (req: Request, res: Response) => {
    try {
        const r = await byToken(req.params.token);
        if (!r) return res.status(404).json({ message: 'Booking not found' });
        if (r.b.status !== 'confirmed') return res.status(409).json({ message: 'This booking was cancelled.' });
        const startDate = new Date(String(req.body?.start));
        if (isNaN(startDate.getTime())) return res.status(400).json({ message: 'Invalid start time' });
        // Book the new time first; only cancel the old one once the new one succeeded.
        const nb = await SchedulingService.book(r.profile, r.b.eventType, r.host, {
            start: startDate, name: r.b.inviteeName, email: r.b.inviteeEmail,
            phone: r.b.inviteePhone || undefined, notes: r.b.notes || undefined, timezone: r.b.inviteeTimezone,
        });
        await SchedulingService.cancel(r.b, 'Rescheduled', 'invitee').catch(() => undefined);
        res.status(201).json({ token: nb.token, startTime: nb.startTime, endTime: nb.endTime, meetUrl: nb.meetUrl });
    } catch (e: any) {
        if (e?.code === 'P2034') return res.status(409).json({ message: 'That time was just booked. Please pick another slot.' });
        fail(res, e, 'Failed to reschedule');
    }
};
