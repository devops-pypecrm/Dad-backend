import axios from 'axios';
import prisma from '../../config/prisma';
import { decrypt, encrypt } from '../../utils/encryption';

/**
 * AI provider for the AI Insights module, chosen per organisation
 * (Organisation.integrations.aiInsights):
 *   - platform : PypeCRM's own keys from the server env (GEMINI_API_KEY / GROQ_API_KEY)
 *   - gemini   : the client's own Google AI Studio key (free tier available)
 *   - groq     : the client's own Groq key (free tier available)
 *   - custom   : any OpenAI-compatible endpoint, e.g. Ollama / LM Studio / vLLM hosted on a
 *                Hostinger VPS (base URL like https://ai.example.com/v1, key optional)
 * If the chosen provider fails, the call falls back to the platform keys so pages keep working.
 */

export type ProviderKind = 'platform' | 'gemini' | 'groq' | 'custom';

export const DEFAULT_MODELS: Record<Exclude<ProviderKind, 'platform'>, string> = {
    gemini: 'gemini-2.5-flash',
    groq: 'openai/gpt-oss-120b',
    custom: 'llama3.1',
};

export interface OrgAiConfig {
    provider: ProviderKind;
    apiKey?: string | null;
    model?: string | null;
    baseUrl?: string | null;
}

export interface Msg { role: 'system' | 'user' | 'assistant'; content: string }

const isEnc = (v?: string | null) => !!v && v.split(':').length === 3;

export async function getOrgAiConfig(organisationId: string): Promise<OrgAiConfig> {
    const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { integrations: true } });
    const raw = (org?.integrations as any)?.aiInsights || {};
    return {
        provider: (['gemini', 'groq', 'custom'].includes(raw.provider) ? raw.provider : 'platform') as ProviderKind,
        apiKey: raw.apiKey ? decrypt(raw.apiKey) : null,
        model: raw.model || null,
        baseUrl: raw.baseUrl || null,
    };
}

export async function getPublicOrgAiConfig(organisationId: string) {
    const c = await getOrgAiConfig(organisationId);
    return {
        provider: c.provider,
        model: c.model || '',
        baseUrl: c.baseUrl || '',
        hasApiKey: !!c.apiKey,
        platformAvailable: !!(process.env.GEMINI_API_KEY || process.env.GROQ_API_KEY),
        defaults: DEFAULT_MODELS,
    };
}

export async function saveOrgAiConfig(organisationId: string, input: { provider?: string; apiKey?: string; model?: string; baseUrl?: string }) {
    const provider = (['gemini', 'groq', 'custom'].includes(input.provider || '') ? input.provider : 'platform') as ProviderKind;
    const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { integrations: true } });
    if (!org) throw new Error('Organisation not found');
    const integrations = { ...((org.integrations as any) || {}) };
    const current = integrations.aiInsights || {};
    let baseUrl: string | null = null;
    if (provider === 'custom') {
        try {
            const u = new URL((input.baseUrl || '').trim());
            if (!/^https?:$/.test(u.protocol)) throw new Error();
            baseUrl = u.toString().replace(/\/$/, '');
        } catch { throw new Error('Enter the full address of your AI server, e.g. https://ai.yourdomain.com/v1'); }
    }
    const newKey = input.apiKey?.trim();
    const keepKey = provider === current.provider ? current.apiKey : null;
    if ((provider === 'gemini' || provider === 'groq') && !newKey && !keepKey) throw new Error('Enter the API key for this provider');
    integrations.aiInsights = {
        provider,
        apiKey: newKey ? (isEnc(newKey) ? newKey : encrypt(newKey)) : keepKey || null,
        model: input.model?.trim() || null,
        baseUrl,
        updatedAt: new Date().toISOString(),
    };
    await prisma.organisation.update({ where: { id: organisationId }, data: { integrations } });
    return getPublicOrgAiConfig(organisationId);
}

// ─── Provider calls ──────────────────────────────────────────────────────────

