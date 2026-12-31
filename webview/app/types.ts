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

/** The content type of an answer whose head went before the function ended: the body holds the outcome. */
export const lateType = "application/vnd.koapp.late+json";
