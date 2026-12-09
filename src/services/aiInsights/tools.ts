import { Prisma } from '../../generated/client';
import prisma from '../../config/prisma';
import { buildSourceRoiReport } from '../../controllers/sourceRoiController';
import { istRange, overviewData, pipelineData, teamData } from './data';
import type { ToolDef } from './llm';

/**
 * Read-only CRM lookups the AI chat can call by itself. Every query is pinned to the
 * caller's organisation in code, so the model can never reach another tenant's data or
 * change anything. Results are trimmed so they fit in the model's context.
 */

export interface ToolCtx { orgId: string; user: any; startDate?: string; endDate?: string }

const DATE = { type: 'string', description: 'yyyy-mm-dd (IST). Leave out to use the period selected on screen.' };
const fullName = (u?: { firstName?: string | null; lastName?: string | null } | null) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.replace(/\s+/g, ' ').trim() : 'Unassigned');
const day = (d?: Date | null) => (d ? new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10) : null);
const clamp = (n: unknown, def: number, max: number) => Math.min(max, Math.max(1, Number(n) || def));

export const TOOL_DEFS: ToolDef[] = [
    {
        name: 'get_source_roi',
        description: 'Lead source & ROI report with real Meta ad spend. Per source, per ad campaign and PER STAFF MEMBER: leads, converted, revenue, ad spend (cost of the leads they were given), cost per lead, cost per conversion, profit and ROI %. Use for any question about lead cost, ad spend, return on investment, campaigns or which staff waste paid leads.',
        parameters: { type: 'object', properties: { startDate: DATE, endDate: DATE, source: { type: 'string', description: 'Optional source key, e.g. meta_leadgen' } } },
    },
    {
        name: 'get_team_performance',
        description: 'Per staff member for leads created in the period: leads handled, won, conversion %, revenue, calls, connected calls, talk minutes, follow-ups done, overdue follow-ups, median first-response minutes, score.',
        parameters: { type: 'object', properties: { startDate: DATE, endDate: DATE } },
    },
    {
        name: 'get_overview',
        description: 'Organisation totals for the period vs the previous period of the same length: new leads, won, lost, conversion, revenue, calls, meetings, follow-ups, plus lead sources, statuses and daily trend.',
        parameters: { type: 'object', properties: { startDate: DATE, endDate: DATE } },
    },
    {
        name: 'get_pipeline',
        description: 'Open deals stuck 14+ days, leads with no contact for 7+ days, open pipeline value by stage, best converting sources.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'search_leads',
        description: 'Find leads. Filters combine. Returns up to 25 leads with status, source, campaign, owner, dates and score.',
        parameters: {
            type: 'object',
            properties: {
                text: { type: 'string', description: 'Part of the name, phone, email or company' },
                status: { type: 'string' }, source: { type: 'string' },
                ownerName: { type: 'string', description: 'Part of the assigned staff member name' },
                createdFrom: DATE, createdTo: DATE,
                hotOnly: { type: 'boolean' },
                noContactDays: { type: 'integer', description: 'Only leads not contacted for at least this many days' },
                sortBy: { type: 'string', enum: ['newest', 'oldest', 'score', 'last_contact'] },
                limit: { type: 'integer' },
            },
        },
    },
    {
        name: 'count_leads',
        description: 'Count leads grouped by status, source, owner, branch, campaign or day, with optional filters. Use for breakdowns and totals.',
        parameters: {
            type: 'object',
            properties: {
                groupBy: { type: 'string', enum: ['status', 'source', 'owner', 'branch', 'campaign', 'day'] },
                createdFrom: DATE, createdTo: DATE,
                status: { type: 'string' }, source: { type: 'string' }, ownerName: { type: 'string' },
            },
            required: ['groupBy'],
        },
    },
    {
        name: 'get_lead_details',
        description: 'Full picture of one lead: contact info, status, source/campaign/form, owner, recent calls/notes/messages, follow-ups and deals. Pass leadId, or text (name or phone).',
        parameters: { type: 'object', properties: { leadId: { type: 'string' }, text: { type: 'string' } } },
    },
    {
        name: 'list_follow_ups',
        description: 'Follow-ups by timing: overdue, today, upcoming (next 7 days) or completed (in the period). Optional staff filter.',
        parameters: { type: 'object', properties: { when: { type: 'string', enum: ['overdue', 'today', 'upcoming', 'completed'] }, ownerName: { type: 'string' }, limit: { type: 'integer' } }, required: ['when'] },
    },
    {
        name: 'list_deals',
        description: 'Deals (opportunities) with totals. Filter by stage (e.g. closed_won, closed_lost, or open), owner, and close/update date.',
        parameters: { type: 'object', properties: { stage: { type: 'string', description: 'closed_won, closed_lost, open, or a stage key' }, ownerName: { type: 'string' }, from: DATE, to: DATE, limit: { type: 'integer' } } },
    },
    {
        name: 'list_staff',
        description: 'All staff: name, role, branch, manager, active or not.',
        parameters: { type: 'object', properties: {} },
    },
];

