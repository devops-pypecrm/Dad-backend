import { Request, Response } from 'express';
import prisma from '../config/prisma';
import { getOrgId, getLeadVisibilityFilter } from '../utils/hierarchyUtils';
import { encrypt, decrypt } from '../utils/encryption';
import { HappileeService } from '../services/happileeService';

// Happilee module: its own connection (stored on Organisation.integrations.happilee) so it works independently of
// the WhatsApp hub. Every route is behind the per-organisation `happilee` feature flag.

const MAX_BROADCAST = 1000;
const MAX_PERSONALISED = 300;

const orgOf = (req: Request) => getOrgId((req as any).user) as string;
const errMsg = (e: any, fb: string) => e?.message || fb;

async function getKey(orgId: string): Promise<string | null> {
    const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { integrations: true } });
    const h = ((org?.integrations as any) || {}).happilee;
    if (!h?.apiKey) return null;
    try { return decrypt(h.apiKey); } catch { return null; }
}

async function client(req: Request, res: Response): Promise<HappileeService | null> {
    const key = await getKey(orgOf(req));
    if (!key) { res.status(400).json({ message: 'Happilee is not connected. Add your API key on the Happilee overview page.', code: 'HAPPILEE_NOT_CONNECTED' }); return null; }
    return new HappileeService(key);
}

/** Digits with country code: Lead.phone has no country code stored. */
const fullPhone = (l: { phone: string; phoneCountryCode?: string | null }) => {
    const digits = (l.phone || '').replace(/\D/g, '');
    const cc = (l.phoneCountryCode || '+91').replace(/\D/g, '');
    return digits.length > 10 ? digits : `${cc}${digits}`;
};
const splitPhone = (l: { phone: string; phoneCountryCode?: string | null }) => ({ cc: (l.phoneCountryCode || '+91').replace(/\D/g, ''), national: (l.phone || '').replace(/\D/g, '') });

type TokenLead = { firstName?: string | null; lastName?: string | null; email?: string | null; phone?: string | null; company?: string | null };
const TOKEN_RE = /\[(name|first_name|last_name|phone|email|company)\]/gi;
const hasToken = (v: any) => typeof v === 'string' && /\[(name|first_name|last_name|phone|email|company)\]/i.test(v);
/** Fill [name] [first_name] [last_name] [phone] [email] [company] from the lead; missing values become empty. */
const fillTokens = (text: string, l: TokenLead) => text.replace(TOKEN_RE, (_m, k: string) => {
    switch (k.toLowerCase()) {
        case 'first_name': return l.firstName || '';
        case 'last_name': return l.lastName || '';
        case 'phone': return l.phone || '';
        case 'email': return l.email || '';
        case 'company': return l.company || '';
        default: return [l.firstName, l.lastName].filter(Boolean).join(' ');
    }
}).replace(/\s{2,}/g, ' ').trim();
const fillAll = (vals: Record<string, string>, l: TokenLead) => Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, typeof v === 'string' ? fillTokens(v, l) : v]));
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function loadLeads(req: Request, ids: string[]) {
    const user = (req as any).user;
    const visibility = await getLeadVisibilityFilter(user, false);
    return prisma.lead.findMany({
        where: { AND: [{ organisationId: orgOf(req), isDeleted: false, id: { in: ids } }, visibility] },
        select: { id: true, firstName: true, lastName: true, email: true, phone: true, phoneCountryCode: true, company: true, source: true, status: true }
    });
}

export const status = async (req: Request, res: Response) => {
    const orgId = orgOf(req);
    const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { integrations: true } });
    const h = ((org?.integrations as any) || {}).happilee;
    const [sent, failed, last] = await Promise.all([
        prisma.happileeMessageLog.aggregate({ where: { organisationId: orgId, status: { not: 'failed' } }, _sum: { recipientCount: true } }),
        prisma.happileeMessageLog.count({ where: { organisationId: orgId, status: 'failed' } }),
        prisma.happileeMessageLog.findFirst({ where: { organisationId: orgId }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } })
    ]);
    res.json({
        connected: !!h?.apiKey, connectedAt: h?.connectedAt || null, label: h?.label || null, keyHint: h?.keyHint || null,
        stats: { sent: sent._sum.recipientCount || 0, failed, lastActivity: last?.createdAt || null }
    });
};

