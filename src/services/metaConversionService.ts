import axios from 'axios';
import prisma from '../config/prisma';
import { decrypt } from '../utils/encryption';

interface ConversionEvent {
    eventName: string;
    userData: {
        email?: string | null;
        phone?: string | null;
        firstName?: string | null;
        lastName?: string | null;
        externalId?: string | null;
        leadId?: string | number | null;
        clientUserAgent?: string | null;
        clientIp?: string | null;
    };
    customData?: Record<string, any>;
    eventSourceUrl?: string;
    actionSource?: 'website' | 'system_generated' | 'email' | 'other';
    eventTime?: number;
}

/**
 * Picks which connected Meta account's Pixel ID/token to send Conversions API
 * events through. Orgs can have several connected accounts (`integrations.metaAccounts`)
 * on top of the older single-account `integrations.meta` — prefer whichever account
 * matches the event's branch (so a multi-branch org's CAPI events attribute to the
 * right ad account/pixel), then fall back to the legacy single `meta` object, then
 * to the first connected account that actually has a Pixel ID configured.
 */
function resolveMetaCapiConfig(integrations: any, branchId?: string | null): { pixelId?: string; accessToken?: string; capiToken?: string } {
    const legacy = integrations?.meta;
    const accounts: any[] = Array.isArray(integrations?.metaAccounts) ? integrations.metaAccounts : [];

    if (branchId) {
        const branchMatch = accounts.find((a) => a.branchId === branchId && a.pixelId);
        if (branchMatch) return { pixelId: branchMatch.pixelId, accessToken: branchMatch.accessToken, capiToken: branchMatch.capiToken };
        if (legacy?.branchId === branchId && legacy?.pixelId) {
            return { pixelId: legacy.pixelId, accessToken: legacy.accessToken, capiToken: legacy.capiToken };
        }
    }

    if (legacy?.pixelId) return { pixelId: legacy.pixelId, accessToken: legacy.accessToken, capiToken: legacy.capiToken };

    const anyMatch = accounts.find((a) => a.pixelId);
    if (anyMatch) return { pixelId: anyMatch.pixelId, accessToken: anyMatch.accessToken, capiToken: anyMatch.capiToken };

    return {};
}

interface LeadCapiSnapshot {
    id: string;
    email?: string | null;
    phone?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    branchId?: string | null;
    sourceDetails?: any;
}

function hasAnyMetaCapiConfig(integrations: any): boolean {
    if (!integrations) return false;
    if (integrations.meta?.pixelId && (integrations.meta.capiToken || integrations.meta.accessToken)) return true;
    if (Array.isArray(integrations.metaAccounts)) {
        return integrations.metaAccounts.some((a: any) => a?.pixelId && (a.capiToken || a.accessToken));
    }
    return false;
}

/**
 * Maps any CRM lead status (built-in or org-custom) to a Meta-safe CAPI event name
 * (alphanumeric + underscore, <= 50 chars). Preserves existing down-funnel event names
 * for qualified/converted/lost/rejected, and generates clean `Lead_<Status>` names
 * (resolving org custom-status IDs to their human-readable label) for every other status.
 */
function resolveLeadStatusEvent(status: string, orgLeadStatuses?: any): { eventName: string; statusLabel: string } {
    const normalized = String(status || '').trim().toLowerCase();
    let statusLabel = String(status || '').trim();

    if (Array.isArray(orgLeadStatuses)) {
        const match = orgLeadStatuses.find(
            (s: any) => s && (String(s.id || '').toLowerCase() === normalized || String(s.value || '').toLowerCase() === normalized)
        );
        if (match?.label || match?.name) {
            statusLabel = String(match.label || match.name).trim();
        }
    }

    if (normalized === 'qualified') return { eventName: 'Lead_Qualified', statusLabel };
    if (normalized === 'converted') return { eventName: 'Lead_Converted', statusLabel };
    if (normalized === 'lost' || normalized === 'rejected') return { eventName: 'Lead_Disqualified', statusLabel };
    if (normalized === 'won') return { eventName: 'Lead_Won', statusLabel };

    const words = statusLabel
        .replace(/[^a-zA-Z0-9]+/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());

    if (words.length === 0) {
        return { eventName: 'Lead_Status_Updated', statusLabel: statusLabel || 'Status Updated' };
    }

    const joined = words.join('_');
    const prefixed = /^Lead_/i.test(joined) ? joined : `Lead_${joined}`;
    return { eventName: prefixed.slice(0, 50), statusLabel };
}

