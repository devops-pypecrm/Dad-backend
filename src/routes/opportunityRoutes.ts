import express from 'express';
import {
    getOpportunities,
    createOpportunity,
    getOpportunityById,
    updateOpportunity,
    deleteOpportunity,
    getPendingLostApprovals,
    approveLostOpportunity,
    rejectLostOpportunity,
} from '../controllers/opportunityController';
import { protect } from '../middleware/authMiddleware';

const router = express.Router();

router.get('/', protect, getOpportunities);
router.get('/lost-approvals', protect, getPendingLostApprovals);
router.post('/', protect, createOpportunity);
router.get('/:id', protect, getOpportunityById);
router.put('/:id', protect, updateOpportunity);
router.post('/:id/approve-lost', protect, approveLostOpportunity);
router.post('/:id/reject-lost', protect, rejectLostOpportunity);
router.delete('/:id', protect, deleteOpportunity);

export default router;
