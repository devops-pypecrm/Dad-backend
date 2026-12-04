/** READ-ONLY diagnostic: why do a user's imported leads look missing?  npx ts-node src/scripts/diagOrgMissingLeads.ts <email> */
import 'dotenv/config';
import prisma from '../config/prisma';

(async () => {
    const email = process.argv[2];
    const user: any = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } }, select: { id: true, firstName: true, lastName: true, role: true, organisationId: true, branchId: true, teamId: true, isActive: true, createdAt: true, organisation: { select: { name: true } } } });
    if (!user) { console.log('user not found'); return; }
    const orgId = user.organisationId;
    console.log('USER', JSON.stringify(user));

    const [total, live, deleted] = await Promise.all([
        prisma.lead.count({ where: { organisationId: orgId } }),
        prisma.lead.count({ where: { organisationId: orgId, isDeleted: false } }),
        prisma.lead.count({ where: { organisationId: orgId, isDeleted: true } }),
    ]);
    console.log(`LEADS total=${total} live=${live} softDeleted=${deleted}`);

    const jobs = await prisma.importJob.findMany({ where: { organisationId: orgId }, orderBy: { createdAt: 'desc' }, take: 15 });
    console.log('\nIMPORT JOBS (latest 15)');
    for (const j of jobs) {
        const errs: any = j.errors;
        const errArr = Array.isArray(errs) ? errs : [];
        const reasons: Record<string, number> = {};
        errArr.forEach((e: any) => { const r = String(e?.error || e?.message || e?.reason || JSON.stringify(e)).slice(0, 90); reasons[r] = (reasons[r] || 0) + 1; });
        console.log(`${j.createdAt.toISOString()} by=${j.createdById === user.id ? 'THIS USER' : j.createdById} status=${j.status} total=${j.total} ok=${j.successCount} fail=${j.failureCount} meta=${JSON.stringify(j.metadata)}`);
        Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 6).forEach(([r, n]) => console.log(`     ${n} x ${r}`));
    }

    console.log('\nLEADS CREATED PER DAY, last 14 days (all / import source / deleted)');
    const since = new Date(Date.now() - 14 * 864e5);
    const recent = await prisma.lead.findMany({ where: { organisationId: orgId, createdAt: { gte: since } }, select: { createdAt: true, source: true, isDeleted: true, branchId: true, assignedToId: true } });
    const byDay: Record<string, any> = {};
    recent.forEach(l => { const d = l.createdAt.toISOString().slice(0, 10); const o = byDay[d] ||= { all: 0, import: 0, del: 0, unassigned: 0 }; o.all++; if (l.source === 'import') o.import++; if (l.isDeleted) o.del++; if (!l.assignedToId) o.unassigned++; });
    Object.keys(byDay).sort().forEach(d => console.log(d, JSON.stringify(byDay[d])));

    console.log('\nBRANCH SPLIT of live leads');
    const br = await prisma.lead.groupBy({ by: ['branchId'], where: { organisationId: orgId, isDeleted: false }, _count: true });
    for (const b of br) { const name = b.branchId ? (await prisma.branch.findUnique({ where: { id: b.branchId }, select: { name: true } }))?.name : '(none)'; console.log(`  ${name}: ${b._count}`); }
    console.log('This user branch:', user.branchId);

    console.log('\nSOFT-DELETED leads by deletedAt day (last 30d)');
    const del = await prisma.lead.findMany({ where: { organisationId: orgId, isDeleted: true, deletedAt: { gte: new Date(Date.now() - 30 * 864e5) } }, select: { deletedAt: true, source: true } });
    const dd: Record<string, number> = {}; del.forEach(l => { const d = l.deletedAt!.toISOString().slice(0, 10); dd[d] = (dd[d] || 0) + 1; });
    Object.keys(dd).sort().forEach(d => console.log(' ', d, dd[d]));

    console.log('\nAUDIT: bulk/delete/import/export actions, last 14 days');
    const audits = await prisma.auditLog.findMany({ where: { organisationId: orgId, createdAt: { gte: since }, OR: [{ action: { contains: 'BULK' } }, { action: { contains: 'DELETE' } }, { action: { contains: 'IMPORT' } }, { action: { contains: 'PURGE' } }] }, orderBy: { createdAt: 'desc' }, take: 40, select: { createdAt: true, action: true, entity: true, details: true, actor: { select: { firstName: true, lastName: true, email: true } } } });
    audits.forEach(a => console.log(a.createdAt.toISOString(), a.action, a.entity, a.actor?.email, JSON.stringify(a.details).slice(0, 160)));

    // Duplicate-phone view: imported rows that collapsed into existing leads show up as re-enquiries.
    const reenq = await prisma.lead.count({ where: { organisationId: orgId, createdAt: { gte: since }, isDeleted: false, NOT: { sourceDetails: { path: ['reEnquiryCount'], equals: null as any } } } }).catch(() => -1);
    console.log('\nre-enquiry-flagged leads (approx):', reenq);

    console.log('\nUser-visible scope: leads assigned to user / in user team (recent 14d, live):');
    const mine = await prisma.lead.count({ where: { organisationId: orgId, isDeleted: false, createdAt: { gte: since }, assignedToId: user.id } });
    console.log('  assigned to this user:', mine);
})().catch(e => { console.error(e); process.exit(1); }).finally(() => process.exit(0));
