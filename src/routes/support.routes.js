import { Router } from 'express';
import { z } from 'zod';
import * as controller from '../controllers/support.controller.js';
import { workflowValidation as v } from '../middleware/workflow-validation.js';
import { assetUrl } from '../middleware/validate.js';
import { requiredStr, body, params } from './shared.js';
import { upload } from '../middleware/upload.js';

const router = Router();
router.get('/conversations', controller.conversations);
router.post('/conversations', v.createConversation, controller.createConversation);
router.patch('/conversations/:id', params, v.updateConversation, controller.updateConversation);
router.get('/conversations/:id/messages', params, controller.conversationMessages);
router.post(
  '/conversations/:id/messages',
  params,
  body({ text: requiredStr.max(8000), attachments: z.array(assetUrl).max(4).optional() }),
  controller.sendMessage,
);
router.post('/conversations/:id/read', params, controller.markConversationRead);
router.post('/conversations/:id/handoff', params, controller.handoff);
router.post(
  '/conversations/:id/ai-reply',
  params,
  body({ text: requiredStr.max(3000) }),
  controller.aiReply,
);
router.get('/notifications', controller.notifications);
router.get('/notifications/unread-count', controller.unreadNotificationCount);
router.post('/notifications/read-all', controller.readAllNotifications);
router.patch('/notifications/:id/read', params, controller.readNotification);
router.post('/uploads', upload, controller.storeUploads);
export default router;