export const connect = async (req: Request, res: Response) => {
    try {
        const apiKey = String(req.body.apiKey || '').trim();
        const label = String(req.body.label || '').trim() || null;
        if (!apiKey) return res.status(400).json({ message: 'API key is required.' });
        await new HappileeService(apiKey).validate();
        const orgId = orgOf(req);
        const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { integrations: true } });
        const integrations = { ...((org?.integrations as any) || {}), happilee: { apiKey: encrypt(apiKey), keyHint: apiKey.slice(-4), label, connectedAt: new Date().toISOString() } };
        await prisma.organisation.update({ where: { id: orgId }, data: { integrations } });
        res.json({ connected: true });
    } catch (e) { res.status(400).json({ message: errMsg(e, 'Could not connect Happilee') }); }
};

export const disconnect = async (req: Request, res: Response) => {
    const orgId = orgOf(req);
    const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { integrations: true } });
    const integrations: any = { ...((org?.integrations as any) || {}) };
    delete integrations.happilee;
    await prisma.organisation.update({ where: { id: orgId }, data: { integrations } });
    res.json({ connected: false });
};

export const templates = async (req: Request, res: Response) => {
    const svc = await client(req, res); if (!svc) return;
    try {
        const list = await svc.getTemplatesPage({ search: String(req.query.search || '') || undefined, limit: Math.min(Number(req.query.limit) || 50, 100), pageNumber: Number(req.query.pageNumber) || 1 });
        res.json({ data: list });
    } catch (e) { res.status(502).json({ message: errMsg(e, 'Failed to fetch templates') }); }
};

/** Send one template. Either `leadId` or `phone` (digits with country code). `params` = [{name, value}]. */
export const sendTemplate = async (req: Request, res: Response) => {
    const svc = await client(req, res); if (!svc) return;
    const { leadId, templateId, templateName, params, headerMediaUrl, tags } = req.body;
    let phone: string = String(req.body.phone || '').replace(/\D/g, '');
    if (!templateId) return res.status(400).json({ message: 'Choose a template.' });
    let tokenLead: TokenLead = {};
    if (leadId) {
        const [lead] = await loadLeads(req, [leadId]);
        if (!lead) return res.status(404).json({ message: 'Lead not found.' });
        phone = fullPhone(lead);
        tokenLead = lead;
    }
    if (phone.length < 8) return res.status(400).json({ message: 'Enter a valid phone number with country code.' });
    const flat: Record<string, string> = {};
    for (const p of Array.isArray(params) ? params : []) if (p?.name) flat[String(p.name)] = fillTokens(String(p.value ?? ''), tokenLead);
    const base = { organisationId: orgOf(req), userId: (req as any).user.id, leadId: leadId || null, kind: 'single', phone, templateId: String(templateId), templateName: templateName || null };
    try {
        const r = headerMediaUrl
            ? await svc.sendTemplateWithHeader(phone, templateId, flat, String(headerMediaUrl), Array.isArray(tags) ? tags : undefined)
            : await svc.sendTemplateById(phone, templateId, Object.entries(flat).map(([name, value]) => ({ name, value })));
        const log = await prisma.happileeMessageLog.create({ data: { ...base, messageUid: r.messageUid || null, status: 'sent' } });
        res.json({ log });
    } catch (e) {
        await prisma.happileeMessageLog.create({ data: { ...base, status: 'failed', error: errMsg(e, 'Failed') } }).catch(() => null);
        res.status(502).json({ message: errMsg(e, 'Failed to send') });
    }
};

