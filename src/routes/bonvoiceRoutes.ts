import express from 'express';
import { admin, protect } from '../middleware/authMiddleware';
import { requireBonvoiceFeature } from '../services/whatsAppFeature';
import {
    disconnect, getAgentMappings, getCalls, getConfig, getStatus, startCall, testConnection, updateAgentMapping, updateConfig, updateOptions,
} from '../controllers/bonvoiceController';

const router = express.Router();

router.use(protect, requireBonvoiceFeature);

// Any signed-in user of an organisation with the Bonvoice feature
router.get('/status', getStatus);
router.post('/call', startCall);
router.get('/calls', getCalls);

// Admin-only setup
router.get('/config', admin, getConfig);
router.put('/config', admin, updateConfig);
router.put('/options', admin, updateOptions);
router.delete('/config', admin, disconnect);
router.post('/test', admin, testConnection);
router.get('/agents', admin, getAgentMappings);
router.put('/agents/:userId', admin, updateAgentMapping);

export default router;
