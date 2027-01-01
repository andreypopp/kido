import { AsyncLocalStorage } from "node:async_hooks";
import type { Guard } from "./guard.ts";

// One store for all services: they wait for the same write lock.
const store = new AsyncLocalStorage<{ open: boolean; reason?: string }>();

export const nodeGuard: Guard = {
  inside() {
    const state = store.getStore();
    return state?.open === true && (state.reason ?? true);
  },
  enter(work, reason) {
    const state = { open: true, reason };
    return store.run(state, () => work(() => { state.open = false; }));
  },
  outside: work => store.exit(work),
};
