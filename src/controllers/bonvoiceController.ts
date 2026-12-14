import { Request, Response } from 'express';
import prisma from '../config/prisma';
import { getLeadVisibilityFilter, getOrgId, getVisibleUserIds } from '../utils/hierarchyUtils';
import { isAdmin } from '../utils/roleUtils';
import { isBonvoiceEnabled } from '../services/whatsAppFeature';
import {
    findOrgByWebhookKey,
    getPublicBonvoiceConfig,
    listBonvoiceAgentMappings,
    removeBonvoiceConfig,
    saveBonvoiceAgentMapping,
    saveBonvoiceConfig,
    setBonvoiceOptions,
} from '../services/bonvoiceService';
import { clearBonvoiceToken, clickToCall, handleBonvoiceEvent, testBonvoiceConnection } from '../services/bonvoiceProvider';

const orgIdFor = (req: Request) => {
    const orgId = getOrgId((req as any).user);
    if (!orgId) throw new Error('No organisation found');
    return orgId;
};

export const getConfig = async (req: Request, res: Response) => {
    try { res.json(await getPublicBonvoiceConfig(orgIdFor(req))); }
    catch (error) { res.status(400).json({ message: (error as Error).message }); }
};

/** Saves credentials, then immediately verifies them against Bonvoice. */
export const updateConfig = async (req: Request, res: Response) => {
    try {
        const orgId = orgIdFor(req);
        await saveBonvoiceConfig(orgId, req.body);
        clearBonvoiceToken(orgId);
        const test = await testBonvoiceConnection(orgId);
        res.json({ ...(await getPublicBonvoiceConfig(orgId)), test });
    } catch (error) { res.status(400).json({ message: (error as Error).message }); }
};

export const updateOptions = async (req: Request, res: Response) => {
    try { res.json(await setBonvoiceOptions(orgIdFor(req), req.body || {})); }
    catch (error) { res.status(400).json({ message: (error as Error).message }); }
};

export const disconnect = async (req: Request, res: Response) => {
    try {
        const orgId = orgIdFor(req);
        await removeBonvoiceConfig(orgId);
        clearBonvoiceToken(orgId);
        res.json({ message: 'Bonvoice disconnected' });
    } catch (error) { res.status(400).json({ message: (error as Error).message }); }
};

export const testConnection = async (req: Request, res: Response) => {
    try {
        const result = await testBonvoiceConnection(orgIdFor(req));
        res.status(result.ok ? 200 : 400).json(result.ok ? { message: 'Connected to Bonvoice' } : { message: result.message });
    } catch (error) { res.status(400).json({ message: (error as Error).message }); }
};

export const getAgentMappings = async (req: Request, res: Response) => {
    try { res.json(await listBonvoiceAgentMappings(orgIdFor(req))); }
    catch (error) { res.status(400).json({ message: (error as Error).message }); }
};

export const updateAgentMapping = async (req: Request, res: Response) => {
    try { res.json(await saveBonvoiceAgentMapping(orgIdFor(req), req.params.userId, req.body)); }
    catch (error) { res.status(400).json({ message: (error as Error).message }); }
};

/** Light status for any user: lets the UI decide whether to show the Bonvoice call button. */
export const getStatus = async (req: Request, res: Response) => {
    try {
        const cfg = await getPublicBonvoiceConfig(orgIdFor(req));
        res.json({ enabled: !!(cfg.configured && cfg.connected) });
    } catch (error) { res.status(400).json({ message: (error as Error).message }); }
};

/** POST /api/integrations/bonvoice/call  { leadId? , contactId?, phone? } */
export const startCall = async (req: Request, res: Response) => {
    try {
        const user = (req as any).user;
        const orgId = orgIdFor(req);
        const { leadId, contactId } = req.body || {};
        let phone: string | undefined = req.body?.phone;

        if (leadId) {
            const visibility = await getLeadVisibilityFilter(user, user.isSuperAdmin);
            const lead = await prisma.lead.findFirst({
                where: { id: leadId, organisationId: orgId, isDeleted: false, ...visibility },
                select: { phone: true },
            });
            if (!lead) return res.status(404).json({ message: 'Lead not found' });
            phone = phone || lead.phone || undefined;
        } else if (contactId) {
            const contact = await prisma.contact.findFirst({ where: { id: contactId, organisationId: orgId, isDeleted: false }, select: { phones: true } });
            if (!contact) return res.status(404).json({ message: 'Contact not found' });
            const phones: any = contact.phones;
            const first = Array.isArray(phones) ? phones[0] : phones;
            phone = phone || (typeof first === 'string' ? first : first?.number || first?.value) || undefined;
        }
        if (!phone) return res.status(400).json({ message: 'No phone number to call' });

        const result = await clickToCall({ organisationId: orgId, userId: user.id, leadId: leadId || null, contactId: contactId || null, customerNumber: phone });
        res.json({ ...result, message: 'Calling your phone now. Answer it and Bonvoice will connect the customer.' });
    } catch (error) { res.status(400).json({ message: (error as Error).message }); }
};

