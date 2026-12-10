import prisma from '../../config/prisma';
import { botCall, sessionKey } from './service';
import { isOrgSuspended } from '../orgSuspension';

/**
 * First-call WhatsApp follow-up.
 *
 * When a sales user's phone has its FIRST call with a number (any direction), and that user linked their own
 * WhatsApp, a short message about the call is sent from THEIR number a minute or two later. If the person
 * replies, the normal bot (see service.ts handleInbound) carries on the conversation.
 *
 * Ban-avoidance: only the first call ever with that number, only fresh calls (never old call-history uploads),
 * a per-user daily cap, no messages at night, random delay, a STOP line, numbers not on WhatsApp are skipped.
 */

export interface CallFollowupConfig {
    enabled: boolean;
    answered: string;
    missed: string;
    unanswered: string;
    minDelayMin: number;
    maxDelayMin: number;
    dailyCapPerUser: number;
    startHour: number; // local (IST) hour, inclusive
    endHour: number; // local (IST) hour, exclusive
    defaultCountryCode: string;
}

const STOP_LINE = '\n\n(Reply STOP if you would rather not get messages from us.)';

export const DEFAULT_FOLLOWUP: CallFollowupConfig = {
    enabled: true,
    answered: `Hi {name}, this is {rep} from {business}. Thank you for speaking with us just now! If you would like details or have any questions, just reply here and we will help you.${STOP_LINE}`,
    missed: `Hi {name}, this is {rep} from {business}. Sorry we missed your call! How can we help you? You can message us right here.${STOP_LINE}`,
    unanswered: `Hi {name}, this is {rep} from {business}. We tried reaching you by phone just now. Is this a good time, or would you prefer to chat here?${STOP_LINE}`,
    minDelayMin: 1,
    maxDelayMin: 4,
    dailyCapPerUser: 25,
    startHour: 8,
    endHour: 21,
    defaultCountryCode: '91',
};

const num = (v: unknown, lo: number, hi: number, d: number) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
const txt = (v: unknown, d: string) => (typeof v === 'string' ? v.slice(0, 600) : d);

export function sanitizeFollowup(raw: unknown): CallFollowupConfig {
    const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const d = DEFAULT_FOLLOWUP;
    const minDelayMin = num(r.minDelayMin, 0, 60, d.minDelayMin);
    return {
        enabled: typeof r.enabled === 'boolean' ? r.enabled : d.enabled,
        answered: txt(r.answered, d.answered),
        missed: txt(r.missed, d.missed),
        unanswered: txt(r.unanswered, d.unanswered),
        minDelayMin,
        maxDelayMin: Math.max(minDelayMin, num(r.maxDelayMin, 0, 120, d.maxDelayMin)),
        dailyCapPerUser: num(r.dailyCapPerUser, 1, 300, d.dailyCapPerUser),
        startHour: num(r.startHour, 0, 23, d.startHour),
        endHour: num(r.endHour, 1, 24, d.endHour),
        defaultCountryCode: String(r.defaultCountryCode ?? d.defaultCountryCode).replace(/\D/g, '').slice(0, 4) || d.defaultCountryCode,
    };
}

const FRESH_CALL_MS = 30 * 60 * 1000; // call history uploaded later (e.g. right after installing the app) never triggers messages

function istHour(): number { return new Date(Date.now() + 330 * 60 * 1000).getUTCHours(); }
function startOfDayIst(): Date {
    const t = new Date(Date.now() + 330 * 60 * 1000);
    t.setUTCHours(0, 0, 0, 0);
    return new Date(t.getTime() - 330 * 60 * 1000);
}

/** Full international digits (no +) for a number as it appears in a phone's call log. */
export function toWhatsAppDigits(raw: string, cc: string): string | null {
    let d = String(raw || '').replace(/\D/g, '');
    if (!d) return null;
    if (d.startsWith('00')) d = d.slice(2);
    else if (d.length === 11 && d.startsWith('0')) d = cc + d.slice(1);
    else if (d.length === 10) d = cc + d;
    return d.length >= 11 && d.length <= 15 ? d : null;
}

export type CallKind = 'answered' | 'missed' | 'unanswered';

