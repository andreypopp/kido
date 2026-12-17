import type { ServerResponse } from 'node:http';

export function respond(response: ServerResponse, status: number, text: string, contentType = "application/json"): void {
  response.writeHead(status, { "Content-Type": contentType });
  response.end(text);
}
