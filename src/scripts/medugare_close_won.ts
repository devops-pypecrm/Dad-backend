import prisma from '../config/prisma';
const ORG = 'afcc0055-0b28-4fc8-9fe6-335db450c636';
const CLOSE = new Date('2026-11-30T06:30:00.000Z'); // 30 Nov, noon IST
async function main() {
  for (const id of ['c2974557-21ea-4662-ac4d-05bc00253e71','13c7e4e1-ad73-42d7-b538-9a4ee697d844']) {
    const lead = await prisma.lead.findUniqueOrThrow({ where: { id } });
    if (lead.organisationId !== ORG || !lead.assignedToId) throw new Error('unexpected lead ' + id);
    const dup = await prisma.opportunity.count({ where: { leadId: id, isDeleted: false } });
    if (dup) { console.log('skip, already has opp', id); continue; }
    const owner = await prisma.user.findUniqueOrThrow({ where: { id: lead.assignedToId }, select: { teamId: true } });
    const res = await prisma.$transaction(async (tx) => {
      const name = `${lead.firstName} ${lead.lastName || ''}`.trim();
      const account = await tx.account.create({ data: { name, organisationId: ORG, ownerId: lead.assignedToId, type: 'customer', phone: lead.phone, leadId: id } });
      const contact = await tx.contact.create({ data: { firstName: lead.firstName, lastName: lead.lastName || '', email: lead.email, phones: lead.phone ? [{ type: 'mobile', number: lead.phone }] : [], organisationId: ORG, ownerId: lead.assignedToId, accountId: account.id, leadId: id } });
      const opp = await tx.opportunity.create({ data: {
        name: `Deal - ${name}`, amount: 195000, stage: 'closed_won', closeDate: CLOSE, organisationId: ORG, ownerId: lead.assignedToId,
        accountId: account.id, leadId: id, leadStatus: 'won', wonTeamId: owner.teamId, paymentStatus: 'partial', paymentDate: CLOSE,
        contacts: { connect: { id: contact.id } } } });
      await tx.paymentRecord.create({ data: { opportunityId: opp.id, amount: 29000, paymentDate: CLOSE, paymentType: 'partial' as any, notes: 'Challan', createdById: lead.assignedToId!, organisationId: ORG } });
      await tx.lead.update({ where: { id }, data: { status: 'won' } });
      await tx.leadHistory.create({ data: { leadId: id, fieldName: 'status', oldValue: lead.status, newValue: 'won', changedById: lead.assignedToId!, reason: 'Lead Converted to Opportunity (closed won, backdated 30 Nov)' } });
      return opp;
    });
    console.log('created', res.id, res.name, res.stage, res.amount, res.closeDate);
    const { SalesTargetService } = await import('../services/salesTargetService');
    await SalesTargetService.updateProgressForUser(lead.assignedToId).catch(console.error);
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => process.exit());
