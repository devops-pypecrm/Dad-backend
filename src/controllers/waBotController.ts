import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import prisma from '../config/prisma';
import { getOrgId } from '../utils/hierarchyUtils';
import { getOrCreateSettings, botCall, handleInbound, handleHumanReply, recordSent, updateStatus, updateUserStatus, sessionKey } from '../services/waBot/service';
import { sanitizeFollowup } from '../services/waBot/callFollowup';
import { hasOrgWideVisibility } from '../utils/roleUtils';
import { sanitizePersona } from '../services/waBot/persona';

const orgOf = (req: Request) => getOrgId((req as any).user) as string;
const fail = (res: Response, e: unknown) => res.status(500).json({ message: (e as Error).message });

// ─── Called by the Dad-wa-bot service (shared secret, not a user login) ──────

export const botAuth = (req: Request, res: Response, next: NextFunction) => {
    const want = process.env.WA_BOT_SECRET || '';
    const got = String(req.headers['x-bot-secret'] || '');
    if (!want || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) return res.status(401).json({ message: 'Unauthorised' });
    next();
};

export const internalInbound = async (req: Request, res: Response) => {
    try {
        const { orgId, userId, phone, name, text, waMessageId } = req.body || {};
        if (!orgId) return res.status(400).json({ message: 'orgId required' });
        res.json(await handleInbound(orgId, { phone, name, text, waMessageId }, userId || null));
    } catch (e) { fail(res, e); }
};

export const internalSent = async (req: Request, res: Response) => {
    try {
        const { orgId, userId, phone, text, waMessageId, meta } = req.body || {};
        if (!orgId || !phone || !text) return res.status(400).json({ message: 'orgId, phone and text required' });
        res.json(await recordSent(orgId, phone, text, waMessageId || null, meta, userId || null));
    } catch (e) { fail(res, e); }
};

export const internalHuman = async (req: Request, res: Response) => {
    try {
        const { orgId, userId, phone, text } = req.body || {};
        if (orgId && phone) await handleHumanReply(orgId, phone, text || '', userId || null);
        res.json({ ok: true });
    } catch (e) { fail(res, e); }
};

export const internalStatus = async (req: Request, res: Response) => {
    try {
        const { orgId, userId, status, number, error } = req.body || {};
        if (orgId && status) await (userId ? updateUserStatus(userId, orgId, status, { number, error }) : updateStatus(orgId, status, { number, error }));
        res.json({ ok: true });
    } catch (e) { fail(res, e); }
};

/** Sessions the bot service should (re)connect on boot: orgs that linked a number and did not log out. */
export const internalSessions = async (_req: Request, res: Response) => {
    try {
        const live = { in: ['connected', 'connecting', 'qr'] };
        const orgs = await prisma.waBotSettings.findMany({ where: { status: live }, select: { organisationId: true } });
        const users = await prisma.waUserSession.findMany({ where: { status: live }, select: { organisationId: true, userId: true } });
        res.json({
            sessions: [
                ...orgs.map((r) => ({ key: sessionKey(r.organisationId), orgId: r.organisationId, userId: null })),
                ...users.map((r) => ({ key: sessionKey(r.organisationId, r.userId), orgId: r.organisationId, userId: r.userId })),
            ],
        });
    } catch (e) { fail(res, e); }
};

// ─── Admin screens ───────────────────────────────────────────────────────────

const publicSettings = (s: any) => ({
    enabled: s.enabled, status: s.status, connectedNumber: s.connectedNumber, businessName: s.businessName || '',
    systemPrompt: s.systemPrompt || '', persona: sanitizePersona(s.persona), dailyChatCap: s.dailyChatCap, minDelaySec: s.minDelaySec,
    maxDelaySec: s.maxDelaySec, historyLimit: s.historyLimit, maxReplyTokens: s.maxReplyTokens, pauseHoursOnHuman: s.pauseHoursOnHuman,
    notifyUserId: s.notifyUserId, notifyPhone: s.notifyPhone || '', callFollowup: sanitizeFollowup(s.callFollowup), lastError: s.lastError, lastConnectedAt: s.lastConnectedAt,
});

export const getSettings = async (req: Request, res: Response) => {
    try {
        const s = await getOrCreateSettings(orgOf(req));
        res.json(publicSettings(s));
    } catch (e) { fail(res, e); }
};

