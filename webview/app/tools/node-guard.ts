import { AsyncLocalStorage } from "node:async_hooks";
import type { Guard } from "./guard.ts";

// One store for all services: they wait for the same write lock.
const store = new AsyncLocalStorage<{ open: boolean }>();

export const nodeGuard: Guard = {
  inside: () => store.getStore()?.open === true,
  enter(work) {
    const state = { open: true };
    return store.run(state, () => work(() => { state.open = false; }));
  },
  outside: work => store.exit(work),
};
