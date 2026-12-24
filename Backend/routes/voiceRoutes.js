import express from 'express';
import { askVoiceAssistant } from '../controllers/assistantController.js';
import { authenticateToken } from '../middleware/auth.js';

const router = express.Router();

// Direct voice question answering
router.post('/ask', authenticateToken, askVoiceAssistant);

export default router;
