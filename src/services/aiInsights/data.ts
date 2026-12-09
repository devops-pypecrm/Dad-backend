import prisma from '../../config/prisma';

/**
 * Plain numbers the AI Insights module reasons over. Everything here is computed from the
 * database; the AI only explains it. Dates are IST calendar days (the ±330 minute idiom).
 */

export interface Range { start: Date; end: Date; days: number; label: string }

export function istRange(startDate?: string, endDate?: string): Range {
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const s = /^\d{4}-\d{2}-\d{2}$/.test(startDate || '') ? startDate! : (() => {
        const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - 29); return d.toISOString().slice(0, 10);
    })();
    const e = /^\d{4}-\d{2}-\d{2}$/.test(endDate || '') ? endDate! : today;
    const start = new Date(`${s}T00:00:00Z`); start.setUTCMinutes(start.getUTCMinutes() - 330);
    const end = new Date(`${e}T00:00:00Z`); end.setUTCMinutes(end.getUTCMinutes() - 330 + 24 * 60);
    const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / 86400000));
    return { start, end, days, label: `${s} to ${e}` };
}

export function previousRange(r: Range): Range {
    const span = r.end.getTime() - r.start.getTime();
    return { start: new Date(r.start.getTime() - span), end: new Date(r.start), days: r.days, label: 'previous period' };
}

const WON = /^(won|closed_won|converted_won)$/i;
const LOST = /^(lost|closed_lost|junk|invalid|not_interested|dead)$/i;
const OPEN_EXCLUDE = /won|lost|junk|invalid|dead|not.?interested|closed/i;
const name = (u?: { firstName?: string | null; lastName?: string | null } | null) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.replace(/\s+/g, ' ').trim() : 'Unassigned');
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : 0);

async function periodTotals(orgId: string, r: Range, branchId?: string) {
    const leadWhere: any = { organisationId: orgId, isDeleted: false, createdAt: { gte: r.start, lt: r.end }, ...(branchId ? { branchId } : {}) };
    const [leads, wonDeals, lostDeals, calls, meetings, followDone] = await Promise.all([
        prisma.lead.findMany({ where: leadWhere, select: { status: true, source: true } }),
        prisma.opportunity.aggregate({ where: { organisationId: orgId, isDeleted: false, stage: 'closed_won', updatedAt: { gte: r.start, lt: r.end }, ...(branchId ? { lead: { branchId } } : {}) }, _count: true, _sum: { amount: true } }),
        prisma.opportunity.count({ where: { organisationId: orgId, isDeleted: false, stage: 'closed_lost', updatedAt: { gte: r.start, lt: r.end }, ...(branchId ? { lead: { branchId } } : {}) } }),
        prisma.interaction.findMany({ where: { organisationId: orgId, isDeleted: false, type: 'call', date: { gte: r.start, lt: r.end }, callStatus: { not: 'initiated' }, ...(branchId ? { branchId } : {}) }, select: { hardwareDuration: true } }),
        prisma.calendarEvent.count({ where: { organisationId: orgId, isDeleted: false, startTime: { gte: r.start, lt: r.end } } }),
        prisma.followUp.count({ where: { organisationId: orgId, isDeleted: false, status: 'completed', updatedAt: { gte: r.start, lt: r.end }, ...(branchId ? { branchId } : {}) } }),
    ]);
    const won = leads.filter((l) => WON.test(l.status || '')).length;
    const lost = leads.filter((l) => LOST.test(l.status || '')).length;
    const connected = calls.filter((c) => (c.hardwareDuration || 0) > 0).length;
    return {
        newLeads: leads.length,
        leadsWon: won,
        leadsLost: lost,
        conversionRate: pct(won, leads.length),
        dealsWon: wonDeals._count,
        revenueWon: Math.round(wonDeals._sum.amount || 0),
        dealsLost: lostDeals,
        calls: calls.length,
        connectedCalls: connected,
        talkMinutes: Math.round(calls.reduce((s, c) => s + (c.hardwareDuration || 0), 0) / 60),
        meetings,
        followUpsCompleted: followDone,
        _leads: leads,
    };
}