interface CallOpts { json?: boolean; maxTokens?: number; temperature?: number }

async function callGemini(apiKey: string, model: string, messages: Msg[], o: CallOpts): Promise<string> {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const contents = messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
    const r = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${apiKey}`,
        {
            ...(system ? { system_instruction: { parts: [{ text: system }] } } : {}),
            contents,
            generationConfig: { temperature: o.temperature ?? 0.4, maxOutputTokens: o.maxTokens ?? 1500, ...(o.json ? { responseMimeType: 'application/json' } : {}) },
        },
        { timeout: 45000 }
    );
    return (r.data?.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || '').join('').trim();
}

async function callOpenAiCompatible(baseUrl: string, apiKey: string | null, model: string, messages: Msg[], o: CallOpts): Promise<string> {
    const r = await axios.post(
        `${baseUrl.replace(/\/$/, '')}/chat/completions`,
        {
            model, messages, temperature: o.temperature ?? 0.4, max_tokens: o.maxTokens ?? 1500,
            ...(o.json ? { response_format: { type: 'json_object' } } : {}),
        },
        { timeout: 90000, headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) } }
    );
    return (r.data?.choices?.[0]?.message?.content || '').trim();
}

async function callProvider(kind: Exclude<ProviderKind, 'platform'>, key: string | null, model: string | null, baseUrl: string | null, messages: Msg[], o: CallOpts) {
    const m = model || DEFAULT_MODELS[kind];
    if (kind === 'gemini') return callGemini(key!, m, messages, o);
    if (kind === 'groq') return callOpenAiCompatible('https://api.groq.com/openai/v1', key, m, messages, o);
    return callOpenAiCompatible(baseUrl!, key, m, messages, o);
}

/** Platform chain: Groq (fast) then Gemini, using PypeCRM's server keys. */
async function callPlatform(messages: Msg[], o: CallOpts): Promise<{ text: string; via: string } | null> {
    if (process.env.GROQ_API_KEY) {
        const models = [...new Set([process.env.GROQ_MODEL, DEFAULT_MODELS.groq].filter(Boolean))] as string[];
        for (const model of models) {
            try { const t = await callProvider('groq', process.env.GROQ_API_KEY, model, null, messages, o); if (t) return { text: t, via: 'PypeCRM AI (Groq)' }; }
            catch (e) {
                const status = (e as any).response?.status;
                console.warn(`[aiInsights] platform groq (${model}) failed`, status || (e as Error).message);
                if (status !== 404 && status !== 400) break;
            }
        }
    }
    if (process.env.GEMINI_API_KEY) {
        try { const t = await callProvider('gemini', process.env.GEMINI_API_KEY, null, null, messages, o); if (t) return { text: t, via: 'PypeCRM AI (Gemini)' }; }
        catch (e) { console.warn('[aiInsights] platform gemini failed', (e as any).response?.status || (e as Error).message); }
    }
    return null;
}

const label = (k: ProviderKind) => ({ platform: 'PypeCRM AI', gemini: 'Google Gemini', groq: 'Groq', custom: 'Your AI server' }[k]);

/** Never throws. Returns null when no provider could answer. */
export async function complete(organisationId: string, messages: Msg[], o: CallOpts = {}): Promise<{ text: string; via: string } | null> {
    const cfg = await getOrgAiConfig(organisationId);
    if (cfg.provider !== 'platform') {
        try {
            const t = await callProvider(cfg.provider, cfg.apiKey || null, cfg.model || null, cfg.baseUrl || null, messages, o);
            if (t) return { text: t, via: label(cfg.provider) };
        } catch (e) {
            console.warn(`[aiInsights] ${cfg.provider} failed for org ${organisationId}:`, (e as any).response?.status || (e as Error).message);
        }
    }
    return callPlatform(messages, o);
}

// ─── Tool calling (the chat looks up CRM data itself) ───────────────────────

export interface ToolDef { name: string; description: string; parameters: any }
export type ToolExec = (name: string, args: any) => Promise<string>;
const MAX_STEPS = 6;

async function agentOpenAi(baseUrl: string, apiKey: string | null, model: string, messages: Msg[], tools: ToolDef[], exec: ToolExec, o: CallOpts): Promise<string> {
    const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
    const headers = { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) };
    const msgs: any[] = messages.map((m) => ({ ...m }));
    for (let step = 0; step <= MAX_STEPS; step++) {
        const last = step === MAX_STEPS; // final turn: no more lookups, answer with what we have
        const r = await axios.post(url, {
            model, messages: msgs, temperature: o.temperature ?? 0.3, max_tokens: o.maxTokens ?? 1500,
            ...(last ? {} : { tools: tools.map((t) => ({ type: 'function', function: t })), tool_choice: 'auto' }),
        }, { timeout: 90000, headers });
        const m = r.data?.choices?.[0]?.message || {};
        const calls = m.tool_calls || [];
        if (!calls.length) return (m.content || '').trim();
        msgs.push({ role: 'assistant', content: m.content || '', tool_calls: calls });
        for (const c of calls) {
            let args: any = {};
            try { args = JSON.parse(c.function?.arguments || '{}'); } catch { /* model sent bad JSON */ }
            msgs.push({ role: 'tool', tool_call_id: c.id, name: c.function?.name, content: await exec(c.function?.name, args) });
        }
    }
    return '';
}

/** Gemini wants upper-case schema types and no unsupported keywords. */
function geminiSchema(x: any): any {
    if (Array.isArray(x)) return x.map(geminiSchema);
    if (!x || typeof x !== 'object') return x;
    const out: any = {};
    for (const [k, v] of Object.entries(x)) {
        if (k === 'additionalProperties') continue;
        out[k] = k === 'type' && typeof v === 'string' ? v.toUpperCase() : geminiSchema(v);
    }
    if (out.type === 'OBJECT' && out.properties && !Object.keys(out.properties).length) delete out.properties;
    return out;
}

async function agentGemini(apiKey: string, model: string, messages: Msg[], tools: ToolDef[], exec: ToolExec, o: CallOpts): Promise<string> {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const contents: any[] = messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
    const decl = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, ...(Object.keys(t.parameters?.properties || {}).length ? { parameters: geminiSchema(t.parameters) } : {}) })) }];
    for (let step = 0; step <= MAX_STEPS; step++) {
        const last = step === MAX_STEPS;
        const r = await axios.post(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${apiKey}`,
            {
                ...(system ? { system_instruction: { parts: [{ text: system }] } } : {}),
                contents, ...(last ? {} : { tools: decl }),
                generationConfig: { temperature: o.temperature ?? 0.3, maxOutputTokens: o.maxTokens ?? 1500 },
            },
            { timeout: 60000 }
        );
        const parts: any[] = r.data?.candidates?.[0]?.content?.parts || [];
        const calls = parts.filter((p) => p.functionCall);
        if (!calls.length) return parts.map((p) => p.text || '').join('').trim();
        contents.push({ role: 'model', parts });
        const responses = [];
        for (const p of calls) {
            const out = await exec(p.functionCall.name, p.functionCall.args || {});
            let parsed: any; try { parsed = JSON.parse(out); } catch { parsed = out; }
            responses.push({ functionResponse: { name: p.functionCall.name, response: { result: parsed } } });
        }
        contents.push({ role: 'user', parts: responses });
    }
    return '';
}

