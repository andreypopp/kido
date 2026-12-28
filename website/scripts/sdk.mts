import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import type { ResponseCreateParamsStreaming } from 'openai/resources/responses/responses.js';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { Models, Model, ProviderConfig } from 'koa:extension';

const provider: ProviderConfig = { streamSimple: () => createAssistantMessageEventStream() };

declare const models: Models;
declare const claude: Model<'anthropic-messages'>;
declare const client: Anthropic;
models.complete(claude, { messages: [] }, { client });
// @ts-expect-error An empty object is not an SDK client.
models.complete(claude, { messages: [] }, { client: {} });
declare const broken: Omit<Anthropic, 'get'> & { get: [] };
// @ts-expect-error The public get method must be callable.
models.complete(claude, { messages: [] }, { client: broken });
declare const missingMessages: Omit<Anthropic, 'beta'> & { beta: {} };
// @ts-expect-error The adapter uses beta.messages.create(...).asResponse().
models.complete(claude, { messages: [] }, { client: missingMessages });
declare const missingResponse: Omit<Anthropic, 'beta'> & { beta: { messages: { create(): {} } } };
// @ts-expect-error The returned request must supply asResponse.
models.complete(claude, { messages: [] }, { client: missingResponse });

declare const chat: Model<'openai-completions'>;
declare const choice: OpenAI.Chat.Completions.ChatCompletionToolChoiceOption;
models.complete(chat, { messages: [] }, { toolChoice: choice });
declare const responses: Model<'openai-responses'>;
declare const request: ResponseCreateParamsStreaming;
models.complete(responses, { messages: [] }, { toolChoice: request.tool_choice, serviceTier: request.service_tier });
