import { Request, Response } from 'express';
import axios from 'axios';
import { Prisma } from '../generated/client';
import prisma from '../config/prisma';
import { getOrgId, getVisibleUserIds } from '../utils/hierarchyUtils';
import { isOrgAdmin } from '../utils/roleUtils';
import { getConnectedMetaAccounts } from '../utils/metaAccountResolver';
import { decrypt } from '../utils/encryption';

/**
 * GET /api/reports/source-roi
 *
 * Read-only "Source & ROI" report. Cohort = leads CREATED in the IST date range
 * (startDate/endDate, yyyy-MM-dd). For that cohort it returns:
 *   - per source: leads, converted, lost, open, revenue (won deal value),
 *     ad spend (Meta campaigns matched to the source's leads), profit
 *   - per campaign (+ forms inside it): same numbers plus Meta spend, clicks,
 *     impressions, CPC, CPL, ROI and the campaign's run dates
 *   - per user (lead owner): same numbers, with ad cost allocated to each lead
 *     at its campaign's cost-per-lead
 *
 * Converted = lead status 'won' OR a closed_won opportunity on the lead.
 * Lost      = lead status in `lostStatuses` (default 'lost') OR a closed_lost
 *             opportunity (and not converted).
 * Revenue   = sum of closed_won opportunity amounts on the cohort's leads.
 * Spend comes live from the org's connected Meta ad accounts (insights API,
 * same date range) and is cached for 10 minutes per org + range.
 *
 * Optional filters: source, campaign (campaign key from this report), branchId.
 * Visibility: org admins see the whole org, others see leads assigned to self +
 * subordinates.
 */

const IST_OFFSET = 5.5 * 60 * 60 * 1000;
const GRAPH = 'https://graph.facebook.com/v19.0';

const SOURCE_LABELS: Record<string, string> = {
    meta_leadgen: 'Meta Lead Forms', meta_ads: 'Meta Ads', facebook_payload: 'Facebook', paid_ad: 'Paid Ads',
    google_ads: 'Google Ads', website: 'Website', api: 'API', import: 'Import', manual: 'Manual',
    referral: 'Referral', cold_call: 'Cold Call', social_media: 'Social Media', social: 'Social',
    whatsapp: 'WhatsApp', email_campaign: 'Email Campaign', lead_squared: 'LeadSquared', zapier: 'Zapier', other: 'Other',
};

function istRange(startDate?: string, endDate?: string) {
    const ok = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
    const nowIST = new Date(Date.now() + IST_OFFSET);
    const today = nowIST.toISOString().slice(0, 10);
    const thirtyAgo = new Date(nowIST.getTime() - 29 * 86400000).toISOString().slice(0, 10);
    let s = ok(startDate) ? startDate! : thirtyAgo;
    let e = ok(endDate) ? endDate! : today;
    if (e < s) [s, e] = [e, s];
    return {
        since: s,
        until: e,
        from: new Date(new Date(`${s}T00:00:00.000Z`).getTime() - IST_OFFSET),
        to: new Date(new Date(`${e}T00:00:00.000Z`).getTime() + 86400000 - 1 - IST_OFFSET),
    };
}

// ---------- Meta spend (cached) ----------

type MetaCampaign = {
    id: string; name: string; adAccountId: string; adAccountName?: string; currency?: string;
    spend: number; clicks: number; impressions: number; reach: number;
    status?: string; startTime?: string | null; stopTime?: string | null;
};
type MetaData = { connected: boolean; campaigns: MetaCampaign[]; errors: string[]; formNames: Record<string, string>; tokens: string[] };

const metaCache = new Map<string, { at: number; data: MetaData }>();

async function graphAll(url: string, params: any, maxPages = 10): Promise<any[]> {
    const out: any[] = [];
    let next: string | null = url;
    let first = true;
    for (let i = 0; next && i < maxPages; i++) {
        const resp: any = await axios.get(next, { params: first ? params : undefined, timeout: 30000 });
        first = false;
        out.push(...(resp.data?.data || []));
        next = resp.data?.paging?.next || null;
    }
    return out;
}

