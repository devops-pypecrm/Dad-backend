import axios from 'axios';
import prisma from '../../config/prisma';
import { getOrgAiConfig, completeJson } from '../aiInsights/llm';

/**
 * Call intelligence: recording -> transcript -> AI summary -> suggested follow-up.
 * Switched on per organisation in Call Recording settings (CallSettings.aiTranscriptionEnabled).
 * Everything is scoped by organisationId and never throws into the caller.
 */

const MAX_AUDIO_BYTES = 24 * 1024 * 1024; // Groq Whisper accepts up to 25MB; Gemini inline ~20MB
const MIN_RECORDING_SECS = 5; // nothing worth transcribing below this
const MAX_ATTEMPTS = 3;

export interface CallInsights {
    needs: string[];
    objections: string[];
    promises: string[];
    nextSteps: string[];
    topics: string[];
    sentiment: 'positive' | 'neutral' | 'negative';
    followUp?: { subject: string; inDays: number } | null;
}

export async function isEnabledForOrg(orgId: string): Promise<boolean> {
    const s = await prisma.callSettings.findUnique({ where: { organisationId: orgId }, select: { aiTranscriptionEnabled: true } });
    return !!s?.aiTranscriptionEnabled;
}

// ─── Audio loading ───────────────────────────────────────────────────────────

async function loadAudio(interaction: { recordingUrl: string | null; documentId: string | null; organisationId: string | null }): Promise<{ buffer: Buffer; mime: string; name: string } | null> {
    if (interaction.documentId) {
        const doc = await prisma.document.findFirst({
            where: { id: interaction.documentId, organisationId: interaction.organisationId || undefined },
            select: { fileData: true, fileType: true, name: true }
        });
        if (doc?.fileData) return { buffer: Buffer.from(doc.fileData), mime: doc.fileType || 'audio/mpeg', name: doc.name || 'call.mp3' };
    }
    const url = interaction.recordingUrl;
    if (url && /^https?:\/\//i.test(url)) {
        const r = await axios.get(url, { responseType: 'arraybuffer', timeout: 60000, maxContentLength: MAX_AUDIO_BYTES });
        const mime = String(r.headers['content-type'] || 'audio/mpeg').split(';')[0];
        return { buffer: Buffer.from(r.data), mime: mime.startsWith('audio') || mime.includes('ogg') ? mime : 'audio/mpeg', name: 'call.mp3' };
    }
    return null;
}

// ─── Transcription ───────────────────────────────────────────────────────────

async function whisper(apiKey: string, audio: { buffer: Buffer; mime: string; name: string }): Promise<{ text: string; language?: string }> {
    const form = new FormData();
    form.append('file', new Blob([audio.buffer], { type: audio.mime }), audio.name);
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'verbose_json');
    form.append('temperature', '0');
    const r = await axios.post('https://api.groq.com/openai/v1/audio/transcriptions', form, {
        headers: { Authorization: `Bearer ${apiKey}` },
        timeout: 180000,
        maxBodyLength: Infinity,
    });
    return { text: String(r.data?.text || '').trim(), language: r.data?.language };
}

async function geminiTranscribe(apiKey: string, audio: { buffer: Buffer; mime: string }): Promise<{ text: string; language?: string }> {
    const r = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
        {
            contents: [{
                role: 'user',
                parts: [
                    { text: 'Transcribe this phone call word for word in the language spoken (keep Malayalam, Hindi, Tamil, English etc. as spoken, mixed languages are fine). Label turns as "Agent:" and "Customer:" when you can tell. Output only the transcript, no commentary. If there is no speech, output exactly NO_SPEECH.' },
                    { inline_data: { mime_type: audio.mime, data: audio.buffer.toString('base64') } },
                ],
            }],
            generationConfig: { temperature: 0, maxOutputTokens: 8000 },
        },
        { timeout: 180000, maxBodyLength: Infinity }
    );
    const text = (r.data?.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || '').join('').trim();
    return { text: text === 'NO_SPEECH' ? '' : text };
}

/** Org's own Groq/Gemini key first, then the platform keys. */
async function transcribe(orgId: string, audio: { buffer: Buffer; mime: string; name: string }): Promise<{ text: string; language?: string; provider: string }> {
    const cfg = await getOrgAiConfig(orgId);
    const tries: Array<{ label: string; run: () => Promise<{ text: string; language?: string }> }> = [];
    if (cfg.provider === 'groq' && cfg.apiKey) tries.push({ label: 'Groq Whisper (own key)', run: () => whisper(cfg.apiKey!, audio) });
    if (cfg.provider === 'gemini' && cfg.apiKey) tries.push({ label: 'Gemini (own key)', run: () => geminiTranscribe(cfg.apiKey!, audio) });
    if (process.env.GROQ_API_KEY) tries.push({ label: 'Groq Whisper', run: () => whisper(process.env.GROQ_API_KEY!, audio) });
    if (process.env.GEMINI_API_KEY) tries.push({ label: 'Gemini', run: () => geminiTranscribe(process.env.GEMINI_API_KEY!, audio) });
    if (!tries.length) throw new Error('No AI provider is configured for transcription');
    let lastErr: any;
    for (const t of tries) {
        try {
            const out = await t.run();
            return { ...out, provider: t.label };
        } catch (e: any) {
            lastErr = e;
            console.warn(`[callIntelligence] ${t.label} failed:`, e.response?.status || e.message);
        }
    }
    throw new Error(`Transcription failed (${lastErr?.response?.status || lastErr?.message || 'unknown'})`);
}

