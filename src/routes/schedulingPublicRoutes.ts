import express from 'express';
import rateLimit from 'express-rate-limit';
import * as c from '../controllers/schedulingPublicController';

const router = express.Router();

const readLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, message: { message: 'Too many requests, slow down.' } });
const writeLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { message: 'Too many booking attempts, try again later.' } });

// Booking management by secret token (declared before the :hostSlug routes)
router.get('/booking/:token', readLimiter, c.getBooking);
router.post('/booking/:token/cancel', writeLimiter, c.cancelByToken);
router.post('/booking/:token/reschedule', writeLimiter, c.rescheduleByToken);

router.get('/:hostSlug', readLimiter, c.getHost);
router.get('/:hostSlug/:eventSlug', readLimiter, c.getEventType);
router.get('/:hostSlug/:eventSlug/slots', readLimiter, c.getSlots);
router.post('/:hostSlug/:eventSlug/book', writeLimiter, c.book);

export default router;
