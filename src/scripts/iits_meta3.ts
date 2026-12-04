import prisma from '../config/prisma';
async function main() {
  const org: any = await prisma.organisation.findUnique({ where: { id: '5374e69c-359b-4d71-860e-becea4907553' }, select: { integrations: true } });
  const redact = (v: any): any => typeof v === 'string' && v.length > 24 ? v.slice(0, 6) + '…[redacted]' : Array.isArray(v) ? v.map(redact) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x)])) : v;
  console.log(JSON.stringify(redact(org.integrations), null, 1));
}
main().catch(e => console.error(e)).finally(() => process.exit(0));
