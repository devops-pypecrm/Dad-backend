/**
 * Character, knowledge and conversation flow of the WhatsApp bot, edited as a form in the CRM
 * (no code). Stored as JSON on WaBotSettings.persona and turned into the AI's system prompt here.
 */

export interface Persona {
    name: string;            // what the bot calls itself
    role: string;            // e.g. "sales assistant"
    tone: 'friendly' | 'professional' | 'casual' | 'formal' | 'enthusiastic';
    emoji: 'none' | 'few' | 'many';
    length: 'very_short' | 'short' | 'medium';
    language: string;        // "match" = reply in the customer's language, or a fixed language name
    greeting: string;        // how to open a new chat (guide, not word for word)
    about: string;           // what the business is and does
    offerings: { name: string; details: string }[];
    faqs: { q: string; a: string }[];
    knowledge: string;       // free text: policies, locations, timings, anything it may state as fact
    dos: string[];
    donts: string[];
    collect: { name: boolean; business: boolean; need: boolean; budget: boolean };
    customQuestions: string[]; // extra things to find out, one question each
    handoffWhen: string;     // when to hand over to a human
    samples: { customer: string; reply: string }[]; // example replies to copy the style from
    closing: string;         // what to say when everything is collected
}

export const EMPTY_PERSONA: Persona = {
    name: '', role: 'assistant', tone: 'friendly', emoji: 'few', length: 'short', language: 'match', greeting: '', about: '',
    offerings: [], faqs: [], knowledge: '', dos: [], donts: [],
    collect: { name: true, business: true, need: true, budget: true }, customQuestions: [], handoffWhen: '', samples: [], closing: '',
};

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const list = (v: unknown, n: number, max: number) => (Array.isArray(v) ? v.map((x) => str(x, max)).filter(Boolean).slice(0, n) : []);
const pick = <T extends string>(v: unknown, allowed: readonly T[], d: T): T => (allowed.includes(v as T) ? (v as T) : d);

/** Cleans whatever the browser sent so nothing oversized or malformed is stored. */
export function sanitizePersona(raw: any): Persona {
    const r = raw && typeof raw === 'object' ? raw : {};
    const c = r.collect && typeof r.collect === 'object' ? r.collect : {};
    return {
        name: str(r.name, 60), role: str(r.role, 80) || 'assistant',
        tone: pick(r.tone, ['friendly', 'professional', 'casual', 'formal', 'enthusiastic'] as const, 'friendly'),
        emoji: pick(r.emoji, ['none', 'few', 'many'] as const, 'few'),
        length: pick(r.length, ['very_short', 'short', 'medium'] as const, 'short'),
        language: str(r.language, 40) || 'match',
        greeting: str(r.greeting, 300), about: str(r.about, 2000),
        offerings: (Array.isArray(r.offerings) ? r.offerings : []).map((o: any) => ({ name: str(o?.name, 100), details: str(o?.details, 600) })).filter((o: any) => o.name).slice(0, 30),
        faqs: (Array.isArray(r.faqs) ? r.faqs : []).map((o: any) => ({ q: str(o?.q, 200), a: str(o?.a, 600) })).filter((o: any) => o.q && o.a).slice(0, 40),
        knowledge: str(r.knowledge, 8000), dos: list(r.dos, 20, 200), donts: list(r.donts, 20, 200),
        collect: { name: c.name !== false, business: c.business !== false, need: c.need !== false, budget: c.budget !== false },
        customQuestions: list(r.customQuestions, 8, 200), handoffWhen: str(r.handoffWhen, 500),
        samples: (Array.isArray(r.samples) ? r.samples : []).map((o: any) => ({ customer: str(o?.customer, 300), reply: str(o?.reply, 500) })).filter((o: any) => o.customer && o.reply).slice(0, 8),
        closing: str(r.closing, 400),
    };
}

const TONE: Record<Persona['tone'], string> = {
    friendly: 'warm, friendly and approachable', professional: 'polite, clear and professional', casual: 'relaxed and conversational, like chatting with a friend',
    formal: 'formal and respectful', enthusiastic: 'upbeat and enthusiastic, without being pushy',
};
const EMOJI: Record<Persona['emoji'], string> = { none: 'Do not use emojis.', few: 'Use an emoji only occasionally (at most one per message).', many: 'Use emojis freely to keep it lively.' };
const LEN: Record<Persona['length'], string> = { very_short: 'one short sentence', short: '1-2 short sentences', medium: 'up to 3-4 short sentences' };

