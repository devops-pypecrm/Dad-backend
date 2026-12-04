import 'dotenv/config';
import prisma from '../config/prisma';
(async () => {
    const orgId = 'bdf5f5df-4153-4a98-a3e1-7c7e2012041d';
    const imp = await prisma.lead.findMany({ where: { organisationId: orgId, source: 'import' }, select: { createdAt: true, phone: true, firstName: true, isDeleted: true } });
    const d: Record<string, number> = {}; imp.forEach(l => { const k = l.createdAt.toISOString().slice(0, 13); d[k] = (d[k] || 0) + 1; });
    console.log('import-source leads by hour', d);
    const odd = imp.filter(l => { const n = (l.phone || '').replace(/\D/g, '').length; return n < 10 || n > 12; });
    console.log('odd-length phones', odd.map(l => `${l.firstName}|${l.phone}|${l.createdAt.toISOString().slice(0,10)}`));
    const nm = await prisma.lead.count({ where: { organisationId: orgId, source: 'import', firstName: { in: ['no name', 'No Name', ''] } } });
    console.log('imported with blank/"no name":', nm);
    // phones sharing the same last-10 across live leads (possible hidden dupes)
    const live = await prisma.lead.findMany({ where: { organisationId: orgId, isDeleted: false }, select: { phone: true } });
    const m = new Map<string, number>(); live.forEach(l => { const k = (l.phone || '').replace(/\D/g, '').slice(-10); m.set(k, (m.get(k) || 0) + 1); });
    console.log('live leads sharing a phone with another lead:', [...m.values()].filter(n => n > 1).length);
})().finally(() => process.exit(0));
