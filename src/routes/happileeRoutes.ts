import express from 'express';
import { protect } from '../middleware/authMiddleware';
import { whatsappLimiter } from '../middleware/rateLimiter';
import { requireOrgAdmin } from '../utils/whatsappHttp';
import { requireHappileeFeature } from '../services/whatsAppFeature';
import * as c from '../controllers/happileeController';

const router = express.Router();
router.use(protect, requireHappileeFeature, whatsappLimiter);

// Any user: view templates/log and send a template to a lead they can see.
router.get('/status', c.status as any);
router.get('/templates', c.templates as any);
router.post('/send-template', c.sendTemplate as any);
router.get('/messages', c.messages as any);
router.post('/messages/:id/refresh', c.refreshStatus as any);

// Org admin only: connection, bulk and contact operations.
router.post('/connect', requireOrgAdmin, c.connect as any);
router.delete('/connect', requireOrgAdmin, c.disconnect as any);
router.post('/broadcast', requireOrgAdmin, c.broadcast as any);
router.post('/contacts/sync', requireOrgAdmin, c.syncContacts as any);
router.post('/tags', requireOrgAdmin, c.updateTags as any);

export default router;