export async function overviewData(orgId: string, r: Range, branchId?: string) {
    const [cur, prev, overdue] = await Promise.all([
        periodTotals(orgId, r, branchId),
        periodTotals(orgId, previousRange(r), branchId),
        prisma.followUp.count({ where: { organisationId: orgId, isDeleted: false, status: { in: ['not_started', 'in_progress'] }, dueDate: { lt: new Date() }, ...(branchId ? { branchId } : {}) } }),
    ]);
    const bySource = new Map<string, { leads: number; won: number; lost: number }>();
    for (const l of cur._leads) {
        const k = String(l.source || 'unknown');
        const b = bySource.get(k) || { leads: 0, won: 0, lost: 0 };
        b.leads++; if (WON.test(l.status || '')) b.won++; if (LOST.test(l.status || '')) b.lost++;
        bySource.set(k, b);
    }
    const byStatus = new Map<string, number>();
    for (const l of cur._leads) byStatus.set(l.status || 'unknown', (byStatus.get(l.status || 'unknown') || 0) + 1);

    // Daily new leads and wins for the trend chart
    const trend = await prisma.$queryRawUnsafe<{ d: Date; leads: number; won: number }[]>(
        `select (("createdAt" + interval '330 minutes')::date) d, count(*)::int leads,
                count(*) filter (where lower(status) in ('won','closed_won'))::int won
         from "Lead" where "organisationId"=$1 and "isDeleted"=false and "createdAt">=$2 and "createdAt"<$3 ${branchId ? 'and "branchId"=$4' : ''}
         group by 1 order by 1`,
        orgId, r.start, r.end, ...(branchId ? [branchId] : [])
    );

    const strip = ({ _leads, ...rest }: any) => rest;
    return {
        range: r.label,
        current: strip(cur),
        previous: strip(prev),
        overdueFollowUps: overdue,
        sources: [...bySource.entries()].map(([source, v]) => ({ source, ...v, conversionRate: pct(v.won, v.leads) })).sort((a, b) => b.leads - a.leads),
        statuses: [...byStatus.entries()].map(([status, count]) => ({ status, count })).sort((a, b) => b.count - a.count),
        trend: trend.map((t) => ({ date: t.d.toISOString().slice(0, 10), leads: t.leads, won: t.won })),
    };
}

export async function teamData(orgId: string, r: Range, branchId?: string) {
    const users = await prisma.user.findMany({
        where: { organisationId: orgId, isDeleted: false, isActive: true, ...(branchId ? { branchId } : {}) },
        select: { id: true, firstName: true, lastName: true, role: true },
    });
    const ids = users.map((u) => u.id);
    if (!ids.length) return [];
    const params = [orgId, r.start, r.end, ids];
    const [leadRows, callRows, wonRows, fuRows, overdueRows, respRows] = await Promise.all([
        prisma.$queryRawUnsafe<any[]>(`select "assignedToId" uid, count(*)::int n,
                count(*) filter (where lower(status) in ('won','closed_won'))::int won
            from "Lead" where "organisationId"=$1 and "isDeleted"=false and "createdAt">=$2 and "createdAt"<$3 and "assignedToId" = any($4) group by 1`, ...params),
        prisma.$queryRawUnsafe<any[]>(`select "createdById" uid, count(*)::int calls, count(*) filter (where coalesce("hardwareDuration",0)>0)::int connected,
                coalesce(sum("hardwareDuration"),0)::int talk
            from "Interaction" where "organisationId"=$1 and "isDeleted"=false and type='call' and coalesce("callStatus",'')<>'initiated'
              and date>=$2 and date<$3 and "createdById" = any($4) group by 1`, ...params),
        prisma.$queryRawUnsafe<any[]>(`select "ownerId" uid, count(*)::int n, coalesce(sum(amount),0)::float v
            from "Opportunity" where "organisationId"=$1 and "isDeleted"=false and stage='closed_won' and "updatedAt">=$2 and "updatedAt"<$3 and "ownerId" = any($4) group by 1`, ...params),
        prisma.$queryRawUnsafe<any[]>(`select "assignedToId" uid, count(*)::int n from "FollowUp"
            where "organisationId"=$1 and "isDeleted"=false and status='completed' and "updatedAt">=$2 and "updatedAt"<$3 and "assignedToId" = any($4) group by 1`, ...params),
        prisma.$queryRawUnsafe<any[]>(`select "assignedToId" uid, count(*)::int n from "FollowUp"
            where "organisationId"=$1 and "isDeleted"=false and status in ('not_started','in_progress') and "dueDate"<now() and "assignedToId" = any($2) group by 1`, orgId, ids),
        // Minutes from lead creation to its owner's first call/note/message, for leads created in range
        prisma.$queryRawUnsafe<any[]>(`select l."assignedToId" uid,
                percentile_cont(0.5) within group (order by extract(epoch from (fi.first_at - l."createdAt"))/60)::float median_mins,
                count(*)::int responded
            from "Lead" l
            join lateral (select min(i.date) first_at from "Interaction" i where i."leadId"=l.id and i."isDeleted"=false and i.date>=l."createdAt"
                and i."createdById" is not null and i.type in ('call','email','meeting','whatsapp')
                and i.date > l."createdAt" + interval '30 seconds') fi on fi.first_at is not null
            where l."organisationId"=$1 and l."isDeleted"=false and l."createdAt">=$2 and l."createdAt"<$3 and l."assignedToId" = any($4) group by 1`, ...params),
    ]);
    const by = (rows: any[]) => new Map(rows.map((x) => [x.uid, x]));
    const L = by(leadRows), C = by(callRows), W = by(wonRows), F = by(fuRows), O = by(overdueRows), R = by(respRows);
    return users.map((u) => {
        const l = L.get(u.id), c = C.get(u.id), w = W.get(u.id), rr = R.get(u.id);
        const leads = l?.n || 0, won = Math.max(l?.won || 0, w?.n || 0);
        return {
            userId: u.id, name: name(u), role: u.role,
            leadsHandled: leads, won, conversionRate: pct(won, leads), revenue: Math.round(w?.v || 0),
            calls: c?.calls || 0, connectedCalls: c?.connected || 0, talkMinutes: Math.round((c?.talk || 0) / 60),
            followUpsDone: F.get(u.id)?.n || 0, overdueFollowUps: O.get(u.id)?.n || 0,
            medianResponseMins: rr ? Math.round(rr.median_mins) : null,
        };
    }).filter((u) => u.leadsHandled || u.calls || u.won || u.followUpsDone || u.overdueFollowUps)
      .map((u) => ({ ...u, score: Math.round(u.won * 30 + u.connectedCalls * 1 + u.followUpsDone * 2 + u.talkMinutes * 0.2 - u.overdueFollowUps * 2 + (u.medianResponseMins !== null && u.medianResponseMins < 60 ? 10 : 0)) }))
      .sort((a, b) => b.score - a.score);
}

