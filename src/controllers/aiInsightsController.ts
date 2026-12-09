import { Request, Response } from 'express';
import { getOrgId } from '../utils/hierarchyUtils';
import * as svc from '../services/aiInsights/service';
import { getPublicOrgAiConfig, saveOrgAiConfig, testOrgProvider } from '../services/aiInsights/llm';

const ctx = (req: Request) => {
    const orgId = getOrgId((req as any).user);
    if (!orgId) throw new Error('No organisation found');
    const q = req.query as Record<string, string | undefined>;
    return { orgId, q: { startDate: q.startDate, endDate: q.endDate, branchId: q.branchId || undefined, refresh: q.refresh === '1' } };
};
const handle = (fn: (orgId: string, q: svc.Query, req: Request) => Promise<any>) => async (req: Request, res: Response) => {
    try { const { orgId, q } = ctx(req); res.json(await fn(orgId, q, req)); }
    catch (e) { console.error('[aiInsights]', (e as Error).message); res.status(400).json({ message: (e as Error).message }); }
};

export const overview = handle((o, q) => svc.overview(o, q));
export const team = handle((o, q) => svc.team(o, q));
export const pipeline = handle((o, q) => svc.pipeline(o, q));
export const feedback = handle((o, q) => svc.feedback(o, q));
export const recommendations = handle((o, q) => svc.recommendations(o, q));
export const chat = handle((o, q, req) => {
    const { message, history } = req.body || {};
    if (!message || typeof message !== 'string') throw new Error('Type a question');
    return svc.chat(o, { ...q, ...(req.body?.startDate ? { startDate: req.body.startDate, endDate: req.body.endDate } : {}) }, Array.isArray(history) ? history : [], message, (req as any).user);
});
export const getSettings = handle((o) => getPublicOrgAiConfig(o));
export const saveSettings = handle((o, _q, req) => saveOrgAiConfig(o, req.body || {}));
export const testSettings = handle((o) => testOrgProvider(o));
