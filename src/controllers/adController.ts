import { Request, Response } from 'express';
import { metaService } from '../services/metaService';
import { MetaIntegrationService } from '../services/metaIntegrationService';
import prisma from '../config/prisma';
import { getOrgId } from '../utils/hierarchyUtils';

// Type extension for Request to include user (handled by authMiddleware usually, but explicit here for safety)
interface AuthRequest extends Request {
    user?: {
        id: string;
        organisationId: string;
    };
}

import { decrypt } from '../utils/encryption';
import { resolveMetaTokenForAdAccount } from '../utils/metaAccountResolver';

// `adAccountId`, when given, resolves the token from whichever connected Meta Page
// actually has access to that specific ad account — an org can have several connected
// Pages, each scoped to a different set of ad accounts, so always using the single
// legacy integrations.meta token fails for every ad account except the one belonging
// to whichever Page was connected/reconnected most recently.
export const getMetaConfig = async (req: AuthRequest, adAccountId?: string) => {
    if (!req.user?.organisationId) {
        throw new Error('User not authenticated or missing organisation');
    }

    const org = await prisma.organisation.findUnique({
        where: { id: req.user.organisationId }
    });

    if (!org) throw new Error('Organisation not found');

    const integrations = org.integrations as any;
    const metaConfig = integrations?.meta;

    if (adAccountId) {
        const resolvedToken = await resolveMetaTokenForAdAccount(req.user.organisationId, adAccountId);
        if (resolvedToken) {
            return { ...metaConfig, accessToken: resolvedToken, adAccountId };
        }
    }

    // Ads/Insights Graph API calls (campaigns, insights, ad creation) require a
    // User (or System User) access token with ads_read/ads_management — a Page
    // token cannot query ad-account-level endpoints like /act_.../insights and
    // Facebook will reject it. Prefer userAccessToken, falling back to the page
    // token only if no user token is stored.
    const tokenToUse = metaConfig?.userAccessToken || metaConfig?.accessToken;

    if (!tokenToUse) {
        throw new Error('Meta integration not configured. Please connect your Facebook account in Settings → Integrations.');
    }

    // Decrypt the token before using it
    return {
        ...metaConfig,
        accessToken: decrypt(tokenToUse)
    };
};

export const getCampaigns = async (req: AuthRequest, res: Response) => {
    try {
        const config = await getMetaConfig(req);
        const campaigns = await metaService.getCampaigns(config);
        res.json(campaigns);
    } catch (error: any) {
        console.error('Error in getCampaigns:', error);
        // Return empty array instead of 500 error
        res.status(200).json({
            message: error.message || 'Unable to fetch campaigns',
            campaigns: [],
            error: true
        });
    }
};

// Powers the Leads list's campaign filter. Lead has no campaign FK - only
// `sourceDetails` Json (see analyticsController.ts's getLeadCampaigns, which
// does the same distinct-name scan) - so this just lists every campaign
// that has actually produced a lead for this org, straight from that data.
//
// Originally Meta-only (`source: 'meta_leadgen'`), but bulk-imported leads
// (e.g. a center importing an "Albania" or "Virginia" study-abroad campaign
// sheet) are tagged with sourceDetails.campaignName too, with no campaignId
// since there's no live ad account behind them - so this now scans every
// source, keyed on campaignId when present and falling back to campaignName
// itself as the key otherwise (two imported batches under the same campaign
// name correctly collapse into one filter entry; two different Meta
// campaigns that happen to share a display name do not collide, since
// they're still keyed on their distinct campaignId).
//
// Deliberately does NOT cross-reference Meta's live API for "is this
// campaign currently ACTIVE": that was tried before and caused this filter
// to go empty for any org running more than one connected ad account (the
// live lookup only ever checked one of them, so it never matched the
// campaigns that had actually produced leads on the others) - and even with
// that fixed, a lead-gen campaign is routinely paused once its run ends, so
// gating on "still active today" would hide most of the campaigns a rep
// actually wants to filter by.
export const getActiveLeadCampaigns = async (req: AuthRequest, res: Response) => {
    try {
        const orgId = req.user?.organisationId;
        if (!orgId) return res.status(400).json({ message: 'No organisation found' });

        const leads = await prisma.lead.findMany({
            where: {
                organisationId: orgId,
                isDeleted: false,
                sourceDetails: { not: null as any }
            },
            select: { sourceDetails: true },
            take: 5000,
            orderBy: { createdAt: 'desc' }
        });

        const seenByKey = new Map<string, string>();
        leads.forEach(l => {
            const details = l.sourceDetails as any;
            const campaignId = typeof details?.campaignId === 'string' ? details.campaignId.trim() : '';
            const campaignName = typeof details?.campaignName === 'string' ? details.campaignName.trim() : '';
            const key = campaignId || campaignName;
            if (key) {
                seenByKey.set(key, campaignName || key);
            }
        });

        res.json(
            Array.from(seenByKey.entries())
                .map(([id, name]) => ({ id, name }))
                .sort((a, b) => a.name.localeCompare(b.name))
        );
    } catch (error: any) {
        console.error('Error in getActiveLeadCampaigns:', error);
        res.status(500).json({ message: error.message || 'Unable to fetch active campaigns' });
    }
};

