import { google } from 'googleapis';
import crypto from 'crypto';
import axios from 'axios';
import prisma from '../config/prisma';
import { decrypt, encrypt } from '../utils/encryption';

/**
 * Free alternative to Google OAuth: the host (or the whole org) deploys a tiny Google Apps Script
 * web app under their own Google account. It creates the Calendar event + Meet link on their behalf.
 * Stored encrypted-secret in User.integrations.meetScript or Organisation.integrations.meetScript.
 */
const SCRIPT_EVENT_PREFIX = 'as:';

async function loadMeetScript(userId: string): Promise<{ url: string; secret: string } | null> {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { integrations: true, organisation: { select: { integrations: true } } } });
    const cfg = (user?.integrations as any)?.meetScript || (user?.organisation?.integrations as any)?.meetScript;
    if (!cfg?.url || !cfg?.secret) return null;
    try { return { url: cfg.url, secret: decrypt(cfg.secret) }; } catch { return null; }
}

async function callMeetScript(cfg: { url: string; secret: string }, body: Record<string, any>) {
    let res;
    try {
        res = await axios.post(cfg.url, { ...body, secret: cfg.secret }, { timeout: 25000, headers: { 'Content-Type': 'text/plain;charset=utf-8' }, maxRedirects: 5 });
    } catch (err: any) {
        const code = err.response?.status;
        if (code === 404) throw new Error('Google could not find that web app URL. Copy the Web app URL again from Deploy → Manage deployments (it must end with /exec).');
        if (code === 401 || code === 403) throw new Error('Google refused access. When deploying, set "Who has access" to Anyone, then redeploy.');
        throw new Error(`Could not reach the script (${code || err.code || err.message}).`);
    }
    if (typeof res.data !== 'object' || res.data === null) {
        throw new Error('The URL did not answer like the script. Set "Who has access" to Anyone (not "Anyone with Google account"), deploy a new version, and use the URL ending in /exec.');
    }
    if (res.data.error === 'unauthorized') throw new Error('The secret does not match the SECRET in the script.');
    if (res.data.error) throw new Error(`Script error: ${res.data.error}`);
    return res.data;
}

// Separate from the Gmail connection on purpose: connecting Calendar must not
// force existing users to re-consent their Gmail send access (and vice versa).
const SCOPES = [
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/userinfo.email',
];

function client() {
    return new google.auth.OAuth2(
        process.env.GOOGLE_CLIENT_ID,
        process.env.GOOGLE_CLIENT_SECRET,
        process.env.GOOGLE_REDIRECT_URI
    );
}

async function loadIntegration(userId: string) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { integrations: true } });
    const integrations = (user?.integrations as Record<string, any>) || {};
    return { integrations, cal: integrations.googleCalendar as any | undefined };
}

async function authedClient(userId: string) {
    const { integrations, cal } = await loadIntegration(userId);
    if (!cal?.connected || !cal.refreshToken) return null;
    const c = client();
    c.setCredentials({
        access_token: cal.accessToken,
        refresh_token: cal.refreshToken,
        expiry_date: cal.expiryDate,
    });
    c.on('tokens', async (t) => {
        try {
            const fresh = await loadIntegration(userId);
            const next = { ...(fresh.cal || cal) };
            if (t.access_token) next.accessToken = t.access_token;
            if (t.expiry_date) next.expiryDate = t.expiry_date;
            if (t.refresh_token) next.refreshToken = t.refresh_token;
            await prisma.user.update({
                where: { id: userId },
                data: { integrations: { ...fresh.integrations, googleCalendar: next } },
            });
        } catch (e) {
            console.warn('[SchedulingGoogle] failed to persist refreshed token', e);
        }
    });
    return c;
}

