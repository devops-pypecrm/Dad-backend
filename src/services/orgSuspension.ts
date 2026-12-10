import prisma, { forgetSuspensionCache } from '../config/prisma';

/**
 * Manual organisation suspension (super admin only; nothing suspends an organisation automatically).
 *
 * A suspended organisation can still log in and look around, but is read-only:
 *   - every write request is rejected (see authMiddleware `protect`),
 *   - no new leads are created from any source (see config/prisma.ts guard and the Meta/web-form/bot paths),
 *   - the web app disables every input and button (see Dad-frontend Layout).
 */

export const SUSPENDED_CODE = 'ORG_SUSPENDED';
export const SUSPENDED_MESSAGE = 'This organisation is suspended. You can look around, but changes are turned off. Please contact support.';

const TTL_MS = 5_000;
const cache = new Map<string, { suspended: boolean; at: number }>();

export function forgetOrg(orgId: string) { cache.delete(orgId); forgetSuspensionCache(orgId); }

/** Cached lookup (5s) so hot paths do not hit the database for every request or lead. */
export async function isOrgSuspended(orgId?: string | null): Promise<boolean> {
    if (!orgId) return false;
    const hit = cache.get(orgId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.suspended;
    const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { status: true } });
    const suspended = org?.status === 'suspended';
    cache.set(orgId, { suspended, at: Date.now() });
    return suspended;
}

export async function setOrgSuspension(orgId: string, suspend: boolean, actorId?: string | null) {
    const org = await prisma.organisation.update({ where: { id: orgId }, data: { status: suspend ? 'suspended' : 'active' }, select: { id: true, name: true, status: true } });
    forgetOrg(orgId);
    try {
        const { logAudit } = await import('../utils/auditLogger');
        await logAudit({ organisationId: org.id, actorId: actorId || undefined, action: suspend ? 'SUSPEND_ORGANISATION' : 'ACTIVATE_ORGANISATION', entity: 'Organisation', entityId: org.id } as any);
    } catch { /* audit is best-effort */ }
    return org;
}

/** Requests a suspended organisation may still make: signing in/out and reading. */
export function isAllowedWhileSuspended(method: string, url: string): boolean {
    if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return true;
    return /^\/api\/auth\//.test(url.split('?')[0]);
}