const clamp = (v: any, lo: number, hi: number, d: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };

export const updateSettings = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const b = req.body || {};
        const cur = await getOrCreateSettings(orgId);
        const data: any = {};
        if (typeof b.businessName === 'string') data.businessName = b.businessName.slice(0, 120);
        if (typeof b.systemPrompt === 'string') data.systemPrompt = b.systemPrompt.slice(0, 4000) || null;
        if (b.persona !== undefined) data.persona = sanitizePersona(b.persona);
        if (b.dailyChatCap !== undefined) data.dailyChatCap = clamp(b.dailyChatCap, 1, 500, cur.dailyChatCap);
        if (b.minDelaySec !== undefined) data.minDelaySec = clamp(b.minDelaySec, 2, 120, cur.minDelaySec);
        if (b.maxDelaySec !== undefined) data.maxDelaySec = clamp(b.maxDelaySec, 3, 300, cur.maxDelaySec);
        if (b.historyLimit !== undefined) data.historyLimit = clamp(b.historyLimit, 4, 40, cur.historyLimit);
        if (b.maxReplyTokens !== undefined) data.maxReplyTokens = clamp(b.maxReplyTokens, 60, 800, cur.maxReplyTokens);
        if (b.pauseHoursOnHuman !== undefined) data.pauseHoursOnHuman = clamp(b.pauseHoursOnHuman, 1, 168, cur.pauseHoursOnHuman);
        if (b.callFollowup !== undefined) data.callFollowup = sanitizeFollowup(b.callFollowup);
        if (b.notifyUserId !== undefined) data.notifyUserId = b.notifyUserId || null;
        if (typeof b.notifyPhone === 'string') data.notifyPhone = b.notifyPhone.replace(/\D/g, '') || null;
        if ((data.minDelaySec ?? cur.minDelaySec) > (data.maxDelaySec ?? cur.maxDelaySec)) data.maxDelaySec = data.minDelaySec ?? cur.minDelaySec;
        if (typeof b.enabled === 'boolean') {
            data.enabled = b.enabled;
        }
        const s = await prisma.waBotSettings.update({ where: { organisationId: orgId }, data });
        res.json(publicSettings(s));
    } catch (e) { fail(res, e); }
};

export const connect = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        await getOrCreateSettings(orgId);
        const phone = String(req.body?.phone || '').replace(/\D/g, '');
        const r = await botCall('post', `/sessions/${orgId}/start`, { orgId, pairingPhone: phone || undefined });
        if (!r.ok) return res.status(502).json({ message: r.error });
        await updateStatus(orgId, 'connecting');
        res.json({ ok: true });
    } catch (e) { fail(res, e); }
};

export const connection = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const s = await getOrCreateSettings(orgId);
        const r = await botCall('get', `/sessions/${orgId}`);
        res.json({ serviceUp: r.ok, status: r.ok ? r.data.status : s.status, qr: r.ok ? r.data.qr || null : null, pairingCode: r.ok ? r.data.pairingCode || null : null, number: s.connectedNumber, error: r.ok ? null : r.error });
    } catch (e) { fail(res, e); }
};

export const disconnect = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        await botCall('post', `/sessions/${orgId}/logout`);
        await updateStatus(orgId, 'disconnected', { number: null });
        await prisma.waBotSettings.update({ where: { organisationId: orgId }, data: { enabled: false } });
        res.json({ ok: true });
    } catch (e) { fail(res, e); }
};

export const listChats = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const me = (req as any).user;
        const wide = hasOrgWideVisibility(me);
        // Everyone sees the shared number's chats; people also see their own WhatsApp chats. Admins see all.
        const chats = await prisma.waBotChat.findMany({
            where: { organisationId: orgId, messages: { some: {} }, ...(wide ? {} : { ownerKey: { in: ['org', me.id] } }) },
            orderBy: { updatedAt: 'desc' }, take: 100,
        });
        res.json(chats);
    } catch (e) { fail(res, e); }
};

export const chatMessages = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const me = (req as any).user;
        const chat = await prisma.waBotChat.findFirst({ where: { id: req.params.id, organisationId: orgId, ...(hasOrgWideVisibility(me) ? {} : { ownerKey: { in: ['org', me.id] } }) } });
        if (!chat) return res.status(404).json({ message: 'Not found' });
        const messages = await prisma.waBotMessage.findMany({ where: { chatId: chat.id }, orderBy: { createdAt: 'asc' }, take: 200 });
        res.json({ chat, messages });
    } catch (e) { fail(res, e); }
};

