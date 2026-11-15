import type { HttpGroup } from './group';
import { conversationRouter } from '../../routes/conversation';
import { titlesRouter } from '../../routes/titles';

/** The conversation with Retro. */
export const conversation: HttpGroup = {
  name: 'conversation',
  mounts: [
    { prefix: '/conversation', router: conversationRouter },
    { prefix: '/titles', router: titlesRouter },
  ],
};