// Lead forms (Instant Forms) that bring leads in. A form can run under no campaign the Ads Manager
// knows about, so its leads carry the form's name as their "campaign" and nobody can build a rule for
// them. This lists every form (live from the connected Pages, plus any form that has produced leads)
// with its lead count and the assignment rule that covers it, so rules can target a form directly.
export const getLeadForms = async (req: AuthRequest, res: Response) => {
    try {
        const orgId = req.user?.organisationId;
        if (!orgId) return res.status(400).json({ message: 'No organisation found' });

        type FormRow = { id: string; name: string; status: string | null; pageName: string | null; leadCount: number; lastLeadAt: string | null; names: Map<string, number> };
        const forms = new Map<string, FormRow>();
        const row = (id: string): FormRow => {
            let r = forms.get(id);
            if (!r) { r = { id, name: '', status: null, pageName: null, leadCount: 0, lastLeadAt: null, names: new Map() }; forms.set(id, r); }
            return r;
        };

        // 1. Forms that actually produced leads (from our own data)
        const leads = await prisma.lead.findMany({
            where: { organisationId: orgId, isDeleted: false, source: 'meta_leadgen' as any },
            select: { sourceDetails: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take: 20000,
        });
        for (const l of leads) {
            const d = l.sourceDetails as any;
            const id = d?.metaFormId ? String(d.metaFormId) : '';
            if (!id) continue;
            const r = row(id);
            r.leadCount++;
            if (!r.lastLeadAt) r.lastLeadAt = l.createdAt.toISOString();
            const n = typeof d.campaignName === 'string' ? d.campaignName.trim() : '';
            if (n) r.names.set(n, (r.names.get(n) || 0) + 1);
        }

        // 2. Live form list from each connected Page (gives real names, and forms with no leads yet)
        const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { integrations: true } });
        const integ = (org?.integrations as any) || {};
        const accounts: any[] = [...(integ.metaAccounts || [])];
        if (integ.meta?.connected && !accounts.some((a) => a.pageId === integ.meta.pageId)) accounts.push(integ.meta);
        const axios = (await import('axios')).default;
        await Promise.all(accounts.filter((a) => a?.accessToken && a?.pageId).map(async (a) => {
            try {
                const r = await axios.get(`https://graph.facebook.com/v18.0/${a.pageId}/leadgen_forms`, {
                    params: { access_token: decrypt(a.accessToken), fields: 'id,name,status', limit: 100 }, timeout: 15000,
                });
                for (const f of r.data?.data || []) {
                    const x = row(String(f.id));
                    x.name = f.name || x.name; x.status = f.status || null; x.pageName = a.pageName || null;
                }
            } catch (e: any) { console.warn('[getLeadForms] page', a.pageId, e?.response?.data?.error?.message || e.message); }
        }));

        // 3. Which active rule already covers each form
        const rules = await prisma.assignmentRule.findMany({ where: { organisationId: orgId, isDeleted: false, isActive: true }, select: { id: true, name: true, criteria: true } });
        const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();
        const covers = (ru: { criteria: any }, f: FormRow, name?: string) => Array.isArray(ru.criteria) && (ru.criteria as any[]).some((c) =>
            (c?.field === 'sourceDetails.metaFormId' && norm(c.value) === norm(f.id)) ||
            (name !== undefined && c?.field === 'sourceDetails.campaignName' && c.operator === 'equals' && norm(c.value) === norm(name)));

        const out = Array.from(forms.values()).map((f) => {
            const topName = Array.from(f.names.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
            const name = f.name || topName || `Form ${f.id}`;
            const formRule = rules.find((ru) => covers(ru, f));
            // Leads of this form are named after a campaign/ad, or after the form itself when Meta gives no campaign.
            // A name with no rule of its own is what falls through to the admin.
            let uncoveredLeads = 0;
            const uncoveredNames: string[] = [];
            if (!formRule) {
                for (const [n, cnt] of f.names) {
                    if (!rules.some((ru) => covers(ru, f, n))) { uncoveredLeads += cnt; uncoveredNames.push(n); }
                }
            }
            return {
                id: f.id, name, status: f.status, pageName: f.pageName, leadCount: f.leadCount, lastLeadAt: f.lastLeadAt,
                leadCampaignNames: Array.from(f.names.keys()),
                rule: formRule ? { id: formRule.id, name: formRule.name } : null,
                uncoveredLeads, uncoveredNames,
            };
        }).sort((a, b) => (b.lastLeadAt || '').localeCompare(a.lastLeadAt || '') || b.leadCount - a.leadCount);

        res.json(out);
    } catch (error: any) {
        console.error('Error in getLeadForms:', error);
        res.status(500).json({ message: error.message || 'Unable to fetch lead forms' });
    }
};