export const setChatPaused = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const paused = req.path.endsWith('/pause');
        const me = (req as any).user;
        const r = await prisma.waBotChat.updateMany({ where: { id: req.params.id, organisationId: orgId, ...(hasOrgWideVisibility(me) ? {} : { ownerKey: { in: ['org', me.id] } }) }, data: paused ? { paused: true, pauseReason: 'manual' } : { paused: false, pausedUntil: null, pauseReason: null } });
        if (!r.count) return res.status(404).json({ message: 'Not found' });
        res.json({ ok: true });
    } catch (e) { fail(res, e); }
};

// ─── "My WhatsApp": each sales user links their own number ───────────────────

const meOf = (req: Request) => (req as any).user as { id: string; organisationId: string };

const publicMine = (m: any) => ({ enabled: m?.enabled ?? true, status: m?.status || 'disconnected', connectedNumber: m?.connectedNumber || null, lastError: m?.lastError || null, lastConnectedAt: m?.lastConnectedAt || null });

export const getMine = async (req: Request, res: Response) => {
    try {
        const u = meOf(req);
        const m = await prisma.waUserSession.findUnique({ where: { userId: u.id } });
        const org = await getOrCreateSettings(orgOf(req));
        res.json({ ...publicMine(m), followupOn: sanitizeFollowup(org.callFollowup).enabled });
    } catch (e) { fail(res, e); }
};

export const updateMine = async (req: Request, res: Response) => {
    try {
        const u = meOf(req);
        const m = await prisma.waUserSession.upsert({
            where: { userId: u.id },
            create: { userId: u.id, organisationId: orgOf(req), enabled: req.body?.enabled !== false },
            update: typeof req.body?.enabled === 'boolean' ? { enabled: req.body.enabled } : {},
        });
        res.json(publicMine(m));
    } catch (e) { fail(res, e); }
};

export const connectMine = async (req: Request, res: Response) => {
    try {
        const u = meOf(req);
        const orgId = orgOf(req);
        const phone = String(req.body?.phone || '').replace(/\D/g, '');
        const r = await botCall('post', `/sessions/${sessionKey(orgId, u.id)}/start`, { orgId, userId: u.id, pairingPhone: phone || undefined });
        if (!r.ok) return res.status(502).json({ message: r.error });
        await updateUserStatus(u.id, orgId, 'connecting');
        res.json({ ok: true });
    } catch (e) { fail(res, e); }
};

export const connectionMine = async (req: Request, res: Response) => {
    try {
        const u = meOf(req);
        const m = await prisma.waUserSession.findUnique({ where: { userId: u.id } });
        const r = await botCall('get', `/sessions/${sessionKey(orgOf(req), u.id)}`);
        res.json({ serviceUp: r.ok, status: r.ok ? r.data.status : m?.status || 'disconnected', qr: r.ok ? r.data.qr || null : null, pairingCode: r.ok ? r.data.pairingCode || null : null, number: m?.connectedNumber || null, error: r.ok ? null : r.error });
    } catch (e) { fail(res, e); }
};

export const disconnectMine = async (req: Request, res: Response) => {
    try {
        const u = meOf(req);
        const orgId = orgOf(req);
        await botCall('post', `/sessions/${sessionKey(orgId, u.id)}/logout`);
        await updateUserStatus(u.id, orgId, 'disconnected', { number: null });
        res.json({ ok: true });
    } catch (e) { fail(res, e); }
};

/** Admin view: which team members have linked their own WhatsApp. */
export const teamSessions = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        if (!hasOrgWideVisibility(meOf(req))) return res.status(403).json({ message: 'Admins only' });
        const rows = await prisma.waUserSession.findMany({ where: { organisationId: orgId } });
        const users = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.userId) } }, select: { id: true, firstName: true, lastName: true } });
        const name = new Map(users.map((x) => [x.id, [x.firstName, x.lastName].filter(Boolean).join(' ')]));
        res.json(rows.map((r) => ({ userId: r.userId, name: name.get(r.userId) || 'User', status: r.status, connectedNumber: r.connectedNumber, enabled: r.enabled })));
    } catch (e) { fail(res, e); }
};
