import express from 'express';
import { admin, protect } from '../middleware/authMiddleware';
import {
    disconnect, getAgentMappings, getConfig, getStatus, startCall, testConnection, updateAgentMapping, updateConfig,
} from '../controllers/bonvoiceController';

const router = express.Router();

// Any signed-in user
router.get('/status', protect, getStatus);
router.post('/call', protect, startCall);

// Admin-only setup
router.get('/config', protect, admin, getConfig);
router.put('/config', protect, admin, updateConfig);
router.delete('/config', protect, admin, disconnect);
router.post('/test', protect, admin, testConnection);
router.get('/agents', protect, admin, getAgentMappings);
router.put('/agents/:userId', protect, admin, updateAgentMapping);

export default router;
