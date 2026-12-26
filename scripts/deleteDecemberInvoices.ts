import { PrismaClient } from '../src/generated/client';

const prisma = new PrismaClient();

async function main() {
    // December invoices: periodStart in December 2026 (IST)
    const decStart = new Date('2026-12-01T00:00:00+05:30');
    const decEnd = new Date('2027-01-01T00:00:00+05:30');

    const decInvoices = await prisma.billingInvoice.findMany({
        where: {
            periodStart: { gte: decStart },
            periodEnd: { lt: decEnd },
        },
        select: { id: true, invoiceNumber: true, organisationId: true, periodStart: true, status: true, total: true },
        orderBy: { periodStart: 'asc' },
    });

    console.log(`Found ${decInvoices.length} December invoice(s):`);
    for (const inv of decInvoices) {
        console.log(`  ${inv.invoiceNumber} | org: ${inv.organisationId.substring(0, 8)} | status: ${inv.status} | total: ₹${inv.total} | period: ${inv.periodStart}`);
    }

    if (decInvoices.length === 0) {
        console.log('No December invoices to delete.');
        await prisma.$disconnect();
        return;
    }

    // Delete all December invoices
    const result = await prisma.billingInvoice.deleteMany({
        where: {
            periodStart: { gte: decStart },
            periodEnd: { lt: decEnd },
        },
    });

    console.log(`\n✅ Deleted ${result.count} December invoice(s).`);
    await prisma.$disconnect();
}

main().catch((err) => {
    console.error('❌ Script failed:', err);
    process.exit(1);
});
