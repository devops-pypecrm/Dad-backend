import axios from 'axios';
import crypto from 'crypto';
import prisma from '../config/prisma';
import { synchronizeDurations } from '../utils/callUtils';
import { getBonvoiceConfig, getBonvoiceCredentials, markBonvoiceStatus, pickCallerNumber } from './bonvoiceService';

/**
 * Bonvoice PBX client — implements the public API documented at
 * https://documenter.getpostman.com/view/21786347/2sAY52bJfR
 *
 *  - POST /usermanagement/external-auth/              -> token ("Authorization: Token <token>")
 *  - POST /autoDialManagement/autoCallBridging/       -> click-to-call (autocallType "3": ring agent, then bridge customer)
 *  - GET  /get-autocall-log/{eventID}/                -> per-leg call log (duration, status, recording)
 *  - Webhook POSTs (callType 0 initiated / 1 answered / 2 hangup), JSON or form-encoded.
 *
 * Every click-to-call creates an Interaction up front with
 * callSessionId = "bv_<eventID>", so webhooks and the log fallback update the
 * same row (the (organisationId, callSessionId) unique key makes this idempotent).
 */

const BASE_URL = 'https://backend.pbx.bonvoice.com';
const TOKEN_TTL_MS = 6 * 60 * 60 * 1000; // lifetime is undocumented: refresh every 6h, or on 401/403
const tokenCache = new Map<string, { token: string; at: number }>();

const http = axios.create({ baseURL: BASE_URL, timeout: 20000 });

const last10 = (raw?: string | null) => (raw || '').replace(/[^0-9]/g, '').slice(-10);

/** Bonvoice accepts Indian numbers only; send the plain 10-digit form. */
const toBonvoiceNumber = (raw: string) => {
    const n = last10(raw);
    if (n.length !== 10) throw new Error(`"${raw}" is not a valid Indian mobile number`);
    return n;
};

export async function bonvoiceLogin(username: string, password: string): Promise<string> {
    const { data } = await http.post('/usermanagement/external-auth/', { username, password });
    const token = data?.data?.token;
    if (String(data?.status) !== '1' || !token) {
        throw new Error(data?.message || 'Bonvoice rejected the username or password');
    }
    return token;
}

const loginInFlight = new Map<string, Promise<string>>();

async function getToken(organisationId: string, force = false): Promise<string> {
    const cached = tokenCache.get(organisationId);
    if (!force && cached && Date.now() - cached.at < TOKEN_TTL_MS) return cached.token;
    // Many agents clicking at once must not each trigger a Bonvoice login.
    const pending = loginInFlight.get(organisationId);
    if (pending) return pending;
    const run = (async () => {
        const creds = await getBonvoiceCredentials(organisationId);
        if (!creds) throw new Error('Bonvoice is not connected for this organisation');
        const token = await bonvoiceLogin(creds.username, creds.password);
        tokenCache.set(organisationId, { token, at: Date.now() });
        return token;
    })().finally(() => loginInFlight.delete(organisationId));
    loginInFlight.set(organisationId, run);
    return run;
}

export const clearBonvoiceToken = (organisationId: string) => tokenCache.delete(organisationId);

async function authed<T = any>(organisationId: string, method: 'get' | 'post', url: string, body?: any): Promise<T> {
    const run = async (token: string) =>
        (await http.request({ method, url, data: body, headers: { Authorization: `Token ${token}` } })).data;
    try {
        return await run(await getToken(organisationId));
    } catch (err: any) {
        if (err.response?.status === 401 || err.response?.status === 403) {
            return run(await getToken(organisationId, true));
        }
        throw err;
    }
}

/** Verify credentials: log in fresh and record the result on the org. */
export async function testBonvoiceConnection(organisationId: string) {
    clearBonvoiceToken(organisationId);
    try {
        await getToken(organisationId, true);
        await markBonvoiceStatus(organisationId, true, null);
        return { ok: true };
    } catch (err: any) {
        const message = err.response?.data?.message || err.message;
        await markBonvoiceStatus(organisationId, false, message);
        return { ok: false, message };
    }
}

const newEventId = () => 'PC' + crypto.randomBytes(7).toString('hex').toUpperCase(); // 16 alphanumeric

export async function resolveAgentNumber(userId: string): Promise<string | null> {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { phone: true, integrations: true } });
    const mapped = (user?.integrations as any)?.bonvoice;
    if (mapped?.isActive === false) return null;
    return mapped?.agentNumber || user?.phone || null;
}

export interface ClickToCallInput {
    organisationId: string;
    userId: string;
    leadId?: string | null;
    contactId?: string | null;
    customerNumber: string;
}

