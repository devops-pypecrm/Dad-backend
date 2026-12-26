import { PrismaClient } from '../src/generated/client';

const prisma = new PrismaClient();

async function main() {
    const all = await prisma.organisation.findMany({
        select: { id: true, name: true, slug: true, status: true, isDeleted: true },
        orderBy: { name: 'asc' },
    });
    console.log(`Total organisations: ${all.length}\n`);
    for (const org of all) {
        console.log(`  ${org.name} | slug: ${org.slug} | status: ${org.status} | deleted: ${org.isDeleted} | id: ${org.id}`);
    }
    await prisma.$disconnect();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
