/** Marks the code of a `transact()` callback, where the outer objects refuse work. */
export type Guard = {
  inside(): boolean;
  enter<T>(work: (close: () => void) => T): T;
  /** Runs `work` outside each callback. */
  outside<T>(work: () => T): T;
};

export function refuseInside(guard: Guard | undefined, text: string) {
  if (guard?.inside()) throw new Error(text);
}