/** Broadcast one template to many leads (`leadIds`) and/or raw `numbers` [{name, phone}]. */
export const broadcast = async (req: Request, res: Response) => {
    const svc = await client(req, res); if (!svc) return;
    const { templateId, templateName, leadIds, numbers, bodyParams, headerMediaUrl } = req.body;
    if (!templateId) return res.status(400).json({ message: 'Choose a template.' });
    const recipients: { name: string; phone_number: string; country_code: string }[] = [];
    const seen = new Set<string>();
    if (Array.isArray(leadIds) && leadIds.length) {
        for (const l of await loadLeads(req, leadIds.slice(0, MAX_BROADCAST))) {
            const { cc, national } = splitPhone(l);
            if (national.length < 6 || seen.has(cc + national)) continue;
            seen.add(cc + national);
            recipients.push({ name: [l.firstName, l.lastName].filter(Boolean).join(' '), phone_number: national, country_code: cc });
        }
    }
    if (Array.isArray(numbers)) {
        for (const n of numbers) {
            const digits = String(n?.phone || '').replace(/\D/g, '');
            if (digits.length < 8 || seen.has(digits)) continue;
            seen.add(digits);
            // Numbers pasted by hand must include the country code; split off a leading 91 for 12-digit Indian numbers.
            const cc = digits.length > 10 ? digits.slice(0, digits.length - 10) : '91';
            recipients.push({ name: String(n?.name || ''), phone_number: digits.slice(-10), country_code: cc });
        }
    }
    if (!recipients.length) return res.status(400).json({ message: 'No valid recipients.' });
    if (recipients.length > MAX_BROADCAST) return res.status(400).json({ message: `A broadcast is limited to ${MAX_BROADCAST} recipients.` });
    const base = { organisationId: orgOf(req), userId: (req as any).user.id, kind: 'broadcast', recipientCount: recipients.length, templateId: String(templateId), templateName: templateName || null };

    // Personalised: values contain [first_name] etc., so each person gets their own message, sent one by one in the background.
    if (Object.values(bodyParams || {}).some(hasToken)) {
        if (recipients.length > MAX_PERSONALISED) return res.status(400).json({ message: `Personalised broadcasts (using [name] etc.) are limited to ${MAX_PERSONALISED} recipients. Remove the placeholders or send in smaller batches.` });
        const leadById = new Map<string, any>();
        if (Array.isArray(leadIds)) for (const l of await loadLeads(req, leadIds.slice(0, MAX_BROADCAST))) leadById.set(`${splitPhone(l).cc}${splitPhone(l).national}`, l);
        const log = await prisma.happileeMessageLog.create({ data: { ...base, status: 'queued' } });
        res.json({ log, recipients: recipients.length, personalised: true, message: 'Sending personalised messages in the background.' });
        (async () => {
            let sent = 0, failed = 0; let firstErr = '';
            for (const r of recipients) {
                const lead = leadById.get(`${r.country_code}${r.phone_number}`) || { firstName: r.name.split(' ')[0], lastName: r.name.split(' ').slice(1).join(' '), phone: r.phone_number };
                try {
                    const vals = fillAll(bodyParams || {}, lead);
                    if (headerMediaUrl) await svc.sendTemplateWithHeader(`${r.country_code}${r.phone_number}`, templateId, vals, String(headerMediaUrl));
                    else await svc.sendTemplateById(`${r.country_code}${r.phone_number}`, templateId, Object.entries(vals).map(([name, value]) => ({ name, value })));
                    sent++;
                } catch (e) { failed++; if (!firstErr) firstErr = errMsg(e, 'Failed'); }
                await sleep(250);
            }
            await prisma.happileeMessageLog.update({ where: { id: log.id }, data: { status: sent === 0 ? 'failed' : 'sent', error: failed ? `${failed} of ${recipients.length} failed. First error: ${firstErr}` : null, recipientCount: sent || recipients.length } }).catch(() => null);
        })().catch(err => console.error('[Happilee] personalised broadcast crashed:', err));
        return;
    }
    try {
        const r = await svc.broadcast(templateId, recipients, bodyParams || {}, headerMediaUrl || undefined);
        if (r?.success === false) throw new Error(r.message || 'Happilee rejected the broadcast');
        const log = await prisma.happileeMessageLog.create({ data: { ...base, status: 'queued' } });
        res.json({ log, recipients: recipients.length, message: r?.message });
    } catch (e) {
        await prisma.happileeMessageLog.create({ data: { ...base, status: 'failed', error: errMsg(e, 'Failed') } }).catch(() => null);
        res.status(502).json({ message: errMsg(e, 'Failed to start broadcast') });
    }
};