// Who actually received the leads of each campaign / lead form: lead counts per assigned user.
// Leads that carry a Meta campaign id are grouped by it; older ones that only carry a name are grouped by name.
export const getCampaignAssignees = async (req: AuthRequest, res: Response) => {
    try {
        const orgId = req.user?.organisationId;
        if (!orgId) return res.status(400).json({ message: 'No organisation found' });

        const rows = await prisma.$queryRaw<{ cid: string | null; cname: string | null; fid: string | null; uid: string | null; n: bigint }[]>`
            SELECT "sourceDetails"->>'campaignId' AS cid, "sourceDetails"->>'campaignName' AS cname,
                   "sourceDetails"->>'metaFormId' AS fid, "assignedToId" AS uid, COUNT(*) AS n
            FROM "Lead"
            WHERE "organisationId" = ${orgId} AND "isDeleted" = false AND "source"::text = 'meta_leadgen'
            GROUP BY 1, 2, 3, 4`;

        const userIds = Array.from(new Set(rows.map((r) => r.uid).filter(Boolean))) as string[];
        const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, firstName: true, lastName: true } });
        const nameOf = new Map(users.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(' ') || 'User']));

        type Bucket = Map<string, { userId: string | null; name: string; count: number }>;
        const byCampaign: Record<string, Bucket> = {};
        const byName: Record<string, Bucket> = {};
        const byForm: Record<string, Bucket> = {};
        const add = (map: Record<string, Bucket>, key: string | null, uid: string | null, n: number) => {
            if (!key) return;
            const b = (map[key] ||= new Map());
            const k = uid || 'none';
            const cur = b.get(k) || { userId: uid, name: uid ? nameOf.get(uid) || 'User' : 'Unassigned', count: 0 };
            cur.count += n;
            b.set(k, cur);
        };
        for (const r of rows) {
            const n = Number(r.n);
            if (r.cid) add(byCampaign, r.cid, r.uid, n); else add(byName, r.cname, r.uid, n);
            add(byForm, r.fid, r.uid, n);
        }
        const flat = (m: Record<string, Bucket>) => Object.fromEntries(Object.entries(m).map(([k, b]) => [k, Array.from(b.values()).sort((a, c) => c.count - a.count)]));
        res.json({ byCampaign: flat(byCampaign), byName: flat(byName), byForm: flat(byForm) });
    } catch (error: any) {
        console.error('Error in getCampaignAssignees:', error);
        res.status(500).json({ message: error.message || 'Unable to fetch campaign assignees' });
    }
};