export const MetaConversionService = {
    /**
     * Send a CAPI event for any lead status change (built-in or custom status).
     * Accepts either a lead snapshot or a leadId string; exits early without extra
     * DB queries if the organisation has no Meta CAPI pixel/token configured.
     */
    async sendLeadStatusEvent(
        organisationId: string | null | undefined,
        leadOrId: LeadCapiSnapshot | string,
        newStatus: string,
        previousStatus?: string | null
    ) {
        try {
            if (!organisationId || !newStatus || newStatus === previousStatus) return;

            const org = await prisma.organisation.findUnique({
                where: { id: organisationId },
                select: { integrations: true, leadStatuses: true }
            });
            if (!org || !hasAnyMetaCapiConfig(org.integrations)) return;

            const lead: LeadCapiSnapshot | null = typeof leadOrId === 'string'
                ? await prisma.lead.findUnique({
                    where: { id: leadOrId },
                    select: {
                        id: true,
                        email: true,
                        phone: true,
                        firstName: true,
                        lastName: true,
                        branchId: true,
                        sourceDetails: true
                    }
                })
                : leadOrId;

            if (!lead) return;

            const { eventName, statusLabel } = resolveLeadStatusEvent(newStatus, org.leadStatuses);
            const metaLeadId = (lead.sourceDetails as any)?.metaLeadgenId || undefined;

            await this.sendEvent(organisationId, {
                eventName,
                userData: {
                    email: lead.email,
                    phone: lead.phone,
                    firstName: lead.firstName,
                    lastName: lead.lastName,
                    externalId: lead.id,
                    leadId: metaLeadId
                },
                customData: {
                    lead_status: newStatus,
                    lead_status_label: statusLabel,
                    previous_status: previousStatus || undefined
                }
            }, lead.branchId);
        } catch (error: any) {
            console.error('[MetaConversions] Failed to send lead status event:', error.message);
        }
    },

    /**
     * Batched variant of sendLeadStatusEvent for bulk lead status updates.
     */
    async sendLeadStatusEvents(
        organisationId: string,
        leads: Array<LeadCapiSnapshot & { status?: string | null }>,
        newStatus: string
    ) {
        try {
            if (!organisationId || !newStatus || leads.length === 0) return;

            const org = await prisma.organisation.findUnique({
                where: { id: organisationId },
                select: { integrations: true, leadStatuses: true }
            });
            if (!org || !hasAnyMetaCapiConfig(org.integrations)) return;

            const { eventName, statusLabel } = resolveLeadStatusEvent(newStatus, org.leadStatuses);

            // Group by branchId so multi-branch orgs route each lead to its branch's pixel
            const byBranch = new Map<string, ConversionEvent[]>();
            for (const lead of leads) {
                const key = lead.branchId || '';
                const list = byBranch.get(key) || [];
                list.push({
                    eventName,
                    userData: {
                        email: lead.email,
                        phone: lead.phone,
                        firstName: lead.firstName,
                        lastName: lead.lastName,
                        externalId: lead.id,
                        leadId: (lead.sourceDetails as any)?.metaLeadgenId || undefined
                    },
                    customData: {
                        lead_status: newStatus,
                        lead_status_label: statusLabel,
                        previous_status: lead.status || undefined
                    }
                });
                byBranch.set(key, list);
            }

            const CHUNK_SIZE = 500;
            for (const [branchKey, events] of byBranch.entries()) {
                for (let i = 0; i < events.length; i += CHUNK_SIZE) {
                    await this.sendEvent(organisationId, events.slice(i, i + CHUNK_SIZE), branchKey || null);
                }
            }
        } catch (error: any) {
            console.error('[MetaConversions] Failed to send bulk lead status events:', error.message);
        }
    },

    /**
     * Send an event to Meta Conversions API
     */
    async sendEvent(organisationId: string, event: ConversionEvent | ConversionEvent[], branchId?: string | null) {
        try {
            // 1. Get Meta Config (Pixel ID & Access Token)
            const org = await prisma.organisation.findUnique({
                where: { id: organisationId },
                select: { integrations: true }
            });

            if (!org) return;

            const { pixelId, accessToken: encryptedOAuthToken, capiToken: encryptedCapiToken } = resolveMetaCapiConfig(org.integrations, branchId);

            // Prefer the custom CAPI token if provided; otherwise fallback to the OAuth token
            const encryptedToken = encryptedCapiToken || encryptedOAuthToken;

            if (!pixelId || !encryptedToken) {
                console.warn(`[MetaConversions] Org ${organisationId} missing Pixel ID or Access Token`);
                return;
            }

            // Stored tokens are encrypted at rest
            const accessToken = decrypt(encryptedToken);

            const events = Array.isArray(event) ? event : [event];

            // 2. Map and Hash Events
            const data = events.map(evt => {
                const userData: any = {
                    em: evt.userData.email ? [hash(evt.userData.email)] : undefined,
                    // Meta requires `ph` to be digits-only (country code included, no leading
                    // '+', spaces, dashes or parentheses) before hashing - hashing the raw
                    // stored value (which may contain "+91 98765 43210" etc.) produces a hash
                    // that never matches Meta's own normalized hash of the same number,
                    // silently tanking match quality (EMQ) without ever erroring.
                    ph: evt.userData.phone ? [hash(normalizePhone(evt.userData.phone))] : undefined,
                    fn: evt.userData.firstName ? [hash(evt.userData.firstName)] : undefined,
                    ln: evt.userData.lastName ? [hash(evt.userData.lastName)] : undefined,
                    external_id: evt.userData.externalId ? [hash(evt.userData.externalId)] : undefined,
                    lead_id: evt.userData.leadId || undefined,
                    client_user_agent: evt.userData.clientUserAgent,
                    client_ip_address: evt.userData.clientIp,
                };

                return {
                    event_name: evt.eventName || 'Lead',
                    event_time: evt.eventTime || Math.floor(Date.now() / 1000),
                    action_source: evt.actionSource || 'system_generated',
                    user_data: userData,
                    custom_data: {
                        event_source: 'crm',
                        lead_event_source: 'PypeCRM',
                        ...evt.customData
                    },
                    event_source_url: evt.eventSourceUrl,
                    // Lets Meta dedup if the same status-change event is ever sent twice
                    // (e.g. a retried request) rather than double-counting it.
                    event_id: evt.userData.externalId ? `${evt.userData.externalId}-${evt.eventName}` : undefined,
                };
            });

            // 3. Construct Payload
            const payload = { data };

            // 4. Send Request
            // Graph API: POST /<PIXEL_ID>/events
            await axios.post(`https://graph.facebook.com/v18.0/${pixelId}/events`, payload, {
                params: { access_token: accessToken } // Pass here to be safe
            });

            console.log(`[MetaConversions] ${events.length} event(s) sent successfully`);

        } catch (error: any) {
            console.error('[MetaConversions] Failed to send event:', error.response?.data || error.message);
            // Don't throw, just log. We don't want to break the main flow.
        }
    }
};

// Simple SHA256 Hash Helper (using crypto)
import crypto from 'crypto';

function hash(value: string): string {
    if (!value) return '';
    const trimmed = value.trim().toLowerCase();

    // If it's already a 64-char hex string (SHA256 format), return it as is
    if (/^[a-f0-9]{64}$/.test(trimmed)) {
        return trimmed;
    }

    return crypto.createHash('sha256').update(trimmed).digest('hex');
}

// Per Meta's CAPI docs, phone numbers must be stripped to digits-only (with country
// code, no leading '+' / 0 / spaces / dashes) before hashing.
function normalizePhone(phone: string): string {
    return phone.replace(/[^0-9]/g, '');
}
