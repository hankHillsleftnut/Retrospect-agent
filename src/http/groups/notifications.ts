import type { HttpGroup } from './group';
import { notificationsRouter } from '../../routes/notifications';

/** Notification content and preferences. */
export const notifications: HttpGroup = {
  name: 'notifications',
  mounts: [
    { prefix: '/notifications', router: notificationsRouter },
  ],
};
