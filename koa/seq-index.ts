export type Node = { key: number; weight: number; height: number; count: number; first: number; left?: Node; right?: Node };
export type Order = { root?: Node; visit?: () => void };
const height = (node?: Node) => node?.height ?? 0;
const total = (node?: Node) => node?.count ?? 0;
function measure(node: Node): Node {
  node.height = 1 + Math.max(height(node.left), height(node.right));
  node.count = node.weight + total(node.left) + total(node.right);
  node.first = node.left?.first ?? node.key;
  return node;
}
function rotate(node: Node, child: Node, side: 'left' | 'right'): Node {
  const other = side === 'left' ? 'right' : 'left';
  node[side] = child[other]; child[other] = measure(node);
  return measure(child);
}
function balance(node: Node): Node {
  for (const [side, other] of [['left', 'right'], ['right', 'left']] as const) {
    const child = node[side];
    if (!child || child.height <= height(node[other]) + 1) continue;
    const inner = child[other];
    return rotate(node, inner && inner.height > height(child[side]) ? rotate(child, inner, other) : child, side);
  }
  return measure(node);
}
function makeNode(key: number, weight: number): Node { return { key, weight, height: 1, count: weight, first: key }; }
function changeKey(order: Order, key: number, weightOf: (old: number) => number | undefined): void {
  function update(node: Node | undefined, key: number, weightOf: (old: number) => number | undefined): Node | undefined {
    if (!node) { const weight = weightOf(0); return weight === undefined ? undefined : makeNode(key, weight); }
    if (key < node.key) node.left = update(node.left, key, weightOf);
    else if (key > node.key) node.right = update(node.right, key, weightOf);
    else {
      const weight = weightOf(node.weight);
      if (weight !== undefined) { node.weight = weight; return measure(node); }
      if (!node.left || !node.right) return node.left ?? node.right;
      let next = node.right;
      while (next.left) next = next.left;
      node.key = next.key; node.weight = next.weight;
      node.right = update(node.right, next.key, () => undefined);
    }
    return balance(node);
  }
  order.root = update(order.root, key, weightOf);
}
export function setKey(order: Order, key: number, weight: number | undefined): void { changeKey(order, key, () => weight); }
export function adjustWeight(order: Order, key: number, delta: number): void { changeKey(order, key, old => old + delta || undefined); }
export function buildOrder(order: Order, entries: readonly (readonly [number, number])[]): void {
  function build(low: number, high: number): Node | undefined {
    if (low >= high) return;
    const middle = Math.floor((low + high) / 2), [key, weight] = entries[middle];
    const node = makeNode(key, weight);
    node.left = build(low, middle); node.right = build(middle + 1, high);
    return measure(node);
  }
  order.root = build(0, entries.length);
}
export function seek(order: Order, key: number, direction: 'lower' | 'previous'): number | undefined {
  let node = order.root, found: number | undefined;
  while (node) {
    order.visit?.();
    const before = node.key < key;
    if (before === (direction === 'previous')) found = node.key;
    node = before ? node.right : node.left;
  }
  return found;
}
export function countBefore(order: Order, key: number): number {
  let node = order.root, count = 0;
  while (node) {
    order.visit?.();
    if (node.key >= key) node = node.left;
    else { count += total(node.left) + node.weight; node = node.right; }
  }
  return count;
}
function* ordered(order: Order, from: number, end: number): Generator<Node> {
  function* walk(node?: Node): Generator<Node> {
    if (!node) return;
    order.visit?.();
    if (node.key > from) yield* walk(node.left);
    if (node.key >= from && node.key < end) yield node;
    if (node.key < end) yield* walk(node.right);
  }
  if (from < end) yield* walk(order.root);
}
export function* keys(order: Order, from: number, end: number): Generator<number> {
  for (const node of ordered(order, from, end)) yield node.key;
}
export function* weights(order: Order): Generator<[number, number]> {
  for (const node of ordered(order, -Infinity, Infinity)) yield [node.key, node.weight];
}
export function lowerBound(length: number, value: (index: number) => number, key: number, visit?: () => void): number {
  let low = 0, high = length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    visit?.();
    if (value(middle) < key) low = middle + 1;
    else high = middle;
  }
  return low;
}