async function loadMeta(orgId: string, since: string, until: string): Promise<MetaData> {
    const key = `${orgId}|${since}|${until}`;
    const hit = metaCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.data;

    const data: MetaData = { connected: false, campaigns: [], errors: [], formNames: {}, tokens: [] };
    const accounts = await getConnectedMetaAccounts(orgId);
    // token -> ad accounts it can read; dedupe ad accounts across tokens
    const adAccounts = new Map<string, { token: string; name?: string; currency?: string }>();
    for (const acc of accounts) {
        const enc = acc.userAccessToken || acc.accessToken;
        let token: string;
        try { token = decrypt(enc); } catch { continue; }
        data.tokens.push(token);
        try {
            const list = await graphAll(`${GRAPH}/me/adaccounts`, { access_token: token, fields: 'id,name,currency', limit: 100 }, 3);
            for (const a of list) if (!adAccounts.has(a.id)) adAccounts.set(a.id, { token, name: a.name, currency: a.currency });
        } catch { /* page token or no ads permission — try the stored ad account below */ }
        if (acc.adAccountId) {
            const id = String(acc.adAccountId).startsWith('act_') ? String(acc.adAccountId) : `act_${acc.adAccountId}`;
            if (!adAccounts.has(id)) adAccounts.set(id, { token });
        }
    }

    for (const [adAccountId, a] of adAccounts) {
        try {
            const [insights, campaigns] = await Promise.all([
                graphAll(`${GRAPH}/${adAccountId}/insights`, {
                    access_token: a.token, level: 'campaign',
                    fields: 'campaign_id,campaign_name,spend,clicks,impressions,reach,account_currency',
                    time_range: JSON.stringify({ since, until }), limit: 200,
                }),
                graphAll(`${GRAPH}/${adAccountId}/campaigns`, {
                    access_token: a.token, fields: 'id,name,effective_status,start_time,stop_time', limit: 200,
                }, 5).catch(() => [] as any[]),
            ]);
            data.connected = true;
            const meta = new Map(campaigns.map((c: any) => [c.id, c]));
            for (const r of insights) {
                const c: any = meta.get(r.campaign_id) || {};
                data.campaigns.push({
                    id: r.campaign_id, name: r.campaign_name, adAccountId, adAccountName: a.name,
                    currency: r.account_currency || a.currency,
                    spend: parseFloat(r.spend || '0') || 0, clicks: parseInt(r.clicks || '0') || 0,
                    impressions: parseInt(r.impressions || '0') || 0, reach: parseInt(r.reach || '0') || 0,
                    status: c.effective_status, startTime: c.start_time || null, stopTime: c.stop_time || null,
                });
            }
            // campaigns that got leads but no spend in range still need their dates/status
            for (const c of campaigns) {
                if (!data.campaigns.some((x) => x.id === c.id)) {
                    data.campaigns.push({
                        id: c.id, name: c.name, adAccountId, adAccountName: a.name, currency: a.currency,
                        spend: 0, clicks: 0, impressions: 0, reach: 0,
                        status: c.effective_status, startTime: c.start_time || null, stopTime: c.stop_time || null,
                    });
                }
            }
        } catch (err: any) {
            const msg = err.response?.data?.error?.message || err.message;
            data.errors.push(`${a.name || adAccountId}: ${msg}`);
        }
    }

    metaCache.set(key, { at: Date.now(), data });
    return data;
}

async function resolveFormNames(meta: MetaData, formIds: string[]) {
    const missing = formIds.filter((id) => id && !meta.formNames[id]).slice(0, 40);
    await Promise.all(missing.map(async (id) => {
        for (const token of meta.tokens) {
            try {
                const r = await axios.get(`${GRAPH}/${id}`, { params: { access_token: token, fields: 'name' }, timeout: 15000 });
                if (r.data?.name) { meta.formNames[id] = r.data.name; return; }
            } catch { /* try next token */ }
        }
    }));
}

// ---------- aggregation ----------

type Agg = { leads: number; converted: number; lost: number; revenue: number; cost: number; statuses: Record<string, number>; firstLeadAt: Date | null; lastLeadAt: Date | null };
const newAgg = (): Agg => ({ leads: 0, converted: 0, lost: 0, revenue: 0, cost: 0, statuses: {}, firstLeadAt: null, lastLeadAt: null });

function finish(a: Agg, spend?: number) {
    const cost = spend ?? a.cost;
    return {
        leads: a.leads, converted: a.converted, lost: a.lost, open: a.leads - a.converted - a.lost,
        conversionRate: a.leads ? Math.round((a.converted / a.leads) * 1000) / 10 : 0,
        revenue: Math.round(a.revenue), spend: Math.round(cost * 100) / 100,
        costPerLead: a.leads && cost ? Math.round((cost / a.leads) * 100) / 100 : 0,
        costPerConversion: a.converted && cost ? Math.round((cost / a.converted) * 100) / 100 : 0,
        profit: Math.round(a.revenue - cost),
        roi: cost ? Math.round(((a.revenue - cost) / cost) * 1000) / 10 : null,
        statuses: a.statuses, firstLeadAt: a.firstLeadAt, lastLeadAt: a.lastLeadAt,
    };
}

