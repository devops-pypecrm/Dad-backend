import { Request, Response } from 'express';
import prisma from '../config/prisma';
import { getOrgId, getLeadVisibilityFilter } from '../utils/hierarchyUtils';
import { enqueueInteraction } from '../services/callIntelligence/service';

const orgOf = (req: Request) => getOrgId((req as any).user) as string;

export const getSettings = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const s = await prisma.callSettings.findUnique({ where: { organisationId: orgId }, select: { aiTranscriptionEnabled: true, aiAutoFollowUp: true } });
        res.json({
            enabled: !!s?.aiTranscriptionEnabled,
            autoFollowUp: s ? s.aiAutoFollowUp : true,
            providerAvailable: !!(process.env.GROQ_API_KEY || process.env.GEMINI_API_KEY),
        });
    } catch (e) { res.status(500).json({ message: (e as Error).message }); }
};

export const updateSettings = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const { enabled, autoFollowUp } = req.body || {};
        const data: any = {};
        if (typeof enabled === 'boolean') data.aiTranscriptionEnabled = enabled;
        if (typeof autoFollowUp === 'boolean') data.aiAutoFollowUp = autoFollowUp;
        const s = await prisma.callSettings.upsert({
            where: { organisationId: orgId },
            update: data,
            create: { organisationId: orgId, ...data },
            select: { aiTranscriptionEnabled: true, aiAutoFollowUp: true },
        });
        res.json({ enabled: s.aiTranscriptionEnabled, autoFollowUp: s.aiAutoFollowUp, providerAvailable: !!(process.env.GROQ_API_KEY || process.env.GEMINI_API_KEY) });
    } catch (e) { res.status(500).json({ message: (e as Error).message }); }
};

async function visibleLeadWhere(req: Request) {
    const user = (req as any).user;
    return getLeadVisibilityFilter(user, user.isSuperAdmin);
}

/** Can this user see the call's lead? Calls with no lead are visible to the person who made them or admins. */
async function canView(req: Request, interaction: { leadId: string | null; createdById: string | null }) {
    const user = (req as any).user;
    const f = await visibleLeadWhere(req);
    if (!interaction.leadId) return user.isSuperAdmin || String(user.role).toLowerCase().includes('admin') || interaction.createdById === user.id;
    const ok = await prisma.lead.findFirst({ where: { id: interaction.leadId, organisationId: orgOf(req), ...f }, select: { id: true } });
    return !!ok;
}

export const getForInteraction = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const it = await prisma.interaction.findFirst({ where: { id: req.params.id, organisationId: orgId }, select: { id: true, leadId: true, createdById: true } });
        if (!it || !(await canView(req, it))) return res.status(404).json({ message: 'Call not found' });
        const t = await prisma.callTranscript.findUnique({ where: { interactionId: it.id } });
        res.json(t || null);
    } catch (e) { res.status(500).json({ message: (e as Error).message }); }
};

export const processCall = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const s = await prisma.callSettings.findUnique({ where: { organisationId: orgId }, select: { aiTranscriptionEnabled: true } });
        if (!s?.aiTranscriptionEnabled) return res.status(403).json({ message: 'AI call transcription is switched off. Turn it on in Settings > Call Recording.' });
        const it = await prisma.interaction.findFirst({ where: { id: req.params.id, organisationId: orgId }, select: { id: true, leadId: true, createdById: true, recordingUrl: true, documentId: true } });
        if (!it || !(await canView(req, it))) return res.status(404).json({ message: 'Call not found' });
        if (!it.recordingUrl && !it.documentId) return res.status(400).json({ message: 'This call has no recording' });
        await prisma.callTranscript.upsert({
            where: { interactionId: it.id },
            create: { interactionId: it.id, leadId: it.leadId, organisationId: orgId, status: 'pending' },
            update: { status: 'pending', error: null, attempts: 0 },
        });
        // force: a manual retry ignores the attempt cap
        const { processInteraction } = await import('../services/callIntelligence/service');
        void processInteraction(it.id, { force: true, orgId });
        res.json({ message: 'Started. The transcript will appear in a minute or two.' });
    } catch (e) { res.status(500).json({ message: (e as Error).message }); }
};

const snippet = (text: string, terms: string[]) => {
    const low = text.toLowerCase();
    let at = -1;
    for (const t of terms) { const i = low.indexOf(t.toLowerCase()); if (i >= 0 && (at < 0 || i < at)) at = i; }
    if (at < 0) return text.slice(0, 200);
    const start = Math.max(0, at - 90);
    return (start > 0 ? '…' : '') + text.slice(start, at + 160) + (at + 160 < text.length ? '…' : '');
};

export const search = async (req: Request, res: Response) => {
    try {
        const orgId = orgOf(req);
        const q = String(req.query.q || '').trim().slice(0, 100);
        const sentiment = String(req.query.sentiment || '');
        const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
        const take = 20;
        const terms = q.split(/\s+/).filter(Boolean).slice(0, 5);
        const f = await visibleLeadWhere(req);
        const isAll = Object.keys(f || {}).length === 0;

        const where: any = { organisationId: orgId, status: 'done' };
        if (terms.length) where.AND = terms.map((t) => ({ OR: [{ transcript: { contains: t, mode: 'insensitive' } }, { summary: { contains: t, mode: 'insensitive' } }] }));
        if (['positive', 'neutral', 'negative'].includes(sentiment)) where.insights = { path: ['sentiment'], equals: sentiment };
        if (req.query.from) where.createdAt = { ...(where.createdAt || {}), gte: new Date(String(req.query.from)) };
        if (req.query.to) where.createdAt = { ...(where.createdAt || {}), lte: new Date(String(req.query.to) + 'T23:59:59.999Z') };
        if (!isAll) where.lead = { is: { organisationId: orgId, ...f } };

        const [total, rows] = await Promise.all([
            prisma.callTranscript.count({ where }),
            prisma.callTranscript.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * take, take }),
        ]);
        const ints = await prisma.interaction.findMany({
            where: { id: { in: rows.map((r) => r.interactionId) }, organisationId: orgId },
            select: { id: true, date: true, recordingDuration: true, direction: true, phoneNumber: true, createdBy: { select: { firstName: true, lastName: true } }, lead: { select: { id: true, firstName: true, lastName: true } } },
        });
        const byId = new Map(ints.map((i) => [i.id, i]));
        res.json({
            total, page, pages: Math.max(1, Math.ceil(total / take)),
            results: rows.map((r) => {
                const i = byId.get(r.interactionId);
                return {
                    id: r.id, interactionId: r.interactionId, summary: r.summary, insights: r.insights,
                    snippet: terms.length && r.transcript ? snippet(r.transcript, terms) : null,
                    date: i?.date || r.createdAt, duration: i?.recordingDuration ?? null, direction: i?.direction, phone: i?.phoneNumber,
                    agent: i?.createdBy ? `${i.createdBy.firstName || ''} ${i.createdBy.lastName || ''}`.trim() : null,
                    lead: i?.lead ? { id: i.lead.id, name: `${i.lead.firstName} ${i.lead.lastName || ''}`.trim() } : null,
                };
            }),
        });
    } catch (e) { res.status(500).json({ message: (e as Error).message }); }
};

export { enqueueInteraction };
