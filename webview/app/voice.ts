import { checkRegistering } from "./lifecycle.ts";
import { registerVoice } from "./server.ts";

export type VoiceUpdate =
  | { type: "say"; text: string; id?: string }
  | { type: "note"; text: string; id?: string }
  | { type: "location"; location: string };

export type Voice = {
  context(location: string, signal: AbortSignal): AsyncGenerator<string>;
  request(location: string, text: string, signal: AbortSignal): AsyncGenerator<VoiceUpdate>;
};

export function onVoice(voice: Voice): void {
  checkRegistering("onVoice");
  registerVoice(voice);
}