type LeadRow = {
    id: string; source: string; status: string; createdAt: Date; assignedToId: string | null;
    campaignId: string | null; campaignName: string | null; formId: string | null; formName: string | null;
};

export type SourceRoiQuery = { startDate?: string; endDate?: string; source?: string; campaign?: string; branchId?: string; lostStatuses?: string };

/** The whole report as data, so other modules (AI Insights) can reuse it. `user` decides visibility. */
export async function buildSourceRoiReport(user: any, query: SourceRoiQuery) {
        const orgId = getOrgId(user);
        if (!orgId) throw new Error('Organisation ID is required');

        const { startDate, endDate, source, campaign, branchId } = query;
        // Which lead statuses count as "lost" — orgs use their own dead-lead statuses
        // (e.g. not_interested, invalid), so the page lets the user pick; default 'lost'.
        const lostStatuses = new Set(
            query.lostStatuses?.split(',').map((x) => x.trim()).filter(Boolean) || ['lost'],
        );
        const range = istRange(startDate, endDate);

        const conds: Prisma.Sql[] = [
            Prisma.sql`l."organisationId" = ${orgId}`,
            Prisma.sql`l."isDeleted" = false`,
            Prisma.sql`l."createdAt" >= ${range.from}`,
            Prisma.sql`l."createdAt" <= ${range.to}`,
        ];
        if (branchId) conds.push(Prisma.sql`l."branchId" = ${branchId}`);
        if (!isOrgAdmin(user)) {
            const visible = await getVisibleUserIds(user.id);
            conds.push(visible.length ? Prisma.sql`l."assignedToId" IN (${Prisma.join(visible)})` : Prisma.sql`false`);
        }

        const leads = await prisma.$queryRaw<LeadRow[]>`
            SELECT l.id, l.source::text AS source, l.status, l."createdAt", l."assignedToId",
                   NULLIF(l."sourceDetails"->>'campaignId', '') AS "campaignId",
                   NULLIF(COALESCE(l."sourceDetails"->>'campaignName', l."sourceDetails"->>'campaign'), '') AS "campaignName",
                   NULLIF(l."sourceDetails"->>'metaFormId', '') AS "formId",
                   NULLIF(l."sourceDetails"->>'formName', '') AS "formName"
            FROM "Lead" l
            WHERE ${Prisma.join(conds, ' AND ')}`;

        const leadIds = leads.map((l) => l.id);
        const opps = leadIds.length
            ? await prisma.opportunity.findMany({
                where: { organisationId: orgId, isDeleted: false, leadId: { in: leadIds }, stage: { in: ['closed_won', 'closed_lost'] } },
                select: { leadId: true, stage: true, amount: true },
            })
            : [];
        const wonValue = new Map<string, number>();
        const hasLostOpp = new Set<string>();
        for (const o of opps) {
            if (!o.leadId) continue;
            if (o.stage === 'closed_won') wonValue.set(o.leadId, (wonValue.get(o.leadId) || 0) + (o.amount || 0));
            else hasLostOpp.add(o.leadId);
        }

        // Meta spend
        const meta = await loadMeta(orgId, range.since, range.until).catch((e) => ({
            connected: false, campaigns: [], errors: [e.message], formNames: {}, tokens: [],
        } as MetaData));
        const metaById = new Map(meta.campaigns.map((c) => [c.id, c]));
        const metaByName = new Map<string, MetaCampaign>();
        for (const c of meta.campaigns) {
            const k = (c.name || '').trim().toLowerCase();
            const prev = metaByName.get(k);
            if (!prev || c.spend > prev.spend) metaByName.set(k, c);
        }

        const campaignKeyOf = (l: LeadRow): string | null => {
            if (l.campaignId && metaById.has(l.campaignId)) return `meta:${l.campaignId}`;
            const n = (l.campaignName || '').trim().toLowerCase();
            if (n && metaByName.has(n)) return `meta:${metaByName.get(n)!.id}`;
            if (l.campaignId) return `meta:${l.campaignId}`;
            if (n) return `name:${n}`;
            return null;
        };

        // First pass: total leads per campaign (unfiltered by source/campaign) → cost per lead
        const campaignLeadCount = new Map<string, number>();
        for (const l of leads) {
            const k = campaignKeyOf(l);
            if (k) campaignLeadCount.set(k, (campaignLeadCount.get(k) || 0) + 1);
        }
        const spendOfKey = (k: string) => (k.startsWith('meta:') ? metaById.get(k.slice(5))?.spend || 0 : 0);
        const cplOfKey = (k: string | null) => {
            if (!k) return 0;
            const n = campaignLeadCount.get(k) || 0;
            return n ? spendOfKey(k) / n : 0;
        };

        const statusSel = (l: LeadRow) => {
            const converted = l.status === 'won' || wonValue.has(l.id);
            const lost = !converted && (lostStatuses.has(l.status) || hasLostOpp.has(l.id));
            return { converted, lost };
        };
        const add = (a: Agg, l: LeadRow, withCost: boolean) => {
            const { converted, lost } = statusSel(l);
            a.leads++;
            if (converted) a.converted++;
            if (lost) a.lost++;
            a.revenue += wonValue.get(l.id) || 0;
            if (withCost) a.cost += cplOfKey(campaignKeyOf(l));
            a.statuses[l.status] = (a.statuses[l.status] || 0) + 1;
            if (!a.firstLeadAt || l.createdAt < a.firstLeadAt) a.firstLeadAt = l.createdAt;
            if (!a.lastLeadAt || l.createdAt > a.lastLeadAt) a.lastLeadAt = l.createdAt;
        };

        // Sources (always over the whole cohort so the source cards stay visible)
        const bySource = new Map<string, Agg>();
        const sourceCampaignKeys = new Map<string, Set<string>>();
        const sourceCampaignCount = new Map<string, number>(); // `${source}|${key}` -> leads
        for (const l of leads) {
            if (!bySource.has(l.source)) bySource.set(l.source, newAgg());
            add(bySource.get(l.source)!, l, true);
            const k = campaignKeyOf(l);
            if (k) {
                if (!sourceCampaignKeys.has(l.source)) sourceCampaignKeys.set(l.source, new Set());
                sourceCampaignKeys.get(l.source)!.add(k);
                sourceCampaignCount.set(`${l.source}|${k}`, (sourceCampaignCount.get(`${l.source}|${k}`) || 0) + 1);
            }
        }

        // Scope for campaigns/users/summary
        const scoped = leads.filter((l) => (!source || l.source === source) && (!campaign || campaignKeyOf(l) === campaign));

        // Campaigns (+ forms)
        const byCampaign = new Map<string, { agg: Agg; forms: Map<string, Agg>; sources: Set<string>; label: string | null }>();
        for (const l of scoped) {
            const k = campaignKeyOf(l) || 'none';
            if (!byCampaign.has(k)) byCampaign.set(k, { agg: newAgg(), forms: new Map(), sources: new Set(), label: l.campaignName });
            const c = byCampaign.get(k)!;
            add(c.agg, l, false);
            c.sources.add(l.source);
            if (!c.label && l.campaignName) c.label = l.campaignName;
            const fk = l.formId || (l.formName ? `name:${l.formName}` : null);
            if (fk) {
                if (!c.forms.has(fk)) c.forms.set(fk, newAgg());
                add(c.forms.get(fk)!, l, true);
            }
        }
        // Meta campaigns that spent money but produced no leads in scope (pure cost)
        const metaSourceScope = !source || ['meta_leadgen', 'meta_ads', 'facebook_payload', 'paid_ad'].includes(source);
        if (metaSourceScope) {
            for (const mc of meta.campaigns) {
                const k = `meta:${mc.id}`;
                if (mc.spend > 0 && !byCampaign.has(k) && (!campaign || campaign === k)) {
                    byCampaign.set(k, { agg: newAgg(), forms: new Map(), sources: new Set(), label: mc.name });
                }
            }
        }

        const allFormIds = new Set<string>();
        for (const c of byCampaign.values()) for (const fk of c.forms.keys()) if (!fk.startsWith('name:')) allFormIds.add(fk);
        if (meta.tokens.length) await resolveFormNames(meta, [...allFormIds]);

        const campaigns = [...byCampaign.entries()].map(([key, c]) => {
            const mc = key.startsWith('meta:') ? metaById.get(key.slice(5)) : undefined;
            const spend = key === 'none' ? 0 : spendOfKey(key);
            const f = finish(c.agg, spend);
            return {
                key,
                campaignId: key.startsWith('meta:') ? key.slice(5) : null,
                name: key === 'none' ? 'No campaign' : mc?.name || c.label || key.replace(/^(meta|name):/, ''),
                sources: [...c.sources],
                matchedToMeta: !!mc,
                adAccountName: mc?.adAccountName || null,
                currency: mc?.currency || null,
                metaStatus: mc?.status || null,
                startTime: mc?.startTime || null,
                stopTime: mc?.stopTime || null,
                clicks: mc?.clicks || 0,
                impressions: mc?.impressions || 0,
                reach: mc?.reach || 0,
                costPerClick: mc && mc.clicks ? Math.round((mc.spend / mc.clicks) * 100) / 100 : 0,
                ...f,
                forms: [...c.forms.entries()].map(([fk, fa]) => ({
                    key: fk,
                    formId: fk.startsWith('name:') ? null : fk,
                    name: fk.startsWith('name:') ? fk.slice(5) : meta.formNames[fk] || `Form ${fk}`,
                    ...finish(fa),
                })).sort((a, b) => b.leads - a.leads),
            };
        }).sort((a, b) => b.spend - a.spend || b.leads - a.leads);

        // Users (lead owner)
        const byUser = new Map<string, Agg>();
        for (const l of scoped) {
            const k = l.assignedToId || 'unassigned';
            if (!byUser.has(k)) byUser.set(k, newAgg());
            add(byUser.get(k)!, l, true);
        }
        const userIds = [...byUser.keys()].filter((k) => k !== 'unassigned');
        const userRecs = userIds.length
            ? await prisma.user.findMany({
                where: { id: { in: userIds }, organisationId: orgId },
                select: { id: true, firstName: true, lastName: true, isActive: true, branch: { select: { name: true } } },
            })
            : [];
        const userMap = new Map(userRecs.map((u) => [u.id, u]));
        const users = [...byUser.entries()].map(([id, a]) => {
            const u = userMap.get(id);
            return {
                userId: id === 'unassigned' ? null : id,
                name: id === 'unassigned' ? 'Unassigned' : u ? `${u.firstName} ${u.lastName || ''}`.trim() : 'Unknown user',
                branch: u?.branch?.name || null,
                isActive: u?.isActive ?? true,
                ...finish(a),
            };
        }).sort((a, b) => b.profit - a.profit);

        // Summary over the scope; spend = whole spend of the campaigns in scope
        const summaryAgg = newAgg();
        for (const l of scoped) add(summaryAgg, l, false);
        const scopeSpend = campaigns.reduce((s, c) => s + (c.key === 'none' ? 0 : c.spend), 0);

        const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { leadStatuses: true, currency: true } });
        const statusLabels: Record<string, string> = {};
        for (const s of ((org?.leadStatuses as any[]) || [])) if (s?.id) statusLabels[s.id] = s.label || s.id;
        const currencies = [...new Set(meta.campaigns.map((c) => c.currency).filter(Boolean))];

        return {
            startDate: range.since,
            endDate: range.until,
            filters: { source: source || null, campaign: campaign || null, branchId: branchId || null, lostStatuses: [...lostStatuses] },
            orgCurrency: org?.currency || null,
            adCurrencies: currencies,
            meta: { connected: meta.connected, errors: meta.errors },
            statusLabels,
            summary: finish(summaryAgg, scopeSpend),
            sources: [...bySource.entries()].map(([s, a]) => {
                const spend = [...(sourceCampaignKeys.get(s) || [])].reduce((sum, k) => {
                    // a campaign's spend is split across sources by their share of its leads
                    const total = campaignLeadCount.get(k) || 0;
                    const mine = sourceCampaignCount.get(`${s}|${k}`) || 0;
                    return sum + (total ? spendOfKey(k) * (mine / total) : 0);
                }, 0);
                return { source: s, label: SOURCE_LABELS[s] || s, campaignCount: sourceCampaignKeys.get(s)?.size || 0, ...finish(a, spend) };
            }).sort((a, b) => b.leads - a.leads),
            campaigns,
            users,
        };
}

export const getSourceRoiReport = async (req: Request, res: Response) => {
    try {
        const user = (req as any).user;
        if (!getOrgId(user)) return res.status(400).json({ message: 'Organisation ID is required' });
        res.json(await buildSourceRoiReport(user, req.query as SourceRoiQuery));
    } catch (error) {
        console.error('getSourceRoiReport error:', error);
        res.status(500).json({ message: 'Failed to load source report' });
    }
};
