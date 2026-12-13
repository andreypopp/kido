export default {
  [Symbol.toPrimitive](): never { throw Error("kodiff: shiki/wasm is not in this build"); },
};
