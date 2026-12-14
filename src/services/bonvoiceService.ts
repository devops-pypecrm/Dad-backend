import crypto from 'crypto';
import prisma from '../config/prisma';
import { decrypt, encrypt } from '../utils/encryption';

/**
 * Per-organisation Bonvoice settings, stored in Organisation.integrations.bonvoice.
 * Each client connects its OWN Bonvoice account (username/password of the
 * Bonvoice PBX portal) — PypeCRM never holds a shared Bonvoice account.
 *
 * Per-user agent number (the phone Bonvoice rings first in a click-to-call)
 * lives in User.integrations.bonvoice.agentNumber, falling back to User.phone.
 */

export interface BonvoiceConfigInput {
    username?: string;
    password?: string;
    callerId?: string;      // DID shown to both legs (legACallerID / legBCallerID)
    channelId?: string;     // legA/legBChannelID, Bonvoice default "1"
    // Extra Bonvoice numbers (DIDs). A branch's leads / a specific agent can dial from their own number.
    numbers?: { id?: string; label?: string; callerId?: string; channelId?: string; branchId?: string | null }[];
}

export interface BonvoiceAgentMappingInput {
    agentNumber?: string;
    isActive?: boolean;
    numberId?: string | null;   // which entry of config.numbers this agent dials from ("" = default / by branch)
}

const isEncrypted = (value?: string) => !!value && value.split(':').length === 3;

const normaliseNumbers = (raw: any): { id: string; label: string; callerId: string; channelId: string; branchId: string | null }[] =>
    (Array.isArray(raw) ? raw : [])
        .map((n: any) => ({
            id: String(n?.id || crypto.randomBytes(5).toString('hex')),
            label: String(n?.label || '').trim().slice(0, 60),
            callerId: String(n?.callerId || '').replace(/[^0-9+]/g, ''),
            channelId: String(n?.channelId || '1').trim() || '1',
            branchId: n?.branchId ? String(n.branchId) : null,
        }))
        .filter((n) => n.callerId);

export const getBonvoiceConfig = async (organisationId: string) => {
    const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { integrations: true } });
    return ((org?.integrations as any)?.bonvoice || null) as any;
};

export const webhookUrlFor = (webhookKey: string) => {
    const base = (process.env.API_PUBLIC_URL || process.env.CLIENT_URL || 'https://pypecrm.com').replace(/\/$/, '');
    return `${base}/api/public/bonvoice/webhook/${webhookKey}`;
};

export const getPublicBonvoiceConfig = async (organisationId: string) => {
    const config = await getBonvoiceConfig(organisationId);
    if (!config) return { configured: false, connected: false };
    return {
        configured: !!(config.username && config.password && config.callerId),
        connected: config.connected === true,
        username: config.username || '',
        hasPassword: !!config.password,
        callerId: config.callerId || '',
        channelId: config.channelId || '1',
        numbers: normaliseNumbers(config.numbers),
        createLeadsFromCalls: config.createLeadsFromCalls === true,
        webhookUrl: config.webhookKey ? webhookUrlFor(config.webhookKey) : null,
        connectedAt: config.connectedAt || null,
        lastError: config.lastError || null,
    };
};

const updateBonvoice = async (organisationId: string, patch: Record<string, any>) => {
    const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { integrations: true } });
    if (!org) throw new Error('Organisation not found');
    const integrations = { ...((org.integrations as any) || {}) };
    integrations.bonvoice = { ...(integrations.bonvoice || {}), ...patch };
    await prisma.organisation.update({ where: { id: organisationId }, data: { integrations } });
    return integrations.bonvoice;
};

export const markBonvoiceStatus = (organisationId: string, connected: boolean, lastError: string | null) =>
    updateBonvoice(organisationId, {
        connected,
        lastError,
        ...(connected ? { connectedAt: new Date().toISOString() } : {}),
    });