/** Push CRM leads into Happilee as contacts. */
export const syncContacts = async (req: Request, res: Response) => {
    const svc = await client(req, res); if (!svc) return;
    const { leadIds, tags } = req.body;
    if (!Array.isArray(leadIds) || !leadIds.length) return res.status(400).json({ message: 'Select at least one lead.' });
    const leads = await loadLeads(req, leadIds.slice(0, 500));
    let ok = 0; const failed: string[] = [];
    for (const l of leads) {
        const { cc, national } = splitPhone(l);
        try {
            await svc.createContact({ phone: national, countryCode: `+${cc}`, firstName: l.firstName, lastName: l.lastName || undefined, email: l.email || undefined, tags: Array.isArray(tags) && tags.length ? tags : undefined, parameters: [{ name: 'company', value: l.company || '' }, { name: 'lead_source', value: String(l.source || '') }, { name: 'lead_status', value: String(l.status || '') }] });
            ok++;
        } catch (e) { failed.push(`${l.firstName}: ${errMsg(e, 'failed')}`); }
    }
    res.json({ synced: ok, failed: failed.length, errors: failed.slice(0, 10) });
};

export const updateTags = async (req: Request, res: Response) => {
    const svc = await client(req, res); if (!svc) return;
    const { phone, add, remove } = req.body;
    if (!phone || (!add && !remove)) return res.status(400).json({ message: 'Phone and a tag to add or remove are required.' });
    try { await svc.updateTags(phone, add, remove); res.json({ ok: true }); } catch (e) { res.status(502).json({ message: errMsg(e, 'Failed to update tags') }); }
};

export const messages = async (req: Request, res: Response) => {
    const orgId = orgOf(req);
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = 25;
    const [rows, total] = await Promise.all([
        prisma.happileeMessageLog.findMany({ where: { organisationId: orgId }, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
        prisma.happileeMessageLog.count({ where: { organisationId: orgId } })
    ]);
    res.json({ data: rows, total, page, pages: Math.ceil(total / limit) });
};

/** Refresh one logged message's delivery status from Happilee. */
export const refreshStatus = async (req: Request, res: Response) => {
    const svc = await client(req, res); if (!svc) return;
    const log = await prisma.happileeMessageLog.findFirst({ where: { id: String(req.params.id), organisationId: orgOf(req) } });
    if (!log?.messageUid) return res.status(404).json({ message: 'This entry has no message id to check.' });
    try {
        const r = await svc.checkMessageStatus(log.messageUid);
        const updated = r?.status ? await prisma.happileeMessageLog.update({ where: { id: log.id }, data: { status: String(r.status).toLowerCase() } }) : log;
        res.json({ log: updated });
    } catch (e) { res.status(502).json({ message: errMsg(e, 'Could not check status') }); }
};

/** Upload a file (image / video / document) to Happilee and return its CDN URL, for template media headers. */
export const uploadMedia = async (req: Request, res: Response) => {
    const svc = await client(req, res); if (!svc) return;
    const file = (req as any).file;
    if (!file) return res.status(400).json({ message: 'Choose a file to upload.' });
    try { res.json({ url: await svc.uploadFile(file.buffer, file.originalname, file.mimetype) }); } catch (e) { res.status(502).json({ message: errMsg(e, 'Upload failed') }); }
};

// ---------------------------------------------------------------------------
// Webhooks: Happilee -> CRM. Each organisation gets a secret URL; in Happilee > Webhooks the client adds one
// webhook per type (name, type, URL). Payload shapes are not documented, so parsing is defensive and the raw
// payloads are kept (last 100) so the mapping can be checked against what Happilee really sends.
// ---------------------------------------------------------------------------
import crypto from 'crypto';

export const WEBHOOK_TYPES = [
    { key: 'new_contact', label: 'New Contact', createsLead: true },
    { key: 'new_contact_manual', label: 'New Contact (Manual)', createsLead: true },
    { key: 'fb_lead_created', label: 'FB Lead Created', createsLead: true },
    { key: 'ad_referral_captured', label: 'Ad Referral Captured', createsLead: true },
    { key: 'new_message', label: 'New Message', createsLead: false },
    { key: 'new_trigger_existing_contact', label: 'New Trigger (Existing Contact)', createsLead: false },
    { key: 'selected_domain', label: 'Selected Domain', createsLead: false },
    { key: 'assigned_operator', label: 'Assigned Operator', createsLead: false },
] as const;
const DEFAULT_CREATE_ON = WEBHOOK_TYPES.filter(t => t.createsLead).map(t => t.key as string);

const PUBLIC_BASE = process.env.PUBLIC_API_URL || process.env.API_PUBLIC_URL || 'https://pypecrm.com';

async function webhookConfig(orgId: string, create = false) {
    const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { integrations: true } });
    const integrations: any = { ...((org?.integrations as any) || {}) };
    const h = { ...(integrations.happilee || {}) };
    let changed = false;
    if (!h.webhookToken && create) { h.webhookToken = crypto.randomBytes(24).toString('hex'); changed = true; }
    if (!Array.isArray(h.webhookCreateOn)) { h.webhookCreateOn = DEFAULT_CREATE_ON; if (create) changed = true; }
    if (changed) { integrations.happilee = h; await prisma.organisation.update({ where: { id: orgId }, data: { integrations } }); }
    return h as { webhookToken?: string; webhookCreateOn: string[] };
}

