import type { HttpGroup } from './group';
import { usersRouter } from '../../routes/users';

/** Per-user operations: forget, export, scoping. */
export const users: HttpGroup = {
  name: 'users',
  mounts: [
    { prefix: '/users', router: usersRouter },
  ],
};