async function agentProvider(kind: Exclude<ProviderKind, 'platform'>, key: string | null, model: string | null, baseUrl: string | null, messages: Msg[], tools: ToolDef[], exec: ToolExec, o: CallOpts) {
    const m = model || DEFAULT_MODELS[kind];
    if (kind === 'gemini') return agentGemini(key!, m, messages, tools, exec, o);
    if (kind === 'groq') return agentOpenAi('https://api.groq.com/openai/v1', key, m, messages, tools, exec, o);
    return agentOpenAi(baseUrl!, key, m, messages, tools, exec, o);
}

/**
 * Like complete(), but the model may call read-only tools to fetch CRM data.
 * Order: the org's own provider, then PypeCRM's Groq, then PypeCRM's Gemini. Never throws.
 */
export async function completeWithTools(organisationId: string, messages: Msg[], tools: ToolDef[], exec: ToolExec, o: CallOpts = {}): Promise<{ text: string; via: string } | null> {
    const cfg = await getOrgAiConfig(organisationId);
    const tries: { kind: Exclude<ProviderKind, 'platform'>; key: string | null; model: string | null; baseUrl: string | null; via: string }[] = [];
    if (cfg.provider !== 'platform') tries.push({ kind: cfg.provider, key: cfg.apiKey || null, model: cfg.model || null, baseUrl: cfg.baseUrl || null, via: label(cfg.provider) });
    if (process.env.GROQ_API_KEY) {
        for (const model of [...new Set([process.env.GROQ_MODEL, DEFAULT_MODELS.groq].filter(Boolean))] as string[]) {
            tries.push({ kind: 'groq', key: process.env.GROQ_API_KEY, model, baseUrl: null, via: 'PypeCRM AI (Groq)' });
        }
    }
    if (process.env.GEMINI_API_KEY) tries.push({ kind: 'gemini', key: process.env.GEMINI_API_KEY, model: null, baseUrl: null, via: 'PypeCRM AI (Gemini)' });
    for (const t of tries) {
        try {
            const text = await agentProvider(t.kind, t.key, t.model, t.baseUrl, messages, tools, exec, o);
            if (text) return { text, via: t.via };
        } catch (e) {
            const d = (e as any).response?.data;
            console.warn(`[aiInsights] tools via ${t.via} failed:`, (e as any).response?.status || (e as Error).message, JSON.stringify(d?.error || d || '').slice(0, 200));
        }
    }
    return null;
}

