import 'dotenv/config';
import prisma from '../config/prisma';
(async () => {
    const orgId = 'bdf5f5df-4153-4a98-a3e1-7c7e2012041d';
    console.log('blocked contacts:', await prisma.contact.count({ where: { organisationId: orgId, isBlocked: true, isDeleted: false } }));
    // Gaps in the import: were the 686 created in several batches? list creation time buckets by 10s
    const imp = await prisma.lead.findMany({ where: { organisationId: orgId, source: 'import', createdAt: { gte: new Date('2026-11-06T05:00:00Z'), lt: new Date('2026-11-06T06:00:00Z') } }, select: { createdAt: true }, orderBy: { createdAt: 'asc' } });
    const b: Record<string, number> = {}; imp.forEach(l => { const k = l.createdAt.toISOString().slice(11, 18); b[k] = (b[k] || 0) + 1; }); console.log('per 10s', b);
    // Leads created in the same window by other sources (meta etc.) and whether any older lead was touched in window
    const touched = await prisma.lead.count({ where: { organisationId: orgId, createdAt: { lt: new Date('2026-11-06T05:15:00Z') }, updatedAt: { gte: new Date('2026-11-06T05:15:00Z'), lt: new Date('2026-11-06T05:20:00Z') } } });
    console.log('older leads updated during import window (silent re-enquiry/merge signs):', touched);
    const hist = await prisma.leadHistory.count({ where: { lead: { organisationId: orgId }, createdAt: { gte: new Date('2026-11-06T05:15:00Z'), lt: new Date('2026-11-06T05:20:00Z') } } }).catch(() => -1);
    console.log('lead history rows in window', hist);
})().finally(() => process.exit(0));