export const webhookInfo = async (req: Request, res: Response) => {
    const orgId = orgOf(req);
    const h = await webhookConfig(orgId, true);
    const events = await prisma.happileeWebhookEvent.findMany({ where: { organisationId: orgId }, orderBy: { createdAt: 'desc' }, take: 20 });
    res.json({
        baseUrl: `${PUBLIC_BASE}/api/happilee/webhook/${h.webhookToken}`,
        types: WEBHOOK_TYPES.map(t => ({ key: t.key, label: t.label, url: `${PUBLIC_BASE}/api/happilee/webhook/${h.webhookToken}?type=${t.key}`, createLead: h.webhookCreateOn.includes(t.key) })),
        events
    });
};

export const webhookSettings = async (req: Request, res: Response) => {
    const orgId = orgOf(req);
    const valid = WEBHOOK_TYPES.map(t => t.key as string);
    const createOn = (Array.isArray(req.body.createOn) ? req.body.createOn : []).filter((k: any) => valid.includes(k));
    const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { integrations: true } });
    const integrations: any = { ...((org?.integrations as any) || {}) };
    integrations.happilee = { ...(integrations.happilee || {}), webhookCreateOn: createOn };
    await prisma.organisation.update({ where: { id: orgId }, data: { integrations } });
    res.json({ createOn });
};

export const webhookRotate = async (req: Request, res: Response) => {
    const orgId = orgOf(req);
    const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { integrations: true } });
    const integrations: any = { ...((org?.integrations as any) || {}) };
    integrations.happilee = { ...(integrations.happilee || {}), webhookToken: crypto.randomBytes(24).toString('hex') };
    await prisma.organisation.update({ where: { id: orgId }, data: { integrations } });
    res.json({ ok: true });
};

/** Flatten a nested payload into lowercase "last key" -> first string/number value. */
function flatten(obj: any, out: Record<string, string> = {}, depth = 0): Record<string, string> {
    if (!obj || typeof obj !== 'object' || depth > 5) return out;
    for (const [k, v] of Object.entries(obj)) {
        const key = k.toLowerCase().replace(/[\s-]/g, '_');
        if (v && typeof v === 'object') flatten(v, out, depth + 1);
        else if ((typeof v === 'string' || typeof v === 'number') && String(v).trim() && !(key in out)) out[key] = String(v).trim();
    }
    return out;
}
const pick = (m: Record<string, string>, keys: string[]) => { for (const k of keys) if (m[k]) return m[k]; return ''; };

const normType = (raw: string) => raw.toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_|_$/g, '');
const TYPE_ALIASES: Record<string, string> = { ad_referral: 'ad_referral_captured', add_referral_captured: 'ad_referral_captured', referral_captured: 'ad_referral_captured', new_trigger: 'new_trigger_existing_contact', new_trigger_existing: 'new_trigger_existing_contact', facebook_lead_created: 'fb_lead_created', fb_lead: 'fb_lead_created' };

