/**
 * Moves the history of a DELETED lead onto the live lead that was created later for the same phone number
 * (re-imported after the deletion): notes/interactions, status history, follow-ups, tasks, call recordings,
 * events, documents, products, WhatsApp messages, linked accounts/contacts/opportunities — and copies the
 * old status. Dry run by default.
 *
 *   npx ts-node src/scripts/restoreDeletedLeadHistory.ts "<org name>" <deletedFromISO> <deletedToISO> [--apply]
 */
import 'dotenv/config';
import prisma from '../config/prisma';

const norm = (p?: string | null) => (p || '').replace(/\D/g, '').slice(-10);
const MOVE = ['interaction', 'leadHistory', 'followUp', 'task', 'callRecording', 'calendarEvent', 'document', 'leadProduct', 'whatsAppMessage', 'checkIn', 'account', 'contact', 'opportunity'];

(async () => {
    const [orgName, from, to] = process.argv.slice(2);
    const apply = process.argv.includes('--apply');
    const org = await prisma.organisation.findFirst({ where: { name: { contains: orgName, mode: 'insensitive' } }, select: { id: true, name: true } });
    if (!org) throw new Error('org not found');
    const deleted = await prisma.lead.findMany({ where: { organisationId: org.id, isDeleted: true, deletedAt: { gte: new Date(from), lt: new Date(to) } }, select: { id: true, phone: true, secondaryPhone: true, status: true, stage: true, lastContactDate: true, nextFollowUp: true, deletedAt: true } });
    const live = await prisma.lead.findMany({ where: { organisationId: org.id, isDeleted: false }, select: { id: true, phone: true, secondaryPhone: true, status: true, createdAt: true } });
    const idx = new Map<string, any[]>();
    live.forEach((l) => [l.phone, l.secondaryPhone].forEach((p) => { const k = norm(p); if (k.length >= 7) { const a = idx.get(k) || []; if (!a.includes(l)) a.push(l); idx.set(k, a); } }));

    const pairs: { old: any; neu: any }[] = []; let ambiguous = 0, notNewer = 0;
    for (const d of deleted) {
        const cands = [...new Set([...(idx.get(norm(d.phone)) || []), ...(d.secondaryPhone ? idx.get(norm(d.secondaryPhone)) || [] : [])])].filter((l) => l.id !== d.id);
        const later = cands.filter((l) => l.createdAt > d.deletedAt!);
        if (!cands.length) continue;
        if (!later.length) { notNewer++; continue; }       // a live lead exists but pre-dates the deletion: not a re-import
        if (later.length > 1) { ambiguous++; continue; }   // ambiguous: leave for manual review
        pairs.push({ old: d, neu: later[0] });
    }
    console.log(`${org.name}: deleted=${deleted.length} reimported-pairs=${pairs.length} ambiguous(skipped)=${ambiguous} live-twin-older-than-deletion(skipped)=${notNewer}`);

    const totals: Record<string, number> = {}; let statusOverwrite = 0;
    for (const { old, neu } of pairs) {
        for (const m of MOVE) { try { const n = await (prisma as any)[m].count({ where: { leadId: old.id } }); totals[m] = (totals[m] || 0) + n; } catch { /* model without leadId */ } }
        if (neu.status !== old.status) statusOverwrite++;
    }
    console.log('records to move:', totals, '| status will change on', statusOverwrite, 'new leads');
    if (!apply) { console.log('DRY RUN — nothing written. Re-run with --apply.'); process.exit(0); }

    let done = 0;
    for (const { old, neu } of pairs) {
        await prisma.$transaction(async (tx: any) => {
            for (const m of MOVE) { try { await tx[m].updateMany({ where: { leadId: old.id }, data: { leadId: neu.id } }); } catch { /* skip */ } }
            await tx.lead.update({ where: { id: neu.id }, data: { status: old.status, stage: old.stage, lastContactDate: old.lastContactDate, nextFollowUp: old.nextFollowUp } });
            await tx.leadHistory.create({ data: { leadId: neu.id, fieldName: 'status', oldValue: neu.status, newValue: old.status, reason: `History restored from deleted lead ${old.id}` } });
        }, { timeout: 30000 });
        done++;
    }
    console.log('applied to', done, 'leads');
    process.exit(0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
