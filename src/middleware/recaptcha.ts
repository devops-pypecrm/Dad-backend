import { Request, Response, NextFunction } from 'express';
import axios from 'axios';

/**
 * Google reCAPTCHA v3 (invisible, score-based) for the web login.
 *
 * v3 is used so the web app can show its own PypeCRM-styled "I'm not a robot"
 * check instead of Google's widget (the v2 checkbox can't be restyled).
 *
 * Env:
 *   RECAPTCHA_SITE_KEY    public key (served to the web app via /api/public/recaptcha-config)
 *   RECAPTCHA_SECRET_KEY  secret key (server only)
 *   RECAPTCHA_MIN_SCORE   0..1, default 0.3 (lower = more lenient)
 * With either key unset the check is OFF and logins work exactly as before.
 *
 * Only BROWSER requests are checked. The Flutter apps (Dad-mobile,
 * Dad-call-recorder) call /auth/login with no Origin header and a non-browser
 * User-Agent, and can't run Google's script, so they skip the check — they
 * stay covered only by the normal rate limiter.
 */

export const recaptchaConfig = () => ({
    siteKey: process.env.RECAPTCHA_SITE_KEY || '',
    secret: process.env.RECAPTCHA_SECRET_KEY || '',
    minScore: Number(process.env.RECAPTCHA_MIN_SCORE || 0.3),
});

export const isRecaptchaEnabled = () => {
    const c = recaptchaConfig();
    return !!(c.siteKey && c.secret);
};

const isBrowserRequest = (req: Request) =>
    !!req.headers.origin || /^Mozilla\//.test(String(req.headers['user-agent'] || ''));

export const requireRecaptcha = (expectedAction: string) =>
    async (req: Request, res: Response, next: NextFunction) => {
        if (!isRecaptchaEnabled() || !isBrowserRequest(req)) return next();

        const token = req.body?.recaptchaToken;
        if (!token || typeof token !== 'string') {
            return res.status(400).json({ message: "Please confirm you're not a robot.", code: 'RECAPTCHA_REQUIRED' });
        }

        const { secret, minScore } = recaptchaConfig();
        try {
            const params = new URLSearchParams({ secret, response: token });
            if (req.ip) params.append('remoteip', req.ip);
            const { data } = await axios.post('https://www.google.com/recaptcha/api/siteverify', params.toString(), {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                timeout: 8000,
            });

            const actionOk = !data.action || data.action === expectedAction;
            const scoreOk = typeof data.score !== 'number' || data.score >= minScore;
            if (data.success && actionOk && scoreOk) return next();

            console.warn(`[reCAPTCHA] rejected ${expectedAction} from ${req.ip}: success=${data.success} score=${data.score} action=${data.action} errors=${(data['error-codes'] || []).join(',')}`);
            return res.status(403).json({
                message: 'Security check failed. Please tick "I\'m not a robot" again and retry.',
                code: 'RECAPTCHA_FAILED',
            });
        } catch (err: any) {
            // Google unreachable: don't lock every user out of the CRM — let the
            // login through (password + rate limiter still apply) and log it.
            console.error('[reCAPTCHA] verification request failed, allowing login:', err.message);
            return next();
        }
    };
