export class RpcError extends Error {
  readonly data: unknown;

  constructor(message: string, data?: unknown) {
    super(message);
    this.data = data;
  }
}

export type Upload = {
  readonly name?: string;
  readonly type: string;
  readonly size: number;
  stream(): ReadableStream<Uint8Array>;
};

export const voicePaths = { context: "/@rpc/@voice/context", request: "/@rpc/@voice/request" };
