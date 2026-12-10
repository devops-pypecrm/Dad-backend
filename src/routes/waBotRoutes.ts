import express from 'express';
import { protect, admin } from '../middleware/authMiddleware';
import * as c from '../controllers/waBotController';

export const waBotInternalRouter = express.Router();
waBotInternalRouter.use(c.botAuth);
waBotInternalRouter.post('/inbound', c.internalInbound);
waBotInternalRouter.post('/human', c.internalHuman);
waBotInternalRouter.post('/status', c.internalStatus);
waBotInternalRouter.get('/sessions', c.internalSessions);

const router = express.Router();
router.use(protect, admin);
router.get('/settings', c.getSettings);
router.put('/settings', c.updateSettings);
router.post('/acknowledge', c.acknowledgeRisk);
router.post('/connect', c.connect);
router.get('/connection', c.connection);
router.post('/disconnect', c.disconnect);
router.get('/chats', c.listChats);
router.get('/chats/:id/messages', c.chatMessages);
router.post('/chats/:id/pause', c.setChatPaused);
router.post('/chats/:id/resume', c.setChatPaused);
export default router;