/**
 * Bonvoice rings the agent's phone first (leg A); when the agent answers it
 * dials the customer (leg B) and bridges them, showing the org's DID to both.
 */
export async function clickToCall(input: ClickToCallInput) {
    const creds = await getBonvoiceCredentials(input.organisationId);
    if (!creds) throw new Error('Bonvoice is not connected. An admin can connect it in Settings → Integrations.');
    if (!creds.callerId) throw new Error('Bonvoice caller ID is not set. Ask an admin to finish the Bonvoice setup.');

    const agentUser = await prisma.user.findUnique({ where: { id: input.userId }, select: { branchId: true, integrations: true } });
    const agentRaw = await resolveAgentNumber(input.userId);
    if (!agentRaw) throw new Error('Your phone number for Bonvoice is not set. Ask an admin to add it under Bonvoice → Agents.');
    const agentNumber = toBonvoiceNumber(agentRaw);
    const customerNumber = toBonvoiceNumber(input.customerNumber);
    const eventID = newEventId();

    let branchId: string | null = null;
    if (input.leadId) {
        const lead = await prisma.lead.findFirst({ where: { id: input.leadId, organisationId: input.organisationId }, select: { branchId: true } });
        branchId = lead?.branchId || null;
    }

    const dial = pickCallerNumber(creds, {
        numberId: (agentUser?.integrations as any)?.bonvoice?.numberId,
        branchIds: [branchId, agentUser?.branchId],
    });

    const interaction = await prisma.interaction.create({
        data: {
            type: 'call',
            direction: 'outbound',
            subject: 'Bonvoice call',
            description: 'Click-to-call via Bonvoice',
            callStatus: 'initiated',
            phoneNumber: customerNumber,
            callerId: dial.callerId,
            callSessionId: `bv_${eventID}`,
            leadId: input.leadId || null,
            contactId: input.contactId || null,
            createdById: input.userId,
            organisationId: input.organisationId,
            branchId,
        },
    });

    const body = {
        autocallType: '3',
        destination: agentNumber,
        ringStrategy: 'ringall',
        legACallerID: dial.callerId,
        legAChannelID: dial.channelId,
        legADialAttempts: '1',
        legBDestination: customerNumber,
        legBCallerID: dial.callerId,
        legBChannelID: dial.channelId,
        legBDialAttempts: '1',
        eventID,
        callBackParams: { orgId: input.organisationId, interactionId: interaction.id },
    };

    try {
        const data: any = await authed(input.organisationId, 'post', '/autoDialManagement/autoCallBridging/', body);
        const ok = Number(data?.responseCode) === 200 || /success/i.test(data?.responseType || '');
        if (!ok) throw new Error(data?.responseDescription || 'Bonvoice did not accept the call');
    } catch (err: any) {
        const message = err.response?.data?.responseDescription || err.response?.data?.message || err.message;
        await prisma.interaction.update({ where: { id: interaction.id }, data: { callStatus: 'failed', description: `Bonvoice call failed: ${message}` } });
        throw new Error(`Bonvoice could not place the call: ${message}`);
    }

    // Safety net when the client has not configured webhooks in Bonvoice:
    // read the call log back after the call has likely ended.
    for (const delay of [3, 10, 30].map((m) => m * 60 * 1000)) {
        setTimeout(() => { reconcileFromLog(input.organisationId, eventID).catch(() => undefined); }, delay).unref?.();
    }

    return { interactionId: interaction.id, eventID, agentNumber, callerId: dial.callerId };
}

// ─── Call events (webhook + log fallback) ─────────────────────────────────────

export interface BonvoiceLegRecord {
    eventID?: string;
    callID?: string;
    callType?: string | number;   // webhook: 0 initiated, 1 answered, 2 hangup
    Leg?: string;                 // "A" = agent leg, "B" = customer leg
    Direction?: string;
    Status?: string;
    AgentStatus?: string;
    SourceNumber?: string;
    DestinationNumber?: string;
    DisplayNumber?: string;
    StartTime?: string;
    EndTime?: string;
    CallDuration?: number | string;
    ResourceURL?: string;
}

const isAnswered = (status?: string) => !!status && /answer|connect|complete/i.test(status) && !/no.?answer|not.?answer|unanswer/i.test(status);

function secondsBetween(start?: string, end?: string): number | null {
    if (!start || !end) return null;
    const s = Date.parse(start), e = Date.parse(end);
    if (Number.isNaN(s) || Number.isNaN(e) || e < s) return null;
    return Math.round((e - s) / 1000);
}

function legDuration(r: BonvoiceLegRecord): number | null {
    const d = Number(r.CallDuration);
    if (Number.isFinite(d) && d >= 0 && r.CallDuration !== undefined && r.CallDuration !== '') return Math.round(d);
    return secondsBetween(r.StartTime, r.EndTime);
}

