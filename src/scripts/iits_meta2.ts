import prisma from '../config/prisma';
async function main() {
  const org: any = await prisma.organisation.findUnique({ where: { id: '5374e69c-359b-4d71-860e-becea4907553' } });
  const redact = (v: any): any => typeof v === 'string' && v.length > 30 ? v.slice(0, 6) + '…[redacted]' : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x)])) : v;
  console.log(org.name, Object.keys(org));
  for (const k of Object.keys(org)) if (/meta|ad|integr|facebook/i.test(k)) console.log(k, JSON.stringify(redact(org[k])));
  const u: any = await prisma.user.findFirst({ where: { email: 'iits@dubai.org' }, select: { integrations: true, metaUserId: true, metaAccessToken: true } });
  console.log('user', JSON.stringify(redact(u.integrations)), u.metaUserId, !!u.metaAccessToken);
}
main().catch(e => console.error(e)).finally(() => process.exit(0));
