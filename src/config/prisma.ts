// import { Pool, PoolConfig } from 'pg';
// import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/client';
import { registerMoneyMiddleware } from '../utils/moneyConversion';
import { setCurrencyDb } from '../services/currencyService';

const globalForPrisma = global as unknown as {
    prisma: PrismaClient;
    cronPrisma: PrismaClient;
};


/**
 * A suspended organisation must not receive new leads from ANY source (Meta, web forms, API, WhatsApp,
 * Instagram, imports...). Every lead insert funnels through here, so this is the one place that cannot be bypassed.
 * Status is cached for 5s so it costs almost nothing per lead.
 */
const suspendedCache = new Map<string, { v: boolean; at: number }>();
/** Called right after an organisation is suspended / reactivated in this process (other processes catch up within 5s). */
export function forgetSuspensionCache(orgId: string) { suspendedCache.delete(orgId); }
function registerSuspensionGuard(client: PrismaClient) {
    const orgIdOf = (d: any): string | undefined => d?.organisationId || d?.organisation?.connect?.id;
    (client as any).$use(async (params: any, next: (p: any) => Promise<any>) => {
        if (params.model === 'Lead' && ['create', 'createMany', 'upsert'].includes(params.action)) {
            const data = params.action === 'upsert' ? params.args?.create : params.args?.data;
            const ids = new Set<string>((Array.isArray(data) ? data : [data]).map(orgIdOf).filter(Boolean) as string[]);
            for (const id of ids) {
                let hit = suspendedCache.get(id);
                if (!hit || Date.now() - hit.at > 5000) {
                    const org = await (client as any).organisation.findUnique({ where: { id }, select: { status: true } });
                    hit = { v: org?.status === 'suspended', at: Date.now() };
                    suspendedCache.set(id, hit);
                }
                if (hit.v) {
                    const err: any = new Error('Organisation is suspended: new leads are stopped.');
                    err.code = 'ORG_SUSPENDED';
                    throw err;
                }
            }
        }
        const result = await next(params);
        // Keep open follow-ups with the lead: whenever a lead's owner changes, its
        // not-yet-completed follow-ups move to the new owner (covers every path, incl.
        // rotation and re-enquiry owner moves that didn't do this themselves).
        if (params.model === 'Lead' && params.action === 'update' && result?.id &&
            typeof params.args?.data?.assignedToId === 'string' && result.assignedToId === params.args.data.assignedToId) {
            try {
                await (client as any).followUp.updateMany({
                    where: { leadId: result.id, isDeleted: false, status: { notIn: ['completed'] }, assignedToId: { not: result.assignedToId } },
                    data: { assignedToId: result.assignedToId }
                });
            } catch (e) { console.error('[followUp-follow-lead] failed', (e as Error).message); }
        }
        return result;
    });
}

// Main API Prisma client — uses connection_limit from DATABASE_URL
if (!globalForPrisma.prisma) {
    globalForPrisma.prisma = new PrismaClient();
    registerMoneyMiddleware(globalForPrisma.prisma); // money stored in USD, shown in the org's currency
    registerSuspensionGuard(globalForPrisma.prisma);
    setCurrencyDb(globalForPrisma.prisma);
}

// Dedicated Cron Prisma client — limited to 3 connections so crons
// never starve the API request connection pool.
if (!globalForPrisma.cronPrisma) {
    const baseUrl = process.env.DATABASE_URL || '';
    // Strip existing connection_limit / pool_timeout params and re-apply our own
    const cleanUrl = baseUrl
        .replace(/[&?]connection_limit=\d+/g, '')
        .replace(/[&?]pool_timeout=\d+/g, '');
    const sep = cleanUrl.includes('?') ? '&' : '?';
    const cronUrl = `${cleanUrl}${sep}connection_limit=3&pool_timeout=60`;

    globalForPrisma.cronPrisma = new PrismaClient({
        datasources: { db: { url: cronUrl } }
    });
    registerSuspensionGuard(globalForPrisma.cronPrisma);
}

export const prisma = globalForPrisma.prisma;
export const cronPrisma = globalForPrisma.cronPrisma;
export default prisma;