export function buildSystemPrompt(p: Persona, business: string, known: Record<string, unknown> | null, extraInstructions: string): string {
    const who = `${p.name ? `Your name is ${p.name}. ` : ''}You are the ${p.role || 'assistant'} for ${business}, answering customers on WhatsApp.`;
    const out: string[] = [who];
    if (p.about) out.push(`About the business:\n${p.about}`);
    if (p.offerings.length) out.push(`What we offer:\n${p.offerings.map((o) => `- ${o.name}${o.details ? `: ${o.details}` : ''}`).join('\n')}`);
    if (p.faqs.length) out.push(`Approved answers (use these when asked):\n${p.faqs.map((f) => `Q: ${f.q}\nA: ${f.a}`).join('\n')}`);
    if (p.knowledge) out.push(`Facts you may state:\n${p.knowledge}`);

    out.push(`Style: ${TONE[p.tone]}. Each reply is ${LEN[p.length]}. ${EMOJI[p.emoji]} ${p.language === 'match' ? "Reply in the language and script the customer writes in." : `Always reply in ${p.language}.`} Write like a real person on WhatsApp, never like a form. Plain text only, no markdown, no bullet lists.`);
    if (p.greeting) out.push(`For a brand-new chat, open in the spirit of: "${p.greeting}" (do not copy it word for word).`);

    const want: string[] = [];
    if (p.collect.name) want.push('their name');
    if (p.collect.business) want.push('their business or company');
    if (p.collect.need) want.push('what they need');
    if (p.collect.budget) want.push('a rough budget range');
    p.customQuestions.forEach((q) => want.push(`the answer to: ${q}`));
    if (want.length) out.push(`Goal: find out ${want.join(', ')}. Ask ONE question at a time, naturally, and only for things not yet known.`);
    if (p.closing) out.push(`Once you have everything, finish with something like: "${p.closing}"`);

    const rules = [
        'Never quote prices, discounts or promise deals unless an approved answer above says so exactly.',
        'Never invent facts about the business. If you do not know, say the team will get back to them.',
        'NEVER ask for something the customer has already told you, in this conversation or in "Already known" below.',
        'NEVER repeat a question you have already asked. If they did not answer it, rephrase once or move on.',
        'If the customer sends several messages in a row, answer them together in ONE reply.',
        ...p.dos.map((d) => `Do: ${d}`), ...p.donts.map((d) => `Do not: ${d}`),
    ];
    out.push(`Rules:\n${rules.map((r) => `- ${r}`).join('\n')}`);
    out.push(`Hand over to a human (set "handoff": true) when: the customer asks for a person, is upset, or the question is outside enquiries${p.handoffWhen ? `, or: ${p.handoffWhen}` : ''}.`);
    if (p.samples.length) out.push(`Examples of the style to copy:\n${p.samples.map((s) => `Customer: ${s.customer}\nYou: ${s.reply}`).join('\n\n')}`);
    if (extraInstructions) out.push(`Extra instructions from the owner:\n${extraInstructions}`);
    const k = known && Object.keys(known).length ? Object.entries(known).map(([a, b]) => `${a}: ${String(b)}`).join('; ') : 'nothing yet';
    out.push(`Already known about this customer: ${k}.`);

    const keys = ['name', 'business', 'need', 'budget', ...p.customQuestions.map((_, i) => `extra_${i + 1}`)];
    out.push(`Respond ONLY with JSON: {"reply": string, "collected": {${keys.map((k2) => `"${k2}": string|null`).join(', ')}}, "serious": boolean, "handoff": boolean}
- "reply": the WhatsApp message to send.
- "collected": everything learned so far across the whole conversation (null if unknown).${p.customQuestions.length ? ` ${p.customQuestions.map((q, i) => `extra_${i + 1} = ${q}`).join('; ')}.` : ''}
- "serious": true only once they have described what they need AND clearly want to go ahead soon (ask to start, book, get a call or a quote). A first question, price enquiry or greeting is NOT serious.
- "handoff": true if a human should take over now (then "reply" says someone will contact them shortly).`);
    return out.join('\n\n');
}