async function ownerIds(orgId: string, ownerName?: string): Promise<string[] | undefined> {
    if (!ownerName?.trim()) return undefined;
    const parts = ownerName.trim().split(/\s+/);
    const users = await prisma.user.findMany({
        where: { organisationId: orgId, AND: parts.map((p) => ({ OR: [{ firstName: { contains: p, mode: 'insensitive' } }, { lastName: { contains: p, mode: 'insensitive' } }] })) },
        select: { id: true },
    });
    return users.map((u) => u.id);
}

function leadWhere(ctx: ToolCtx, a: any, owners?: string[]): Prisma.LeadWhereInput {
    const w: Prisma.LeadWhereInput = { organisationId: ctx.orgId, isDeleted: false };
    if (a.createdFrom || a.createdTo) {
        const r = istRange(a.createdFrom || '2000-01-01', a.createdTo);
        w.createdAt = { gte: r.start, lt: r.end };
    }
    if (a.status) w.status = { equals: String(a.status), mode: 'insensitive' };
    if (a.source) w.source = String(a.source) as any;
    if (owners) w.assignedToId = { in: owners };
    return w;
}

const campaignOf = (sd: any) => (sd && (sd.campaignName || sd.campaign)) || null;

async function run(ctx: ToolCtx, name: string, a: any): Promise<any> {
    const s = a?.startDate || ctx.startDate;
    const e = a?.endDate || ctx.endDate;
    switch (name) {
        case 'get_source_roi': {
            const r = await buildSourceRoiReport(ctx.user, { startDate: s, endDate: e, source: a?.source });
            const pick = (x: any) => ({ leads: x.leads, converted: x.converted, lost: x.lost, conversionRate: x.conversionRate, revenue: x.revenue, adSpend: x.spend, costPerLead: x.costPerLead, costPerConversion: x.costPerConversion, profit: x.profit, roiPercent: x.roi });
            return {
                period: `${r.startDate} to ${r.endDate}`, metaAdsConnected: r.meta.connected, metaErrors: r.meta.errors.slice(0, 3), adCurrency: r.adCurrencies,
                note: 'Staff adSpend = cost of the paid leads assigned to them (their share of each campaign spend).',
                total: pick(r.summary),
                sources: r.sources.map((x: any) => ({ source: x.label, ...pick(x) })),
                campaigns: r.campaigns.slice(0, 15).map((c: any) => ({ name: c.name, status: c.metaStatus, clicks: c.clicks, costPerClick: c.costPerClick, ...pick(c) })),
                staff: r.users.map((u: any) => ({ name: u.name, branch: u.branch, active: u.isActive, ...pick(u) })),
            };
        }
        case 'get_team_performance': return teamData(ctx.orgId, istRange(s, e));
        case 'get_overview': { const d: any = await overviewData(ctx.orgId, istRange(s, e)); delete d.current?._leads; delete d.previous?._leads; return d; }
        case 'get_pipeline': return pipelineData(ctx.orgId, istRange(s, e));
        case 'list_staff': {
            const users = await prisma.user.findMany({
                where: { organisationId: ctx.orgId, isDeleted: false, isPlaceholder: false },
                select: { firstName: true, lastName: true, role: true, isActive: true, branch: { select: { name: true } }, reportsTo: { select: { firstName: true, lastName: true } } },
            });
            return users.map((u) => ({ name: fullName(u), role: u.role, branch: u.branch?.name || null, manager: u.reportsTo ? fullName(u.reportsTo) : null, active: u.isActive }));
        }
        case 'search_leads': {
            const owners = await ownerIds(ctx.orgId, a.ownerName);
            const w = leadWhere(ctx, a, owners);
            const and: Prisma.LeadWhereInput[] = [];
            if (a.text) {
                const t = String(a.text).trim();
                const digits = t.replace(/\D/g, '');
                and.push({ OR: [
                    { firstName: { contains: t, mode: 'insensitive' } }, { lastName: { contains: t, mode: 'insensitive' } },
                    { email: { contains: t, mode: 'insensitive' } }, { company: { contains: t, mode: 'insensitive' } },
                    ...(digits.length >= 5 ? [{ phone: { contains: digits.slice(-10) } }] : []),
                ] });
            }
            if (a.hotOnly) w.isHotLead = true;
            if (a.noContactDays) {
                const cut = new Date(Date.now() - Number(a.noContactDays) * 86400000);
                and.push({ OR: [{ lastContactDate: { lt: cut } }, { lastContactDate: null, createdAt: { lt: cut } }] });
            }
            if (and.length) w.AND = and;
            const orderBy: Prisma.LeadOrderByWithRelationInput = a.sortBy === 'oldest' ? { createdAt: 'asc' } : a.sortBy === 'score' ? { leadScore: 'desc' } : a.sortBy === 'last_contact' ? { lastContactDate: 'asc' } : { createdAt: 'desc' };
            const [total, leads] = await Promise.all([
                prisma.lead.count({ where: w }),
                prisma.lead.findMany({
                    where: w, orderBy, take: clamp(a.limit, 15, 25),
                    select: { id: true, firstName: true, lastName: true, phone: true, status: true, source: true, sourceDetails: true, createdAt: true, lastContactDate: true, nextFollowUp: true, leadScore: true, isHotLead: true, assignedTo: { select: { firstName: true, lastName: true } }, branch: { select: { name: true } } },
                }),
            ]);
            return {
                totalMatching: total,
                leads: leads.map((l) => ({ id: l.id, name: fullName(l), phone: l.phone, status: l.status, source: l.source, campaign: campaignOf(l.sourceDetails), owner: fullName(l.assignedTo), branch: l.branch?.name || null, created: day(l.createdAt), lastContact: day(l.lastContactDate), nextFollowUp: day(l.nextFollowUp), score: l.leadScore, hot: l.isHotLead })),
            };
        }
        case 'count_leads': {
            const owners = await ownerIds(ctx.orgId, a.ownerName);
            const w = leadWhere(ctx, a, owners);
            const rows = await prisma.lead.findMany({ where: w, take: 60000, select: { status: true, source: true, assignedToId: true, branchId: true, sourceDetails: a.groupBy === 'campaign', createdAt: a.groupBy === 'day' } });
            const keyFn: Record<string, (r: any) => string | null> = {
                status: (r) => r.status, source: (r) => r.source, owner: (r) => r.assignedToId, branch: (r) => r.branchId,
                campaign: (r) => campaignOf(r.sourceDetails) || '(no campaign)', day: (r) => day(r.createdAt),
            };
            const f = keyFn[a.groupBy] || keyFn.status;
            const counts = new Map<string, number>();
            for (const r of rows) { const k = f(r) || '(none)'; counts.set(k, (counts.get(k) || 0) + 1); }
            let labels: Record<string, string> = {};
            if (a.groupBy === 'owner') {
                const us = await prisma.user.findMany({ where: { organisationId: ctx.orgId, id: { in: [...counts.keys()] } }, select: { id: true, firstName: true, lastName: true } });
                labels = Object.fromEntries(us.map((u) => [u.id, fullName(u)]));
            } else if (a.groupBy === 'branch') {
                const bs = await prisma.branch.findMany({ where: { organisationId: ctx.orgId, id: { in: [...counts.keys()] } }, select: { id: true, name: true } });
                labels = Object.fromEntries(bs.map((b) => [b.id, b.name]));
            }
            const groups = [...counts.entries()].map(([k, n]) => ({ [a.groupBy || 'status']: labels[k] || (k === '(none)' && a.groupBy === 'owner' ? 'Unassigned' : k), leads: n }));
            if (a.groupBy === 'day') groups.sort((x: any, y: any) => String(x.day).localeCompare(String(y.day))); else groups.sort((x, y) => y.leads - x.leads);
            return { total: rows.length, groups: groups.slice(0, 60) };
        }
        case 'get_lead_details': {
            let id = a.leadId as string | undefined;
            if (!id && a.text) {
                const found: any = await run(ctx, 'search_leads', { text: a.text, limit: 5 });
                if (!found.leads.length) return { error: 'No lead found' };
                if (found.leads.length > 1 && found.totalMatching > 1) return { multipleMatches: found.leads };
                id = found.leads[0].id;
            }
            if (!id) return { error: 'Give leadId or text' };
            const l = await prisma.lead.findFirst({
                where: { id, organisationId: ctx.orgId, isDeleted: false },
                select: {
                    id: true, firstName: true, lastName: true, phone: true, email: true, company: true, status: true, source: true, sourceDetails: true, leadScore: true, isHotLead: true, tags: true,
                    createdAt: true, lastContactDate: true, nextFollowUp: true, customFields: true,
                    assignedTo: { select: { firstName: true, lastName: true } }, branch: { select: { name: true } },
                },
            });
            if (!l) return { error: 'Lead not found' };
            const [inter, fups, deals] = await Promise.all([
                prisma.interaction.findMany({ where: { organisationId: ctx.orgId, leadId: id, isDeleted: false }, orderBy: { date: 'desc' }, take: 15, select: { type: true, direction: true, date: true, subject: true, description: true, hardwareDuration: true, callStatus: true, createdBy: { select: { firstName: true, lastName: true } } } }),
                prisma.followUp.findMany({ where: { organisationId: ctx.orgId, leadId: id, isDeleted: false }, orderBy: { dueDate: 'desc' }, take: 8, select: { subject: true, dueDate: true, status: true, assignedTo: { select: { firstName: true, lastName: true } } } }),
                prisma.opportunity.findMany({ where: { organisationId: ctx.orgId, leadId: id, isDeleted: false }, select: { name: true, stage: true, amount: true, closeDate: true, lostReason: true, owner: { select: { firstName: true, lastName: true } } } }),
            ]);
            const sd: any = l.sourceDetails || {};
            return {
                lead: { name: fullName(l), phone: l.phone, email: l.email, company: l.company, status: l.status, source: l.source, campaign: campaignOf(sd), form: sd.formName || null, owner: fullName(l.assignedTo), branch: l.branch?.name || null, created: day(l.createdAt), lastContact: day(l.lastContactDate), nextFollowUp: day(l.nextFollowUp), score: l.leadScore, hot: l.isHotLead, tags: l.tags, customFields: l.customFields },
                activity: inter.map((i) => ({ type: i.type, direction: i.direction, date: day(i.date), by: fullName(i.createdBy), subject: i.subject, note: (i.description || '').slice(0, 300) || undefined, callSeconds: i.hardwareDuration ?? undefined, callStatus: i.callStatus || undefined })),
                followUps: fups.map((f) => ({ subject: f.subject, due: day(f.dueDate), status: f.status, owner: fullName(f.assignedTo) })),
                deals: deals.map((d) => ({ name: d.name, stage: d.stage, amount: d.amount, closeDate: day(d.closeDate), lostReason: d.lostReason, owner: fullName(d.owner) })),
            };
        }
        case 'list_follow_ups': {
            const owners = await ownerIds(ctx.orgId, a.ownerName);
            const todayIst = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
            const t = istRange(todayIst, todayIst);
            const w: Prisma.FollowUpWhereInput = { organisationId: ctx.orgId, isDeleted: false, ...(owners ? { assignedToId: { in: owners } } : {}) };
            const notDone = { notIn: ['completed', 'deferred'] as any };
            if (a.when === 'overdue') Object.assign(w, { status: notDone, dueDate: { lt: new Date() } });
            else if (a.when === 'today') Object.assign(w, { status: notDone, dueDate: { gte: t.start, lt: t.end } });
            else if (a.when === 'upcoming') Object.assign(w, { status: notDone, dueDate: { gte: new Date(), lt: new Date(Date.now() + 7 * 86400000) } });
            else { const r = istRange(s, e); Object.assign(w, { status: 'completed', updatedAt: { gte: r.start, lt: r.end } }); }
            const [total, items, byOwner] = await Promise.all([
                prisma.followUp.count({ where: w }),
                prisma.followUp.findMany({ where: w, orderBy: { dueDate: a.when === 'overdue' ? 'asc' : 'asc' }, take: clamp(a.limit, 20, 30), select: { subject: true, dueDate: true, status: true, lead: { select: { id: true, firstName: true, lastName: true, status: true } }, assignedTo: { select: { firstName: true, lastName: true } } } }),
                prisma.followUp.groupBy({ by: ['assignedToId'], where: w, _count: true }),
            ]);
            const us = await prisma.user.findMany({ where: { organisationId: ctx.orgId, id: { in: byOwner.map((b) => b.assignedToId).filter(Boolean) as string[] } }, select: { id: true, firstName: true, lastName: true } });
            const nm = new Map(us.map((u) => [u.id, fullName(u)]));
            return {
                total,
                perStaff: byOwner.map((b) => ({ name: b.assignedToId ? nm.get(b.assignedToId) || 'Unknown' : 'Unassigned', count: b._count })).sort((x, y) => y.count - x.count),
                items: items.map((f) => ({ subject: f.subject, due: day(f.dueDate), status: f.status, owner: fullName(f.assignedTo), lead: f.lead ? { id: f.lead.id, name: fullName(f.lead), status: f.lead.status } : null })),
            };
        }
        case 'list_deals': {
            const owners = await ownerIds(ctx.orgId, a.ownerName);
            const w: Prisma.OpportunityWhereInput = { organisationId: ctx.orgId, isDeleted: false, ...(owners ? { ownerId: { in: owners } } : {}) };
            if (a.stage === 'open') w.stage = { notIn: ['closed_won', 'closed_lost'] };
            else if (a.stage) w.stage = String(a.stage);
            if (a.from || a.to) { const r = istRange(a.from || '2000-01-01', a.to); w.updatedAt = { gte: r.start, lt: r.end }; }
            const [agg, items] = await Promise.all([
                prisma.opportunity.aggregate({ where: w, _count: true, _sum: { amount: true } }),
                prisma.opportunity.findMany({ where: w, orderBy: { amount: 'desc' }, take: clamp(a.limit, 15, 30), select: { name: true, stage: true, amount: true, closeDate: true, updatedAt: true, lostReason: true, owner: { select: { firstName: true, lastName: true } }, lead: { select: { id: true, firstName: true, lastName: true, source: true } } } }),
            ]);
            return {
                count: agg._count, totalAmount: Math.round(agg._sum.amount || 0),
                deals: items.map((d) => ({ name: d.name, stage: d.stage, amount: d.amount, closeDate: day(d.closeDate), lastUpdate: day(d.updatedAt), lostReason: d.lostReason, owner: fullName(d.owner), lead: d.lead ? { id: d.lead.id, name: fullName(d.lead), source: d.lead.source } : null })),
            };
        }
        default: return { error: `Unknown tool ${name}` };
    }
}

/** Runs a tool; errors come back as data so the model can recover. Output is capped. */
export async function runTool(ctx: ToolCtx, name: string, args: any): Promise<string> {
    try {
        const out = await run(ctx, name, args || {});
        const s = JSON.stringify(out);
        return s.length > 14000 ? `${s.slice(0, 14000)}… (truncated)` : s;
    } catch (e) {
        console.warn('[aiInsights] tool failed', name, (e as Error).message);
        return JSON.stringify({ error: 'This lookup failed. Try different filters.' });
    }
}
