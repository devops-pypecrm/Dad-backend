import { PrismaClient } from '../src/generated/client';

const prisma = new PrismaClient();

async function main() {
    const all = await prisma.billingInvoice.findMany({
        select: { id: true, invoiceNumber: true, organisationId: true },
    });
    const byNumber = new Map<string, { id: string; organisationId: string }[]>();
    for (const inv of all) {
        const list = byNumber.get(inv.invoiceNumber) ?? [];
        list.push({ id: inv.id, organisationId: inv.organisationId });
        byNumber.set(inv.invoiceNumber, list);
    }
    const conflicts = [...byNumber.entries()].filter(([, list]) => list.length > 1);
    console.log('Total invoices:', all.length);
    console.log('Conflicts (same invoiceNumber across orgs):', conflicts.length);
    for (const [num, list] of conflicts) {
        console.log('  ', num, '->', list.length, 'invoices:', list.map((l) => l.organisationId.substring(0, 8)));
    }
    if (conflicts.length === 0) {
        console.log('No conflicts found — safe to change unique constraint to per-org.');
    }
    await prisma.$disconnect();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
