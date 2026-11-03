import type { HttpGroup } from './group';
import { conversationRouter } from '../../routes/conversation';

/** The conversation with Retro. */
export const conversation: HttpGroup = {
  name: 'conversation',
  mounts: [
    { prefix: '/conversation', router: conversationRouter },
  ],
};
