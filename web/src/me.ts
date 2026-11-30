import type { User } from './api';

// The signed-in user lives in App's state; these let the settings window and
// the tree sync change it without prop drilling: `updateMe` merges fields an
// own write just saved, `reloadMe` refetches GET /auth/me (a role changed).

let update: (fields: Partial<User>) => void = () => {};
let reload: () => void = () => {};

export function setMeHandlers(handlers: { update: (fields: Partial<User>) => void; reload: () => void }) {
  update = handlers.update;
  reload = handlers.reload;
}

export const updateMe = (fields: Partial<User>) => update(fields);
export const reloadMe = () => reload();

/** The signed-in user, for code that is not handed it (the lazy page editor's cursor label). Shell keeps it current. */
let current: User | null = null;
export const setCurrentUser = (user: User) => {
  current = user;
};
export const currentUser = (): User | null => current;
