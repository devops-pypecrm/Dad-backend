import prisma from '../config/prisma';

/**
 * Reflect a closed deal's outcome on its originating Lead.
 *
 * The lead's status must follow the deal once it is closed — Won -> 'won',
 * Lost -> 'lost' — whatever the lead's status was before (previously only a
 * lead sitting exactly on 'converted' was updated, so a lead left on e.g.
 * 'contacted'/'re_enquiry', or closed through the bulk update, kept a stale
 * status and could show "converted" next to a Lost deal).
 *
 * Skipped when: the lead already has that status; the lead still has another
 * OPEN deal (it is genuinely still in the pipeline); or a Lost outcome would
 * overwrite a lead that is already Won.
 *
 * @returns true if the lead was updated
 */
export async function syncLeadOutcome(
    leadId: string,
    outcome: 'won' | 'lost',
    actorId: string | null,
    reason: string
): Promise<boolean> {
    const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { id: true, status: true } });
    if (!lead || lead.status === outcome) return false;
    if (outcome === 'lost' && lead.status === 'won') return false;

    const openDeals = await prisma.opportunity.count({
        where: { leadId, isDeleted: false, stage: { notIn: ['closed_won', 'closed_lost'] } }
    });
    if (openDeals > 0) return false;

    await prisma.lead.update({ where: { id: leadId }, data: { status: outcome } });
    // LeadHistory rows feed reports such as the Daily Report's per-user Won/Lost counts.
    await prisma.leadHistory.create({
        data: {
            leadId,
            fieldName: 'status',
            oldValue: lead.status,
            newValue: outcome,
            changedById: actorId,
            reason
        }
    });
    return true;
}
