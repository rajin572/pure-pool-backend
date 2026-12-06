import { create, state, ref, str, O } from './schema.js';

export const Conversation = create('Conversation', {
  kind: state(['DIRECT', 'GROUP', 'CUSTOMER_SUPPORT', 'AI_SUPPORT'], 'DIRECT'),
  name: String,
  participants: [ref('User')],
  status: state(['OPEN', 'CLOSED'], 'OPEN'),
  handledBy: state(['AI', 'HUMAN'], 'HUMAN'),
  assignedStaffId: ref('User'),
  lastMessageAt: Date,
});

export const Message = create(
  'Message',
  {
    conversationId: ref('Conversation', true),
    senderId: ref('User'),
    source: state(['HUMAN', 'AI', 'SYSTEM'], 'HUMAN'),
    text: str(true),
    attachments: [String],
    readBy: [ref('User')],
  },
  [[{ conversationId: 1, createdAt: 1 }, {}]],
);

export const Notification = create(
  'Notification',
  {
    userId: ref('User', true),
    kind: str(true),
    title: str(true),
    body: String,
    resourceType: String,
    resourceId: O,
    readAt: Date,
  },
  [[{ userId: 1, createdAt: -1 }, {}]],
);