// ─── Summary ─────────────────────────────────────────────────────────────────

const SUMMARY_SYSTEM = `You analyse a sales phone call transcript for a CRM. The call may be in English, Malayalam, Hindi, Tamil or a mix - always write your answer in simple English.
Return ONLY JSON with this shape:
{"summary": "2-4 short sentences on what was discussed and the outcome",
 "needs": ["what the customer wants / is looking for"],
 "objections": ["worries, doubts, price or timing concerns the customer raised"],
 "promises": ["things the agent or customer promised to do, with who"],
 "nextSteps": ["concrete next actions"],
 "topics": ["short keywords, e.g. fees, price, course, visa, demo"],
 "sentiment": "positive|neutral|negative",
 "followUp": {"subject": "short task title for the next action", "inDays": 1} or null if no follow-up is needed}
Use empty arrays when nothing applies. Never invent details that are not in the transcript. "inDays" is how many days from now the follow-up should happen (0 = today); use the date the customer asked for if mentioned.`;

async function summarise(orgId: string, transcript: string): Promise<{ summary: string; insights: CallInsights } | null> {
    const res = await completeJson<any>(orgId, SUMMARY_SYSTEM, `Transcript:\n${transcript.slice(0, 24000)}`, 1500);
    if (!res?.data) return null;
    const d = res.data;
    const arr = (v: any): string[] => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 8) : []);
    const sentiment = ['positive', 'neutral', 'negative'].includes(d.sentiment) ? d.sentiment : 'neutral';
    const fu = d.followUp && typeof d.followUp.subject === 'string' && d.followUp.subject.trim()
        ? { subject: d.followUp.subject.trim().slice(0, 140), inDays: Math.min(30, Math.max(0, Number(d.followUp.inDays) || 1)) }
        : null;
    return {
        summary: String(d.summary || '').trim().slice(0, 1500),
        insights: { needs: arr(d.needs), objections: arr(d.objections), promises: arr(d.promises), nextSteps: arr(d.nextSteps), topics: arr(d.topics), sentiment, followUp: fu },
    };
}

// ─── Pipeline ────────────────────────────────────────────────────────────────

/** Transcribe + summarise one call. Safe to call repeatedly; never throws. */
export async function processInteraction(interactionId: string, opts: { force?: boolean; orgId?: string } = {}): Promise<void> {
    try {
        const it = await prisma.interaction.findUnique({
            where: { id: interactionId },
            select: { id: true, organisationId: true, leadId: true, type: true, recordingUrl: true, documentId: true, recordingDuration: true, duration: true, createdById: true, isDeleted: true }
        });
        if (!it || it.isDeleted || it.type !== 'call' || !it.organisationId) return;
        if (opts.orgId && it.organisationId !== opts.orgId) return;
        if (!it.recordingUrl && !it.documentId) return;
        if (!opts.force && !(await isEnabledForOrg(it.organisationId))) return;

        const existing = await prisma.callTranscript.findUnique({ where: { interactionId } });
        if (existing && !opts.force && (existing.status === 'done' || existing.status === 'skipped' || existing.status === 'processing')) return;
        if (existing && !opts.force && existing.status === 'failed' && existing.attempts >= MAX_ATTEMPTS) return;

        await prisma.callTranscript.upsert({
            where: { interactionId },
            create: { interactionId, leadId: it.leadId, organisationId: it.organisationId, status: 'processing', attempts: 1 },
            update: { status: 'processing', error: null, attempts: { increment: 1 }, leadId: it.leadId },
        });

        const secs = it.recordingDuration ?? 0;
        if (secs > 0 && secs < MIN_RECORDING_SECS) {
            await prisma.callTranscript.update({ where: { interactionId }, data: { status: 'skipped', error: 'Call too short to transcribe' } });
            return;
        }

        try {
            const audio = await loadAudio(it);
            if (!audio) throw new Error('Recording file not found');
            if (audio.buffer.length > MAX_AUDIO_BYTES) throw new Error('Recording is too large to transcribe');
            if (audio.buffer.length < 2000) {
                await prisma.callTranscript.update({ where: { interactionId }, data: { status: 'skipped', error: 'Recording is empty' } });
                return;
            }

            const tr = await transcribe(it.organisationId, audio);
            if (!tr.text || tr.text.length < 8) {
                await prisma.callTranscript.update({ where: { interactionId }, data: { status: 'skipped', provider: tr.provider, error: 'No speech detected' } });
                return;
            }

            const sum = await summarise(it.organisationId, tr.text);
            await prisma.callTranscript.update({
                where: { interactionId },
                data: {
                    status: 'done', transcript: tr.text, language: tr.language || null, provider: tr.provider,
                    summary: sum?.summary || null, insights: (sum?.insights as any) || undefined, error: sum ? null : 'Transcribed, but the AI summary was unavailable',
                },
            });

            if (sum?.insights.followUp) await createSuggestedFollowUp(interactionId, it, sum.insights.followUp, sum.summary);
        } catch (e: any) {
            await prisma.callTranscript.update({ where: { interactionId }, data: { status: 'failed', error: String(e.message || e).slice(0, 300) } }).catch(() => {});
        }
    } catch (e) {
        console.error('[callIntelligence] processInteraction error', (e as Error).message);
    }
}