export const getAdSets = async (req: AuthRequest, res: Response) => {
    try {
        const config = await getMetaConfig(req);
        const { campaignId } = req.query;
        const adSets = await metaService.getAdSets(config, campaignId as string);
        res.json(adSets);
    } catch (error: any) {
        console.error('Error in getAdSets:', error);
        res.status(200).json({
            message: error.message || 'Unable to fetch ad sets',
            adSets: [],
            error: true
        });
    }
};

export const getAds = async (req: AuthRequest, res: Response) => {
    try {
        const config = await getMetaConfig(req);
        const { adSetId } = req.query;
        const ads = await metaService.getAds(config, adSetId as string);
        res.json(ads);
    } catch (error: any) {
        console.error('Error in getAds:', error);
        res.status(200).json({
            message: error.message || 'Unable to fetch ads',
            ads: [],
            error: true
        });
    }
};

export const getInsights = async (req: AuthRequest, res: Response) => {
    try {
        const config = await getMetaConfig(req, req.query.accountId as string | undefined);
        if (req.query.accountId) {
            config.adAccountId = req.query.accountId as string;
        }
        const { level, startDate, endDate } = req.query;
        const dateRange = startDate && endDate ? { since: startDate as string, until: endDate as string } : undefined;
        const insights = await metaService.getInsights(config, level as any, dateRange);
        res.json(insights);
    } catch (error: any) {
        console.error('Error in getInsights:', error);
        res.status(200).json({
            message: error.message || 'Unable to fetch insights',
            insights: [],
            error: true
        });
    }
};

export const testConnection = async (req: AuthRequest, res: Response) => {
    try {
        const config = await getMetaConfig(req);
        const result = await metaService.testConnection(config);
        res.json(result);
    } catch (error: any) {
        console.error('Error in testConnection:', error);
        res.status(200).json({
            success: false,
            message: error.message || 'Unable to test connection',
            error: true
        });
    }
};

export const syncCampaigns = async (req: AuthRequest, res: Response) => {
    try {
        const user = (req as any).user;
        const orgId = getOrgId(user);
        if (!orgId) return res.status(400).json({ message: 'No organisation found' });

        const campaigns = await MetaIntegrationService.syncCampaigns(orgId);
        res.json({
            message: `Successfully synced ${campaigns.length} campaigns`,
            campaigns
        });
    } catch (error: any) {
        console.error('Error in syncCampaigns:', error);
        res.status(200).json({
            message: error.message || 'Unable to sync campaigns',
            campaigns: [],
            error: true
        });
    }
};

export const getCampaignInsights = async (req: AuthRequest, res: Response) => {
    try {
        const config = await getMetaConfig(req, req.query.accountId as string | undefined);
        if (req.query.accountId) {
            config.adAccountId = req.query.accountId as string;
        }
        const insights = await metaService.getInsights(config, 'campaign');
        res.json(insights);
    } catch (error: any) {
        console.error('Error in getCampaignInsights:', error);
        res.status(200).json({
            message: error.message || 'Unable to fetch campaign insights',
            insights: [],
            error: true
        });
    }
};

export const getAccountInsights = async (req: AuthRequest, res: Response) => {
    try {
        const config = await getMetaConfig(req, req.query.accountId as string | undefined);
        if (req.query.accountId) {
            config.adAccountId = req.query.accountId as string;
        }
        const { startDate, endDate } = req.query;
        const dateRange = startDate && endDate ? { since: startDate as string, until: endDate as string } : undefined;
        const insights = await metaService.getInsights(config, 'account', dateRange);
        res.json(insights);
    } catch (error: any) {
        console.error('Error in getAccountInsights:', error);
        res.status(200).json({
            message: error.message || 'Unable to fetch account insights',
            insights: [],
            error: true
        });
    }
};