export const saveBonvoiceConfig = async (organisationId: string, input: BonvoiceConfigInput) => {
    const current = (await getBonvoiceConfig(organisationId)) || {};
    const username = input.username?.trim();
    const password = input.password?.trim();
    const callerId = input.callerId?.replace(/[^0-9+]/g, '');
    if (!username) throw new Error('Bonvoice username is required');
    if (!password && !current.password) throw new Error('Bonvoice password is required');
    if (!callerId) throw new Error('Caller ID (your Bonvoice DID number) is required');

    await updateBonvoice(organisationId, {
        username,
        password: password ? (isEncrypted(password) ? password : encrypt(password)) : current.password,
        callerId,
        channelId: input.channelId?.trim() || '1',
        ...(input.numbers ? { numbers: normaliseNumbers(input.numbers) } : {}),
        webhookKey: current.webhookKey || crypto.randomBytes(18).toString('hex'),
        connected: false,
        updatedAt: new Date().toISOString(),
    });
    return getPublicBonvoiceConfig(organisationId);
};

export const removeBonvoiceConfig = async (organisationId: string) => {
    const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { integrations: true } });
    if (!org) throw new Error('Organisation not found');
    const integrations = { ...((org.integrations as any) || {}) };
    delete integrations.bonvoice;
    await prisma.organisation.update({ where: { id: organisationId }, data: { integrations } });
};

export const listBonvoiceAgentMappings = async (organisationId: string) => {
    const users = await prisma.user.findMany({
        where: { organisationId, isDeleted: false, isActive: true },
        select: { id: true, firstName: true, lastName: true, email: true, phone: true, integrations: true },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });
    return users.map(({ integrations, ...user }) => ({ ...user, mapping: (integrations as any)?.bonvoice || null }));
};

export const saveBonvoiceAgentMapping = async (organisationId: string, userId: string, input: BonvoiceAgentMappingInput) => {
    const user = await prisma.user.findFirst({ where: { id: userId, organisationId, isDeleted: false }, select: { id: true, integrations: true } });
    if (!user) throw new Error('User was not found in this organisation');
    const integrations = { ...((user.integrations as any) || {}) };
    const agentNumber = input.agentNumber?.replace(/[^0-9+]/g, '');
    if (!agentNumber) {
        delete integrations.bonvoice;
    } else {
        integrations.bonvoice = {
            agentNumber,
            isActive: input.isActive !== false,
            numberId: input.numberId || null,
            updatedAt: new Date().toISOString(),
        };
    }
    await prisma.user.update({ where: { id: user.id }, data: { integrations } });
    return integrations.bonvoice || null;
};

export const getBonvoiceCredentials = async (organisationId: string) => {
    const config = await getBonvoiceConfig(organisationId);
    if (!config?.username || !config?.password) return null;
    return {
        username: config.username as string,
        password: decrypt(config.password) as string,
        callerId: (config.callerId || '') as string,
        channelId: (config.channelId || '1') as string,
        numbers: normaliseNumbers(config.numbers),
    };
};

/**
 * Which of the org's Bonvoice numbers a call should dial from:
 * the agent's own assigned number, else the number for the lead's branch
 * (or the agent's branch), else the org default.
 */
export const pickCallerNumber = (
    creds: { callerId: string; channelId: string; numbers: { id: string; callerId: string; channelId: string; branchId: string | null }[] },
    opts: { numberId?: string | null; branchIds?: (string | null | undefined)[] },
) => {
    const byId = opts.numberId ? creds.numbers.find((n) => n.id === opts.numberId) : undefined;
    const byBranch = byId ? undefined : creds.numbers.find((n) => n.branchId && (opts.branchIds || []).includes(n.branchId));
    const chosen = byId || byBranch;
    return chosen ? { callerId: chosen.callerId, channelId: chosen.channelId } : { callerId: creds.callerId, channelId: creds.channelId };
};

export const findOrgByWebhookKey = async (webhookKey: string) => {
    if (!/^[a-f0-9]{36}$/.test(webhookKey)) return null;
    return prisma.organisation.findFirst({
        where: { isDeleted: false, integrations: { path: ['bonvoice', 'webhookKey'], equals: webhookKey } },
        select: { id: true },
    });
};

export const setBonvoiceOptions = async (organisationId: string, opts: { createLeadsFromCalls?: boolean }) => {
    const current = await getBonvoiceConfig(organisationId);
    if (!current) throw new Error('Connect Bonvoice first');
    await updateBonvoice(organisationId, { createLeadsFromCalls: opts.createLeadsFromCalls === true });
    return getPublicBonvoiceConfig(organisationId);
};