export const SchedulingGoogleService = {
    isConfigured(): boolean {
        return !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI);
    },

    getAuthUrl(): string {
        return client().generateAuthUrl({
            access_type: 'offline',
            scope: SCOPES,
            prompt: 'consent',
            state: 'gcal', // lets the shared /settings/gmail-callback page route the code here
        });
    },

    async handleCallback(userId: string, code: string): Promise<{ email: string }> {
        const c = client();
        const { tokens } = await c.getToken(code);
        c.setCredentials(tokens);
        const info = await google.oauth2({ version: 'v2', auth: c }).userinfo.get();
        const { integrations, cal } = await loadIntegration(userId);
        const refreshToken = tokens.refresh_token || cal?.refreshToken;
        if (!refreshToken) throw new Error('Google did not return a refresh token');
        integrations.googleCalendar = {
            connected: true,
            email: info.data.email || '',
            accessToken: tokens.access_token,
            refreshToken,
            expiryDate: tokens.expiry_date,
            connectedAt: new Date().toISOString(),
        };
        await prisma.user.update({ where: { id: userId }, data: { integrations } });
        return { email: info.data.email || '' };
    },

    async getStatus(userId: string) {
        const { cal } = await loadIntegration(userId);
        const script = await loadMeetScript(userId);
        return { configured: this.isConfigured(), connected: !!cal?.connected, email: cal?.email || null, scriptConnected: !!script };
    },

    async saveMeetScript(userId: string, organisationId: string, input: { url?: string; secret?: string; shared?: boolean }, isAdmin: boolean) {
        const url = (input.url || '').trim();
        if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(url)) throw new Error('Paste the Web app URL from Apps Script (it starts with https://script.google.com/)');
        if (!input.secret || input.secret.length < 8) throw new Error('Secret must be at least 8 characters');
        const cfg = { url, secret: encrypt(input.secret), updatedAt: new Date().toISOString() };
        // Verify before saving: ask the script for a ping.
        const test = await callMeetScript({ url, secret: input.secret }, { action: 'ping' });
        if (!test?.ok) throw new Error('The script answered but did not confirm. Check the secret matches.');
        if (input.shared) {
            if (!isAdmin) throw new Error('Only an admin can share the script with the whole organisation');
            const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { integrations: true } });
            await prisma.organisation.update({ where: { id: organisationId }, data: { integrations: { ...((org?.integrations as any) || {}), meetScript: cfg } } });
        } else {
            const { integrations } = await loadIntegration(userId);
            integrations.meetScript = cfg;
            await prisma.user.update({ where: { id: userId }, data: { integrations } });
        }
    },

    async removeMeetScript(userId: string, organisationId: string, isAdmin: boolean) {
        const { integrations } = await loadIntegration(userId);
        delete integrations.meetScript;
        await prisma.user.update({ where: { id: userId }, data: { integrations } });
        if (isAdmin) {
            const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { integrations: true } });
            const orgInt = { ...((org?.integrations as any) || {}) };
            if (orgInt.meetScript) { delete orgInt.meetScript; await prisma.organisation.update({ where: { id: organisationId }, data: { integrations: orgInt } }); }
        }
    },

    async disconnect(userId: string) {
        const { integrations } = await loadIntegration(userId);
        delete integrations.googleCalendar;
        await prisma.user.update({ where: { id: userId }, data: { integrations } });
    },

    /** Creates a calendar event with a Google Meet link. Returns null if Calendar isn't connected. */
    async createMeetEvent(userId: string, p: {
        summary: string; description?: string; start: Date; end: Date; attendeeEmail: string; attendeeName?: string;
    }): Promise<{ meetUrl: string | null; eventId: string } | null> {
        const auth = await authedClient(userId);
        if (!auth) {
            const script = await loadMeetScript(userId);
            if (!script) return null;
            const r = await callMeetScript(script, {
                action: 'create', summary: p.summary, description: p.description || '',
                start: p.start.toISOString(), end: p.end.toISOString(),
                attendeeEmail: p.attendeeEmail, attendeeName: p.attendeeName || '',
            });
            return { meetUrl: r.meetUrl || null, eventId: SCRIPT_EVENT_PREFIX + r.eventId };
        }
        const calendar = google.calendar({ version: 'v3', auth });
        const res = await calendar.events.insert({
            calendarId: 'primary',
            conferenceDataVersion: 1,
            sendUpdates: 'none', // our own confirmation email is the one the invitee gets
            requestBody: {
                summary: p.summary,
                description: p.description,
                start: { dateTime: p.start.toISOString() },
                end: { dateTime: p.end.toISOString() },
                attendees: [{ email: p.attendeeEmail, displayName: p.attendeeName }],
                conferenceData: {
                    createRequest: {
                        requestId: crypto.randomUUID(),
                        conferenceSolutionKey: { type: 'hangoutsMeet' },
                    },
                },
            },
        });
        const meetUrl = res.data.hangoutLink
            || res.data.conferenceData?.entryPoints?.find(e => e.entryPointType === 'video')?.uri
            || null;
        return { meetUrl, eventId: res.data.id as string };
    },

    async deleteEvent(userId: string, eventId: string): Promise<void> {
        if (eventId.startsWith(SCRIPT_EVENT_PREFIX)) {
            const script = await loadMeetScript(userId);
            if (script) await callMeetScript(script, { action: 'delete', eventId: eventId.slice(SCRIPT_EVENT_PREFIX.length) });
            return;
        }
        const auth = await authedClient(userId);
        if (!auth) return;
        await google.calendar({ version: 'v3', auth }).events.delete({ calendarId: 'primary', eventId, sendUpdates: 'none' });
    },

    /** Busy ranges from the host's primary Google calendar (empty if not connected / on error). */
    async getBusy(userId: string, from: Date, to: Date): Promise<{ start: Date; end: Date }[]> {
        try {
            const auth = await authedClient(userId);
            if (!auth) {
                const script = await loadMeetScript(userId);
                if (!script) return [];
                const r = await callMeetScript(script, { action: 'busy', from: from.toISOString(), to: to.toISOString() });
                return (r.busy || []).map((b: any) => ({ start: new Date(b.start), end: new Date(b.end) }));
            }
            const res = await google.calendar({ version: 'v3', auth }).freebusy.query({
                requestBody: { timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: 'primary' }] },
            });
            return (res.data.calendars?.primary?.busy || []).map(b => ({ start: new Date(b.start as string), end: new Date(b.end as string) }));
        } catch (e) {
            console.warn('[SchedulingGoogle] freebusy failed', e);
            return [];
        }
    },
};
