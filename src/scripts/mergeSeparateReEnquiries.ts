/**
 * One-off: fold repeat-enquiry leads that the short-lived "separate lead" behaviour created
 * (sourceDetails.repeatEnquiryOf + originalLeadId) back into their original lead.
 * Original keeps its owner; gets Re-enquiry tag/count, status 'new', history. Duplicates are soft-deleted.
 * Usage: ts-node src/scripts/mergeSeparateReEnquiries.ts <orgId> [--apply]
 */
import prisma from '../config/prisma';
const ORG = process.argv[2];
const APPLY = process.argv.includes('--apply');
(async () => {
  if (!ORG) throw new Error('orgId required');
  const dups = await prisma.lead.findMany({
    where: { organisationId: ORG, isDeleted: false, originalLeadId: { not: null }, createdAt: { gte: new Date('2026-11-17T00:00:00Z') } },
    orderBy: { createdAt: 'asc' }
  });
  const flagged = dups.filter(d => (d.sourceDetails as any)?.repeatEnquiryOf);
  console.log(`flagged duplicates: ${flagged.length} (${APPLY ? 'APPLY' : 'DRY RUN'})`);
  const byOrig = new Map<string, typeof flagged>();
  for (const d of flagged) byOrig.set(d.originalLeadId!, [...(byOrig.get(d.originalLeadId!) || []), d]);

  for (const [origId, list] of byOrig) {
    const orig = await prisma.lead.findFirst({ where: { id: origId, organisationId: ORG, isDeleted: false } });
    if (!orig) { console.log('SKIP original missing/deleted', origId); continue; }
    // safety: never drop real work
    const safe: typeof list = [];
    for (const d of list) {
      const counts = await Promise.all([
        prisma.interaction.count({ where: { leadId: d.id } }), prisma.task.count({ where: { leadId: d.id } }),
        prisma.followUp.count({ where: { leadId: d.id } }), prisma.callRecording.count({ where: { leadId: d.id } }),
        prisma.document.count({ where: { leadId: d.id } }), prisma.calendarEvent.count({ where: { leadId: d.id } }),
        prisma.opportunity.count({ where: { leadId: d.id } }), prisma.whatsAppMessage.count({ where: { leadId: d.id } }),
        prisma.leadProduct.count({ where: { leadId: d.id } }),
      ]);
      if (counts.some(c => c > 0)) console.log('  SKIP (has linked records)', d.id, counts);
      else safe.push(d);
    }
    if (safe.length === 0) continue;
    const prevEntries = ((orig.sourceDetails as any)?.reEnquiries || []) as any[];
    const newEntries = safe.map(d => ({
      date: d.createdAt.toISOString(), source: (d.sourceDetails as any)?.source || d.source, details: { mergedFromLeadId: d.id, note: 'Merged from a separate lead created by the earlier repeat-enquiry setting' },
      submittedName: `${d.firstName || ''} ${d.lastName || ''}`.trim() || null
    }));
    const last = safe[safe.length - 1];
    const sd: any = { ...((orig.sourceDetails as any) || {}) };
    delete sd.repeatEnquiryOf;
    sd.reEnquiries = [...prevEntries, ...newEntries];
    console.log(`${orig.firstName} ${orig.phone}: original ${orig.id.slice(0, 8)} status ${orig.status}->new, reEnquiryCount ${orig.reEnquiryCount ?? 0}->${(orig.reEnquiryCount ?? 0) + safe.length}, merging ${safe.length} duplicate(s)`);
    if (!APPLY) continue;
    await prisma.$transaction(async tx => {
      await tx.lead.update({ where: { id: orig.id }, data: {
        status: 'new', isReEnquiry: true, reEnquiryCount: (orig.reEnquiryCount ?? 0) + safe.length, lastEnquiryDate: last.createdAt, sourceDetails: sd } });
      if (orig.status !== 'new') await tx.leadHistory.create({ data: { leadId: orig.id, fieldName: 'status', oldValue: orig.status, newValue: 'new', changedById: null,
        reason: `Re-enquiry received (${safe.length} duplicate lead(s) merged back into this lead)` } });
      await tx.lead.updateMany({ where: { id: { in: safe.map(d => d.id) } }, data: { isDeleted: true, deletedAt: new Date() } });
    });
  }
  console.log('done');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
