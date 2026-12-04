import prisma from '../config/prisma';
async function main() {
  const users = await prisma.user.findMany({ where: { email: { contains: 'iits', mode: 'insensitive' } }, select: { email: true, organisationId: true, role: true } });
  console.log(users);
  const orgIds = [...new Set(users.map(u => u.organisationId).filter(Boolean))] as string[];
  const orgs = await prisma.organisation.findMany({ where: { id: { in: orgIds } }, select: { id: true, name: true } });
  console.log(orgs);
  for (const o of orgs) {
    const accts = await (prisma as any).adAccount.findMany({ where: { organisationId: o.id } });
    console.log(o.name, accts.map((a: any) => ({ ...a, accessToken: a.accessToken ? '[set]' : a.accessToken })));
  }
}
main().catch(e => console.error(e)).finally(() => process.exit(0));
