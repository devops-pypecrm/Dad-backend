import { Request, Response } from 'express';
import prisma from '../config/prisma';
import { getOrgId } from '../utils/hierarchyUtils';
import { SchedulingService, validateWeekly, validateOverrides } from '../services/schedulingService';
import { SchedulingGoogleService } from '../services/schedulingGoogleService';
import { slugify, isValidTimezone } from '../utils/schedulingSlots';

const LOCATION_TYPES = ['google_meet', 'phone', 'in_person', 'custom'];

function ctx(req: Request) {
    const user = (req as any).user;
    const organisationId = getOrgId(user);
    return { user, organisationId };
}

function fail(res: Response, e: any, fallback: string) {
    if (e?.status) return res.status(e.status).json({ message: e.message });
    console.error('[Scheduling]', e);
    return res.status(500).json({ message: fallback });
}

const int = (v: any, min: number, max: number, def: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
};

export const getProfile = async (req: Request, res: Response) => {
    try {
        const { user, organisationId } = ctx(req);
        if (!organisationId) return res.status(403).json({ message: 'User has no organisation' });
        const profile = await SchedulingService.ensureProfile({ id: user.id, firstName: user.firstName, lastName: user.lastName, organisationId });
        res.json(profile);
    } catch (e) { fail(res, e, 'Failed to load scheduling profile'); }
};

export const updateProfile = async (req: Request, res: Response) => {
    try {
        const { user, organisationId } = ctx(req);
        if (!organisationId) return res.status(403).json({ message: 'User has no organisation' });
        const existing = await SchedulingService.ensureProfile({ id: user.id, firstName: user.firstName, lastName: user.lastName, organisationId });
        const data: any = {};
        if (req.body.timezone !== undefined) {
            if (!isValidTimezone(req.body.timezone)) return res.status(400).json({ message: 'Invalid timezone' });
            data.timezone = req.body.timezone;
        }
        if (req.body.weekly !== undefined) data.weekly = validateWeekly(req.body.weekly);
        if (req.body.overrides !== undefined) data.overrides = validateOverrides(req.body.overrides);
        if (req.body.slug !== undefined) {
            const slug = slugify(String(req.body.slug));
            const taken = await prisma.schedulingProfile.findUnique({ where: { slug } });
            if (taken && taken.userId !== user.id) return res.status(409).json({ message: 'That link name is taken' });
            data.slug = slug;
        }
        res.json(await prisma.schedulingProfile.update({ where: { id: existing.id }, data }));
    } catch (e: any) {
        if (/Invalid/.test(e?.message || '')) return res.status(400).json({ message: e.message });
        fail(res, e, 'Failed to update availability');
    }
};

export const listEventTypes = async (req: Request, res: Response) => {
    try {
        const { user, organisationId } = ctx(req);
        if (!organisationId) return res.status(403).json({ message: 'User has no organisation' });
        const items = await prisma.schedulingEventType.findMany({
            where: { userId: user.id, organisationId }, orderBy: { createdAt: 'asc' },
        });
        res.json(items);
    } catch (e) { fail(res, e, 'Failed to load event types'); }
};

function eventTypeData(b: any) {
    const d: any = {};
    if (b.title !== undefined) d.title = String(b.title).trim().slice(0, 100);
    if (b.description !== undefined) d.description = b.description ? String(b.description).slice(0, 2000) : null;
    if (b.durationMin !== undefined) d.durationMin = int(b.durationMin, 5, 480, 30);
    if (b.locationType !== undefined) {
        if (!LOCATION_TYPES.includes(b.locationType)) throw Object.assign(new Error('Invalid location type'), { status: 400 });
        d.locationType = b.locationType;
    }
    if (b.locationDetail !== undefined) d.locationDetail = b.locationDetail ? String(b.locationDetail).slice(0, 500) : null;
    if (b.color !== undefined) d.color = /^#[0-9a-fA-F]{6}$/.test(b.color) ? b.color : '#6366f1';
    if (b.isActive !== undefined) d.isActive = !!b.isActive;
    if (b.bufferBeforeMin !== undefined) d.bufferBeforeMin = int(b.bufferBeforeMin, 0, 240, 0);
    if (b.bufferAfterMin !== undefined) d.bufferAfterMin = int(b.bufferAfterMin, 0, 240, 0);
    if (b.minNoticeMin !== undefined) d.minNoticeMin = int(b.minNoticeMin, 0, 60 * 24 * 30, 240);
    if (b.maxDaysAhead !== undefined) d.maxDaysAhead = int(b.maxDaysAhead, 1, 365, 60);
    if (b.dailyLimit !== undefined) d.dailyLimit = b.dailyLimit ? int(b.dailyLimit, 1, 100, 10) : null;
    if (b.slotStepMin !== undefined) d.slotStepMin = b.slotStepMin ? int(b.slotStepMin, 5, 120, 30) : null;
    return d;
}

