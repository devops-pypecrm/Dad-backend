/**
 * Platform features that the Super Admin enables per organisation
 * (Super Admin > Feature Settings). To add a feature, add an entry here and gate its
 * routes with `requireFeature(key)`; the Super Admin screen picks it up automatically.
 */
export interface PlatformFeature {
    key: string;
    label: string;
    description: string;
}

export const PLATFORM_FEATURES: PlatformFeature[] = [
    {
        key: 'whatsapp',
        label: 'WhatsApp Business',
        description: 'Team Inbox, templates, campaigns, chatbots & AI agent, auto responder, lead nurturing and the WhatsApp connection. When off, the organisation sees none of it, nothing is sent or received, and queued automations are stopped.'
    },
    {
        key: 'instagram',
        label: 'Instagram',
        description: 'Shared inbox for Instagram DMs, keyword chatbots with a drag-and-drop workflow builder, and Ask-to-Follow comment bots, plus the Instagram connection. When off, the organisation sees none of it and nothing is sent or received.'
    },
    {
        key: 'ai_assistant',
        label: 'AI Assistant Hub',
        description: 'A separate AI section in the sidebar for admins: voice and chat assistant over live CRM data, daily briefing, hot-lead picks, smart message drafting, lead summaries, pipeline forecast and deal-risk alerts, and team coaching. When off, the organisation sees none of it and its endpoints are blocked.'
    },
    {
        key: 'ai_insights',
        label: 'AI Insights',
        description: 'A separate AI Insights section in the sidebar for admins: AI analysis of sales, lead, meeting and activity reports, team performance ranking, stuck deals and idle leads, customer feedback sentiment, smart recommendations and an AI chat over live CRM data. The organisation can use PypeCRM AI or connect its own Gemini, Groq or self-hosted (e.g. Hostinger) AI. When off, the organisation sees none of it and its endpoints are blocked.'
    },
    {
        key: 'happilee',
        label: 'Happilee',
        description: 'A separate Happilee section in the sidebar: connect the organisation\'s Happilee API key, browse templates, send template messages to leads, broadcast to many leads, sync contacts and tags, and a message log with delivery status. When off, the organisation sees none of it and its endpoints are blocked.'
    },
    {
        key: 'bonvoice',
        label: 'Bonvoice',
        description: 'A separate Bonvoice section in the sidebar: connect the organisation\'s own Bonvoice account, call leads with one click (Bonvoice rings the agent, then the customer), and a call log with talk time and recordings. When off, the organisation sees none of it and its endpoints are blocked.'
    },
    {
        key: 'multi_organisation',
        label: 'Multiple Organisations',
        description: 'Lets the organisation\'s admin create and manage additional, fully separate organisations (own leads, branches and users) from one login, and switch between them from the header. New organisations copy this organisation\'s plan and user limit. When off, nothing changes for the account.'
    },
    {
        key: 'workflow_automation',
        label: 'Workflows & Automation',
        description: 'The Workflows and Automation tabs under System in the sidebar, and the workflow automation builder/engine. When off, the organisation does not see either tab.'
    }
];

export const FEATURE_KEYS = PLATFORM_FEATURES.map(f => f.key);
export const isKnownFeature = (key: string) => FEATURE_KEYS.includes(key);