/** JSON helper: tolerant of models that wrap JSON in prose or code fences. */
export async function completeJson<T>(organisationId: string, system: string, user: string, maxTokens = 1500): Promise<{ data: T; via: string } | null> {
    const r = await complete(organisationId, [{ role: 'system', content: system + '\nReply with JSON only.' }, { role: 'user', content: user }], { json: true, maxTokens, temperature: 0.3 });
    if (!r) return null;
    const s = r.text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const start = s.search(/[[{]/);
    const end = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
    if (start < 0 || end < start) return null;
    try { return { data: JSON.parse(s.slice(start, end + 1)) as T, via: r.via }; } catch { return null; }
}

/** Used by the settings page "Test" button: only the org's chosen provider, no fallback. */
export async function testOrgProvider(organisationId: string): Promise<{ ok: boolean; message: string }> {
    const cfg = await getOrgAiConfig(organisationId);
    const msgs: Msg[] = [{ role: 'user', content: 'Reply with the single word: ready' }];
    try {
        if (cfg.provider === 'platform') {
            const r = await callPlatform(msgs, { maxTokens: 400 });
            return r ? { ok: true, message: `Connected to ${r.via}` } : { ok: false, message: 'PypeCRM AI is not available right now. Choose your own provider.' };
        }
        const t = await callProvider(cfg.provider, cfg.apiKey || null, cfg.model || null, cfg.baseUrl || null, msgs, { maxTokens: 400 });
        return t ? { ok: true, message: `Connected to ${label(cfg.provider)} (${cfg.model || DEFAULT_MODELS[cfg.provider]})` } : { ok: false, message: 'The provider returned an empty answer' };
    } catch (e: any) {
        const d = e.response?.data;
        const msg = d?.error?.message || d?.error || d?.message || e.message;
        return { ok: false, message: typeof msg === 'string' ? msg : JSON.stringify(msg).slice(0, 200) };
    }
}
