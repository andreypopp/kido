// The dashboard sets this on the window of a frame before it writes the document of an app.
type Frame = { base: string; reload(): void };
declare global { var __koappFrame: Frame | undefined }

export const appBase = globalThis.__koappFrame?.base ?? "";

export function reload(): void {
  if (globalThis.__koappFrame) globalThis.__koappFrame.reload();
  else location.reload();
}
