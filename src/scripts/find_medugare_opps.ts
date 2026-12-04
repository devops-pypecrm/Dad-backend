import prisma from '../config/prisma';
async function main() {
  const orgId = 'afcc0055-0b28-4fc8-9fe6-335db450c636';
  for (const s of ['9188530296','9074118924']) {
    const leads = await prisma.lead.findMany({ where: { organisationId: orgId, phone: { contains: s } }, select: { id: true, firstName: true, phone: true, status: true } });
    console.log(s, 'leads', leads);
    const opps = await prisma.opportunity.findMany({
      where: { organisationId: orgId, isDeleted: false, OR: [
        { leadId: { in: leads.map(l => l.id) } },
        { name: { contains: s } },
      ] },
      select: { id: true, name: true, amount: true, stage: true, closeDate: true, paymentStatus: true, ownerId: true, pipelineId: true, leadId: true, accountId: true, createdAt: true }
    });
    console.log(s, 'opps', opps);
  }
  const names = await prisma.opportunity.findMany({ where: { organisationId: orgId, isDeleted: false, OR: [{ name: { contains: 'sidhiq', mode: 'insensitive' } }, { name: { contains: 'adarsh', mode: 'insensitive' } }] }, select: { id: true, name: true, amount: true, stage: true, closeDate: true, leadId: true } });
  console.log('by name', names);
}
main().catch(e => console.error(e)).finally(() => process.exit(0));