async function createSuggestedFollowUp(
    interactionId: string,
    it: { organisationId: string | null; leadId: string | null; createdById: string | null },
    fu: { subject: string; inDays: number },
    summary: string
) {
    try {
        if (!it.leadId || !it.organisationId) return;
        const settings = await prisma.callSettings.findUnique({ where: { organisationId: it.organisationId }, select: { aiAutoFollowUp: true } });
        if (settings && settings.aiAutoFollowUp === false) return;
        const lead = await prisma.lead.findFirst({ where: { id: it.leadId, organisationId: it.organisationId, isDeleted: false }, select: { assignedToId: true, branchId: true } });
        if (!lead) return;
        const due = new Date(Date.now() + fu.inDays * 86400000);
        if (fu.inDays === 0) due.setTime(Date.now() + 2 * 3600000);
        const created = await prisma.followUp.create({
            data: {
                subject: `[AI] ${fu.subject}`,
                description: `Suggested from the call summary:\n${summary}`,
                dueDate: due,
                leadId: it.leadId,
                assignedToId: lead.assignedToId || it.createdById || undefined,
                createdById: it.createdById || undefined,
                organisationId: it.organisationId,
                branchId: lead.branchId || undefined,
                priority: 'medium',
            },
        });
        await prisma.callTranscript.update({ where: { interactionId }, data: { followUpId: created.id } });
    } catch (e) {
        console.warn('[callIntelligence] follow-up create failed', (e as Error).message);
    }
}

// ─── Queue (one at a time so the API server is never starved) ───────────────

const queue: string[] = [];
const queued = new Set<string>();
let running = false;

export function enqueueInteraction(interactionId: string) {
    if (queued.has(interactionId)) return;
    queued.add(interactionId);
    queue.push(interactionId);
    void drain();
}

async function drain() {
    if (running) return;
    running = true;
    try {
        while (queue.length) {
            const id = queue.shift()!;
            try { await processInteraction(id); } finally { queued.delete(id); }
        }
    } finally { running = false; }
}

/** Called from cron: picks up recordings from the last 3 days that have no transcript yet. */
export async function sweepPending(limit = 15) {
    // a crash/restart mid-processing leaves rows stuck on 'processing' - release them
    await prisma.callTranscript.updateMany({ where: { status: 'processing', updatedAt: { lt: new Date(Date.now() - 15 * 60000) } }, data: { status: 'failed', error: 'Interrupted - will retry' } });
    const orgs = await prisma.callSettings.findMany({ where: { aiTranscriptionEnabled: true }, select: { organisationId: true } });
    if (!orgs.length) return;
    const since = new Date(Date.now() - 3 * 86400000);
    const candidates = await prisma.interaction.findMany({
        where: {
            organisationId: { in: orgs.map((o) => o.organisationId) },
            type: 'call', isDeleted: false, date: { gte: since },
            OR: [{ recordingUrl: { not: null } }, { documentId: { not: null } }],
        },
        orderBy: { date: 'desc' },
        take: 200,
        select: { id: true },
    });
    if (!candidates.length) return;
    const done = await prisma.callTranscript.findMany({
        where: { interactionId: { in: candidates.map((c) => c.id) }, OR: [{ status: { in: ['done', 'skipped', 'processing'] } }, { status: 'failed', attempts: { gte: MAX_ATTEMPTS } }] },
        select: { interactionId: true },
    });
    const skip = new Set(done.map((d) => d.interactionId));
    candidates.filter((c) => !skip.has(c.id)).slice(0, limit).forEach((c) => enqueueInteraction(c.id));
}
