import express from 'express';
import multer from 'multer';
import { protect } from '../middleware/authMiddleware';
import { whatsappLimiter } from '../middleware/rateLimiter';
import { requireOrgAdmin } from '../utils/whatsappHttp';
import { requireHappileeFeature } from '../services/whatsAppFeature';
import * as c from '../controllers/happileeController';

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } });
// PUBLIC: called by Happilee's servers. The secret token in the URL identifies the organisation.
router.post('/webhook/:token', c.webhookReceive as any);

router.use(protect, requireHappileeFeature, whatsappLimiter);

// Any user: view templates/log and send a template to a lead they can see.
router.get('/status', c.status as any);
router.get('/templates', c.templates as any);
router.post('/send-template', c.sendTemplate as any);
router.post('/upload', upload.single('file'), c.uploadMedia as any);
router.get('/messages', c.messages as any);
router.post('/messages/:id/refresh', c.refreshStatus as any);

// Org admin only: connection, bulk and contact operations.
router.post('/connect', requireOrgAdmin, c.connect as any);
router.delete('/connect', requireOrgAdmin, c.disconnect as any);
router.get('/webhook', requireOrgAdmin, c.webhookInfo as any);
router.put('/webhook/settings', requireOrgAdmin, c.webhookSettings as any);
router.post('/webhook/rotate', requireOrgAdmin, c.webhookRotate as any);
router.post('/broadcast', requireOrgAdmin, c.broadcast as any);
router.post('/contacts/sync', requireOrgAdmin, c.syncContacts as any);
router.post('/tags', requireOrgAdmin, c.updateTags as any);

export default router;
