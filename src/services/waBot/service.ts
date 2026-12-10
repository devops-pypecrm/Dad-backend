import axios from 'axios';
import prisma from '../../config/prisma';
import { complete, Msg } from '../aiInsights/llm';
import { DuplicateLeadService } from '../duplicateLeadService';
import { NotificationService } from '../notificationService';
import { buildSystemPrompt, sanitizePersona } from './persona';

/**
 * Brain of the WhatsApp auto-reply bot. The separate Dad-wa-bot service only carries
 * messages (Baileys); every decision is made here so it stays per-organisation, uses the
 * organisation's own AI provider, and writes into the CRM.
 *
 * Safety rules enforced here: only ever answers people who messaged first, stops for a chat
 * the moment a human replies from the phone or the person asks to stop, and caps new chats per day.
 */

const STOP_WORDS = /^\s*(stop|unsubscribe|opt ?out|no more|don'?t message)\b/i;
const MAX_INBOUND_CHARS = 2000;

const BOT_URL = () => process.env.WA_BOT_URL || 'http://127.0.0.1:5055';
const secret = () => process.env.WA_BOT_SECRET || '';

const startOfDay = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
function cleanCollected(c: Record<string, unknown>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(c).slice(0, 16)) if (v && typeof v !== 'object' && /^[a-z0-9_]{1,30}$/.test(k)) out[k] = String(v).slice(0, 200);
    return out;
}
const digits = (s: string) => String(s || '').replace(/\D/g, '');

export async function getOrCreateSettings(orgId: string) {
    return prisma.waBotSettings.upsert({ where: { organisationId: orgId }, update: {}, create: { organisationId: orgId } });
}

export async function updateStatus(orgId: string, status: string, extra: { number?: string | null; error?: string | null } = {}) {
    const cur = await getOrCreateSettings(orgId);
    // A freshly linked number starts answering straight away (it can be switched off on the Connect page)
    const freshLink = status === 'connected' && !!extra.number && cur.connectedNumber !== extra.number;
    await prisma.waBotSettings.update({
        where: { organisationId: orgId },
        data: {
            ...(freshLink ? { enabled: true } : {}),
            status,
            ...(extra.number !== undefined ? { connectedNumber: extra.number } : {}),
            ...(extra.error !== undefined ? { lastError: extra.error } : {}),
            ...(status === 'connected' ? { lastConnectedAt: new Date(), lastError: null } : {}),
            // Never keep sending after the number was logged out or looks restricted
            ...(status === 'logged_out' || status === 'banned_suspected' ? { enabled: false } : {}),
        },
    });
}

/** Ask the bot service to do something (start, stop, logout, qr...). Never throws. */
export async function botCall(method: 'get' | 'post', path: string, data?: any): Promise<{ ok: boolean; data?: any; error?: string }> {
    try {
        const r = await axios({ method, url: `${BOT_URL()}${path}`, data, timeout: 20000, headers: { 'x-bot-secret': secret() } });
        return { ok: true, data: r.data };
    } catch (e: any) {
        return { ok: false, error: e.response?.data?.message || (e.code === 'ECONNREFUSED' ? 'The WhatsApp bot service is not running' : e.message) };
    }
}

// ─── Lead handling ───────────────────────────────────────────────────────────

async function ensureLead(orgId: string, chat: { id: string; leadId: string | null }, phone: string, name: string | null): Promise<string | null> {
    if (chat.leadId) return chat.leadId;
    try {
        const dup = await DuplicateLeadService.checkDuplicate(phone, null, orgId);
        let leadId: string | null = dup.isDuplicate && dup.existingLead ? dup.existingLead.id : null;
        if (!leadId) {
            const n = (name || '').trim() || `WhatsApp ${phone.slice(-4)}`;
            const lead = await prisma.lead.create({
                data: {
                    firstName: n.split(' ')[0], lastName: n.split(' ').slice(1).join(' ') || '', phone, source: 'whatsapp',
                    status: 'new', organisationId: orgId, sourceDetails: { channel: 'whatsapp_bot' },
                },
            });
            try {
                const { DistributionService } = await import('../distributionService');
                await DistributionService.assignLead(lead, orgId);
            } catch (e) { console.warn('[waBot] assign failed', (e as Error).message); }
            leadId = lead.id;
        }
        await prisma.waBotChat.update({ where: { id: chat.id }, data: { leadId } });
        return leadId;
    } catch (e: any) {
        if (e?.code === 'P2002') {
            const dup = await DuplicateLeadService.checkDuplicate(phone, null, orgId);
            return dup.existingLead?.id || null;
        }
        console.warn('[waBot] lead create failed', e.message);
        return null;
    }
}