/** PUBLIC (no login): called by Happilee. Always answers 200 quickly so Happilee does not retry endlessly. */
export const webhookReceive = async (req: Request, res: Response) => {
    const token = String(req.params.token || '');
    const org = token.length >= 32 ? await prisma.organisation.findFirst({ where: { isDeleted: false, integrations: { path: ['happilee', 'webhookToken'], equals: token } as any }, select: { id: true, integrations: true } }) : null;
    if (!org) return res.status(404).json({ message: 'Unknown webhook' });
    const { isHappileeEnabled } = await import('../services/whatsAppFeature');
    if (!(await isHappileeEnabled(org.id))) return res.status(403).json({ message: 'Happilee is not enabled' });

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const flat = flatten(body);
    let type = normType(String(req.query.type || pick(flat, ['webhook_type', 'event_type', 'event', 'type', 'trigger_type', 'trigger']) || 'unknown'));
    type = TYPE_ALIASES[type] || type;
    const createOn: string[] = ((org.integrations as any)?.happilee?.webhookCreateOn) || DEFAULT_CREATE_ON;

    let outcome = 'ignored'; let leadId: string | null = null;
    try {
        if (createOn.includes(type)) {
            const rawPhone = pick(flat, ['phone_number', 'phone', 'mobile', 'mobile_number', 'whatsapp_number', 'whatsapp', 'wa_id', 'contact_number', 'candidate_phone_number', 'number', 'from']);
            const phone = rawPhone.replace(/[^\d+]/g, '');
            if (phone.replace(/\D/g, '').length < 8) outcome = 'no_phone';
            else {
                const first = pick(flat, ['first_name', 'firstname']);
                const last = pick(flat, ['last_name', 'lastname']);
                const name = first ? [first, last].filter(Boolean).join(' ') : pick(flat, ['name', 'full_name', 'profile_name', 'display_name', 'contact_name', 'customer_name']);
                const cc = pick(flat, ['country_code', 'phonecountrycode']);
                const fbLike = type === 'fb_lead_created' || type === 'ad_referral_captured';
                const lead = {
                    name: name || undefined, phone: cc && !phone.startsWith('+') && phone.length <= 10 ? `+${cc.replace(/\D/g, '')}${phone}` : phone,
                    email: pick(flat, ['email', 'email_address']) || undefined,
                    company: pick(flat, ['company', 'company_name']) || undefined,
                    message: pick(flat, ['message', 'text', 'body', 'last_message']) || undefined,
                    source: fbLike ? 'meta_ads' : 'whatsapp',
                    campaignName: pick(flat, ['campaign_name', 'campaign', 'ad_name', 'headline', 'source_id']) || 'Happilee',
                };
                const { createLeadHandler } = await import('../routes/apiRoutes');
                const result: { code: number; body: any } = await new Promise(resolve => {
                    const fakeRes: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: any) { resolve({ code: this.statusCode, body: b }); return this; } };
                    createLeadHandler({ body: lead, query: {}, header: () => undefined, user: { id: 'api-user', organisationId: org.id, role: 'api_client' } }, fakeRes).catch(() => resolve({ code: 500, body: {} }));
                });
                leadId = result.body?.id || result.body?.lead?.id || result.body?.leadId || null;
                outcome = result.code >= 400 ? `error: ${result.body?.message || result.code}` : result.body?.blocked ? 'blocked' : (result.body?.isReEnquiry || result.body?.duplicate || /duplicate|re-?enquir|exist/i.test(String(result.body?.message || ''))) ? 'duplicate' : 'lead_created';
            }
        }
    } catch (e) { outcome = `error: ${(e as Error).message}`.slice(0, 200); }

    await prisma.happileeWebhookEvent.create({ data: { organisationId: org.id, type, payload: body as any, outcome, leadId } }).catch(() => null);
    prisma.happileeWebhookEvent.findMany({ where: { organisationId: org.id }, orderBy: { createdAt: 'desc' }, skip: 100, select: { id: true } })
        .then(old => old.length ? prisma.happileeWebhookEvent.deleteMany({ where: { id: { in: old.map(o => o.id) } } }) : null).catch(() => null);
    res.json({ ok: true, outcome });
};