export async function pipelineData(orgId: string, r: Range, branchId?: string) {
    const staleDays = 14, idleDays = 7;
    const staleBefore = new Date(Date.now() - staleDays * 86400000);
    const idleBefore = new Date(Date.now() - idleDays * 86400000);
    const [stuck, stuckCount, openByStage, idleLeads, idleCount] = await Promise.all([
        prisma.opportunity.findMany({
            where: { organisationId: orgId, isDeleted: false, stage: { notIn: ['closed_won', 'closed_lost'] }, updatedAt: { lt: staleBefore }, ...(branchId ? { lead: { branchId } } : {}) },
            orderBy: { amount: 'desc' }, take: 25,
            select: { id: true, name: true, stage: true, amount: true, updatedAt: true, owner: { select: { firstName: true, lastName: true } }, lead: { select: { id: true, firstName: true, lastName: true } } },
        }),
        prisma.opportunity.count({ where: { organisationId: orgId, isDeleted: false, stage: { notIn: ['closed_won', 'closed_lost'] }, updatedAt: { lt: staleBefore }, ...(branchId ? { lead: { branchId } } : {}) } }),
        prisma.opportunity.groupBy({ by: ['stage'], where: { organisationId: orgId, isDeleted: false, stage: { notIn: ['closed_won', 'closed_lost'] }, ...(branchId ? { lead: { branchId } } : {}) }, _count: true, _sum: { amount: true } }),
        prisma.lead.findMany({
            where: {
                organisationId: orgId, isDeleted: false, assignedToId: { not: null }, createdAt: { lt: new Date(Date.now() - 86400000) },
                OR: [{ lastContactDate: null }, { lastContactDate: { lt: idleBefore } }],
                interactions: { none: { date: { gte: idleBefore } } },
                ...(branchId ? { branchId } : {}),
            },
            orderBy: [{ isHotLead: 'desc' }, { leadScore: 'desc' }, { createdAt: 'desc' }], take: 200,
            select: { id: true, firstName: true, lastName: true, status: true, source: true, createdAt: true, lastContactDate: true, leadScore: true, assignedTo: { select: { firstName: true, lastName: true } } },
        }),
        prisma.lead.count({
            where: {
                organisationId: orgId, isDeleted: false, assignedToId: { not: null }, createdAt: { lt: new Date(Date.now() - 86400000) },
                OR: [{ lastContactDate: null }, { lastContactDate: { lt: idleBefore } }],
                interactions: { none: { date: { gte: idleBefore } } },
                ...(branchId ? { branchId } : {}),
            },
        }),
    ]);
    const openIdle = idleLeads.filter((l) => !OPEN_EXCLUDE.test(l.status || '')).slice(0, 25);
    const ov = await overviewData(orgId, r, branchId);
    const daysSince = (d?: Date | null) => (d ? Math.floor((Date.now() - d.getTime()) / 86400000) : null);
    return {
        staleDays, idleDays,
        stuckDeals: stuck.map((o) => ({ id: o.id, name: o.name, stage: o.stage, amount: Math.round(o.amount || 0), daysIdle: daysSince(o.updatedAt), owner: name(o.owner), leadId: o.lead?.id || null, leadName: o.lead ? name(o.lead) : null })),
        stuckDealsTotal: stuckCount,
        openPipeline: openByStage.map((s) => ({ stage: s.stage, deals: s._count, value: Math.round(s._sum.amount || 0) })).sort((a, b) => b.deals - a.deals),
        idleLeads: openIdle.map((l) => ({ id: l.id, name: name(l), status: l.status, source: l.source, owner: name(l.assignedTo), daysSinceContact: daysSince(l.lastContactDate || l.createdAt), score: l.leadScore || 0 })),
        idleLeadsTotal: idleCount,
        bestSources: ov.sources.filter((s) => s.leads >= 10).sort((a, b) => b.conversionRate - a.conversionRate).slice(0, 8),
    };
}

