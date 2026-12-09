import express from 'express';
import { admin, protect } from '../middleware/authMiddleware';
import { generalLimiter } from '../middleware/rateLimiter';
import { requireAiInsightsFeature } from '../services/whatsAppFeature';
import * as c from '../controllers/aiInsightsController';

const router = express.Router();
router.use(protect, requireAiInsightsFeature, admin);

router.get('/overview', generalLimiter, c.overview);
router.get('/team', generalLimiter, c.team);
router.get('/pipeline', generalLimiter, c.pipeline);
router.get('/feedback', generalLimiter, c.feedback);
router.get('/recommendations', generalLimiter, c.recommendations);
router.post('/chat', generalLimiter, c.chat);
router.get('/settings', c.getSettings);
router.put('/settings', c.saveSettings);
router.post('/settings/test', c.testSettings);

export default router;
