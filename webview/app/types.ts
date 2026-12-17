export type Upload = {
  readonly name?: string;
  readonly type: string;
  readonly size: number;
  stream(): ReadableStream<Uint8Array>;
};
