import { complete, completeJson, completeWithTools, Msg } from './llm';
import { runTool, TOOL_DEFS, ToolCtx } from './tools';
import { feedbackMessages, istRange, overviewData, pipelineData, Range, teamData } from './data';

const CACHE_MS = 20 * 60 * 1000;
const cache = new Map<string, { at: number; value: any }>();
async function cached<T>(key: string, refresh: boolean, fn: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (!refresh && hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = await fn();
    cache.set(key, { at: Date.now(), value });
    if (cache.size > 500) cache.delete(cache.keys().next().value as string);
    return value;
}

export interface Query { startDate?: string; endDate?: string; branchId?: string; refresh?: boolean }
const keyOf = (orgId: string, kind: string, r: Range, q: Query) => `${orgId}|${kind}|${r.label}|${q.branchId || ''}`;
const RULES = 'Use ONLY the numbers given. Write amounts as plain numbers without any currency symbol. Never invent figures, names or causes that the data does not support. Plain, simple English for a non-technical business owner. Short sentences.';
const change = (a: number, b: number) => (b ? Math.round(((a - b) / b) * 100) : a ? 100 : 0);

// ─── Report analysis ─────────────────────────────────────────────────────────
export async function overview(orgId: string, q: Query) {
    const r = istRange(q.startDate, q.endDate);
    return cached(keyOf(orgId, 'overview', r, q), !!q.refresh, async () => {
        const data = await overviewData(orgId, r, q.branchId);
        const ai = await completeJson<{ headline: string; goingWell: string[]; dropping: string[]; why: string[] }>(orgId,
            `You analyse CRM sales reports. ${RULES} Compare "current" with "previous" (same length period). Return {"headline": one sentence, "goingWell": 2-4 bullets, "dropping": 1-4 bullets of what fell or is weak, "why": 2-4 bullets with the most likely reasons supported by the data (e.g. fewer calls, overdue follow-ups, a source drying up)}.`,
            JSON.stringify({ period: data.range, current: data.current, previous: data.previous, overdueFollowUps: data.overdueFollowUps, sources: data.sources.slice(0, 10), statuses: data.statuses.slice(0, 10) }), 1200);
        return { ...data, analysis: ai?.data || ruleOverview(data), aiProvider: ai?.via || null };
    });
}

function ruleOverview(d: any) {
    const c = d.current, p = d.previous;
    const goingWell: string[] = [], dropping: string[] = [], why: string[] = [];
    const cmp = (label: string, a: number, b: number) => {
        const ch = change(a, b);
        if (ch >= 10) goingWell.push(`${label} up ${ch}% (${b} → ${a}).`);
        else if (ch <= -10) dropping.push(`${label} down ${Math.abs(ch)}% (${b} → ${a}).`);
    };
    cmp('New leads', c.newLeads, p.newLeads); cmp('Won leads', c.leadsWon, p.leadsWon); cmp('Calls', c.calls, p.calls); cmp('Connected calls', c.connectedCalls, p.connectedCalls); cmp('Revenue won', c.revenueWon, p.revenueWon);
    if (d.overdueFollowUps) why.push(`${d.overdueFollowUps} follow-ups are overdue.`);
    if (c.calls < p.calls && c.leadsWon < p.leadsWon) why.push('Fewer calls were made than in the previous period, and fewer leads were won.');
    return { headline: `${c.newLeads} new leads, ${c.leadsWon} won (${c.conversionRate}% conversion) in this period.`, goingWell, dropping, why };
}

// ─── Team performance ────────────────────────────────────────────────────────
export async function team(orgId: string, q: Query) {
    const r = istRange(q.startDate, q.endDate);
    return cached(keyOf(orgId, 'team', r, q), !!q.refresh, async () => {
        const members = await teamData(orgId, r, q.branchId);
        const ai = members.length ? await completeJson<{ summary: string; topPerformers: { name: string; why: string }[]; needsSupport: { name: string; why: string; suggestion: string }[] }>(orgId,
            `You review a sales team's performance. ${RULES} Each member has leadsHandled, won, conversionRate, revenue, calls, connectedCalls, talkMinutes, followUpsDone, overdueFollowUps, medianResponseMins (minutes from lead arrival to first contact; null = never contacted). Return {"summary": 1-2 sentences, "topPerformers": up to 3 {name, why}, "needsSupport": up to 4 {name, why, suggestion}} — be constructive and specific.`,
            JSON.stringify(members.slice(0, 40)), 1200) : null;
        return { range: r.label, members, analysis: ai?.data || ruleTeam(members), aiProvider: ai?.via || null };
    });
}

function ruleTeam(m: any[]) {
    const top = m.slice(0, 3).map((u) => ({ name: u.name, why: `${u.won} won, ${u.connectedCalls} connected calls, ${u.followUpsDone} follow-ups done.` }));
    const needs = m.filter((u) => u.overdueFollowUps >= 5 || (u.leadsHandled >= 10 && u.won === 0)).slice(0, 4)
        .map((u) => ({ name: u.name, why: u.overdueFollowUps >= 5 ? `${u.overdueFollowUps} overdue follow-ups.` : `${u.leadsHandled} leads but none won.`, suggestion: 'Review their open leads together and clear overdue follow-ups.' }));
    return { summary: m.length ? `${m.length} team members were active in this period.` : 'No team activity in this period.', topPerformers: top, needsSupport: needs };
}

// ─── Lead & pipeline insights ────────────────────────────────────────────────
export async function pipeline(orgId: string, q: Query) {
    const r = istRange(q.startDate, q.endDate);
    return cached(keyOf(orgId, 'pipeline', r, q), !!q.refresh, async () => {
        const data = await pipelineData(orgId, r, q.branchId);
        const ai = await completeJson<{ summary: string; notes: string[] }>(orgId,
            `You review a CRM pipeline. ${RULES} "stuckDeals" have had no update for ${data.staleDays}+ days; "idleLeads" have had no contact for ${data.idleDays}+ days; "bestSources" are lead sources ranked by conversion. Return {"summary": 1-2 sentences, "notes": 3-5 short, practical observations}.`,
            JSON.stringify({ stuckDealsTotal: data.stuckDealsTotal, topStuck: data.stuckDeals.slice(0, 10), idleLeadsTotal: data.idleLeadsTotal, openPipeline: data.openPipeline, bestSources: data.bestSources }), 900);
        return {
            range: r.label, ...data, aiProvider: ai?.via || null,
            analysis: ai?.data || {
                summary: `${data.stuckDealsTotal} open deals have not moved in ${data.staleDays}+ days and ${data.idleLeadsTotal} leads have had no contact in ${data.idleDays}+ days.`,
                notes: data.bestSources.slice(0, 3).map((s) => `${s.source} converts at ${s.conversionRate}% (${s.won} of ${s.leads}).`),
            },
        };
    });
}

// ─── Customer feedback ───────────────────────────────────────────────────────
type Sentiment = 'positive' | 'neutral' | 'negative';
const POS = /thank|great|good|happy|nice|excellent|helpful|interested|super|best|perfect|satisf/i;
const NEG = /not (happy|satisf|interested)|bad|worst|poor|late|delay|no response|not respond|cheat|fraud|refund|complain|angry|disappoint|expensive|costly|waste|never|problem|issue/i;

export async function feedback(orgId: string, q: Query) {
    const r = istRange(q.startDate, q.endDate);
    return cached(keyOf(orgId, 'feedback', r, q), !!q.refresh, async () => {
        const msgs = await feedbackMessages(orgId, r, 150);
        if (!msgs.length) return { range: r.label, total: 0, counts: { positive: 0, neutral: 0, negative: 0 }, complaints: [], summary: 'No customer messages or call notes in this period.', messages: [], aiProvider: null };
        const ai = await completeJson<{ items: { i: number; s: Sentiment; t: string }[]; complaints: { topic: string; count: number; example: string }[]; summary: string }>(orgId,
            `You classify customer feedback for a business: messages customers sent on WhatsApp/Instagram, and notes staff wrote about what the customer said on a call (channel staff_note). Judge the CUSTOMER's sentiment, not the staff's. ${RULES} For each numbered message return its sentiment s ("positive"|"neutral"|"negative") and a 1-3 word topic t (e.g. "fees", "course details", "no response", "admission"). Then group the negative ones into "complaints" [{topic, count, example (short quote)}], most common first, and write a 1-2 sentence "summary". Return {"items":[{"i":n,"s":...,"t":...}], "complaints":[...], "summary": "..."}.`,
            msgs.map((m, i) => `${i}. [${m.channel}] ${m.text.slice(0, 280)}`).join('\n'), 4000);
        const tagged = msgs.map((m, i) => {
            const it = ai?.data.items?.find((x) => Number(x.i) === i);
            const s: Sentiment = it?.s && ['positive', 'neutral', 'negative'].includes(it.s) ? it.s : NEG.test(m.text) ? 'negative' : POS.test(m.text) ? 'positive' : 'neutral';
            return { ...m, sentiment: s, topic: it?.t || null };
        });
        const counts = { positive: 0, neutral: 0, negative: 0 } as Record<Sentiment, number>;
        tagged.forEach((m) => counts[m.sentiment]++);
        return {
            range: r.label, total: tagged.length, counts,
            complaints: ai?.data.complaints?.slice(0, 8) || [],
            summary: ai?.data.summary || `${counts.negative} of ${tagged.length} recent customer messages read as negative.`,
            messages: tagged.slice(0, 80), aiProvider: ai?.via || null,
        };
    });
}

// ─── Smart recommendations ───────────────────────────────────────────────────
export interface Recommendation { title: string; detail: string; type: 'reassign' | 'follow_up' | 'stuck_deal' | 'training' | 'source' | 'other'; priority: 'high' | 'medium' | 'low' }

export async function recommendations(orgId: string, q: Query) {
    const r = istRange(q.startDate, q.endDate);
    return cached(keyOf(orgId, 'recs', r, q), !!q.refresh, async () => {
        const [ov, tm, pl] = await Promise.all([overview(orgId, q), team(orgId, q), pipeline(orgId, q)]);
        const signals = {
            current: ov.current, previous: ov.previous, overdueFollowUps: ov.overdueFollowUps,
            team: tm.members.slice(0, 25).map((m: any) => ({ name: m.name, leads: m.leadsHandled, won: m.won, calls: m.calls, overdue: m.overdueFollowUps, responseMins: m.medianResponseMins })),
            stuckDealsTotal: pl.stuckDealsTotal, topStuck: pl.stuckDeals.slice(0, 5), idleLeadsTotal: pl.idleLeadsTotal, bestSources: pl.bestSources.slice(0, 5),
        };
        const ai = await completeJson<{ recommendations: Recommendation[] }>(orgId,
            `You are a sales operations advisor. ${RULES} From these CRM signals suggest 4-7 concrete actions for the admin this week, e.g. reassign leads from an overloaded or slow person to someone with capacity, follow up specific stuck deals, coach or train a named team member, put more budget into a converting source. Name people and deals from the data. Return {"recommendations":[{"title": short imperative, "detail": 1-2 sentences with the supporting numbers, "type": "reassign"|"follow_up"|"stuck_deal"|"training"|"source"|"other", "priority": "high"|"medium"|"low"}]}.`,
            JSON.stringify(signals), 1400);
        const recs = ai?.data.recommendations?.length ? ai.data.recommendations : ruleRecs(signals);
        return { range: r.label, recommendations: recs.slice(0, 8), aiProvider: ai?.via || null };
    });
}

function ruleRecs(s: any): Recommendation[] {
    const out: Recommendation[] = [];
    if (s.overdueFollowUps) out.push({ title: 'Clear overdue follow-ups', detail: `${s.overdueFollowUps} follow-ups are past due.`, type: 'follow_up', priority: 'high' });
    if (s.stuckDealsTotal) out.push({ title: 'Revive stuck deals', detail: `${s.stuckDealsTotal} open deals have not moved in two weeks.`, type: 'stuck_deal', priority: 'high' });
    if (s.idleLeadsTotal) out.push({ title: 'Contact idle leads', detail: `${s.idleLeadsTotal} leads have had no contact in a week.`, type: 'follow_up', priority: 'medium' });
    const slow = s.team.filter((m: any) => m.overdue >= 10);
    slow.slice(0, 2).forEach((m: any) => out.push({ title: `Rebalance ${m.name}'s leads`, detail: `${m.name} has ${m.overdue} overdue follow-ups.`, type: 'reassign', priority: 'medium' }));
    if (s.bestSources[0]) out.push({ title: `Invest in ${s.bestSources[0].source}`, detail: `It converts at ${s.bestSources[0].conversionRate}%.`, type: 'source', priority: 'low' });
    return out;
}

// ─── Chat assistant ──────────────────────────────────────────────────────────
export async function chat(orgId: string, q: Query, history: { role: 'user' | 'assistant'; content: string }[], message: string, user?: any) {
    const r = istRange(q.startDate, q.endDate);
    const todayIst = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const past = history.slice(-8).map((h) => ({ role: h.role === 'assistant' ? 'assistant' : 'user', content: String(h.content).slice(0, 2000) }) as Msg);
    const question: Msg = { role: 'user', content: message.slice(0, 2000) };

    // 1) Agent mode: the model looks up whatever it needs through read-only, org-scoped tools.
    if (user) {
        const ctx: ToolCtx = { orgId, user, startDate: q.startDate, endDate: q.endDate };
        const system = `You are the AI analyst inside a CRM, answering the organisation admin. Today is ${todayIst}. The period selected on screen is ${r.label}; use it unless the user asks for other dates.
You have read-only tools over this organisation's live CRM data, including real Meta ad spend. ALWAYS call the tools to get facts before answering; never say data is missing until you have checked the relevant tool.
- Lead cost, ad spend, cost per lead, ROI, campaigns, or "which staff is not giving return on paid leads" → get_source_roi (its "staff" list has each person's adSpend, revenue, profit and roiPercent).
- Staff activity and conversion → get_team_performance. Totals and trends → get_overview. Stuck deals and idle leads → get_pipeline.
- Specific leads → search_leads / get_lead_details. Breakdowns → count_leads. Follow-ups → list_follow_ups. Deals → list_deals.
${RULES} Keep answers under 200 words; use short bullet lists or a small table when comparing people. When you judge a person, give the numbers behind it.`;
        const ai = await completeWithTools(orgId, [{ role: 'system', content: system }, ...past, question], TOOL_DEFS, (n, a) => runTool(ctx, n, a), { maxTokens: 1500, temperature: 0.2 });
        if (ai?.text) return { answer: ai.text, aiProvider: ai.via };
    }

    // 2) Fallback: one-shot answer over a prepared data snapshot.
    const [ov, tm, pl] = await Promise.all([overview(orgId, q), team(orgId, q), pipeline(orgId, q)]);
    const roi = user ? await runTool({ orgId, user, startDate: q.startDate, endDate: q.endDate }, 'get_source_roi', {}) : null;
    const context = {
        period: ov.range,
        totals: ov.current, previousPeriod: ov.previous, overdueFollowUps: ov.overdueFollowUps,
        sources: ov.sources.slice(0, 12), dailyTrend: ov.trend,
        team: tm.members.slice(0, 40),
        pipeline: { stuckDealsTotal: pl.stuckDealsTotal, topStuckDeals: pl.stuckDeals.slice(0, 10), idleLeadsTotal: pl.idleLeadsTotal, topIdleLeads: pl.idleLeads.slice(0, 10), openByStage: pl.openPipeline, bestSources: pl.bestSources },
        ...(roi ? { sourceRoiWithAdSpend: JSON.parse(roi) } : {}),
    };
    const msgs: Msg[] = [
        { role: 'system', content: `You are the AI analyst inside a CRM, answering the organisation admin. ${RULES} Answer from the CRM data below (period ${ov.range}; "previousPeriod" is the same length just before it; "sourceRoiWithAdSpend" has real ad spend, cost per lead and ROI per source, campaign and staff member). If the data cannot answer the question, say what is missing instead of guessing. Keep answers under 200 words; use short bullet lists when comparing people or numbers.\n\nCRM DATA:\n${JSON.stringify(context)}` },
        ...past, question,
    ];
    const res = await complete(orgId, msgs, { maxTokens: 900, temperature: 0.3 });
    return { answer: res?.text || 'The AI could not answer right now. Check AI Settings or try again in a minute.', aiProvider: res?.via || null };
}
