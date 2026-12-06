import * as service from '../services/support.service.js';
import { createController } from '../utils/controller.js';

export const conversations = createController(service.conversations);

export const createConversation = createController(service.createConversation);

export const updateConversation = createController(service.updateConversation);

export const markConversationRead = createController(service.markConversationRead);

export const conversationMessages = createController(service.conversationMessages);

export const sendMessage = createController(service.sendMessage);

export const handoff = createController(service.handoff);

export const aiReply = createController(service.aiReply);

export const storeUploads = createController(service.storeUploads);

export const notifications = createController(service.notifications);

export const unreadNotificationCount = createController(service.unreadNotificationCount);

export const readAllNotifications = createController(service.readAllNotifications);

export const readNotification = createController(service.readNotification);
