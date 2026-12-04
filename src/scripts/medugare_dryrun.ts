import prisma from '../config/prisma';
async function main() {
  for (const id of ['c2974557-21ea-4662-ac4d-05bc00253e71','13c7e4e1-ad73-42d7-b538-9a4ee697d844']) {
    const l = await prisma.lead.findUnique({ where: { id }, include: { products: true } });
    const u = l?.assignedToId ? await prisma.user.findUnique({ where: { id: l.assignedToId }, select: { firstName: true, teamId: true } }) : null;
    console.log(l?.firstName, { assignedToId: l?.assignedToId, owner: u, potentialValue: l?.potentialValue, products: l?.products.length, pipelineId: l?.pipelineId, branchId: l?.branchId, company: l?.company });
  }
}
main().catch(e => console.error(e)).finally(() => process.exit(0));
