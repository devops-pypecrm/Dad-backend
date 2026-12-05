import { google } from 'googleapis';
import crypto from 'crypto';
import prisma from '../config/prisma';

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
        return { configured: this.isConfigured(), connected: !!cal?.connected, email: cal?.email || null };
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
        if (!auth) return null;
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
        const auth = await authedClient(userId);
        if (!auth) return;
        await google.calendar({ version: 'v3', auth }).events.delete({ calendarId: 'primary', eventId, sendUpdates: 'none' });
    },

    /** Busy ranges from the host's primary Google calendar (empty if not connected / on error). */
    async getBusy(userId: string, from: Date, to: Date): Promise<{ start: Date; end: Date }[]> {
        try {
            const auth = await authedClient(userId);
            if (!auth) return [];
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
