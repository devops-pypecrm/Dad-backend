import express from 'express';
import { protect } from '../middleware/authMiddleware';
import * as c from '../controllers/schedulingController';

const router = express.Router();
router.use(protect);

router.get('/profile', c.getProfile);
router.put('/profile', c.updateProfile);

router.get('/event-types', c.listEventTypes);
router.post('/event-types', c.createEventType);
router.put('/event-types/:id', c.updateEventType);
router.delete('/event-types/:id', c.deleteEventType);

router.get('/bookings', c.listBookings);
router.post('/bookings/:id/cancel', c.cancelBooking);
router.post('/bookings/:id/meet-link', c.createBookingMeetLink);

router.get('/google/auth-url', c.googleAuthUrl);
router.post('/google/callback', c.googleCallback);
router.get('/google/status', c.googleStatus);
router.delete('/google', c.googleDisconnect);
router.put('/meet-script', c.meetScriptSave);
router.delete('/meet-script', c.meetScriptRemove);

export default router;