/** Apply one leg record (from webhook or call log) to the CRM call. */
async function applyLegToInteraction(interactionId: string, rec: BonvoiceLegRecord, final: boolean) {
    const current = await prisma.interaction.findUnique({ where: { id: interactionId } });
    if (!current) return;
    const leg = (rec.Leg || '').toUpperCase();
    const data: any = {};

    if (rec.ResourceURL && !current.recordingUrl) data.recordingUrl = rec.ResourceURL;

    if (leg === 'A' && final) {
        // Agent leg ended. If the agent never picked up, the customer was never dialled.
        const agentAnswered = isAnswered(rec.AgentStatus) || isAnswered(rec.Status) || (legDuration(rec) || 0) > 0;
        if (!agentAnswered && current.callStatus === 'initiated') {
            data.callStatus = 'failed';
            data.description = 'Bonvoice: agent did not answer, customer was not dialled';
        }
    } else if (leg === 'B' || (leg === '' && final)) {
        if (Number(rec.callType) === 1) data.callStatus = 'answered';
        if (final) {
            const secs = legDuration(rec) || 0;
            const answered = isAnswered(rec.Status) || secs > 0;
            data.callStatus = 'completed';
            data.hardwareDuration = answered ? secs : 0;
            data.duration = answered ? secs / 60 : 0;
            data.description = answered ? 'Bonvoice call answered' : `Bonvoice: customer did not answer${rec.Status ? ` (${rec.Status})` : ''}`;
            synchronizeDurations(data);
        }
    }

    if (Object.keys(data).length) await prisma.interaction.update({ where: { id: interactionId }, data });
}

export async function reconcileFromLog(organisationId: string, eventID: string) {
    const interaction = await prisma.interaction.findFirst({ where: { organisationId, callSessionId: `bv_${eventID}` } });
    if (!interaction) return;
    if (interaction.callStatus !== 'initiated' && interaction.callStatus !== 'answered' && interaction.recordingUrl) return;
    const res: any = await authed(organisationId, 'get', `/get-autocall-log/${encodeURIComponent(eventID)}/`);
    const legs: BonvoiceLegRecord[] = Array.isArray(res?.data) ? res.data : res?.data ? [res.data] : [];
    // Leg A first so a later leg B result wins.
    legs.sort((a, b) => (a.Leg || '').localeCompare(b.Leg || ''));
    for (const legRec of legs) {
        if (legRec.EndTime || legRec.CallDuration !== undefined) await applyLegToInteraction(interaction.id, legRec, true);
    }
}

/** Handles one webhook event for an organisation (already resolved from the URL key). */
export async function handleBonvoiceEvent(organisationId: string, rec: BonvoiceLegRecord) {
    const final = Number(rec.callType) === 2 || !!rec.EndTime;

    // 1) Our own click-to-call: matched by eventID.
    if (rec.eventID) {
        const interaction = await prisma.interaction.findFirst({ where: { organisationId, callSessionId: `bv_${rec.eventID}` } });
        if (interaction) return applyLegToInteraction(interaction.id, rec, final);
    }

    // 2) Calls not started from the CRM (inbound to the DID, or dialled from the Bonvoice
    //    panel). Record them once, on hangup, keyed by Bonvoice's callID.
    if (!final || !rec.callID) return;
    const sessionId = `bv_call_${rec.callID}`;
    const exists = await prisma.interaction.findFirst({ where: { organisationId, callSessionId: sessionId }, select: { id: true } });
    if (exists) return;

    const inbound = /in/i.test(rec.Direction || '') && !/out/i.test(rec.Direction || '');
    const customer = last10(inbound ? rec.SourceNumber : rec.DestinationNumber);
    const agentSide = last10(inbound ? rec.DestinationNumber : rec.SourceNumber);
    if (customer.length !== 10) return;

    let lead = await prisma.lead.findFirst({
        where: { organisationId, isDeleted: false, phone: { endsWith: customer } },
        select: { id: true, branchId: true, assignedToId: true },
        orderBy: { createdAt: 'desc' },
    });

    let agentId: string | null = null;
    if (agentSide.length === 10) {
        const users = await prisma.user.findMany({ where: { organisationId, isDeleted: false }, select: { id: true, phone: true, integrations: true } });
        agentId = users.find((u) => last10((u.integrations as any)?.bonvoice?.agentNumber) === agentSide || last10(u.phone) === agentSide)?.id || null;
    }

    const secs = legDuration(rec) || 0;
    const answered = isAnswered(rec.Status) || isAnswered(rec.AgentStatus) || secs > 0;

    // Unknown caller on an incoming call: turn them into a lead (only if the org switched this on).
    if (!lead && inbound) {
        const cfg = await getBonvoiceConfig(organisationId);
        if (cfg?.createLeadsFromCalls === true) {
            lead = await createLeadFromInboundCall(organisationId, customer, agentId, answered, rec).catch((err) => {
                console.error('[Bonvoice] lead from call failed:', err?.message || err);
                return null;
            });
        }
    }
    agentId = agentId || lead?.assignedToId || null;

    const data: any = {
        type: 'call',
        direction: inbound ? 'inbound' : 'outbound',
        subject: inbound ? 'Bonvoice incoming call' : 'Bonvoice call',
        description: answered ? 'Recorded from Bonvoice' : `Bonvoice: ${inbound ? 'missed call' : 'not answered'}`,
        callStatus: answered ? 'completed' : inbound ? 'missed' : 'completed',
        hardwareDuration: answered ? secs : 0,
        duration: answered ? secs / 60 : 0,
        phoneNumber: customer,
        callerId: rec.DisplayNumber || null,
        recordingUrl: rec.ResourceURL || null,
        callSessionId: sessionId,
        date: rec.StartTime && !Number.isNaN(Date.parse(rec.StartTime)) ? new Date(rec.StartTime) : new Date(),
        leadId: lead?.id || null,
        branchId: lead?.branchId || null,
        createdById: agentId,
        organisationId,
    };
    synchronizeDurations(data);
    try {
        await prisma.interaction.create({ data });
    } catch (err: any) {
        if (err?.code !== 'P2002') throw err; // duplicate webhook delivery
    }
}