/** Decide and schedule a follow-up. Never throws: a failure here must not break call sync. */
export async function maybeFollowUpFirstCall(input: {
    userId: string;
    organisationId: string;
    phoneNumber: string;
    callDate: Date;
    kind: CallKind;
    leadId?: string | null;
    leadName?: string | null;
}): Promise<{ sent: boolean; reason?: string }> {
    try {
        if (Date.now() - input.callDate.getTime() > FRESH_CALL_MS) return { sent: false, reason: 'old_call' };

        if (await isOrgSuspended(input.organisationId)) return { sent: false, reason: 'org_suspended' };

        const settings = await prisma.waBotSettings.findUnique({ where: { organisationId: input.organisationId }, select: { callFollowup: true, businessName: true } });
        const cfg = sanitizeFollowup(settings?.callFollowup);
        if (!cfg.enabled) return { sent: false, reason: 'disabled' };
        const template = cfg[input.kind].trim();
        if (!template) return { sent: false, reason: 'no_template' };

        const sess = await prisma.waUserSession.findUnique({ where: { userId: input.userId } });
        if (!sess || !sess.enabled || sess.status !== 'connected' || sess.organisationId !== input.organisationId) return { sent: false, reason: 'user_not_connected' };

        const hour = istHour();
        if (hour < cfg.startHour || hour >= cfg.endHour) return { sent: false, reason: 'quiet_hours' };

        const phone = toWhatsAppDigits(input.phoneNumber, cfg.defaultCountryCode);
        if (!phone) return { sent: false, reason: 'bad_number' };
        if (sess.connectedNumber && phone.endsWith(sess.connectedNumber.slice(-10))) return { sent: false, reason: 'own_number' };
        const last10 = phone.slice(-10);

        // "First call": this must be the only call ever logged with this number
        const variations = Array.from(new Set([last10, `+${phone}`, phone, `0${last10}`, `+91${last10}`, `91${last10}`, input.phoneNumber]));
        const calls = await prisma.interaction.count({
            where: { organisationId: input.organisationId, type: 'call', OR: [{ phoneNumber: { in: variations } }, ...(input.leadId ? [{ leadId: input.leadId }] : [])] },
        });
        if (calls > 1) return { sent: false, reason: 'not_first_call' };

        // Never message someone who already has a bot chat with anyone in this organisation
        const existing = await prisma.waBotChat.findFirst({ where: { organisationId: input.organisationId, phone: { endsWith: last10 } }, select: { id: true } });
        if (existing) return { sent: false, reason: 'already_chatted' };

        const today = await prisma.waBotChat.count({ where: { organisationId: input.organisationId, ownerKey: input.userId, source: 'call', createdAt: { gte: startOfDayIst() } } });
        if (today >= cfg.dailyCapPerUser) return { sent: false, reason: 'daily_cap' };

        const user = await prisma.user.findUnique({ where: { id: input.userId }, select: { firstName: true, lastName: true } });
        const rep = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || 'your contact';
        const first = (input.leadName || '').trim().split(' ')[0];
        const text = template
            .replace(/\{name\}/gi, first || 'there')
            .replace(/\{rep\}/gi, rep)
            .replace(/\{business\}/gi, settings?.businessName || 'our team')
            .trim();

        // Record the chat now: it is the "already tried" marker and counts toward the daily cap
        try {
            await prisma.waBotChat.create({
                data: { organisationId: input.organisationId, ownerKey: input.userId, source: 'call', phone, name: first || null, leadId: input.leadId || null },
            });
        } catch (e: any) {
            if (e?.code === 'P2002') return { sent: false, reason: 'already_chatted' };
            throw e;
        }

        const delayMs = Math.round((cfg.minDelayMin + Math.random() * (cfg.maxDelayMin - cfg.minDelayMin)) * 60 * 1000);
        const r = await botCall('post', `/sessions/${sessionKey(input.organisationId, input.userId)}/send`, {
            orgId: input.organisationId, userId: input.userId, phone, text, delayMs,
        });
        if (!r.ok) {
            console.warn('[waBot] call follow-up not queued:', r.error);
            return { sent: false, reason: 'bot_unreachable' };
        }
        return { sent: true };
    } catch (e) {
        console.warn('[waBot] call follow-up failed:', (e as Error).message);
        return { sent: false, reason: 'error' };
    }
}
