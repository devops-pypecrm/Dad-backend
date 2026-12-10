import express from 'express';
import { protect, admin } from '../middleware/authMiddleware';
import { getSettings, updateSettings, getForInteraction, processCall, search } from '../controllers/callIntelligenceController';

const router = express.Router();
router.get('/settings', protect, getSettings);
router.put('/settings', protect, admin, updateSettings);
router.get('/search', protect, search);
router.get('/interaction/:id', protect, getForInteraction);
router.post('/interaction/:id/process', protect, processCall);
export default router;