const leadsInFlight = new Set<string>();

/**
 * New number phoned the business line: create a lead, give it to the agent who answered
 * (matched by their Bonvoice/profile number) or else to the org's assignment rules.
 */
async function createLeadFromInboundCall(organisationId: string, customer: string, agentId: string | null, answered: boolean, rec: BonvoiceLegRecord) {
    const key = `${organisationId}:${customer}`;
    if (leadsInFlight.has(key)) return null;
    leadsInFlight.add(key);
    try {
        const { ContactLinkService } = await import('./contactLinkService');
        if (await ContactLinkService.isBlocked(organisationId, customer)) return null;

        const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { leadStatuses: true } });
        const statuses = Array.isArray(org?.leadStatuses) ? (org!.leadStatuses as any[]) : [];
        const status = statuses.find((s) => s?.isDefault)?.id || 'new';

        const agent = agentId ? await prisma.user.findUnique({ where: { id: agentId }, select: { id: true, branchId: true } }) : null;
        const created = await prisma.lead.create({
            data: {
                firstName: `Caller ${customer.slice(-4)}`,
                lastName: '',
                phone: customer,
                phoneCountryCode: '+91',
                country: 'India',
                countryCode: 'IN',
                source: 'other',
                status,
                organisationId,
                assignedToId: agent?.id || undefined,
                branchId: agent?.branchId || undefined,
                createdById: agent?.id || undefined,
                enquiryAbout: answered ? 'Incoming call (answered)' : 'Incoming call (missed)',
                sourceDetails: {
                    originalSource: 'Phone call (Bonvoice)',
                    bonvoiceCallId: rec.callID || null,
                    dialledNumber: rec.DisplayNumber || rec.DestinationNumber || null,
                    answered,
                },
            },
            select: { id: true, branchId: true, assignedToId: true, firstName: true, phone: true, organisationId: true, source: true },
        });

        let ownerId: string | null = created.assignedToId || null;
        if (agent) {
            await prisma.leadHistory.create({
                data: { leadId: created.id, fieldName: 'assignedToId', oldValue: null, newValue: agent.id, changedById: agent.id, reason: 'Auto-assigned: agent answered the incoming Bonvoice call' },
            }).catch(() => undefined);
        } else {
            const { DistributionService } = await import('./distributionService');
            ownerId = (await DistributionService.assignLead(created, organisationId).catch(() => null)) || null;
        }

        if (ownerId) {
            const { NotificationService } = await import('./notificationService');
            await NotificationService.send(
                ownerId,
                answered ? 'New lead from incoming call' : 'Missed call from a new number',
                answered ? `${customer} called and is now your lead.` : `${customer} called and nobody answered. Please call back.`,
                'info',
            ).catch(() => undefined);
        }
        try { (await import('../socket')).emitToOrg(organisationId, 'lead_created', { ...created, assignedToId: ownerId }); } catch { /* realtime is best effort */ }
        return { id: created.id, branchId: created.branchId, assignedToId: ownerId };
    } finally {
        leadsInFlight.delete(key);
    }
}
