import prisma from '../config/prisma';
import { logAudit } from '../utils/auditLogger';
const OPP = '75d7e9d7-f150-41f4-afde-eae60a746470', ORG = '85cc3715-7f8d-4f22-b0b0-a40a502bc6fa';
const SCH = 'a2b857f6-f194-44a6-b213-632fb9898b0e', INST = '318187d4-ca3b-44b4-a32a-ef78c4d94062', REC = '4313c22e-7562-4b0c-9fd1-2b66e00a809e';
(async () => {
  await prisma.$transaction(async tx => {
    const opp = await tx.opportunity.findUnique({ where: { id: OPP }, select: { paymentStatus: true, organisationId: true } });
    const inst = await tx.eMIInstallment.findUnique({ where: { id: INST } });
    const sch = await tx.eMISchedule.findUnique({ where: { id: SCH } });
    const rec = await tx.paymentRecord.findUnique({ where: { id: REC } });
    if (opp?.organisationId !== ORG || opp.paymentStatus !== 'paid' || inst?.status !== 'paid' || sch?.status !== 'completed' || !rec || rec.installmentId !== INST) throw new Error('State differs from expected - aborting, nothing changed');
    await tx.paymentRecord.delete({ where: { id: REC } });
    await tx.eMIInstallment.update({ where: { id: INST }, data: { status: 'pending', paidDate: null } });
    await tx.eMISchedule.update({ where: { id: SCH }, data: { paidAmount: 0, remainingAmount: sch.totalAmount, status: 'active' } });
    await tx.opportunity.update({ where: { id: OPP }, data: { paymentStatus: 'partial', paymentDate: null } });
  });
  console.log('reverted');
  const o = await prisma.opportunity.findUnique({ where: { id: OPP }, select: { paymentStatus: true, paymentDate: true } });
  const s: any = await prisma.eMISchedule.findUnique({ where: { id: SCH }, include: { installments: true } });
  const r = await prisma.paymentRecord.findMany({ where: { opportunityId: OPP }, select: { amount: true, paymentType: true } });
  console.log(JSON.stringify({ opp: o, schedule: { status: s.status, paid: s.paidAmount, remaining: s.remainingAmount }, installment: s.installments.map((i: any) => ({ n: i.installmentNumber, status: i.status, paidDate: i.paidDate })), paymentRecords: r }));
  const owner = await prisma.user.findFirst({ where: { organisationId: ORG, role: 'admin' }, select: { id: true } });
  logAudit({ action: 'REVERT_PAYMENT', entity: 'Opportunity', entityId: OPP, actorId: owner!.id, organisationId: ORG, details: { reason: 'Accidental test payment reverted at admin request (done by platform support)', removedPaymentRecordId: REC, installmentId: INST } });
  await new Promise(r => setTimeout(r, 1500));
  await prisma.$disconnect();
})().catch(async e => { console.error('FAILED:', e.message); await prisma.$disconnect(); process.exit(1); });
