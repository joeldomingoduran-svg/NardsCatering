const express = require('express');
const router = express.Router();
const settingsController = require('../Controller/settingsController');
const { requireInternalUser, requireAdmin } = require('../Middleware/authMiddleware');
const upload = require('../Middleware/upload');

router.get('/gcash-qr', settingsController.getGcashQr);
router.post('/gcash-qr', requireInternalUser, requireAdmin, upload.single('qr'), settingsController.setGcashQr);
router.get('/booking-advisory', settingsController.getBookingAdvisory);
router.put('/booking-advisory', requireInternalUser, requireAdmin, settingsController.setBookingAdvisory);
router.get('/expenses', requireInternalUser, requireAdmin, settingsController.listExpenses);
router.post('/expenses', requireInternalUser, requireAdmin, settingsController.createExpense);
router.put('/expenses/:id', requireInternalUser, requireAdmin, settingsController.updateExpense);
router.patch('/expenses/:id/cancel', requireInternalUser, requireAdmin, settingsController.cancelExpense);
router.delete('/expenses/:id', requireInternalUser, requireAdmin, settingsController.deleteExpense);

module.exports = router;
