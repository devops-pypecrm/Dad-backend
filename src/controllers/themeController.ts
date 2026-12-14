import { Request, Response } from 'express';
import { prisma } from '../config/prisma';

/** Platform-wide seasonal theme switch, stored as one SystemSetting row (no migration needed). */
const KEY = 'christmas_theme_enabled';
const GROUP = 'appearance';

/** Public (no auth) so the login page can be themed too. Only exposes the boolean. */
export const getThemeFlags = async (_req: Request, res: Response) => {
    try {
        const row = await prisma.systemSetting.findUnique({ where: { key: KEY } });
        res.set('Cache-Control', 'public, max-age=60');
        res.json({ christmas: row?.value === 'true' });
    } catch (error) {
        console.error('Get theme flags error:', error);
        res.json({ christmas: false });
    }
};

/** Super admin only. */
export const setThemeFlags = async (req: Request, res: Response) => {
    try {
        if (!(req as any).user?.isSuperAdmin) {
            return res.status(403).json({ message: 'Access denied' });
        }
        const enabled = req.body?.christmas === true;
        await prisma.systemSetting.upsert({
            where: { key: KEY },
            update: { value: String(enabled), group: GROUP },
            create: { key: KEY, value: String(enabled), group: GROUP },
        });
        res.json({ christmas: enabled });
    } catch (error) {
        console.error('Set theme flags error:', error);
        res.status(500).json({ message: 'Failed to update theme' });
    }
};
