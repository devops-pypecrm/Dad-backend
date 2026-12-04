import prisma from '../config/prisma';
async function main() {
  const off = 5.5 * 3600e3;
  const start = new Date(Date.UTC(2026, 11, 1) - off), end = new Date(Date.UTC(2026, 11, 2) - off - 1);
  const orgs = await prisma.organisation.findMany({ where: { name: { contains: 'iits', mode: 'insensitive' } }, select: { id: true, name: true } });
  for (const o of orgs) {
    console.log('\n=== ', o.name, o.id);
    const cs = await prisma.callSettings.findUnique({ where: { organisationId: o.id }, select: { syncNonCrmContacts: true } });
    console.log('syncNonCrmContacts', cs?.syncNonCrmContacts);
    const users = await prisma.user.findMany({ where: { organisationId: o.id, isActive: true }, select: { id: true, email: true } });
    for (const u of users) {
      const calls = await prisma.interaction.count({ where: { createdById: u.id, type: 'call', isDeleted: false, callStatus: { not: 'initiated' }, date: { gte: start, lte: end } } });
      const logs = await prisma.helperActivityLog.groupBy({ by: ['event'], where: { userId: u.id, clientTimestamp: { gte: start, lte: end } }, _count: { id: true } });
      const last = await prisma.helperActivityLog.findFirst({ where: { userId: u.id }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
      const ended = logs.find(l => l.event === 'CALL_ENDED')?._count.id ?? 0;
      const rec = logs.find(l => l.event === 'CALL_LOG_RECONCILED')?._count.id ?? 0;
      const fail = logs.filter(l => /FAIL|RATE/.test(l.event)).map(l => `${l.event}:${l._count.id}`).join(',');
      if (calls || logs.length) console.log(u.email.padEnd(40), 'crmCalls', calls, 'helperEnded', ended, 'reconciled', rec, fail, 'lastHelper', last?.createdAt?.toISOString());
      else console.log(u.email.padEnd(40), 'none', 'lastHelper', last?.createdAt?.toISOString() ?? 'never');
    }
  }
}
main().catch(e => console.error(e)).finally(() => process.exit(0));
