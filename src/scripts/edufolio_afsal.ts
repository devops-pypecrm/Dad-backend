import prisma from '../config/prisma';
async function main() {
  const orgs = await prisma.organisation.findMany({ where: { name: { contains: 'edufolio', mode: 'insensitive' } }, select: { id: true, name: true } });
  console.log(orgs);
  for (const o of orgs) {
    const opps = await prisma.opportunity.findMany({ where: { organisationId: o.id, isDeleted: false, OR: [{ name: { contains: 'afsal', mode: 'insensitive' } }, { amount: 43750 }] },
      select: { id: true, name: true, amount: true, stage: true, closeDate: true, leadId: true, ownerId: true, leadStatus: true, createdAt: true, paymentStatus: true } });
    console.log(JSON.stringify(opps, null, 1));
  }
}
main().catch(e => console.error(e)).finally(() => process.exit(0));