export const createEventType = async (req: Request, res: Response) => {
    try {
        const { user, organisationId } = ctx(req);
        if (!organisationId) return res.status(403).json({ message: 'User has no organisation' });
        const data = eventTypeData(req.body);
        if (!data.title) return res.status(400).json({ message: 'Title is required' });
        const base = slugify(req.body.slug || data.title);
        let slug = base;
        for (let i = 2; await prisma.schedulingEventType.findUnique({ where: { userId_slug: { userId: user.id, slug } } }); i++) slug = `${base}-${i}`;
        const created = await prisma.schedulingEventType.create({ data: { ...data, slug, userId: user.id, organisationId } });
        res.status(201).json(created);
    } catch (e) { fail(res, e, 'Failed to create event type'); }
};

export const updateEventType = async (req: Request, res: Response) => {
    try {
        const { user, organisationId } = ctx(req);
        const et = await prisma.schedulingEventType.findFirst({ where: { id: req.params.id, userId: user.id, organisationId: organisationId || '' } });
        if (!et) return res.status(404).json({ message: 'Event type not found' });
        const data = eventTypeData(req.body);
        if (data.title === '') return res.status(400).json({ message: 'Title is required' });
        res.json(await prisma.schedulingEventType.update({ where: { id: et.id }, data }));
    } catch (e) { fail(res, e, 'Failed to update event type'); }
};

export const deleteEventType = async (req: Request, res: Response) => {
    try {
        const { user, organisationId } = ctx(req);
        const et = await prisma.schedulingEventType.findFirst({ where: { id: req.params.id, userId: user.id, organisationId: organisationId || '' } });
        if (!et) return res.status(404).json({ message: 'Event type not found' });
        const upcoming = await prisma.schedulingBooking.count({ where: { eventTypeId: et.id, status: 'confirmed', startTime: { gt: new Date() } } });
        if (upcoming > 0) return res.status(409).json({ message: `Cancel the ${upcoming} upcoming booking(s) first, or just switch this event type off.` });
        await prisma.schedulingEventType.delete({ where: { id: et.id } });
        res.json({ success: true });
    } catch (e) { fail(res, e, 'Failed to delete event type'); }
};

export const listBookings = async (req: Request, res: Response) => {
    try {
        const { user, organisationId } = ctx(req);
        if (!organisationId) return res.status(403).json({ message: 'User has no organisation' });
        const scope = String(req.query.scope || 'upcoming');
        const now = new Date();
        const where: any = { hostId: user.id, organisationId };
        if (scope === 'upcoming') { where.status = 'confirmed'; where.endTime = { gte: now }; }
        else if (scope === 'past') { where.status = 'confirmed'; where.endTime = { lt: now }; }
        else if (scope === 'cancelled') where.status = 'cancelled';
        const items = await prisma.schedulingBooking.findMany({
            where, include: { eventType: { select: { title: true, color: true, locationType: true } } },
            orderBy: { startTime: scope === 'upcoming' ? 'asc' : 'desc' }, take: 200,
        });
        res.json(items.map(({ token, ...b }) => b));
    } catch (e) { fail(res, e, 'Failed to load bookings'); }
};

