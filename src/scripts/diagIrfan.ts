import prisma from '../config/prisma';
(async () => {
  const leads = await prisma.lead.findMany({
    where: { firstName: { contains: 'irfan', mode: 'insensitive' }, isDeleted: false },
    select: { id: true, firstName: true, lastName: true, organisationId: true, status: true, createdAt: true },
    orderBy: { createdAt: 'desc' }, take: 10 });
  console.log('LEADS', leads.map(l => `${l.id} ${l.firstName} ${l.lastName||''} org=${l.organisationId} ${l.status} ${l.createdAt.toISOString()}`));
  const opps = await prisma.opportunity.findMany({
    where: { OR: [{ name: { contains: 'irfan', mode: 'insensitive' } }, { leadId: { in: leads.map(l => l.id) } } as any], isDeleted: false },
    orderBy: { createdAt: 'desc' }, take: 5,
    select: { id: true, name: true, amount: true, stage: true, paymentStatus: true, createdAt: true, updatedAt: true, organisationId: true } as any });
  console.log('OPPS', JSON.stringify(opps, null, 1));
  for (const o of opps as any[]) {
    const sch = await prisma.eMISchedule.findUnique({ where: { opportunityId: o.id }, include: { installments: { orderBy: { installmentNumber: 'asc' } } } } as any);
    console.log('SCHEDULE', o.id, JSON.stringify(sch, null, 1));
    const pays = await prisma.paymentRecord.findMany({ where: { opportunityId: o.id } } as any);
    console.log('PAYMENTS', JSON.stringify(pays, null, 1));
  }
  process.exit(0);
})();
