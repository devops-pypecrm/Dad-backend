import { PrismaClient } from '../src/generated/client';

const prisma = new PrismaClient();

async function main() {
    const decStart = new Date('2026-12-01T00:00:00+05:30');
    const decEnd = new Date('2027-01-01T00:00:00+05:30');
    const remaining = await prisma.billingInvoice.count({
        where: { periodStart: { gte: decStart }, periodEnd: { lt: decEnd } },
    });
    const total = await prisma.billingInvoice.count();
    console.log('Remaining December invoices:', remaining);
    console.log('Total invoices remaining:', total);
    await prisma.$disconnect();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