async function syncLead(orgId: string, leadId: string, c: any) {
    try {
        const lead = await prisma.lead.findFirst({ where: { id: leadId, organisationId: orgId }, select: { firstName: true, company: true, enquiryAbout: true, customFields: true, sourceDetails: true } });
        if (!lead) return;
        const data: any = {};
        if (c.name && /^WhatsApp \d{4}$/.test(lead.firstName)) { data.firstName = String(c.name).split(' ')[0]; data.lastName = String(c.name).split(' ').slice(1).join(' ') || ''; }
        if (c.business && !lead.company) data.company = String(c.business).slice(0, 120);
        if (c.need && !lead.enquiryAbout) data.enquiryAbout = String(c.need).slice(0, 300);
        if (c.budget) data.sourceDetails = { ...((lead.sourceDetails as any) || {}), waBot: { ...(((lead.sourceDetails as any) || {}).waBot || {}), budget: c.budget } };
        if (Object.keys(data).length) await prisma.lead.update({ where: { id: leadId }, data });
    } catch (e) { console.warn('[waBot] lead sync failed', (e as Error).message); }
}

// ─── Inbound ─────────────────────────────────────────────────────────────────

export interface InboundResult {
    action: 'reply' | 'ignore';
    reason?: string;
    reply?: string;
    delayMs?: number;
    typingMs?: number;
    meta?: { serious: boolean; handoff: boolean; label: string; need: string };
}

export async function handleInbound(orgId: string, input: { phone: string; name?: string | null; text: string; waMessageId?: string | null }): Promise<InboundResult> {
    const phone = digits(input.phone);
    const text = String(input.text || '').trim().slice(0, MAX_INBOUND_CHARS);
    if (!phone || !text) return { action: 'ignore', reason: 'empty' };

    const s = await getOrCreateSettings(orgId);

    // Always record what the customer wrote, even when the bot stays silent
    const chat = await prisma.waBotChat.upsert({
        where: { organisationId_phone: { organisationId: orgId, phone } },
        update: { lastInboundAt: new Date(), ...(input.name ? { name: input.name } : {}) },
        create: { organisationId: orgId, phone, name: input.name || null, lastInboundAt: new Date() },
    });
    try {
        await prisma.waBotMessage.create({ data: { chatId: chat.id, organisationId: orgId, direction: 'in', text, waMessageId: input.waMessageId || null } });
    } catch (e: any) {
        if (e?.code === 'P2002') return { action: 'ignore', reason: 'duplicate' };
        throw e;
    }
    const leadId = await ensureLead(orgId, chat, phone, chat.name);

    if (!s.enabled || s.status !== 'connected') return { action: 'ignore', reason: 'bot_off' };

    if (STOP_WORDS.test(text)) {
        await prisma.waBotChat.update({ where: { id: chat.id }, data: { paused: true, pauseReason: 'customer_opt_out' } });
        return { action: 'ignore', reason: 'opt_out' };
    }
    if (chat.paused || (chat.pausedUntil && chat.pausedUntil > new Date())) return { action: 'ignore', reason: 'paused' };

    // Daily cap applies to chats the bot starts answering today
    const repliedToday = await prisma.waBotMessage.findFirst({ where: { chatId: chat.id, byBot: true, createdAt: { gte: startOfDay() } }, select: { id: true } });
    if (!repliedToday) {
        const chatsToday = (await prisma.waBotMessage.groupBy({ by: ['chatId'], where: { organisationId: orgId, byBot: true, createdAt: { gte: startOfDay() } } })).length;
        if (chatsToday >= s.dailyChatCap) return { action: 'ignore', reason: 'daily_cap' };
    }

    // Conversation so far
    const rows = await prisma.waBotMessage.findMany({ where: { chatId: chat.id }, orderBy: { createdAt: 'desc' }, take: s.historyLimit });
    const history: Msg[] = rows.reverse().map((m) => ({ role: m.direction === 'in' ? 'user' : 'assistant', content: m.text }));
    const business = s.businessName || 'our company';
    const persona = sanitizePersona(s.persona);
    const legacy = (s.systemPrompt || '').replace(/\{business\}/g, business);
    const system = buildSystemPrompt(persona, business, (chat.collected as any) || null, legacy);

    const r = await complete(orgId, [{ role: 'system', content: system }, ...history], { json: true, maxTokens: s.maxReplyTokens, temperature: 0.5 });
    if (!r) return { action: 'ignore', reason: 'ai_unavailable' };

    let out: any = null;
    const raw = r.text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
    if (a >= 0 && b > a) { try { out = JSON.parse(raw.slice(a, b + 1)); } catch { /* fall through */ } }
    const reply = String(out?.reply || (out ? '' : raw)).trim().slice(0, 1000);
    if (!reply) return { action: 'ignore', reason: 'empty_reply' };

    const collected = out?.collected && typeof out.collected === 'object' ? out.collected : null;
    const serious = !!out?.serious;
    const handoff = !!out?.handoff;

    await prisma.waBotChat.update({
        where: { id: chat.id },
        data: {
            ...(collected ? { collected: { ...((chat.collected as any) || {}), ...cleanCollected(collected) } } : {}),
        },
    });
    if (leadId && collected) await syncLead(orgId, leadId, collected);

    // Pause / alert only take effect once this reply is really sent (see recordSent)
    const meta = { serious, handoff, label: String(collected?.name || chat.name || phone), need: collected?.need ? String(collected.need) : '' };

    // Human-like pacing: wait 5-20s (configurable), type for a few seconds proportional to length
    const lo = Math.max(1, s.minDelaySec), hi = Math.max(lo, s.maxDelaySec);
    const delayMs = (lo + Math.random() * (hi - lo)) * 1000;
    const typingMs = Math.min(8000, 1500 + reply.length * 40) * (0.8 + Math.random() * 0.4);
    return { action: 'reply', reply, delayMs: Math.round(delayMs), typingMs: Math.round(typingMs), meta };
}