/**
 * Public webhook: POST /api/public/bonvoice/webhook/:key
 * Bonvoice does not sign webhooks, so the unguessable per-org key in the URL is the credential.
 * Always answers 200 quickly so Bonvoice does not retry-storm.
 */
export const webhook = async (req: Request, res: Response) => {
    try {
        const org = await findOrgByWebhookKey(String(req.params.key || ''));
        if (!org) return res.status(404).json({ status: 0, message: 'Unknown webhook' });
        res.json({ status: 1 });
        if (!(await isBonvoiceEnabled(org.id))) return;
        const payload = req.body || {};
        const events = Array.isArray(payload) ? payload : [payload];
        for (const event of events) {
            await handleBonvoiceEvent(org.id, event).catch((err) => console.error('[Bonvoice] webhook event failed:', err?.message || err));
        }
    } catch (error) {
        console.error('[Bonvoice] webhook error:', (error as Error).message);
        if (!res.headersSent) res.status(200).json({ status: 0 });
    }
};

/**
 * GET /api/integrations/bonvoice/calls?startDate&endDate (IST yyyy-MM-dd)&userId&page&limit
 * Calls placed or received through Bonvoice. Admins see everyone; others see their own team.
 */
export const getCalls = async (req: Request, res: Response) => {
    try {
        const user = (req as any).user;
        const orgId = orgIdFor(req);
        const q = req.query as Record<string, string | undefined>;
        const istDay = (d: string, endOfDay: boolean) => {
            const base = new Date(`${d}T00:00:00.000Z`);
            if (Number.isNaN(base.getTime())) return null;
            base.setUTCMinutes(base.getUTCMinutes() - 330 + (endOfDay ? 24 * 60 : 0));
            return base;
        };
        const from = q.startDate ? istDay(q.startDate, false) : null;
        const to = q.endDate ? istDay(q.endDate, true) : null;
        const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(q.limit || '50', 10) || 50));

        const where: any = {
            organisationId: orgId,
            isDeleted: false,
            type: 'call',
            callSessionId: { startsWith: 'bv_' },
            ...(from || to ? { date: { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) } } : {}),
        };
        if (!isAdmin(user)) {
            const visible = await getVisibleUserIds(user.id);
            where.createdById = { in: visible };
        }
        if (q.userId) {
            where.createdById = where.createdById?.in
                ? (where.createdById.in.includes(q.userId) ? q.userId : '__none__')
                : q.userId;
        }

        const [items, total, all] = await Promise.all([
            prisma.interaction.findMany({
                where,
                orderBy: { date: 'desc' },
                skip: (page - 1) * limit,
                take: limit,
                select: {
                    id: true, date: true, direction: true, callStatus: true, duration: true, hardwareDuration: true,
                    phoneNumber: true, recordingUrl: true, description: true,
                    lead: { select: { id: true, firstName: true, lastName: true } },
                    createdBy: { select: { id: true, firstName: true, lastName: true } },
                },
            }),
            prisma.interaction.count({ where }),
            prisma.interaction.findMany({ where, select: { callStatus: true, hardwareDuration: true, direction: true } }),
        ]);

        const summary = {
            total,
            connected: all.filter((c) => (c.hardwareDuration || 0) > 0).length,
            notConnected: all.filter((c) => !(c.hardwareDuration || 0) && c.callStatus !== 'initiated').length,
            inProgress: all.filter((c) => c.callStatus === 'initiated' || c.callStatus === 'answered').length,
            inbound: all.filter((c) => c.direction === 'inbound').length,
            talkSeconds: all.reduce((s, c) => s + (c.hardwareDuration || 0), 0),
        };
        res.json({ items, total, page, limit, summary });
    } catch (error) { res.status(400).json({ message: (error as Error).message }); }
};
