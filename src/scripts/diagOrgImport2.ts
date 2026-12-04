import 'dotenv/config';
import prisma from '../config/prisma';
(async () => {
    const orgId = 'bdf5f5df-4153-4a98-a3e1-7c7e2012041d';
    const a = new Date('2026-11-06T04:50:00Z'), b = new Date('2026-11-06T06:30:00Z');
    const re = await prisma.lead.findMany({ where: { organisationId: orgId, lastEnquiryDate: { gte: a, lt: b } }, select: { id: true, phone: true, createdAt: true, status: true, assignedToId: true, reEnquiryCount: true, isDeleted: true, firstName: true } });
    console.log('re-enquiry hits during import window:', re.length);
    const old = re.filter(l => l.createdAt < a);
    console.log(' of which pre-existing leads (created before import):', old.length, ' created by the import itself:', re.length - old.length);
    const byAge: Record<string, number> = {};
    old.forEach(l => { const m = l.createdAt.toISOString().slice(0, 7); byAge[m] = (byAge[m] || 0) + 1; });
    console.log(' pre-existing by creation month', byAge);
    console.log(' sample', old.slice(0, 5).map(l => `${l.firstName} ${l.phone} created ${l.createdAt.toISOString().slice(0,10)} status=${l.status}`));
    // imported leads whose status came from file
    const imp = await prisma.lead.groupBy({ by: ['status'], where: { organisationId: orgId, source: 'import', createdAt: { gte: a, lt: b } }, _count: true });
    console.log('imported status', JSON.stringify(imp));
    // Any import-source leads on other days
    const all = await prisma.lead.groupBy({ by: ['source'], where: { organisationId: orgId }, _count: true });
    console.log('org leads by source', JSON.stringify(all));
    // phone formats in the import
    const sample = await prisma.lead.findMany({ where: { organisationId: orgId, source: 'import' }, select: { phone: true }, take: 2000 });
    const fmt: Record<string, number> = {}; sample.forEach(l => { const p = l.phone || ''; const k = p.startsWith('+') ? '+..' : `${p.replace(/\D/g,'').length}d`; fmt[k] = (fmt[k] || 0) + 1; });
    console.log('phone formats of imported', fmt);
    // other users' visibility: users with manager roles scope
    console.log('deleted leads:', JSON.stringify(await prisma.lead.findMany({ where: { organisationId: orgId, isDeleted: true }, select: { firstName: true, phone: true, deletedAt: true, source: true, createdAt: true } })));
})().finally(() => process.exit(0));