/** The owner replied from the phone: pause the bot for this chat. */
export async function handleHumanReply(orgId: string, phoneIn: string, text: string) {
    const phone = digits(phoneIn);
    const s = await getOrCreateSettings(orgId);
    const chat = await prisma.waBotChat.findUnique({ where: { organisationId_phone: { organisationId: orgId, phone } } });
    if (!chat) return;
    await prisma.waBotChat.update({ where: { id: chat.id }, data: { pausedUntil: new Date(Date.now() + s.pauseHoursOnHuman * 3600 * 1000), pauseReason: 'human_replied' } });
    if (text) await prisma.waBotMessage.create({ data: { chatId: chat.id, organisationId: orgId, direction: 'out', text: text.slice(0, 2000), byBot: false } });
}

/** The bot really sent this reply: store it, then apply pause / alerts. Returns an optional ping for the owner's own number. */
export async function recordSent(orgId: string, phoneIn: string, text: string, waMessageId: string | null, meta?: { serious: boolean; handoff: boolean; label: string; need: string }) {
    const phone = digits(phoneIn);
    const chat = await prisma.waBotChat.findUnique({ where: { organisationId_phone: { organisationId: orgId, phone } } });
    if (!chat) return { alert: null };
    try {
        await prisma.waBotMessage.create({ data: { chatId: chat.id, organisationId: orgId, direction: 'out', text: text.slice(0, 2000), byBot: true, waMessageId: waMessageId || null } });
    } catch (e: any) { if (e?.code !== 'P2002') throw e; }
    const s = await getOrCreateSettings(orgId);
    await prisma.waBotChat.update({
        where: { id: chat.id },
        data: { lastBotReplyAt: new Date(), ...(meta?.serious ? { isSerious: true } : {}), ...(meta?.handoff ? { paused: true, pauseReason: 'ai_handoff' } : {}) },
    });
    let alert: { phone: string; text: string } | null = null;
    if (meta && (meta.serious || meta.handoff) && !chat.isSerious) {
        const msg = `${meta.handoff ? 'Needs a human' : 'Serious lead'}: ${meta.label} (+${phone})${meta.need ? ` – ${meta.need}` : ''}`;
        try {
            const lead = chat.leadId ? await prisma.lead.findUnique({ where: { id: chat.leadId }, select: { assignedToId: true } }) : null;
            const target = s.notifyUserId || lead?.assignedToId;
            if (target) await NotificationService.send(target, 'WhatsApp bot', msg, 'info');
        } catch (e) { console.warn('[waBot] notify failed', (e as Error).message); }
        if (s.notifyPhone) alert = { phone: digits(s.notifyPhone), text: msg };
    }
    return { alert };
}