export const cancelBooking = async (req: Request, res: Response) => {
    try {
        const { user, organisationId } = ctx(req);
        const b = await prisma.schedulingBooking.findFirst({ where: { id: req.params.id, hostId: user.id, organisationId: organisationId || '' } });
        if (!b) return res.status(404).json({ message: 'Booking not found' });
        const updated = await SchedulingService.cancel(b, req.body?.reason ? String(req.body.reason).slice(0, 500) : null, 'host');
        const { token, ...safe } = updated;
        res.json(safe);
    } catch (e) { fail(res, e, 'Failed to cancel booking'); }
};

export const createBookingMeetLink = async (req: Request, res: Response) => {
    try {
        const { user, organisationId } = ctx(req);
        const b = await prisma.schedulingBooking.findFirst({
            where: { id: req.params.id, hostId: user.id, organisationId: organisationId || '', status: 'confirmed' },
            include: { eventType: { select: { title: true } } },
        });
        if (!b) return res.status(404).json({ message: 'Booking not found' });
        if (b.meetUrl) return res.json({ meetUrl: b.meetUrl });
        const r = await SchedulingGoogleService.createMeetEvent(user.id, {
            summary: `${b.eventType.title}: ${b.inviteeName}`,
            description: b.notes || undefined,
            start: b.startTime, end: b.endTime, attendeeEmail: b.inviteeEmail, attendeeName: b.inviteeName,
        });
        if (!r?.meetUrl) return res.status(400).json({ message: 'Connect Google or the Apps Script first (Scheduling → Event types), then try again.' });
        await prisma.schedulingBooking.update({ where: { id: b.id }, data: { meetUrl: r.meetUrl, googleEventId: r.eventId } });
        res.json({ meetUrl: r.meetUrl });
    } catch (e: any) { res.status(400).json({ message: e?.message || 'Could not create the Meet link' }); }
};

// ── Google Calendar / Meet connection ────────────────────────────────────────
export const googleAuthUrl = async (_req: Request, res: Response) => {
    if (!SchedulingGoogleService.isConfigured()) return res.status(500).json({ message: 'Google OAuth not configured. Contact your admin.' });
    res.json({ authUrl: SchedulingGoogleService.getAuthUrl() });
};

export const googleCallback = async (req: Request, res: Response) => {
    try {
        const code = req.body?.code;
        if (!code) return res.status(400).json({ message: 'Authorization code is required' });
        const r = await SchedulingGoogleService.handleCallback((req as any).user.id, String(code));
        res.json({ connected: true, email: r.email });
    } catch (e) {
        console.error('[Scheduling] google callback error', e);
        res.status(400).json({ message: 'Failed to connect Google Calendar. Please try again.' });
    }
};

export const googleStatus = async (req: Request, res: Response) => {
    try { res.json(await SchedulingGoogleService.getStatus((req as any).user.id)); }
    catch (e) { fail(res, e, 'Failed to get Google status'); }
};

export const googleDisconnect = async (req: Request, res: Response) => {
    try { await SchedulingGoogleService.disconnect((req as any).user.id); res.json({ success: true }); }
    catch (e) { fail(res, e, 'Failed to disconnect'); }
};

export const meetScriptSave = async (req: Request, res: Response) => {
    try {
        const user = (req as any).user;
        const admin = ['admin', 'org_admin', 'super_admin'].includes(String(user.role || '').toLowerCase().replace(/\s+/g, '_'));
        await SchedulingGoogleService.saveMeetScript(user.id, getOrgId(user) as string, req.body || {}, admin);
        res.json({ success: true });
    } catch (e: any) { res.status(400).json({ message: e?.message || 'Could not save the script' }); }
};

export const meetScriptRemove = async (req: Request, res: Response) => {
    try {
        const user = (req as any).user;
        const admin = ['admin', 'org_admin', 'super_admin'].includes(String(user.role || '').toLowerCase().replace(/\s+/g, '_'));
        await SchedulingGoogleService.removeMeetScript(user.id, getOrgId(user) as string, admin);
        res.json({ success: true });
    } catch (e) { fail(res, e, 'Could not remove the script'); }
};
