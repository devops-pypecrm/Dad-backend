import express from 'express';
import { authUser, registerUser, forgotPassword, resetPassword, getMe, getSessions, revokeSession } from '../controllers/authController';
import { protect } from '../middleware/authMiddleware';

const router = express.Router();

import { authLimiter } from '../middleware/rateLimiter';
import { requireRecaptcha } from '../middleware/recaptcha';

router.post('/login', authLimiter, requireRecaptcha('login'), authUser);
router.post('/register', authLimiter, registerUser);
router.post('/forgot-password', authLimiter, forgotPassword);
router.put('/reset-password/:resetToken', resetPassword);
router.get('/me', protect, getMe);
router.get('/sessions', protect, getSessions);
router.delete('/sessions/:id', protect, revokeSession);

import { initSSO, ssoLogin, ssoCallback } from '../controllers/ssoController';

router.post('/sso/init', initSSO);
router.get('/sso/login/:orgId', ssoLogin);
router.post('/sso/callback/:orgId', ssoCallback);

export default router;