export const createFullAd = async (req: AuthRequest, res: Response) => {
    try {
        const config = await getMetaConfig(req);
        const { campaign, adSet, creative, ad } = req.body;

        console.log('[createFullAd] Payload received:', JSON.stringify({ campaign, adSet: { ...adSet, targeting: '...' }, creative: { ...creative, imageUrl: creative?.imageUrl ? '...' : undefined }, ad }, null, 2));

        // 1. Create Campaign
        console.log('[createFullAd] Step 1: Creating campaign...');
        const campaignResult = await metaService.createCampaign(config, campaign);
        const campaignId = campaignResult.id;
        console.log('[createFullAd] Campaign created:', campaignId);

        // 2. Create Ad Set
        console.log('[createFullAd] Step 2: Creating ad set with daily_budget:', adSet.dailyBudget);
        const adSetResult = await metaService.createAdSet(config, {
            ...adSet,
            campaignId
        });
        const adSetId = adSetResult.id;
        console.log('[createFullAd] Ad Set created:', adSetId);

        // 3. Create Creative
        console.log('[createFullAd] Step 3: Creating creative... pageId from config:', config.pageId, 'from body:', creative?.pageId);
        let imageHash = creative.imageHash;
        if (creative.imageUrl && !imageHash) {
            const uploadResult = await metaService.uploadImage(config, creative.imageUrl);
            imageHash = uploadResult.images[Object.keys(uploadResult.images)[0]].hash;
        }

        const creativeResult = await metaService.createAdCreative(config, {
            ...creative,
            pageId: creative.pageId || config.pageId, // Use org's stored pageId as fallback
            imageHash
        });
        const creativeId = creativeResult.id;
        console.log('[createFullAd] Creative created:', creativeId);

        // 4. Create Ad
        console.log('[createFullAd] Step 4: Creating ad...');
        const adResult = await metaService.createAd(config, {
            ...ad,
            adSetId,
            creativeId
        });

        res.status(201).json({
            success: true,
            campaignId,
            adSetId,
            creativeId,
            adId: adResult.id
        });
    } catch (error: any) {
        console.error('Error in createFullAd:', error?.response?.data || error.message || error);
        // Return Meta's actual error message for better user feedback
        const metaError = error?.response?.data?.error;
        const userMessage = metaError?.error_user_msg || metaError?.message || error.message || 'Failed to create ad';
        res.status(500).json({ message: userMessage });
    }
};

export const uploadAdImage = async (req: AuthRequest, res: Response) => {
    try {
        const config = await getMetaConfig(req);
        const { imageUrl } = req.body;

        if (!imageUrl) {
            return res.status(400).json({ message: 'imageUrl is required' });
        }

        const result = await metaService.uploadImage(config, imageUrl);
        res.json(result);
    } catch (error: any) {
        console.error('Error in uploadAdImage:', error);
        res.status(500).json({ message: error.message });
    }
};

export const sendConversionEvent = async (req: AuthRequest, res: Response) => {
    try {
        const { data } = req.body;
        const organisationId = req.user?.organisationId;

        if (!organisationId) {
            return res.status(401).json({ message: 'Organisation not identified' });
        }

        if (!data || !Array.isArray(data)) {
            return res.status(400).json({ message: 'Payload must contain a "data" array of events' });
        }

        const { MetaConversionService } = await import('../services/metaConversionService');
        
        // Map the Meta-style payload to our service structure
        const events = data.map((evt: any) => ({
            eventName: evt.event_name,
            eventTime: evt.event_time,
            actionSource: evt.action_source,
            userData: {
                email: evt.user_data?.em?.[0], // Handle both array and single string
                phone: evt.user_data?.ph?.[0],
                leadId: evt.user_data?.lead_id,
                externalId: evt.user_data?.external_id?.[0],
                clientUserAgent: evt.user_data?.client_user_agent,
                clientIp: evt.user_data?.client_ip_address,
            },
            customData: evt.custom_data,
            eventSourceUrl: evt.event_source_url
        }));

        await MetaConversionService.sendEvent(organisationId, events);

        res.json({ success: true, message: `${events.length} conversion event(s) sent to Meta` });
    } catch (error: any) {
        console.error('Error in sendConversionEvent:', error);
        res.status(500).json({ message: error.message });
    }
};
