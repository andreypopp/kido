/** Marks the code of a `transact()` callback, where the outer objects refuse work. */
export type Guard = {
  /** True, or the text with which the outer objects refuse work. */
  inside(): boolean | string;
  enter<T>(work: (close: () => void) => T, reason?: string): T;
  /** Runs `work` outside each callback. */
  outside<T>(work: () => T): T;
};

export function refuseInside(guard: Guard | undefined, text: string) {
  const inside = guard?.inside();
  if (inside) throw new Error(typeof inside === "string" ? inside : text);
}
