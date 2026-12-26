import { PrismaClient } from '../src/generated/client';

const prisma = new PrismaClient();

/**
 * Delete organisations by name from PypeCRM.
 *
 * Usage:
 *   npx tsx scripts/deleteOrgsStandalone.ts          # dry-run (shows what would be deleted)
 *   npx tsx scripts/deleteOrgsStandalone.ts --confirm # actually deletes
 *
 * Safety:
 *   - Matches organisation names case-insensitively (exact match, not partial)
 *   - Dry-run by default — no data is changed unless --confirm is passed
 *   - Prints blast-radius counts for every matched org before deleting
 */

const TARGET_NAMES = [
  'wisehub',
  'kottakkal cars',
  'Cambrai',
  'Acadox',
  'Aican',
  'Smart',
  'Skillage',
  'spscoef',
];

// Additional close matches found in DB (not exact, but clearly intended)
const CLOSE_MATCHES = [
  'Aican International Academy',
  'SMARTECHNOLOGEIS',
];

async function countRelated(orgId: string) {
  const [
    users,
    leads,
    contacts,
    opportunities,
    accounts,
    tasks,
    interactions,
  ] = await Promise.all([
    prisma.user.count({ where: { organisationId: orgId } }),
    prisma.lead.count({ where: { organisationId: orgId } }),
    prisma.contact.count({ where: { organisationId: orgId } }),
    prisma.opportunity.count({ where: { organisationId: orgId } }),
    prisma.account.count({ where: { organisationId: orgId } }),
    prisma.task.count({ where: { organisationId: orgId } }),
    prisma.interaction.count({ where: { organisationId: orgId } }),
  ]);

  return { users, leads, contacts, opportunities, accounts, tasks, interactions };
}

async function main() {
  const confirm = process.argv.includes('--confirm');

  // Fetch all organisations and filter by case-insensitive exact name match
  // (Prisma's `in` filter doesn't support insensitive mode reliably across providers)
  const allOrgs = await prisma.organisation.findMany({
    select: { id: true, name: true, slug: true, status: true, createdAt: true },
  });

  const exactMatched = allOrgs.filter((org) =>
    TARGET_NAMES.some((t) => org.name.toLowerCase() === t.toLowerCase())
  );

  const closeMatched = allOrgs.filter((org) =>
    CLOSE_MATCHES.some((c) => org.name.toLowerCase() === c.toLowerCase())
  );

  const matched = [...exactMatched, ...closeMatched];

  if (matched.length === 0) {
    console.log('No organisations found matching:', TARGET_NAMES.join(', '));
    await prisma.$disconnect();
    return;
  }

  console.log(`\n${confirm ? '⚠️  CONFIRMED DELETE' : '🔍 DRY-RUN'} — Matched ${matched.length} organisation(s)\n`);

  for (const org of matched) {
    const related = await countRelated(org.id);
    const total =
      related.users +
      related.leads +
      related.contacts +
      related.opportunities +
      related.accounts +
      related.tasks +
      related.interactions;

    console.log(`┌─ ${org.name}`);
    console.log(`│  id:        ${org.id}`);
    console.log(`│  slug:      ${org.slug}`);
    console.log(`│  status:    ${org.status}`);
    console.log(`│  created:   ${org.createdAt}`);
    console.log(`│  related rows:`);
    console.log(`│    users:           ${related.users}`);
    console.log(`│    leads:           ${related.leads}`);
    console.log(`│    contacts:        ${related.contacts}`);
    console.log(`│    opportunities:   ${related.opportunities}`);
    console.log(`│    accounts:        ${related.accounts}`);
    console.log(`│    tasks:           ${related.tasks}`);
    console.log(`│    interactions:    ${related.interactions}`);
    console.log(`│  TOTAL rows to cascade-delete: ${total}`);
    console.log(`└─\n`);
  }

  if (!confirm) {
    console.log('🔒 This was a DRY-RUN. No data was deleted.');
    console.log('   To actually delete, re-run with: --confirm');
    await prisma.$disconnect();
    return;
  }

  // Actually delete — cascade deletes related rows via onDelete: Cascade in schema
  let deleted = 0;
  for (const org of matched) {
    try {
      await prisma.organisation.delete({ where: { id: org.id } });
      deleted++;
      console.log(`✅ Deleted organisation: ${org.name} (${org.id})`);
    } catch (error: any) {
      console.error(`❌ Failed to delete ${org.name} (${org.id}):`, error.message);
    }
  }

  console.log(`\n🏁 Deleted ${deleted}/${matched.length} organisation(s).`);
  await prisma.$disconnect();
}

main()
  .catch((err) => {
    console.error('❌ Script failed:', err);
    process.exit(1);
  });