const textOf = (content: any): string => {
    if (!content) return '';
    if (typeof content === 'string') return content;
    return String(content.text?.body || content.text || content.body || content.caption || content.message || '').trim();
};

const TRIVIAL_NOTE = /^(call )?(not|did ?n.?t) (connected|pick(ed)?|answer(ed)?)|^(no|not) respon|^(what.?s ?app|wa|whatsapp) (msg|message)s? (sent|send|shared)|^(msg|message) (sent|send)|^busy$|^switched off|^call back|^rnr$|^dnp$|details? (shared|sent|send)$|form (shared|sent)$|^ringing|^duration:|^call (duration|recording)|recording attached\)?$|^incoming call|^outgoing call|^missed call/i;

export interface FeedbackItem { id: string; text: string; at: string; leadId: string | null; leadName: string | null; channel: 'whatsapp' | 'instagram' | 'staff_note' }

/** What customers said: inbound WhatsApp and Instagram messages, plus staff notes that record the customer's response. */
export async function feedbackMessages(orgId: string, r: Range, limit = 150): Promise<FeedbackItem[]> {
    const range = { gte: r.start, lt: r.end };
    const [wa, ig, notes] = await Promise.all([
        prisma.whatsAppMessage.findMany({
            where: { organisationId: orgId, isDeleted: false, direction: 'inbound', createdAt: range },
            orderBy: { createdAt: 'desc' }, take: limit * 2,
            select: { id: true, content: true, createdAt: true, lead: { select: { id: true, firstName: true, lastName: true } } },
        }),
        prisma.instagramMessage.findMany({
            where: { organisationId: orgId, direction: 'inbound', createdAt: range },
            orderBy: { createdAt: 'desc' }, take: limit,
            select: { id: true, content: true, createdAt: true },
        }).catch(() => []),
        prisma.interaction.findMany({
            where: { organisationId: orgId, isDeleted: false, type: { in: ['note', 'call'] }, date: range, createdById: { not: null }, description: { not: null } },
            orderBy: { date: 'desc' }, take: limit * 4,
            select: { id: true, description: true, date: true, lead: { select: { id: true, firstName: true, lastName: true } } },
        }),
    ]);
    const clean = (t: string) => t.replace(/\s+/g, ' ').trim();
    const items: FeedbackItem[] = [
        ...wa.map((m) => ({ id: m.id, text: clean(textOf(m.content)), at: m.createdAt.toISOString(), leadId: m.lead?.id || null, leadName: m.lead ? name(m.lead) : null, channel: 'whatsapp' as const })),
        ...ig.map((m: any) => ({ id: m.id, text: clean(textOf(m.content)), at: m.createdAt.toISOString(), leadId: null, leadName: null, channel: 'instagram' as const })),
        ...notes.map((n) => ({ id: n.id, text: clean(n.description || ''), at: n.date.toISOString(), leadId: n.lead?.id || null, leadName: n.lead ? name(n.lead) : null, channel: 'staff_note' as const }))
            .filter((n) => n.text.length >= 12 && !TRIVIAL_NOTE.test(n.text) && !/^(click-to-call|bonvoice|auto|system)/i.test(n.text)),
    ];
    const seen = new Set<string>();
    return items
        .filter((m) => m.text.length >= 4 && !/^(hi|hello|hai|ok|okay|yes|no|thanks|thank you)[.!]*$/i.test(m.text))
        .filter((m) => { const k = m.text.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, limit);
}
