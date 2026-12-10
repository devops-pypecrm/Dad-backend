import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import prisma from '../config/prisma';
import { getOrgId } from '../utils/hierarchyUtils';
import { getOrCreateSettings, botCall, handleInbound, handleHumanReply, updateStatus, DEFAULT_PROMPT } from '../services/waBot/service';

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
        const { orgId, phone, name, text, waMessageId } = req.body || {};
        if (!orgId) return res.status(400).json({ message: 'orgId required' });
        res.json(await handleInbound(orgId, { phone, name, text, waMessageId }));
    } catch (e) { fail(res, e); }
};

export const internalHuman = async (req: Request, res: Response) => {
    try {
        const { orgId, phone, text } = req.body || {};
        if (orgId && phone) await handleHumanReply(orgId, phone, text || '');
        res.json({ ok: true });
    } catch (e) { fail(res, e); }
};

export const internalStatus = async (req: Request, res: Response) => {
    try {
        const { orgId, status, number, error } = req.body || {};
        if (orgId && status) await updateStatus(orgId, status, { number, error });
        res.json({ ok: true });
    } catch (e) { fail(res, e); }
};

/** Sessions the bot service should (re)connect on boot: orgs that linked a number and did not log out. */
export const internalSessions = async (_req: Request, res: Response) => {
    try {
        const rows = await prisma.waBotSettings.findMany({ where: { riskAcknowledgedAt: { not: null }, status: { in: ['connected', 'connecting', 'qr'] } }, select: { organisationId: true } });
        res.json({ orgIds: rows.map((r) => r.organisationId) });
    } catch (e) { fail(res, e); }
};

// ─── Admin screens ───────────────────────────────────────────────────────────

const publicSettings = (s: any) => ({
    enabled: s.enabled, status: s.status, connectedNumber: s.connectedNumber, businessName: s.businessName || '',
    systemPrompt: s.systemPrompt || '', defaultPrompt: DEFAULT_PROMPT, dailyChatCap: s.dailyChatCap, minDelaySec: s.minDelaySec,
    maxDelaySec: s.maxDelaySec, historyLimit: s.historyLimit, maxReplyTokens: s.maxReplyTokens, pauseHoursOnHuman: s.pauseHoursOnHuman,
    notifyUserId: s.notifyUserId, notifyPhone: s.notifyPhone || '', riskAcknowledgedAt: s.riskAcknowledgedAt, lastError: s.lastError, lastConnectedAt: s.lastConnectedAt,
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
        if (b.dailyChatCap !== undefined) data.dailyChatCap = clamp(b.dailyChatCap, 1, 500, cur.dailyChatCap);
        if (b.minDelaySec !== undefined) data.minDelaySec = clamp(b.minDelaySec, 2, 120, cur.minDelaySec);
        if (b.maxDelaySec !== undefined) data.maxDelaySec = clamp(b.maxDelaySec, 3, 300, cur.maxDelaySec);
        if (b.historyLimit !== undefined) data.historyLimit = clamp(b.historyLimit, 4, 40, cur.historyLimit);
        if (b.maxReplyTokens !== undefined) data.maxReplyTokens = clamp(b.maxReplyTokens, 60, 800, cur.maxReplyTokens);
        if (b.pauseHoursOnHuman !== undefined) data.pauseHoursOnHuman = clamp(b.pauseHoursOnHuman, 1, 168, cur.pauseHoursOnHuman);
        if (b.notifyUserId !== undefined) data.notifyUserId = b.notifyUserId || null;
        if (typeof b.notifyPhone === 'string') data.notifyPhone = b.notifyPhone.replace(/\D/g, '') || null;
        if ((data.minDelaySec ?? cur.minDelaySec) > (data.maxDelaySec ?? cur.maxDelaySec)) data.maxDelaySec = data.minDelaySec ?? cur.minDelaySec;
        if (typeof b.enabled === 'boolean') {
            if (b.enabled && !cur.riskAcknowledgedAt) return res.status(400).json({ message: 'Please accept the risk notice first' });
            data.enabled = b.enabled;
        }
        const s = await prisma.waBotSettings.update({ where: { organisationId: orgId }, data });
        res.json(publicSettings(s));
    } catch (e) { fail(res, e); }
};

export const acknowledgeRisk = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        await getOrCreateSettings(orgId);
        const s = await prisma.waBotSettings.update({ where: { organisationId: orgId }, data: { riskAcknowledgedAt: new Date(), riskAcknowledgedBy: (req as any).user?.id || null } });
        res.json(publicSettings(s));
    } catch (e) { fail(res, e); }
};

export const connect = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const s = await getOrCreateSettings(orgId);
        if (!s.riskAcknowledgedAt) return res.status(400).json({ message: 'Please accept the risk notice first' });
        const phone = String(req.body?.phone || '').replace(/\D/g, '');
        const r = await botCall('post', `/sessions/${orgId}/start`, { pairingPhone: phone || undefined });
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
        const chats = await prisma.waBotChat.findMany({ where: { organisationId: orgId }, orderBy: { updatedAt: 'desc' }, take: 100 });
        res.json(chats);
    } catch (e) { fail(res, e); }
};

export const chatMessages = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const chat = await prisma.waBotChat.findFirst({ where: { id: req.params.id, organisationId: orgId } });
        if (!chat) return res.status(404).json({ message: 'Not found' });
        const messages = await prisma.waBotMessage.findMany({ where: { chatId: chat.id }, orderBy: { createdAt: 'asc' }, take: 200 });
        res.json({ chat, messages });
    } catch (e) { fail(res, e); }
};

export const setChatPaused = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const paused = req.path.endsWith('/pause');
        const r = await prisma.waBotChat.updateMany({ where: { id: req.params.id, organisationId: orgId }, data: paused ? { paused: true, pauseReason: 'manual' } : { paused: false, pausedUntil: null, pauseReason: null } });
        if (!r.count) return res.status(404).json({ message: 'Not found' });
        res.json({ ok: true });
    } catch (e) { fail(res, e); }
};
