import { Request, Response } from 'express';
import prisma from '../config/prisma';
import { getOrgId, getVisibleUserIds } from '../utils/hierarchyUtils';
import { isOrgAdmin } from '../utils/roleUtils';
import { resolveBestDurationSeconds } from '../utils/callUtils';

/**
 * GET /api/calls/reports/user-breakdown
 *
 * Read-only, per-user call analytics for an arbitrary IST date range
 * (used by the mobile "Call Analytics" page). Query params:
 *   startDate, endDate  yyyy-MM-dd, IST calendar days, inclusive (default today)
 *   branchId            optional branch filter
 *   userId              optional — restrict to one (visible) user and also
 *                       return a per-day breakdown for them
 *
 * Visibility mirrors getDailyReport: org admins see every active user in the
 * organisation, everyone else sees self + subordinates (getVisibleUserIds).
 * Call-counting rules mirror getDailyReport too (callStatus != 'initiated',
 * not deleted; connected = 'completed'; missed/rejected = inbound; not picked
 * up = outbound with 0 duration or failed).
 */
const IST_OFFSET = 5.5 * 60 * 60 * 1000;

function istDayBounds(startDate?: string, endDate?: string) {
    const parse = (s?: string) => {
        if (s && /^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(`${s}T00:00:00.000Z`);
        const nowIST = new Date(Date.now() + IST_OFFSET);
        return new Date(Date.UTC(nowIST.getUTCFullYear(), nowIST.getUTCMonth(), nowIST.getUTCDate()));
    };
    let start = parse(startDate);
    let end = parse(endDate || startDate);
    if (end < start) [start, end] = [end, start];
    return {
        from: new Date(start.getTime() - IST_OFFSET),
        to: new Date(end.getTime() + 24 * 60 * 60 * 1000 - 1 - IST_OFFSET),
    };
}

const istDayKey = (d: Date) => new Date(d.getTime() + IST_OFFSET).toISOString().slice(0, 10);

type Bucket = {
    totalCalls: number;
    connected: number;
    incoming: number;
    outgoing: number;
    missed: number;
    rejected: number;
    notPickedUp: number;
    totalDuration: number;
    incomingDuration: number;
    outgoingDuration: number;
    longestCall: number;
    numbers: Set<string>;
    firstCallAt: Date | null;
    lastCallAt: Date | null;
};

const emptyBucket = (): Bucket => ({
    totalCalls: 0, connected: 0, incoming: 0, outgoing: 0, missed: 0, rejected: 0, notPickedUp: 0,
    totalDuration: 0, incomingDuration: 0, outgoingDuration: 0, longestCall: 0,
    numbers: new Set(), firstCallAt: null, lastCallAt: null,
});

function addCall(b: Bucket, c: any) {
    const secs = resolveBestDurationSeconds(c);
    b.totalCalls++;
    if (c.callStatus === 'completed') b.connected++;
    if (c.direction === 'inbound') {
        b.incoming++;
        b.incomingDuration += secs;
        if (c.callStatus === 'missed') b.missed++;
        if (c.callStatus === 'rejected') b.rejected++;
    } else if (c.direction === 'outbound') {
        b.outgoing++;
        b.outgoingDuration += secs;
        if (!c.duration || c.callStatus === 'failed') b.notPickedUp++;
    }
    b.totalDuration += secs;
    if (secs > b.longestCall) b.longestCall = secs;
    if (c.phoneNumber) b.numbers.add(c.phoneNumber);
    if (!b.firstCallAt || c.date < b.firstCallAt) b.firstCallAt = c.date;
    if (!b.lastCallAt || c.date > b.lastCallAt) b.lastCallAt = c.date;
}

function serialize(b: Bucket) {
    const { numbers, ...rest } = b;
    return {
        ...rest,
        unconnected: b.totalCalls - b.connected,
        uniqueNumbers: numbers.size,
        avgDuration: b.connected > 0 ? Math.round(b.totalDuration / b.connected) : 0,
    };
}

export const getUserCallBreakdown = async (req: Request, res: Response) => {
    try {
        const user = (req as any).user;
        const orgId = getOrgId(user);
        if (!orgId) return res.status(400).json({ message: 'Organisation ID is required' });

        const { startDate, endDate, branchId, userId } = req.query as Record<string, string | undefined>;
        const { from, to } = istDayBounds(startDate, endDate);

        const userWhere: any = { organisationId: orgId, isActive: true };
        if (!isOrgAdmin(user)) userWhere.id = { in: await getVisibleUserIds(user.id) };
        if (branchId) userWhere.branchId = branchId;
        if (userId) {
            userWhere.id = userWhere.id
                ? { in: (userWhere.id.in as string[]).filter((id) => id === userId) }
                : userId;
        }

        const users = await prisma.user.findMany({
            where: userWhere,
            select: { id: true, firstName: true, lastName: true, branch: { select: { name: true } } },
        });
        const userIds = users.map((u) => u.id);

        const calls = userIds.length
            ? await prisma.interaction.findMany({
                where: {
                    organisationId: orgId,
                    type: 'call',
                    callStatus: { not: 'initiated' },
                    isDeleted: false,
                    createdById: { in: userIds },
                    date: { gte: from, lte: to },
                },
                select: {
                    createdById: true, callStatus: true, direction: true, date: true, phoneNumber: true,
                    duration: true, recordingDuration: true, hardwareDuration: true,
                },
            })
            : [];

        const perUser = new Map<string, Bucket>(userIds.map((id) => [id, emptyBucket()]));
        const summary = emptyBucket();
        const perDay = new Map<string, Bucket>();
        for (const c of calls) {
            const b = c.createdById ? perUser.get(c.createdById) : undefined;
            if (!b) continue;
            addCall(b, c);
            addCall(summary, c);
            if (userId) {
                const key = istDayKey(c.date);
                if (!perDay.has(key)) perDay.set(key, emptyBucket());
                addCall(perDay.get(key)!, c);
            }
        }

        const rows = users
            .map((u) => ({
                userId: u.id,
                userName: `${u.firstName} ${u.lastName || ''}`.trim(),
                branch: u.branch?.name || null,
                ...serialize(perUser.get(u.id)!),
            }))
            .sort((a, b) => b.totalCalls - a.totalCalls || b.totalDuration - a.totalDuration);

        res.json({
            startDate: istDayKey(from),
            endDate: istDayKey(to),
            users: rows,
            summary: { ...serialize(summary), activeUsers: rows.filter((r) => r.totalCalls > 0).length },
            days: userId
                ? [...perDay.entries()]
                    .sort(([a], [b]) => (a < b ? 1 : -1))
                    .map(([date, b]) => ({ date, ...serialize(b) }))
                : undefined,
        });
    } catch (error) {
        console.error('getUserCallBreakdown error:', error);
        res.status(500).json({ message: 'Failed to load call analytics' });
    }
};
