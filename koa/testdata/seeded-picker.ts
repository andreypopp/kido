export function seededPicker(seed: number) {
  let random = seed;
  return (limit: number) => {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
    return (random >>> 8) % limit;
  };
}
