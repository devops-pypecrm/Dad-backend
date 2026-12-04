import prisma from '../config/prisma';
(async () => {
  const oppId = '75d7e9d7-f150-41f4-afde-eae60a746470';
  const sch: any = await prisma.eMISchedule.findUnique({ where: { opportunityId: oppId }, include: { installments: { orderBy: { installmentNumber: 'asc' } } } });
  console.log('SCHEDULE', JSON.stringify({ id: sch.id, totalAmount: sch.totalAmount, paidAmount: sch.paidAmount, remainingAmount: sch.remainingAmount, status: sch.status, createdAt: sch.createdAt, updatedAt: sch.updatedAt }));
  for (const i of sch.installments) console.log('  INST', JSON.stringify({ id: i.id, n: i.installmentNumber, amount: i.amount, paidAmount: i.paidAmount, due: i.dueDate, status: i.status, paidDate: i.paidDate, notes: i.notes, updatedAt: i.updatedAt }));
  const since = new Date('2026-11-17T00:00:00Z');
  const names = ['commission', 'incentive', 'notification', 'auditLog', 'leadHistory'];
  console.log('commissions for opp', await (prisma as any).commission.findMany({ where: { opportunityId: oppId }, select: { id: true, amount: true, status: true, createdAt: true } }).catch((e: any) => 'n/a ' + e.message.slice(0, 60)));
  console.log('audit today for org opp-related', JSON.stringify(await prisma.auditLog.findMany({ where: { organisationId: '85cc3715-7f8d-4f22-b0b0-a40a502bc6fa', createdAt: { gte: since }, OR: [{ entityId: oppId }, { entityId: sch.installments.find((x: any) => x.status === 'paid')?.id || 'x' }] }, select: { action: true, entity: true, createdAt: true, actorId: true } })));
  console.log('lead history today', JSON.stringify(await prisma.leadHistory.findMany({ where: { leadId: 'b1c256bb-bb7e-4761-8e7b-7011b1674a75', createdAt: { gte: since } }, select: { fieldName: true, oldValue: true, newValue: true, createdAt: true } }).catch(() => 'n/a')));
  console.log('actor of today payment', JSON.stringify(await prisma.user.findUnique({ where: { id: '7a3eae37-b453-4042-ac80-f381dce979cc' }, select: { firstName: true, lastName: true, email: true, role: true } })));
  await prisma.$disconnect();
})();
