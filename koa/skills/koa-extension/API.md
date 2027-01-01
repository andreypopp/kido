# Extension API

[Download koa-extension.d.ts](./koa-extension.d.ts)

Save the file next to your extension. Include both files in your TypeScript project. With TypeScript 6 or later installed, you can also check one file directly:

```sh
npx tsc --ignoreConfig \
  --strict --noEmit \
  --module NodeNext \
  --target ES2024 \
  koa-extension.d.ts \
  my-extension.ts
```

The file declares both modules. It does not install code. koa supplies the modules when it runs the extension. You do not need to install pi or a provider SDK. For imports from Node.js, install `@types/node` (tested with version 24) and add `--types node` to the command.

This reference uses pi 1.11.0. If you supply an Anthropic client to `koa.models.stream` or `koa.models.complete`, the file checks its public fields and that its methods are callable. It checks the response method that pi uses, but not the private identity of the SDK class or the full signatures of its methods and services.

## The koa:extension module

Import the names below from `koa:extension`. This includes the exports of pi-durable, with koa’s own `defineTool` and `EntryQuery`. Only the names in the headings are exports. The download also defines the types that the signatures use.

```ts
import { extension } from 'koa:extension';

export default extension(koa => ({
  commands: [{
    name: 'where',
    description: 'Show the working directory',
    async run() { koa.ui.notify(koa.cwd); },
  }],
}));
```

- [Extension and agent](#extension-and-agent)
- [Data of the dashboard](#data-of-the-dashboard)
- [Tools](#tools)
- [Schemas and JSON](#schemas-and-json)
- [Models and providers](#models-and-providers)
- [Hooks and sections](#hooks-and-sections)
- [Documents and transactions](#documents-and-transactions)
- [Entries and transcripts](#entries-and-transcripts)
- [Tasks and signals](#tasks-and-signals)
- [Conversations and input](#conversations-and-input)
- [Runs and compaction](#runs-and-compaction)
- [Sessions and storage](#sessions-and-storage)
- [Harness and registry](#harness-and-registry)
- [Test an extension](#test-an-extension)

### Extension and agent

Export the result of `extension` as the default export. koa calls `create` once for each agent. You can read settings and entries there. Wait until the session opens before you call `commit`, `append`, `compact` or `usage`.

[`extension`](#extension) · [`Command`](#command) · [`EntryQuery`](#entryquery) · [`Koa`](#koa) · [`KoaExtension`](#koaextension) · [`ModelText`](#modeltext) · [`Parts`](#parts) · [`SessionEntry`](#sessionentry) · [`Ui`](#ui)

#### extension

```ts
declare const extension: (
  create: KoaExtension['create'],
  { providers }?: Partial<Pick<KoaExtension, 'providers'>>,
) => KoaExtension;
```

#### Command

```ts
type Command = {
  readonly name: string;
  readonly description: string;
  complete?(prefix: string): Promise<
    {
      value: string;
      label: string;
      description?: string;
    }[]
  >;
  run(args: string, ui: Ui): Promise<void>;
};
```

#### EntryQuery

`stored` returns extension entries and compactions, oldest first. Use `after` for entries after a number, or `ids` to request specific entries.

```ts
type EntryQuery =
  | {
      type: 'stored';
    }
  | {
      type: 'after';
      entry: number;
    }
  | {
      type: 'ids';
      ids: readonly number[];
    };
```

#### Koa

`parent` is the ID of the agent that started this subagent. For a root agent it is `undefined`. `signal` aborts when the agent starts to close.

`append` without text returns the entry number. With text, it queues a message for the next model step. `compact` rejects while the agent works.

```ts
type Koa = {
  readonly id: string;
  readonly parent: string | undefined;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly ui: Ui;
  readonly data: Data;
  readonly models: Models;
  readonly model: Model<Api> | undefined;
  readonly working: boolean;
  settings(key: string): JsonValue | undefined;
  secret(provider: string): Promise<string | undefined>;
  entries(query: EntryQuery): Promise<SessionEntry[]>;
  commit<T>(
    change: (tx: Tx, conversation: ConversationId) => T | Promise<T>,
  ): Promise<T>;
  append(type: string, data: JsonValue): Promise<number>;
  append(type: string, data: JsonValue, text: ModelText): Promise<void>;
  compact(instructions?: string): Promise<void>;
  usage(): Promise<{
    tokens: number | null;
    window: number;
  }>;
};
```

#### KoaExtension

```ts
type KoaExtension = {
  readonly create: (koa: Koa) => Parts | Promise<Parts>;
  readonly providers: Readonly<Record<string, ProviderConfig>>;
};
```

#### ModelText

```ts
type ModelText = string | (TextContent | ImageContent)[];
```

#### Parts

```ts
type Parts = Omit<Extension, 'name' | 'tools'> & {
  readonly tools?: readonly (ToolRegistration & ToolFields)[];
  readonly commands?: readonly Command[];
  annotate?(markdown: string): Promise<JsonValue[]>;
  close?(): Promise<void>;
};
```

#### SessionEntry

```ts
type SessionEntry =
  | SessionMessageEntry
  | ThinkingLevelChangeEntry
  | ModelChangeEntry
  | UsageEntry
  | CodingAgentCompactionEntry
  | BranchSummaryEntry
  | CustomEntry
  | CustomMessageEntry
  | ContextEditEntry
  | LabelEntry
  | SessionInfoEntry;
```

#### Ui

```ts
type Ui = {
  notify(message: string, type?: 'info' | 'warning' | 'error'): void;
  select(
    title: string,
    options: string[],
    opts?: ExtensionUIDialogOptions,
  ): Promise<string | undefined>;
  confirm(
    title: string,
    message: string,
    opts?: ExtensionUIDialogOptions,
  ): Promise<boolean>;
  input(
    title: string,
    placeholder?: string,
    opts?: ExtensionUIDialogOptions,
  ): Promise<string | undefined>;
  editor(title: string, prefill?: string): Promise<string | undefined>;
  setEditorText(text: string): void;
};
```

Related types (not exported):

```ts
interface ExtensionUIDialogOptions {
  signal?: AbortSignal;
  timeout?: number;
  blockedKind?: NonNullable<ProgramStatus['kind']>;
}
```

### Data of the dashboard

`koa.data` reads and changes the data of the `koapp dashboard` of the same ko session and calls its services. `execute` runs one statement, `watch` gives all rows again after each change, `call` calls a tool of a service.

[`Data`](#data) · [`Json`](#json) · [`SqlResult`](#sqlresult) · [`SqlRow`](#sqlrow) · [`SqlValue`](#sqlvalue) · [`SqlWatch`](#sqlwatch)

#### Data

```ts
type Data = {
  execute<R = SqlRow>(
    sql: string,
    params?: readonly SqlValue[],
    options?: {
      signal?: AbortSignal;
    },
  ): Promise<SqlResult<R>>;
  watch<R = SqlRow>(
    sql: string,
    params?: readonly SqlValue[],
    options?: {
      signal?: AbortSignal;
    },
  ): SqlWatch<R>;
  call(
    name: string,
    args: {
      readonly [key: string]: Json;
    },
    options?: {
      signal?: AbortSignal;
    },
  ): Promise<Json>;
};
```

#### Json

```ts
type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | {
      readonly [key: string]: Json;
    };
```

#### SqlResult

```ts
type SqlResult<R = SqlRow> = {
  readonly columns: readonly string[];
  readonly rows: readonly R[];
  readonly rowCount: number;
};
```

#### SqlRow

```ts
type SqlRow = Readonly<Record<string, SqlValue>>;
```

#### SqlValue

```ts
type SqlValue =
  | null
  | boolean
  | number
  | string
  | readonly SqlValue[]
  | {
      readonly [key: string]: SqlValue | undefined;
    };
```

#### SqlWatch

```ts
interface SqlWatch<R = SqlRow> extends AsyncIterable<readonly R[]> {
  close(): Promise<void>;
}
```

### Tools

Use `defineTool` for a tool of koa. It requires `replay` even though `ToolRegistration` alone does not. Use `safe` only if koa can run the call again after a restart. `promptSnippet` and `promptGuidelines` add text to the system prompt.

[`defineTool`](#definetool) · [`NestedCallDoc`](#nestedcalldoc) · [`ToolResultEntry`](#toolresultentry) · [`ToolTask`](#tooltask) · [`NestedCallOptions`](#nestedcalloptions) · [`NestedCallState`](#nestedcallstate) · [`NestedToolCall`](#nestedtoolcall) · [`NestedToolExecutionResult`](#nestedtoolexecutionresult) · [`NestedToolSlot`](#nestedtoolslot) · [`NestedToolSummary`](#nestedtoolsummary) · [`ToolControl`](#toolcontrol) · [`ToolDiagnostic`](#tooldiagnostic) · [`ToolExecutionApi`](#toolexecutionapi) · [`ToolExecutionMode`](#toolexecutionmode) · [`ToolExecutionResult`](#toolexecutionresult) · [`ToolFields`](#toolfields) · [`ToolHookCall`](#toolhookcall) · [`ToolHooks`](#toolhooks) · [`ToolNamespace`](#toolnamespace) · [`ToolOutcome`](#tooloutcome) · [`ToolPark`](#toolpark) · [`ToolRegistration`](#toolregistration) · [`ToolSlot`](#toolslot) · [`ToolTaskCheckpoint`](#tooltaskcheckpoint) · [`ToolTaskInput`](#tooltaskinput) · [`ToolTaskResult`](#tooltaskresult)

#### defineTool

```ts
declare const defineTool: <
  P extends object,
  D extends JsonValue = JsonValue,
  C extends JsonValue = JsonValue,
>(
  tool: ToolRegistration<P, D, C> & ToolFields,
) => ToolRegistration<P, D, C> & ToolFields;
```

#### NestedCallDoc

```ts
declare const NestedCallDoc: TaskDocFamilyToken<NestedCallState, null>;
```

#### ToolResultEntry

```ts
declare const ToolResultEntry: Entry<{
  diagnostics: ToolDiagnostic[];
}>;
```

#### ToolTask

```ts
declare const ToolTask: Task<
  ToolTaskInput,
  ToolTaskCheckpoint,
  ToolTaskResult,
  ToolHooks
>;
```

#### NestedCallOptions

```ts
type NestedCallOptions = {
  readonly key?: string;
  readonly progress?: boolean;
  readonly namespace?: string;
};
```

#### NestedCallState

```ts
type NestedCallState = {
  kind?: 'nested' | 'task';
  taskId?: TaskId;
  result?: ChordJsonRepresentation<NestedToolExecutionResult>;
};
```

#### NestedToolCall

```ts
type NestedToolCall = {
  readonly taskId: TaskId;
  result(context: ChordContext): Promise<NestedToolExecutionResult>;
};
```

#### NestedToolExecutionResult

```ts
type NestedToolExecutionResult = {
  readonly taskId: TaskId;
  readonly structuredOutput?: JsonValue;
  readonly structured?: true;
  readonly isError: boolean;
  readonly details?: JsonValue;
  readonly diagnostics: readonly ToolDiagnostic[];
  readonly usage?: Usage;
  readonly durationMs?: number;
  readonly subject?: JsonObject;
};
```

#### NestedToolSlot

```ts
type NestedToolSlot = SlotProgress & {
  parentCallId: string;
  parentTaskId: TaskId;
  taskId: TaskId;
  arguments: JsonObject;
  summary?: NestedToolSummary;
};
```

#### NestedToolSummary

```ts
type NestedToolSummary = {
  isError: boolean;
  durationMs?: number;
  usage?: ChordJsonRepresentation<Usage>;
  error?: string;
};
```

#### ToolControl

```ts
type ToolControl = {
  readonly addTools?: readonly string[];
  readonly terminate?: boolean;
  readonly handoff?: string;
};
```

#### ToolDiagnostic

```ts
type ToolDiagnostic = {
  readonly severity: 'info' | 'warn' | 'error';
  readonly message: string;
  readonly code?: string;
};
```

#### ToolExecutionApi

```ts
interface ToolExecutionApi<
  TDetails extends JsonValue = JsonValue,
  C extends JsonValue = JsonValue,
>
  extends DocumentObserver, DocumentReader {
  readonly taskId: TaskId;
  readonly conversationId: ConversationId;
  readonly callId: string;
  readonly wake: WakeReason | undefined;
  readonly checkpoint: C | undefined;
  readonly registry: RegistrySnapshot;
  agent(context: ChordContext): Promise<Agent>;
  readonly models: Models;
  readonly env: ExecutionEnv | undefined;
  now(): number;
  output(chunk: string | Uint8Array, skipped?: ShellOutputSkip): void;
  readonly outputWindow: ShellOutputWindow | undefined;
  retainedOutput(): {
    readonly text: string;
    readonly truncated: boolean;
  };
  diagnostic(diagnostic: ToolDiagnostic): void;
  details(value: TDetails, context: ChordContext): Promise<void>;
  commit<T>(
    change: (tx: Tx) => T | Promise<T>,
    context: ChordContext,
    options?: CommitOptions,
  ): Promise<T>;
  memo<T extends JsonValue>(
    name: string,
    context: ChordContext,
  ): Promise<T | undefined>;
  memo<T extends JsonValue>(
    name: string,
    candidate: T,
    context: ChordContext,
  ): Promise<T>;
  readSignal<T>(
    token: SignalToken<T>,
    key: string,
    context: ChordContext,
  ): Promise<SignalState<T> | undefined>;
  createTask<
    I,
    S extends {
      phase: string;
    },
    R,
    H extends object,
  >(
    task: Task<I, S, R, H>,
    input: I,
    options: Omit<TaskOptions, 'conversationId'> & {
      readonly key?: string;
    },
    context: ChordContext,
  ): Promise<TaskId<R>>;
  getTask<R>(
    id: TaskId<R>,
    context: ChordContext,
  ): Promise<TaskRecord<JsonValue, JsonValue, R> | undefined>;
  waitForTask<R>(
    id: TaskId<R>,
    context: ChordContext,
  ): Promise<SettledTask<R>>;
  conversation(
    id: ConversationId,
    context: ChordContext,
  ): Promise<ConversationHandle | undefined>;
  executeTool(
    name: string,
    args: JsonObject,
    context: ChordContext,
    options?: NestedCallOptions & {
      readonly wait?: true;
    },
  ): Promise<NestedToolExecutionResult>;
  executeTool(
    name: string,
    args: JsonObject,
    context: ChordContext,
    options: NestedCallOptions & {
      readonly wait: false;
    },
  ): Promise<NestedToolCall>;
}
```

#### ToolExecutionMode

```ts
type ToolExecutionMode = 'parallel' | 'sequential';
```

#### ToolExecutionResult

```ts
type ToolExecutionResult<TDetails extends JsonValue = JsonValue> = {
  readonly output?: ToolResultMessage['content'];
  readonly structuredOutput?: JsonValue;
  readonly isError?: boolean;
  readonly details?: TDetails;
  readonly diagnostics?: readonly ToolDiagnostic[];
  readonly usage?: Usage;
  readonly control?: ToolControl;
  readonly kind?: never;
};
```

#### ToolFields

```ts
type ToolFields = {
  readonly replay: 'safe' | 'unsafe';
  readonly promptSnippet?: string;
  readonly promptGuidelines?: readonly string[];
};
```

#### ToolHookCall

```ts
type ToolHookCall = ToolCall & {
  readonly parent?: {
    readonly taskId: TaskId;
    readonly callId: string;
  };
};
```

#### ToolHooks

```ts
interface ToolHooks {
  beforeTool(
    call: ToolHookCall,
    api: HookApi,
    context: ChordContext,
  ): HookResult<{
    readonly arguments?: JsonObject;
    readonly block?: string;
    readonly sleep?: GateSleep;
  }>;
  afterTool(
    call: ToolHookCall,
    result: ToolExecutionResult,
    api: HookApi,
    context: ChordContext,
  ): HookResult<ToolExecutionResult>;
}
```

#### ToolNamespace

```ts
type ToolNamespace = {
  readonly name: string;
  readonly description: string;
  readonly instructions?: string;
  readonly pending?: boolean;
};
```

#### ToolOutcome

```ts
type ToolOutcome<TDetails extends JsonValue = JsonValue> = {
  readonly structuredOutput: JsonValue | undefined;
  readonly details: TDetails | undefined;
};
```

#### ToolPark

```ts
type ToolPark<C extends JsonValue = JsonValue> = NoResultFields &
  (
    | {
        readonly kind: 'sleep';
        readonly checkpoint?: C;
        readonly until?: number;
        readonly signals?: readonly SignalKey<unknown>[];
      }
    | {
        readonly kind: 'wait';
        readonly checkpoint?: C;
        readonly on: readonly TaskId[];
        readonly policy: JoinPolicy;
      }
  );
```

#### ToolRegistration

```ts
type ToolRegistration<
  TParameters extends object = object,
  TDetails extends JsonValue = JsonValue,
  C extends JsonValue = JsonValue,
> = Tool<TParameters> & {
  readonly namespace?: ToolNamespace;
  readonly replay?: 'safe' | 'unsafe';
  readonly executionMode?: ToolExecutionMode;
  prepareArguments?(args: unknown): ToolArgs<TParameters>;
  readonly structuredOutputSchema?: object;
  subject?(
    args: ToolArgs<TParameters>,
    outcome?: ToolOutcome<TDetails>,
  ): JsonObject;
  readonly callers?: readonly ('model' | 'tools')[];
  readonly deferred?: true;
  readonly outputLimits?: {
    readonly maxBytes?: number;
    readonly maxLines?: number;
    readonly retain?: 'head' | 'tail';
  };
  execute(
    args: ToolArgs<TParameters>,
    api: ToolExecutionApi<TDetails, C>,
    context: ChordContext,
  ): Promise<ToolExecutionResult<TDetails> | ToolPark<C>>;
  cancel?(
    args: ToolArgs<TParameters>,
    api: ToolExecutionApi<TDetails, C>,
    context: ChordContext,
  ): Promise<void>;
};
```

Related types (not exported):

```ts
interface Tool<TParameters extends object = object> {
  name: string;
  description: string;
  parameters: TParameters;
  constrainedSampling?: false | ConstrainedSamplingConfig;
}
type ToolArgs<TParameters> =
  DurableIsAny<TParameters> extends true ? any : Static<TParameters>;
```

#### ToolSlot

```ts
type ToolSlot = SlotProgress & {
  taskId?: TaskId;
  unoffered?: true;
  entry?: EntryId;
};
```

#### ToolTaskCheckpoint

```ts
type ToolTaskCheckpoint =
  | {
      phase: 'call';
    }
  | {
      phase: 'execute';
      arguments: JsonObject;
      replay: 'safe' | 'unsafe';
      wake?: WakeReason;
      checkpoint?: JsonValue;
      tool?: string;
    }
  | {
      phase: 'parked';
      arguments: JsonObject;
      replay: 'safe' | 'unsafe';
      checkpoint?: JsonValue;
      tool?: string;
    };
```

#### ToolTaskInput

```ts
type ToolTaskInput =
  | {
      kind: 'model';
      assistant: EntryId;
      callId: string;
      unoffered?: true;
    }
  | {
      kind: 'nested';
      parent: TaskId;
      parentCallId: string;
      key: string;
      call: ToolCall;
      progress?: false;
      namespace?: string;
    };
```

#### ToolTaskResult

```ts
type ToolTaskResult =
  | {
      kind: 'model';
      entryId: EntryId;
      control?: ToolControl;
    }
  | {
      kind: 'nested';
    };
```

### Schemas and JSON

Use `obj` for the parameters of a tool. `Static<typeof schema>` gives the TypeScript type of a value that the schema accepts.

[`arr`](#arr) · [`bool`](#bool) · [`int`](#int) · [`num`](#num) · [`obj`](#obj) · [`oneOf`](#oneof) · [`opt`](#opt) · [`str`](#str) · [`StringEnum`](#stringenum) · [`JsonObject`](#jsonobject) · [`JsonValue`](#jsonvalue) · [`Static`](#static)

#### arr

```ts
declare function arr<T>(
  items: Schema<T>,
  options?: Annotations<T[]> & {
    readonly minItems?: number;
    readonly maxItems?: number;
    readonly uniqueItems?: boolean;
  },
): Schema<T[]>;
```

#### bool

```ts
declare function bool(options?: Annotations<boolean>): Schema<boolean>;
```

#### int

```ts
declare function int(
  options?: Annotations<number> & NumberBounds,
): Schema<number>;
```

#### num

```ts
declare function num(
  options?: Annotations<number> & NumberBounds,
): Schema<number>;
```

#### obj

```ts
declare function obj<const P extends Properties>(
  properties: P,
  options?: Annotations<StaticObject<P>> & {
    readonly open?: boolean;
  },
): Schema<StaticObject<P>>;
```

Related types (not exported):

```ts
type Properties = {
  readonly [name: string]: Schema | Optional;
};
type Schema<T = unknown> = {
  readonly [keyword: string]: unknown;
} & {
  readonly [STATIC]?: T;
};
interface Annotations<T = unknown> {
  readonly title?: string;
  readonly description?: string;
  readonly examples?: readonly T[];
  readonly deprecated?: boolean;
  readonly default?: T;
}
```

#### oneOf

```ts
declare function oneOf<
  const V extends readonly (string | number | boolean | null)[],
>(values: V, options?: Annotations<V[number]>): Schema<V[number]>;
```

#### opt

```ts
declare function opt<S extends Schema>(schema: S): Optional<S>;
```

#### str

```ts
declare function str(
  options?: Annotations<string> &
    LengthBounds & {
      readonly pattern?: string;
      readonly format?: string;
    },
): Schema<string>;
```

#### StringEnum

```ts
declare function StringEnum<T extends readonly string[]>(
  values: T,
  options?: {
    description?: string;
    default?: T[number];
  },
): Schema<T[number]>;
```

#### JsonObject

```ts
type JsonObject = {
  [key: string]: JsonValue;
};
```

#### JsonValue

```ts
type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | {
      [key: string]: JsonValue;
    };
```

#### Static

```ts
type Static<S> = S extends
  | {
      readonly '~kind': unknown;
    }
  | {
      readonly '~unsafe': unknown;
    }
  ? TypeBoxStatic<S>
  : S extends {
        readonly [STATIC]?: infer T;
      }
    ? unknown extends T
      ? unknown
      : T
    : unknown;
```

### Models and providers

Use `koa.model` for the selected model and `koa.models` to find and call models. Pass provider configurations in the second argument of `extension`.

[`Api`](#api) · [`ImageContent`](#imagecontent) · [`Model`](#model) · [`ModelRef`](#modelref) · [`Models`](#models) · [`ProviderConfig`](#providerconfig) · [`TextContent`](#textcontent)

#### Api

```ts
type Api = KnownApi | (string & {});
```

#### ImageContent

```ts
interface ImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}
```

#### Model

```ts
interface Model<TApi extends Api> extends BaseModel<TApi> {
  type?: 'chat';
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  promptCache?: ModelPromptCache;
  contextWindow: number;
  maxTokens: number;
  samplingParams?: SamplingParams;
  samplingParamsByThinkingLevel?: SamplingParamsByThinkingLevel;
  compat?: TApi extends 'openai-completions'
    ? OpenAICompletionsCompat
    : TApi extends
          | 'openai-responses'
          | 'azure-openai-responses'
          | 'openai-codex-responses'
      ? OpenAIResponsesCompat
      : TApi extends 'anthropic-messages'
        ? AnthropicMessagesCompat
        : TApi extends 'bedrock-converse-stream'
          ? BedrockCompat
          : TApi extends 'mistral-conversations'
            ? MistralConversationsCompat
            : TApi extends 'google-generative-ai' | 'google-vertex'
              ? GoogleCompat
              : never;
}
```

Related types (not exported):

```ts
interface BaseModel<TApi extends string> {
  id: string;
  name: string;
  api: TApi;
  provider: ProviderId;
  baseUrl: string;
  input: ModelInputModality[];
  inputLimits?: ModelInputLimits;
  cost: ModelCost;
  headers?: Record<string, string>;
  rank?: number;
  label?: string;
}
```

#### ModelRef

```ts
type ModelRef = {
  readonly provider: string;
  readonly modelId: string;
};
```

#### Models

```ts
interface Models {
  getProviders(): readonly Provider[];
  getProvider(id: string): Provider | undefined;
  getModels(provider?: string): readonly Model<Api>[];
  getModel(provider: string, id: string): Model<Api> | undefined;
  getModelsOfType<TType extends ModelType>(
    type: TType,
    provider?: string,
  ): readonly ModelTypeMap[TType][];
  getModelOfType<TType extends ModelType>(
    type: TType,
    provider: string,
    id: string,
  ): ModelTypeMap[TType] | undefined;
  getAllModels(provider?: string): readonly AnyModel[];
  refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult>;
  checkAuth(
    providerId: string,
    options?: AuthOperationOptions,
  ): Promise<AuthCheck | undefined>;
  getAvailable(
    providerId?: string,
    options?: AuthOperationOptions,
  ): Promise<readonly Model<Api>[]>;
  getAvailableOfType<TType extends ModelType>(
    type: TType,
    providerId?: string,
    options?: AuthOperationOptions,
  ): Promise<readonly ModelTypeMap[TType][]>;
  getAllAvailable(
    providerId?: string,
    options?: AuthOperationOptions,
  ): Promise<readonly AnyModel[]>;
  getAuth(
    providerId: string,
    overrides?: AuthResolutionOverrides,
  ): Promise<AuthResult | undefined>;
  getAuth(
    model: AnyModel,
    overrides?: AuthResolutionOverrides,
  ): Promise<AuthResult | undefined>;
  login(
    providerId: string,
    type: AuthType,
    interaction: AuthInteraction,
    options?: LoginOptions,
  ): Promise<AiCredential>;
  logout(providerId: string, options?: AuthOperationOptions): Promise<void>;
  stream<TApi extends Api>(
    model: Model<TApi>,
    context: Context,
    options?: ModelsApiStreamOptions<TApi>,
  ): AssistantMessageEventStream;
  complete<TApi extends Api>(
    model: Model<TApi>,
    context: Context,
    options?: ModelsApiStreamOptions<TApi>,
  ): Promise<AssistantMessage>;
  streamSimple(
    model: Model<Api>,
    context: Context,
    options?: ModelsSimpleStreamOptions,
  ): AssistantMessageEventStream;
  completeSimple(
    model: Model<Api>,
    context: Context,
    options?: ModelsSimpleStreamOptions,
  ): Promise<AssistantMessage>;
  streamDeferred(
    model: Model<Api>,
    handle: DeferredHandle,
    options?: ModelsDeferredFetchOptions,
  ): AssistantMessageEventStream;
  fetchDeferred(
    model: Model<Api>,
    handle: DeferredHandle,
    options?: ModelsDeferredFetchOptions,
  ): Promise<AssistantMessage>;
  cancelDeferred(
    model: Model<Api>,
    handle: DeferredHandle,
    options?: ModelsDeferredCancelOptions,
  ): Promise<void>;
  generateImages(
    model: ImageModel<ImageApi>,
    context: ImagesContext,
    options?: ModelsImagesOptions,
  ): Promise<AssistantImages>;
  classify(
    model: ClassifierModel<ClassifierApi>,
    context: ClassifierContext,
    options?: ModelsClassifierOptions,
  ): Promise<ClassifierResult>;
}
```

Related types (not exported):

```ts
type ModelsApiStreamOptions<TApi extends Api> = ApiStreamOptions<TApi> &
  ModelsRequestTransforms;
type ModelsSimpleStreamOptions = SimpleStreamOptions &
  ModelsRequestTransforms;
interface ModelsRequestTransforms {
  transformHeaders?: (
    headers: ProviderHeaders,
  ) => ProviderHeaders | Promise<ProviderHeaders>;
}
type ApiStreamOptions<TApi extends Api> = TApi extends keyof ApiOptionsMap
  ? ApiOptionsMap[TApi]
  : StreamOptions & Record<string, unknown>;
interface ApiOptionsMap {
  'anthropic-messages': AnthropicOptions;
  'openai-completions': OpenAICompletionsOptions;
  'openai-responses': OpenAIResponsesOptions;
  'openai-codex-responses': OpenAICodexResponsesOptions;
  'azure-openai-responses': AzureOpenAIResponsesOptions;
  'google-generative-ai': GoogleOptions;
  'google-vertex': GoogleVertexOptions;
  'google-interactions': GoogleInteractionsOptions;
  'mistral-conversations': MistralOptions;
  'bedrock-converse-stream': BedrockOptions;
  'pi-messages': PiMessagesOptions;
}
interface SimpleStreamOptions extends StreamOptions {
  toolChoice?: ToolChoice;
  reasoning?: ThinkingLevel;
  deferred?:
    | boolean
    | {
        window?: '15m' | '1h' | '24h';
      };
  thinkingBudgets?: ThinkingBudgets;
}
interface StreamOptions extends ProviderRequestOptions<Model<Api>> {
  onResponse?: (
    response: ProviderResponse,
    model: Model<Api>,
  ) => void | Promise<void>;
  onProviderStreamEvent?: (
    data: unknown,
    model: Model<Api>,
  ) => void | Promise<void>;
  temperature?: number;
  samplingParams?: SamplingParams;
  maxTokens?: number;
  transport?: Transport;
  cacheRetention?: CacheRetention;
  sessionId?: string;
  disableContinuation?: boolean;
  websocketConnectTimeoutMs?: number;
  metadata?: Record<string, unknown>;
}
interface ProviderRequestOptions<TModel = Model<Api>> {
  signal?: AbortSignal;
  telemetry?: TelemetrySpan;
  apiKey?: string;
  fetch?: FetchFunction;
  env?: ProviderEnv;
  onPayload?: (
    payload: unknown,
    model: TModel,
  ) => unknown | undefined | Promise<unknown | undefined>;
  onResponse?: (
    response: ProviderResponse,
    model: TModel,
  ) => void | Promise<void>;
  headers?: ProviderHeaders;
  identity?: ClientIdentity;
  timeoutMs?: number;
  maxRetries?: number;
  maxRetryDelayMs?: number;
}
```

#### ProviderConfig

```ts
interface ProviderConfig {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: Api;
  streamSimple?: (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ) => AssistantMessageEventStream;
  images?: Partial<Record<ImageApi, ProviderImages>>;
  classifiers?: Partial<Record<ClassifierApi, ProviderClassifier>>;
  headers?: Record<string, string>;
  authHeader?: boolean;
  models?: ProviderModelConfig[];
  refreshModels?(
    context: RefreshModelsContext,
  ): Promise<ProviderModelConfig[]>;
  getDefaultModelId?(): string | undefined;
  oauth?: {
    name: string;
    isSubscription?: boolean;
    usesCallbackServer?: boolean;
    login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials>;
    refreshToken(
      credentials: OAuthCredentials,
      signal: AbortSignal,
    ): Promise<OAuthCredentials>;
    getApiKey(credentials: OAuthCredentials): string;
    modifyModels?(
      models: Model<Api>[],
      credentials: OAuthCredentials,
    ): Model<Api>[];
  };
}
```

#### TextContent

```ts
interface TextContent {
  type: 'text';
  text: string;
  textSignature?: string;
}
```

### Hooks and sections

Use `hook` with the task that runs the operation. For example, `hook(ToolTask, handlers)` checks tool calls. `section` adds a named section to the system prompt.

[`defineExtension`](#defineextension) · [`hook`](#hook) · [`hookTask`](#hooktask) · [`section`](#section) · [`wrapSection`](#wrapsection) · [`wrapTool`](#wraptool) · [`AfterFailedRun`](#afterfailedrun) · [`AfterToolsDecision`](#aftertoolsdecision) · [`Extension`](#extension-1) · [`HookApi`](#hookapi) · [`HookRegistration`](#hookregistration) · [`HookResult`](#hookresult) · [`HookRunner`](#hookrunner) · [`HooksOf`](#hooksof) · [`HookTask`](#hooktask-1) · [`PromptSection`](#promptsection) · [`Wrap`](#wrap) · [`YieldDecision`](#yielddecision)

#### defineExtension

```ts
declare function defineExtension<
  Tool extends ToolRegistration = ToolRegistration,
>(extension: Extension<Tool>): Extension<Tool>;
```

#### hook

```ts
declare function hook<K extends AnyTask>(
  task: K,
  handlers: Partial<HooksOf<K>>,
): HookRegistration;
```

#### hookTask

```ts
declare function hookTask<
  I extends JsonValue,
  S extends {
    phase: string;
  },
  R,
  H extends object,
>(task: Task<I, S, R, H>, input: I): HookTask;
```

#### section

```ts
declare function section<Tool extends ToolRegistration = ToolRegistration>(
  key: string,
  render: PromptSection<Tool>['render'],
  options?: {
    readonly tag?: boolean;
  },
): PromptSection<Tool>;
```

#### wrapSection

```ts
declare function wrapSection<
  Tool extends ToolRegistration = ToolRegistration,
>(
  key: string,
  wrapper: (section: PromptSection<Tool>) => PromptSection<Tool>,
): Wrap<Tool>;
```

#### wrapTool

```ts
declare function wrapTool<Tool extends ToolRegistration>(
  tool: Tool,
  wrapper: (tool: Tool) => Tool,
): Wrap<Tool>;
```

#### AfterFailedRun

```ts
type AfterFailedRun = 'keep' | 'continue' | 'withdraw';
```

#### AfterToolsDecision

```ts
type AfterToolsDecision = {
  readonly terminate?: true;
};
```

#### Extension

```ts
interface Extension<Tool extends ToolRegistration = ToolRegistration> {
  readonly name: string;
  readonly namespace?: ToolNamespace;
  readonly namespaces?: readonly ToolNamespace[];
  readonly tools?: readonly Tool[];
  readonly sections?: readonly PromptSection<Tool>[];
  readonly hooks?: readonly HookRegistration[];
  readonly wraps?: readonly Wrap<Tool>[];
  readonly tasks?: readonly AnyTask[];
}
```

#### HookApi

```ts
interface HookApi extends DocumentReader {
  readonly taskId: TaskId;
  readonly conversationId: ConversationId;
  readonly models: Models;
  agent(context: ChordContext): Promise<Agent>;
  memo<T extends JsonValue>(
    name: string,
    context: ChordContext,
  ): Promise<T | undefined>;
  memo<T extends JsonValue>(
    name: string,
    candidate: T,
    context: ChordContext,
  ): Promise<T>;
  readSignal<T>(
    token: SignalToken<T>,
    key: string,
    context: ChordContext,
  ): Promise<SignalState<T> | undefined>;
  now(): number;
  entry(
    id: EntryId,
    context: ChordContext,
  ): Promise<EntryRecord | undefined>;
  entry<D extends JsonValue>(
    token: Entry<D>,
    id: EntryId,
    context: ChordContext,
  ): Promise<TypedEntry<D> | undefined>;
  entries(
    query: Omit<DurableEntryQuery, 'conversationId'>,
    limit: number,
    cursor: Cursor | undefined,
    context: ChordContext,
  ): Promise<Page<EntryRecord, Cursor>>;
}
```

#### HookRegistration

```ts
type HookRegistration = {
  readonly task: string;
  readonly handlers: object;
};
```

#### HookResult

```ts
type HookResult<T> = T | undefined | Promise<T | undefined>;
```

#### HookRunner

```ts
interface HookRunner<H extends object> {
  each<K extends keyof H>(
    name: K,
    invoke: (handler: NonNullable<H[K]>) => void | Promise<void>,
  ): Promise<void>;
}
```

#### HooksOf

```ts
type HooksOf<K> =
  K extends Task<infer _I, infer _S, infer _R, infer H> ? H : never;
```

#### HookTask

```ts
type HookTask = {
  readonly task: AnyTask;
  readonly input: JsonValue;
};
```

#### PromptSection

```ts
type PromptSection<Tool extends ToolRegistration = ToolRegistration> = {
  readonly key: string;
  render(
    input: PromptInput<Tool>,
    context: ChordContext,
  ): string | undefined | Promise<string | undefined>;
  readonly tag?: boolean;
};
```

#### Wrap

```ts
type Wrap<Tool extends ToolRegistration = ToolRegistration> =
  | {
      readonly kind: 'tool';
      readonly tool: string;
      wrap(tool: Tool): Tool;
    }
  | {
      readonly kind: 'section';
      readonly section: string;
      wrap(section: PromptSection<Tool>): PromptSection<Tool>;
    };
```

#### YieldDecision

```ts
type YieldDecision = {
  readonly continue?: UserInput;
};
```

### Documents and transactions

Use `defineDoc` or `defineDocFamily` for state that must survive a restart. Read and change it in the transaction that `koa.commit` supplies.

[`defineDoc`](#definedoc) · [`defineDocFamily`](#definedocfamily) · [`CommitChange`](#commitchange) · [`CommitObservation`](#commitobservation) · [`CommitObserver`](#commitobserver) · [`CommitOptions`](#commitoptions) · [`CommitPersistence`](#commitpersistence) · [`CommitPublication`](#commitpublication) · [`CommitResult`](#commitresult) · [`CommonDocDefinition`](#commondocdefinition) · [`ConversationDocFamilyToken`](#conversationdocfamilytoken) · [`ConversationDocToken`](#conversationdoctoken) · [`DocDefinition`](#docdefinition) · [`DocFamilyDefinition`](#docfamilydefinition) · [`DocFamilyToken`](#docfamilytoken) · [`DocToken`](#doctoken) · [`DocumentAddress`](#documentaddress) · [`DocumentCommitChange`](#documentcommitchange) · [`DocumentContent`](#documentcontent) · [`DocumentCopySource`](#documentcopysource) · [`DocumentCreate`](#documentcreate) · [`DocumentId`](#documentid) · [`DocumentObserver`](#documentobserver) · [`DocumentPoint`](#documentpoint) · [`DocumentQuery`](#documentquery) · [`DocumentReader`](#documentreader) · [`DocumentRecord`](#documentrecord) · [`DocumentSemantics`](#documentsemantics) · [`DocumentWatch`](#documentwatch) · [`LatestConversationSemantics`](#latestconversationsemantics) · [`RewindableConversationDocFamilyToken`](#rewindableconversationdocfamilytoken) · [`RewindableConversationDocToken`](#rewindableconversationdoctoken) · [`RewindableConversationSemantics`](#rewindableconversationsemantics) · [`SessionDocFamilyToken`](#sessiondocfamilytoken) · [`SessionDocToken`](#sessiondoctoken) · [`StoredDocument`](#storeddocument) · [`TableCommitChange`](#tablecommitchange) · [`TaskDocFamilyToken`](#taskdocfamilytoken) · [`TaskDocToken`](#taskdoctoken) · [`Tx`](#tx)

#### defineDoc

```ts
declare function defineDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & {
    readonly scope: 'session';
  },
): SessionDocToken<T>;
declare function defineDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & LatestConversationSemantics,
): ConversationDocToken<T>;
declare function defineDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & RewindableConversationSemantics,
): RewindableConversationDocToken<T>;
declare function defineDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & {
    readonly scope: 'task';
  },
): TaskDocToken<T>;
```

#### defineDocFamily

```ts
declare function defineDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: FamilyInput<T, I> & {
    readonly scope: 'session';
  },
): SessionDocFamilyToken<T, I>;
declare function defineDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: FamilyInput<T, I> & LatestConversationSemantics,
): ConversationDocFamilyToken<T, I>;
declare function defineDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: FamilyInput<T, I> & RewindableConversationSemantics,
): RewindableConversationDocFamilyToken<T, I>;
declare function defineDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: FamilyInput<T, I> & {
    readonly scope: 'task';
  },
): TaskDocFamilyToken<T, I>;
```

#### CommitChange

```ts
type CommitChange = TableCommitChange | DocumentCommitChange;
```

#### CommitObservation

```ts
type CommitObservation = {
  detach(): void;
};
```

#### CommitObserver

```ts
type CommitObserver = {
  advance(publication: CommitPublication, context: ChordContext): void;
  end(end: WatchEnd): void;
};
```

#### CommitOptions

```ts
type CommitOptions = {
  readonly persistence?: CommitPersistence;
};
```

#### CommitPersistence

```ts
type CommitPersistence =
  | {
      readonly kind: 'immediate';
    }
  | {
      readonly kind: 'deferred';
      readonly withinMs?: number;
    };
```

#### CommitPublication

```ts
type CommitPublication = {
  readonly seq: Seq;
  readonly changes: readonly CommitChange[];
};
```

#### CommitResult

```ts
type CommitResult =
  | {
      readonly kind: 'stored';
      readonly stored: number;
    }
  | {
      readonly kind: 'refused';
      readonly stored: number;
      readonly refused: unknown;
    };
```

#### CommonDocDefinition

```ts
type CommonDocDefinition<T extends JsonObject> = {
  readonly kind: string;
  readonly version: number;
  initial(): T;
  migrate?(value: JsonObject, fromVersion: number): T;
  checkpointWhen(
    value: Readonly<T>,
    ops: readonly Op[],
    info: CheckpointInfo,
  ): boolean;
};
```

#### ConversationDocFamilyToken

```ts
type ConversationDocFamilyToken<
  T extends JsonObject,
  I extends JsonValue,
> = DocFamilyToken<
  T,
  I,
  DocFamilyDefinition<T, I> &
    (LatestConversationSemantics | RewindableConversationSemantics)
>;
```

#### ConversationDocToken

```ts
type ConversationDocToken<T extends JsonObject> = DocToken<
  T,
  CommonDocDefinition<T> &
    (LatestConversationSemantics | RewindableConversationSemantics)
>;
```

#### DocDefinition

```ts
type DocDefinition<T extends JsonObject> = CommonDocDefinition<T> &
  DocumentSemantics;
```

#### DocFamilyDefinition

```ts
type DocFamilyDefinition<T extends JsonObject, I extends JsonValue> = Omit<
  CommonDocDefinition<T>,
  'initial'
> &
  DocumentSemantics & {
    readonly family: true;
    initial(seed: I): T;
  };
```

#### DocFamilyToken

```ts
interface DocFamilyToken<
  T extends JsonObject,
  I extends JsonValue,
  D extends DocFamilyDefinition<T, I>,
> {
  readonly definition: D;
  readonly [docType]?: T;
}
```

#### DocToken

```ts
interface DocToken<T extends JsonObject, D extends DocDefinition<T>> {
  readonly definition: D;
  readonly [docType]?: T;
}
```

#### DocumentAddress

```ts
type DocumentAddress = {
  readonly kind: string;
  readonly scope: DocumentRecord['scope'];
  readonly key?: string;
};
```

#### DocumentCommitChange

```ts
type DocumentCommitChange =
  | {
      readonly type: 'document';
      readonly kind: 'change';
      readonly record: DocumentRecord;
      readonly conversationId: ConversationId | undefined;
      readonly version: number;
      readonly value: JsonObject;
      readonly ops: readonly Op[];
    }
  | {
      readonly type: 'document';
      readonly kind: 'retire';
      readonly record: DocumentRecord;
      readonly conversationId: ConversationId | undefined;
    }
  | {
      readonly type: 'document.copy';
      readonly record: DocumentRecord;
      readonly conversationId: ConversationId;
      readonly source: DocumentCopySource;
    };
```

#### DocumentContent

```ts
type DocumentContent =
  | {
      readonly version: number;
      readonly kind: 'base';
      readonly value: JsonObject;
    }
  | {
      readonly version: number;
      readonly kind: 'delta';
      readonly ops: readonly Op[];
    };
```

#### DocumentCopySource

```ts
type DocumentCopySource = {
  readonly id: DocumentId;
  readonly at: DocumentPoint;
};
```

#### DocumentCreate

```ts
type DocumentCreate = DocumentRecord extends infer Record
  ? Record extends DocumentRecord
    ? Omit<Record, 'createdAt' | 'retiredAt'>
    : never
  : never;
```

#### DocumentId

```ts
type DocumentId = Id<'document'>;
```

#### DocumentObserver

```ts
interface DocumentObserver {
  watchDoc<T extends JsonObject>(
    token: SessionDocToken<T>,
    context: ChordContext,
  ): Promise<DocumentWatch<T> | undefined>;
  watchDoc<T extends JsonObject>(
    token: ConversationDocToken<T>,
    conversationId: ConversationId,
    context: ChordContext,
  ): Promise<DocumentWatch<T> | undefined>;
  watchDoc<T extends JsonObject>(
    token: TaskDocToken<T>,
    taskId: TaskId,
    context: ChordContext,
  ): Promise<DocumentWatch<T> | undefined>;
  watchDoc<T extends JsonObject, I extends JsonValue>(
    token: SessionDocFamilyToken<T, I>,
    key: string,
    context: ChordContext,
  ): Promise<DocumentWatch<T> | undefined>;
  watchDoc<T extends JsonObject, I extends JsonValue>(
    token: ConversationDocFamilyToken<T, I>,
    conversationId: ConversationId,
    key: string,
    context: ChordContext,
  ): Promise<DocumentWatch<T> | undefined>;
  watchDoc<T extends JsonObject, I extends JsonValue>(
    token: TaskDocFamilyToken<T, I>,
    taskId: TaskId,
    key: string,
    context: ChordContext,
  ): Promise<DocumentWatch<T> | undefined>;
}
```

#### DocumentPoint

```ts
type DocumentPoint = Seq | 'current';
```

#### DocumentQuery

```ts
type DocumentQuery = {
  readonly scope: DocumentRecord['scope'];
  readonly at: DocumentPoint;
  readonly kind?: string;
};
```

#### DocumentReader

```ts
type DocumentReader = Pick<Session, 'snapshot' | 'snapshotAsOf'>;
```

#### DocumentRecord

```ts
type DocumentRecord = {
  readonly id: DocumentId;
  readonly kind: string;
  readonly key?: string;
  readonly createdAt: Seq;
  readonly retiredAt?: Seq;
} & (
  | {
      readonly scope: {
        readonly kind: 'session';
      };
      readonly history?: never;
      readonly fork?: never;
    }
  | ({
      readonly scope: {
        readonly kind: 'conversation';
        readonly conversationId: ConversationId;
      };
    } & (
      | {
          readonly history: 'latest';
          readonly fork: 'current' | 'initial';
        }
      | {
          readonly history: 'rewindable';
          readonly fork: 'asOf' | 'current' | 'initial';
        }
    ))
  | {
      readonly scope: {
        readonly kind: 'task';
        readonly taskId: TaskId;
      };
      readonly history?: never;
      readonly fork?: never;
    }
);
```

#### DocumentSemantics

```ts
type DocumentSemantics =
  | {
      readonly scope: 'session';
      readonly history?: never;
      readonly fork?: never;
    }
  | LatestConversationSemantics
  | RewindableConversationSemantics
  | {
      readonly scope: 'task';
      readonly history?: never;
      readonly fork?: never;
    };
```

#### DocumentWatch

```ts
type DocumentWatch<T extends JsonObject> = WatchHandle<Readonly<T>>;
```

#### LatestConversationSemantics

```ts
type LatestConversationSemantics = {
  readonly scope: 'conversation';
  readonly history: 'latest';
  readonly fork: 'current' | 'initial';
};
```

#### RewindableConversationDocFamilyToken

```ts
type RewindableConversationDocFamilyToken<
  T extends JsonObject,
  I extends JsonValue,
> = DocFamilyToken<
  T,
  I,
  DocFamilyDefinition<T, I> & RewindableConversationSemantics
>;
```

#### RewindableConversationDocToken

```ts
type RewindableConversationDocToken<T extends JsonObject> = DocToken<
  T,
  CommonDocDefinition<T> & RewindableConversationSemantics
>;
```

#### RewindableConversationSemantics

```ts
type RewindableConversationSemantics = {
  readonly scope: 'conversation';
  readonly history: 'rewindable';
  readonly fork: 'asOf' | 'current' | 'initial';
};
```

#### SessionDocFamilyToken

```ts
type SessionDocFamilyToken<
  T extends JsonObject,
  I extends JsonValue,
> = DocFamilyToken<
  T,
  I,
  DocFamilyDefinition<T, I> & {
    readonly scope: 'session';
  }
>;
```

#### SessionDocToken

```ts
type SessionDocToken<T extends JsonObject> = DocToken<
  T,
  CommonDocDefinition<T> & {
    readonly scope: 'session';
  }
>;
```

#### StoredDocument

```ts
type StoredDocument = {
  readonly record: DocumentRecord;
  readonly version: number;
  readonly value: JsonObject;
  readonly deltasSinceBase: number;
};
```

#### TableCommitChange

```ts
type TableCommitChange = Extract<
  StorageWrite,
  {
    readonly type: 'conversation' | 'entry' | 'task' | 'submission';
  }
>;
```

#### TaskDocFamilyToken

```ts
type TaskDocFamilyToken<
  T extends JsonObject,
  I extends JsonValue,
> = DocFamilyToken<
  T,
  I,
  DocFamilyDefinition<T, I> & {
    readonly scope: 'task';
  }
>;
```

#### TaskDocToken

```ts
type TaskDocToken<T extends JsonObject> = DocToken<
  T,
  CommonDocDefinition<T> & {
    readonly scope: 'task';
  }
>;
```

#### Tx

```ts
interface Tx {
  conversation(id: ConversationId): Promise<ConversationRecord | undefined>;
  entry(id: EntryId): Promise<EntryRecord | undefined>;
  entry<D extends JsonValue>(
    token: Entry<D>,
    id: EntryId,
  ): Promise<TypedEntry<D> | undefined>;
  task(
    id: TaskId,
  ): Promise<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined>;
  scanConversations(
    query: ConversationQuery,
    limit: number,
    cursor?: Cursor,
  ): Promise<Page<ConversationRecord, Cursor>>;
  scanEntries(
    query: DurableEntryQuery,
    limit: number,
    cursor?: Cursor,
  ): Promise<Page<EntryRecord, Cursor>>;
  latestHeadMarker(conversationId: ConversationId): Promise<
    | (EntryRecord & {
        readonly head: EntryId;
      })
    | undefined
  >;
  latestEntryId(
    conversationId: ConversationId,
  ): Promise<EntryId | undefined>;
  scanTasks(
    query: TaskQuery,
    limit: number,
    cursor?: Cursor,
  ): Promise<Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor>>;
  submission(id: SubmissionId): Promise<SubmissionRecord | undefined>;
  submissionByRequest(
    conversationId: ConversationId,
    requestId: string,
  ): Promise<SubmissionRecord | undefined>;
  createConversation(options: {
    readonly ownership: ConversationOwnership;
  }): Promise<ConversationRecord>;
  forkConversation(
    parentConversationId: ConversationId,
    at: EntryId,
    options: {
      readonly ownership: ConversationOwnership;
    },
  ): Promise<ConversationRecord>;
  appendEntry(
    conversationId: ConversationId,
    value: EntryDraft,
  ): Promise<EntryRecord>;
  appendEntry<D extends JsonValue>(
    token: Entry<D>,
    conversationId: ConversationId,
    value: TypedEntryDraft<NoInfer<D>>,
  ): Promise<TypedEntry<D>>;
  createTask<
    I,
    S extends {
      phase: string;
    },
    R,
    H extends object,
  >(
    task: Task<I, S, R, H>,
    input: I,
    options: TaskOptions,
  ): Promise<TaskId<R>>;
  createSubmission(create: SubmissionCreate): Promise<SubmissionRecord>;
  settleSubmission(
    id: SubmissionId,
    settlement: SubmissionSettlement,
  ): void;
  placeSubmission(id: SubmissionId, entry: EntryId): void;
  signal<T>(
    taskId: TaskId,
    token: SignalToken<T>,
    key: string,
    value: T,
  ): Promise<SignalResult>;
  doc<T extends JsonObject>(token: SessionDocToken<T>): Promise<Draft<T>>;
  doc<T extends JsonObject>(
    token: ConversationDocToken<T>,
    conversationId: ConversationId,
  ): Promise<Draft<T>>;
  doc<T extends JsonObject>(
    token: TaskDocToken<T>,
    taskId: TaskId,
  ): Promise<Draft<T>>;
  doc<T extends JsonObject, I extends JsonValue>(
    token: SessionDocFamilyToken<T, I>,
    key: string,
    seed: I,
  ): Promise<Draft<T>>;
  doc<T extends JsonObject, I extends JsonValue>(
    token: ConversationDocFamilyToken<T, I>,
    conversationId: ConversationId,
    key: string,
    seed: I,
  ): Promise<Draft<T>>;
  doc<T extends JsonObject, I extends JsonValue>(
    token: TaskDocFamilyToken<T, I>,
    taskId: TaskId,
    key: string,
    seed: I,
  ): Promise<Draft<T>>;
  retireDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<void>;
  retireDoc<T extends JsonObject>(
    token: ConversationDocToken<T>,
    conversationId: ConversationId,
  ): Promise<void>;
  retireDoc<T extends JsonObject>(
    token: TaskDocToken<T>,
    taskId: TaskId,
  ): Promise<void>;
  retireDoc<T extends JsonObject, I extends JsonValue>(
    token: SessionDocFamilyToken<T, I>,
    key: string,
  ): Promise<void>;
  retireDoc<T extends JsonObject, I extends JsonValue>(
    token: ConversationDocFamilyToken<T, I>,
    conversationId: ConversationId,
    key: string,
  ): Promise<void>;
  retireDoc<T extends JsonObject, I extends JsonValue>(
    token: TaskDocFamilyToken<T, I>,
    taskId: TaskId,
    key: string,
  ): Promise<void>;
}
```

### Entries and transcripts

[`AssistantEntry`](#assistantentry) · [`CompactionEntry`](#compactionentry) · [`ConversationTranscript`](#conversationtranscript) · [`defineEntry`](#defineentry) · [`ResetEntry`](#resetentry) · [`SystemEntry`](#systementry) · [`UserEntry`](#userentry) · [`ContextEdit`](#contextedit) · [`ContextView`](#contextview) · [`ConversationTranscriptOptions`](#conversationtranscriptoptions) · [`Entry`](#entry) · [`EntryDraft`](#entrydraft) · [`EntryId`](#entryid) · [`EntryLoader`](#entryloader) · [`EntryRecord`](#entryrecord) · [`InputEntry`](#inputentry) · [`TranscriptItem`](#transcriptitem) · [`TranscriptView`](#transcriptview) · [`TypedEntry`](#typedentry) · [`TypedEntryDraft`](#typedentrydraft)

#### AssistantEntry

```ts
declare const AssistantEntry: Entry<never>;
```

#### CompactionEntry

```ts
declare const CompactionEntry: Entry<{
  reason: CompactionReason;
}>;
```

#### ConversationTranscript

```ts
declare class ConversationTranscript {
  constructor(load: EntryLoader, options?: ConversationTranscriptOptions);
  get newest(): EntryId | undefined;
  get resume(): ConversationWindow | undefined;
  merge(view: ConversationView): TranscriptView;
  loadEarlier(context: ChordContext): Promise<TranscriptView>;
  fillGap(gap: Gap, context: ChordContext): Promise<TranscriptView>;
}
```

#### defineEntry

```ts
declare function defineEntry<D extends JsonValue = never>(
  kind: string,
): Entry<D>;
```

#### ResetEntry

```ts
declare const ResetEntry: Entry<never>;
```

#### SystemEntry

```ts
declare const SystemEntry: Entry<never>;
```

#### UserEntry

```ts
declare const UserEntry: Entry<never>;
```

#### ContextEdit

```ts
type ContextEdit = {
  readonly target: EntryId;
} & (
  | {
      readonly action: 'omit';
      readonly messages?: never;
    }
  | {
      readonly action: 'replace';
      readonly messages: readonly Message[];
    }
);
```

#### ContextView

```ts
type ContextView = {
  readonly head: EntryRecord | undefined;
  readonly entries: readonly EntryRecord[];
  readonly contributions: readonly (readonly Message[])[];
  readonly messages: readonly Message[];
};
```

#### ConversationTranscriptOptions

```ts
type ConversationTranscriptOptions = {
  readonly pageSize?: number;
};
```

#### Entry

```ts
interface Entry<D extends JsonValue = never> {
  readonly kind: string;
  is(entry: EntryRecord | undefined): entry is TypedEntry<D>;
}
```

#### EntryDraft

```ts
type EntryDraft = Omit<
  EntryRecord,
  'id' | 'conversationId' | 'byTaskId' | 'head'
> & {
  readonly head?: EntryId | 'self';
};
```

#### EntryId

```ts
type EntryId = Id<'entry'>;
```

#### EntryLoader

```ts
type EntryLoader = (
  query: Omit<DurableEntryQuery, 'conversationId'>,
  limit: number,
  context: ChordContext,
) => Promise<Page<EntryRecord, Cursor>>;
```

#### EntryRecord

```ts
type EntryRecord = {
  readonly id: EntryId;
  readonly conversationId: ConversationId;
  readonly kind: string;
  readonly model?: readonly Message[];
  readonly data?: JsonValue;
  readonly head?: EntryId;
  readonly edits?: readonly ContextEdit[];
  readonly byTaskId?: TaskId;
};
```

#### InputEntry

```ts
type InputEntry = {
  readonly kind: string;
  readonly data?: JsonValue;
};
```

#### TranscriptItem

```ts
type TranscriptItem =
  | {
      readonly kind: 'entry';
      readonly entry: EntryRecord;
    }
  | {
      readonly kind: 'gap';
      readonly after: EntryId;
      readonly upTo: EntryId;
    }
  | {
      readonly kind: 'earlier';
    };
```

#### TranscriptView

```ts
type TranscriptView = Omit<ConversationView, 'entries' | 'before'> & {
  readonly items: readonly TranscriptItem[];
};
```

#### TypedEntry

```ts
type TypedEntry<D extends JsonValue> = Omit<EntryRecord, 'data'> &
  ([D] extends [never]
    ? {
        readonly data?: never;
      }
    : {
        readonly data: D;
      });
```

#### TypedEntryDraft

```ts
type TypedEntryDraft<D extends JsonValue> = Omit<
  EntryDraft,
  'kind' | 'data'
> &
  ([D] extends [never]
    ? {
        readonly data?: never;
      }
    : {
        readonly data: D;
      });
```

### Tasks and signals

[`CompactionTask`](#compactiontask) · [`defineSignal`](#definesignal) · [`defineTask`](#definetask) · [`GenerationTask`](#generationtask) · [`AnyTask`](#anytask) · [`BlockedReason`](#blockedreason) · [`CheckpointInfo`](#checkpointinfo) · [`JoinPolicy`](#joinpolicy) · [`NextTaskState`](#nexttaskstate) · [`PhaseHandler`](#phasehandler) · [`ReportTask`](#reporttask) · [`RunningTask`](#runningtask) · [`SetTimer`](#settimer) · [`SettledTask`](#settledtask) · [`SignalDefinition`](#signaldefinition) · [`SignalKey`](#signalkey) · [`SignalResult`](#signalresult) · [`SignalState`](#signalstate) · [`SignalToken`](#signaltoken) · [`Task`](#task) · [`TaskDefinition`](#taskdefinition) · [`TaskGraph`](#taskgraph) · [`TaskGraphNode`](#taskgraphnode) · [`TaskGraphState`](#taskgraphstate) · [`TaskGraphWatch`](#taskgraphwatch) · [`TaskId`](#taskid) · [`TaskInspection`](#taskinspection) · [`TaskOptions`](#taskoptions) · [`TaskOutcome`](#taskoutcome) · [`TaskOutcomeError`](#taskoutcomeerror) · [`TaskOwnership`](#taskownership) · [`TaskQuery`](#taskquery) · [`TaskRecord`](#taskrecord) · [`TaskRuntime`](#taskruntime) · [`TaskState`](#taskstate) · [`Wake`](#wake) · [`WakeReason`](#wakereason)

#### CompactionTask

```ts
declare const CompactionTask: Task<
  CompactionInput,
  CompactionCheckpoint,
  CompactionResult,
  CompactionHooks
>;
```

#### defineSignal

```ts
declare function defineSignal<S extends object>(
  definition: SignalDefinition<S>,
): SignalToken<Static<S>>;
```

#### defineTask

```ts
declare function defineTask<
  I,
  S extends {
    phase: string;
  },
  R,
  H extends object = object,
>(definition: TaskDefinition<I, S, R, H>): Task<I, S, R, H>;
```

#### GenerationTask

```ts
declare const GenerationTask: Task<
  GenerationInput,
  GenerationCheckpoint,
  GenerationResult,
  GenerationHooks
>;
```

#### AnyTask

```ts
type AnyTask = {
  readonly definition: {
    readonly name: string;
    readonly version: number;
    readonly initial: unknown;
    readonly phases: Readonly<Record<string, unknown>>;
    readonly abort: unknown;
    readonly migrate?: unknown;
    readonly hooks?: object;
  };
};
```

#### BlockedReason

```ts
type BlockedReason = 'missing_task' | 'task_too_old' | 'migration_failed';
```

#### CheckpointInfo

```ts
type CheckpointInfo = {
  readonly deltasSinceBase: number;
};
```

#### JoinPolicy

```ts
type JoinPolicy = 'failFast' | 'allSettled' | 'any';
```

#### NextTaskState

```ts
type NextTaskState<S, R> =
  | {
      readonly status: 'running';
      readonly checkpoint: S;
      readonly wake?: never;
      readonly outcome?: never;
    }
  | Extract<
      TaskState<S, R>,
      {
        readonly status: 'waiting' | 'sleeping' | 'terminal';
      }
    >;
```

#### PhaseHandler

```ts
type PhaseHandler<I, P, S, R, H extends object> = (
  task: RunningTask<I, P, R>,
  runtime: TaskRuntime<I, S, R, H>,
  context: ChordContext,
) => Promise<void>;
```

#### ReportTask

```ts
type ReportTask = {
  readonly id: TaskId;
  readonly kind: string;
  readonly conversationId: ConversationId;
};
```

#### RunningTask

```ts
type RunningTask<I, S, R> = TaskRecord<I, S, R> & {
  readonly state: Extract<
    TaskState<S, R>,
    {
      readonly status: 'running';
    }
  >;
};
```

#### SetTimer

```ts
type SetTimer = (
  callback: () => void,
  delayMs: number,
  options: {
    readonly background: boolean;
  },
) => (() => void) | undefined;
```

#### SettledTask

```ts
type SettledTask<R> = TaskRecord<JsonValue, JsonValue, R> & {
  readonly state: Extract<
    TaskState<JsonValue, R>,
    {
      readonly status: 'terminal';
    }
  >;
};
```

#### SignalDefinition

```ts
type SignalDefinition<S extends object> = {
  readonly name: string;
  readonly version: number;
  readonly schema: S;
  readonly migrate?: (value: JsonValue, fromVersion: number) => Static<S>;
};
```

#### SignalKey

```ts
type SignalKey<T> = {
  readonly signal: string;
  readonly key: string;
  readonly '~value'?: T;
};
```

#### SignalResult

```ts
type SignalResult =
  'delivered' | 'duplicate' | 'invalid' | 'closed' | 'not_found';
```

#### SignalState

```ts
type SignalState<T> =
  | {
      readonly kind: 'value';
      readonly value: T;
    }
  | {
      readonly kind: 'expired';
    };
```

#### SignalToken

```ts
interface SignalToken<T> {
  readonly name: string;
  readonly version: number;
  key(key: string): SignalKey<T>;
}
```

#### Task

```ts
interface Task<
  I,
  S extends {
    phase: string;
  },
  R,
  H extends object,
> {
  readonly definition: TaskDefinition<I, S, R, H>;
}
```

#### TaskDefinition

```ts
type TaskDefinition<
  I,
  S extends {
    phase: string;
  },
  R,
  H extends object,
> = {
  readonly name: string;
  readonly version: number;
  initial(input: I): S;
  readonly phases: {
    readonly [P in S['phase']]: PhaseHandler<
      I,
      Extract<
        S,
        {
          phase: P;
        }
      >,
      S,
      R,
      H
    >;
  };
  abort(
    task: RunningTask<I, S, R>,
    runtime: TaskRuntime<I, S, R, H>,
    context: ChordContext,
  ): Promise<void>;
  migrate?(
    input: JsonValue,
    checkpoint: JsonValue,
    fromVersion: number,
  ): {
    input: I;
    checkpoint: S;
  };
  readonly hooks?: H;
};
```

#### TaskGraph

```ts
type TaskGraph = {
  readonly tasks: Readonly<Record<string, TaskGraphNode>>;
};
```

#### TaskGraphNode

```ts
type TaskGraphNode = {
  readonly id: TaskId;
  readonly kind: string;
  readonly conversationId: ConversationId;
  readonly owner?: TaskId;
  readonly background: boolean;
  readonly abortRequested: boolean;
  readonly state: TaskGraphState;
  readonly blocked?: BlockedReason;
  readonly conversations: readonly ConversationId[];
};
```

#### TaskGraphState

```ts
type TaskGraphState =
  | {
      readonly status: 'pending' | 'running';
      readonly phase: string;
    }
  | {
      readonly status: 'waiting';
      readonly phase: string;
      readonly on: readonly TaskId[];
      readonly policy: JoinPolicy;
    }
  | {
      readonly status: 'sleeping';
      readonly phase: string;
      readonly until?: number;
      readonly signals?: readonly {
        readonly signal: string;
        readonly key: string;
      }[];
    }
  | {
      readonly status: 'completing';
      readonly outcome: TaskOutcome<JsonValue>['status'];
    };
```

#### TaskGraphWatch

```ts
type TaskGraphWatch = WatchHandle<TaskGraph>;
```

#### TaskId

```ts
type TaskId<Result = unknown> = Id<'task', Result>;
```

#### TaskInspection

```ts
type TaskInspection = {
  readonly record: TaskRecord<JsonValue, JsonValue, JsonValue>;
  readonly state:
    | {
        readonly kind: 'running';
      }
    | {
        readonly kind: 'pending';
        readonly migrates: boolean;
      }
    | {
        readonly kind: 'waiting';
        readonly on: readonly TaskId[];
      }
    | {
        readonly kind: 'sleeping';
        readonly until?: number;
      }
    | {
        readonly kind: 'completing';
      }
    | {
        readonly kind: 'blocked';
        readonly reason:
          'missing_task' | 'task_too_old' | 'migration_failed';
        readonly error?: unknown;
      };
};
```

#### TaskOptions

```ts
type TaskOptions = {
  readonly trace?: TelemetryCarrier | 'root';
  readonly links?: readonly TelemetryCarrier[];
  readonly ownership: TaskOwnership;
  readonly conversationId?: ConversationId;
  readonly background?: boolean;
  readonly abandonOnRestart?: boolean;
};
```

#### TaskOutcome

```ts
type TaskOutcome<R> =
  | {
      readonly status: 'completed';
      readonly result: R;
      readonly error?: never;
      readonly reason?: never;
    }
  | {
      readonly status: 'failed';
      readonly error: TaskOutcomeError;
      readonly result?: R;
      readonly reason?: never;
    }
  | {
      readonly status: 'aborted';
      readonly reason?: string;
      readonly result?: R;
      readonly error?: never;
    }
  | {
      readonly status: 'orphaned';
      readonly reason: string;
      readonly result?: never;
      readonly error?: never;
    }
  | {
      readonly status: 'faulted';
      readonly error: TaskOutcomeError;
      readonly result?: never;
      readonly reason?: never;
    };
```

#### TaskOutcomeError

```ts
type TaskOutcomeError = {
  readonly message: string;
  readonly detail?: JsonValue;
};
```

#### TaskOwnership

```ts
type TaskOwnership =
  | {
      readonly kind: 'conversation';
    }
  | {
      readonly kind: 'task';
      readonly taskId: TaskId;
    };
```

#### TaskQuery

```ts
type TaskQuery = {
  readonly conversationId?: ConversationId;
  readonly kind?: string;
  readonly status?: TaskState<JsonValue, JsonValue>['status'];
  readonly abortRequested?: boolean;
  readonly background?: boolean;
  readonly order?: ScanOrder;
};
```

#### TaskRecord

```ts
type TaskRecord<I, S, R> = TaskRecordBase<I, R> &
  (
    | {
        readonly state: Extract<
          TaskState<S, R>,
          {
            readonly status: 'pending' | 'running' | 'waiting' | 'sleeping';
          }
        >;
        readonly memos?: Readonly<Record<string, JsonValue>>;
      }
    | {
        readonly state: Extract<
          TaskState<S, R>,
          {
            readonly status: 'completing' | 'terminal';
          }
        >;
        readonly memos?: never;
      }
  );
```

#### TaskRuntime

```ts
interface TaskRuntime<I, S, R, H extends object>
  extends DocumentObserver, DocumentReader {
  readonly taskId: TaskId<R>;
  readonly conversationId: ConversationId;
  readonly signal: AbortSignal;
  readonly registry: RegistrySnapshot;
  agent(context: ChordContext): Promise<Agent>;
  readonly settings: Settings;
  readonly models: Models;
  env(context: ChordContext): Promise<ExecutionEnv | undefined>;
  readonly hooks: HookRunner<H>;
  commit(
    change: (
      tx: Tx,
      current: RunningTask<I, S, R>,
    ) =>
      | NextTaskState<S, R>
      | undefined
      | Promise<NextTaskState<S, R> | undefined>,
    context: ChordContext,
    options?: CommitOptions,
  ): Promise<void>;
  memo<T extends JsonValue>(
    name: string,
    context: ChordContext,
  ): Promise<T | undefined>;
  memo<T extends JsonValue>(
    name: string,
    candidate: T,
    context: ChordContext,
  ): Promise<T>;
  readSignal<T>(
    token: SignalToken<T>,
    key: string,
    context: ChordContext,
  ): Promise<SignalState<T> | undefined>;
  getTask<T>(
    id: TaskId<T>,
    context: ChordContext,
  ): Promise<TaskRecord<JsonValue, JsonValue, T> | undefined>;
  waitForTask<T>(
    id: TaskId<T>,
    context: ChordContext,
  ): Promise<SettledTask<T>>;
  abortOwned(id: TaskId, context: ChordContext): Promise<void>;
  ownedTasks(
    context: ChordContext,
  ): Promise<TaskRecord<JsonValue, JsonValue, JsonValue>[]>;
  outcomes<T>(
    ids: readonly TaskId<T>[],
    context: ChordContext,
  ): Promise<TaskOutcome<T>[]>;
  conversation(
    id: ConversationId,
    context: ChordContext,
  ): Promise<ConversationHandle | undefined>;
  entry(
    id: EntryId,
    context: ChordContext,
  ): Promise<EntryRecord | undefined>;
  entry<D extends JsonValue>(
    token: Entry<D>,
    id: EntryId,
    context: ChordContext,
  ): Promise<TypedEntry<D> | undefined>;
  entries(
    query: Omit<DurableEntryQuery, 'conversationId'>,
    limit: number,
    cursor: Cursor | undefined,
    context: ChordContext,
  ): Promise<Page<EntryRecord, Cursor>>;
  context(
    conversationId: ConversationId,
    context: ChordContext,
    options?: {
      readonly at?: EntryId;
    },
  ): Promise<ContextView>;
  now(): number;
  setTimer(callback: () => void, delayMs: number): () => void;
  report(error: unknown, from?: ReportFrom): void;
  sleepUntil(
    until: number,
    checkpoint: S,
    context: ChordContext,
  ): Promise<void>;
}
```

#### TaskState

```ts
type TaskState<S, R> =
  | {
      readonly status: 'pending';
      readonly checkpoint: S;
      readonly wake?: WakeReason;
      readonly outcome?: never;
    }
  | {
      readonly status: 'running';
      readonly checkpoint: S;
      readonly wake?: WakeReason;
      readonly outcome?: never;
    }
  | {
      readonly status: 'waiting';
      readonly checkpoint: S;
      readonly on: readonly TaskId[];
      readonly policy: JoinPolicy;
      readonly outcome?: never;
    }
  | {
      readonly status: 'sleeping';
      readonly checkpoint: S;
      readonly until?: number;
      readonly signals?: readonly SignalKey<unknown>[];
      readonly outcome?: never;
    }
  | {
      readonly status: 'completing';
      readonly checkpoint?: never;
      readonly outcome: TaskOutcome<R>;
    }
  | {
      readonly status: 'terminal';
      readonly checkpoint?: never;
      readonly outcome: TaskOutcome<R>;
    };
```

#### Wake

```ts
type Wake = {
  readonly active: boolean;
  readonly at?: number;
};
```

#### WakeReason

```ts
type WakeReason =
  | {
      readonly reason: 'time';
    }
  | {
      readonly reason: 'expired';
    }
  | {
      readonly reason: 'signal';
      readonly signal: string;
      readonly key: string;
    }
  | {
      readonly reason: 'tasks';
      readonly ended: readonly TaskId[];
    };
```

### Conversations and input

[`ConversationBusy`](#conversationbusy) · [`ConversationIdle`](#conversationidle) · [`InboxDoc`](#inboxdoc) · [`ROOT_CONVERSATION_ID`](#root_conversation_id) · [`SubmissionSettled`](#submissionsettled) · [`Conversation`](#conversation) · [`ConversationAbortOptions`](#conversationabortoptions) · [`ConversationAbortResult`](#conversationabortresult) · [`ConversationCreateOptions`](#conversationcreateoptions) · [`ConversationHandle`](#conversationhandle) · [`ConversationId`](#conversationid) · [`ConversationInit`](#conversationinit) · [`ConversationOwnership`](#conversationownership) · [`ConversationQuery`](#conversationquery) · [`ConversationRecord`](#conversationrecord) · [`ConversationRetryPolicy`](#conversationretrypolicy) · [`ConversationStreamOptions`](#conversationstreamoptions) · [`ConversationView`](#conversationview) · [`ConversationWatch`](#conversationwatch) · [`ConversationWindow`](#conversationwindow) · [`InboxItem`](#inboxitem) · [`InboxState`](#inboxstate) · [`InputSubmissionDraft`](#inputsubmissiondraft) · [`PromptInput`](#promptinput) · [`QueueMode`](#queuemode) · [`SettledSubmissionRecord`](#settledsubmissionrecord) · [`Submission`](#submission) · [`SubmissionCreate`](#submissioncreate) · [`SubmissionDraft`](#submissiondraft) · [`SubmissionId`](#submissionid) · [`SubmissionNotify`](#submissionnotify) · [`SubmissionQuery`](#submissionquery) · [`SubmissionRecord`](#submissionrecord) · [`SubmissionSettlement`](#submissionsettlement) · [`UserInput`](#userinput) · [`WithdrawnInput`](#withdrawninput)

#### ConversationBusy

```ts
declare class ConversationBusy extends Error {
  readonly conversationId: ConversationId;
  constructor(conversationId: ConversationId);
}
```

#### ConversationIdle

```ts
declare class ConversationIdle extends Error {
  readonly conversationId: ConversationId;
  constructor(conversationId: ConversationId);
}
```

#### InboxDoc

```ts
declare const InboxDoc: ConversationDocToken<InboxState>;
```

#### ROOT_CONVERSATION_ID

```ts
declare const ROOT_CONVERSATION_ID: ConversationId;
```

#### SubmissionSettled

```ts
declare const SubmissionSettled: SignalToken<
  | ({
      readonly trace?: TelemetryCarrier;
      readonly id: SubmissionId;
      readonly conversationId: ConversationId;
      readonly requestId?: string;
      readonly notify?: SubmissionNotify;
    } & {
      readonly type: 'input';
    } & {
      readonly status: 'done';
      readonly entry: EntryId;
      readonly answer: EntryId;
      readonly reason?: never;
      readonly detail?: never;
    } & {
      readonly status: 'done' | 'unanswered';
    })
  | ({
      readonly trace?: TelemetryCarrier;
      readonly id: SubmissionId;
      readonly conversationId: ConversationId;
      readonly requestId?: string;
      readonly notify?: SubmissionNotify;
    } & {
      readonly type: 'input';
    } & {
      readonly status: 'unanswered';
      readonly entry?: EntryId;
      readonly answer?: never;
      readonly reason: string;
      readonly detail?: JsonValue;
    } & {
      readonly status: 'done' | 'unanswered';
    })
  | ({
      readonly trace?: TelemetryCarrier;
      readonly id: SubmissionId;
      readonly conversationId: ConversationId;
      readonly requestId?: string;
      readonly notify?: SubmissionNotify;
    } & {
      readonly type: 'write';
    } & {
      readonly status: 'done';
      readonly entry: EntryId;
      readonly answer?: never;
      readonly reason?: never;
      readonly detail?: never;
    } & {
      readonly status: 'done' | 'unanswered';
    })
  | ({
      readonly trace?: TelemetryCarrier;
      readonly id: SubmissionId;
      readonly conversationId: ConversationId;
      readonly requestId?: string;
      readonly notify?: SubmissionNotify;
    } & {
      readonly type: 'write';
    } & {
      readonly status: 'unanswered';
      readonly entry?: never;
      readonly answer?: never;
      readonly reason: string;
      readonly detail?: JsonValue;
    } & {
      readonly status: 'done' | 'unanswered';
    })
  | ({
      readonly trace?: TelemetryCarrier;
      readonly id: SubmissionId;
      readonly conversationId: ConversationId;
      readonly requestId?: string;
      readonly notify?: SubmissionNotify;
    } & {
      readonly type: 'continue';
    } & {
      readonly status: 'done';
      readonly entry?: never;
      readonly answer: EntryId;
      readonly reason?: never;
      readonly detail?: never;
    } & {
      readonly status: 'done' | 'unanswered';
    })
  | ({
      readonly trace?: TelemetryCarrier;
      readonly id: SubmissionId;
      readonly conversationId: ConversationId;
      readonly requestId?: string;
      readonly notify?: SubmissionNotify;
    } & {
      readonly type: 'continue';
    } & {
      readonly status: 'unanswered';
      readonly entry?: never;
      readonly answer?: never;
      readonly reason: string;
      readonly detail?: JsonValue;
    } & {
      readonly status: 'done' | 'unanswered';
    })
>;
```

#### Conversation

```ts
interface Conversation {
  readonly id: ConversationId;
  agent(context: ChordContext): Promise<Agent>;
  configure(change: AgentChange, context: ChordContext): Promise<void>;
  submit(
    submission: SubmissionDraft,
    context: ChordContext,
  ): Promise<Submission>;
  admit(tx: Tx, submission: SubmissionDraft): Promise<SubmissionId>;
  reset(handoff: string | undefined, context: ChordContext): Promise<void>;
  compact(
    instructions: string | undefined,
    context: ChordContext,
  ): Promise<TaskId<CompactionResult>>;
  commit<T>(
    change: (tx: Tx) => T | Promise<T>,
    context: ChordContext,
    options?: CommitOptions,
  ): Promise<T>;
  context(
    context: ChordContext,
    options?: {
      readonly at?: EntryId;
    },
  ): Promise<ContextView>;
  entries(
    query: Omit<DurableEntryQuery, 'conversationId'>,
    limit: number,
    cursor: Cursor | undefined,
    context: ChordContext,
  ): Promise<Page<EntryRecord, Cursor>>;
  fork(
    at: EntryId,
    options: ConversationCreateOptions,
    context: ChordContext,
  ): Promise<Conversation>;
  abort(
    context: ChordContext,
    options?: ConversationAbortOptions,
  ): Promise<ConversationAbortResult>;
  waitForIdle(context: ChordContext): Promise<void>;
  watch(
    context: ChordContext,
    window?: ConversationWindow,
  ): Promise<ConversationWatch>;
}
```

#### ConversationAbortOptions

```ts
type ConversationAbortOptions = {
  readonly background?: boolean;
};
```

#### ConversationAbortResult

```ts
type ConversationAbortResult = {
  readonly withdrawn: readonly WithdrawnInput[];
};
```

#### ConversationCreateOptions

```ts
type ConversationCreateOptions = {
  readonly ownership: ConversationOwnership;
  readonly agent?: AgentChange;
  readonly init?: ConversationInit;
};
```

#### ConversationHandle

```ts
interface ConversationHandle {
  readonly id: ConversationId;
  submit(
    submission: SubmissionDraft,
    context: ChordContext,
  ): Promise<Submission>;
  admit(tx: Tx, submission: SubmissionDraft): Promise<SubmissionId>;
  abort(
    context: ChordContext,
    options?: ConversationAbortOptions,
  ): Promise<ConversationAbortResult>;
  waitForIdle(context: ChordContext): Promise<void>;
}
```

#### ConversationId

```ts
type ConversationId = Id<'conversation'>;
```

#### ConversationInit

```ts
type ConversationInit = (
  tx: Tx,
  conversationId: ConversationId,
) => void | Promise<void>;
```

#### ConversationOwnership

```ts
type ConversationOwnership =
  | {
      readonly kind: 'ownerless';
    }
  | {
      readonly kind: 'task';
      readonly taskId: TaskId;
    };
```

#### ConversationQuery

```ts
type ConversationQuery = {
  readonly ownerConversationId?: ConversationId;
  readonly ownerTaskId?: TaskId;
  readonly order?: ScanOrder;
};
```

#### ConversationRecord

```ts
type ConversationRecord = {
  readonly id: ConversationId;
  readonly parent?: {
    readonly conversationId: ConversationId;
    readonly at: EntryId;
  };
  readonly owner?: {
    readonly conversationId: ConversationId;
    readonly taskId: TaskId;
  };
};
```

#### ConversationRetryPolicy

```ts
type ConversationRetryPolicy = {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxAgentDelayMs?: number;
};
```

#### ConversationStreamOptions

```ts
type ConversationStreamOptions = {
  transport?: Transport;
  timeoutMs?: number;
  websocketConnectTimeoutMs?: number;
  thinkingBudgets?: ThinkingBudgets;
  maxRetries?: number;
  maxRetryDelayMs?: number;
  headers?: Record<string, string>;
  metadata?: JsonObject;
  cacheRetention?: CacheRetention;
  deferred?:
    | boolean
    | {
        window?: '15m' | '1h' | '24h';
      };
};
```

#### ConversationView

```ts
type ConversationView = {
  readonly conversation: ConversationRecord;
  readonly entries: readonly EntryRecord[];
  readonly before?: EntryId;
  readonly docs: Readonly<Record<string, JsonObject>>;
};
```

#### ConversationWatch

```ts
type ConversationWatch = WatchHandle<ConversationView>;
```

#### ConversationWindow

```ts
type ConversationWindow = {
  readonly from?: EntryId;
  readonly min?: number;
  readonly max?: number;
};
```

#### InboxItem

```ts
type InboxItem =
  | {
      id: SubmissionId;
      mode: 'steer' | 'followUp';
      content: ChordJsonRepresentation<UserInput>;
      entry?: ChordJsonRepresentation<InputEntry>;
      onAbort?: 'keep';
    }
  | {
      id: SubmissionId;
      mode: 'write';
      entry: JsonObject;
    };
```

#### InboxState

```ts
type InboxState = {
  items: InboxItem[];
};
```

#### InputSubmissionDraft

```ts
type InputSubmissionDraft = Extract<
  SubmissionDraft,
  {
    readonly type: 'input';
  }
>;
```

#### PromptInput

```ts
type PromptInput<Tool extends ToolRegistration = ToolRegistration> = {
  readonly conversationId: ConversationId;
  readonly agent: Agent<Tool>;
  readonly env: ExecutionEnv | undefined;
  readonly shown: Readonly<Record<string, string>>;
  readonly read: DocumentReader;
};
```

#### QueueMode

```ts
type QueueMode = 'all' | 'one-at-a-time';
```

#### SettledSubmissionRecord

```ts
type SettledSubmissionRecord = SubmissionRecord & {
  readonly status: 'done' | 'unanswered';
};
```

#### Submission

```ts
interface Submission {
  readonly id: SubmissionId;
  status(context: ChordContext): Promise<SubmissionRecord>;
  wait(context: ChordContext): Promise<SettledSubmissionRecord>;
  abort(
    context: ChordContext,
  ): Promise<'aborted' | 'already_placed' | 'settled'>;
}
```

#### SubmissionCreate

```ts
type SubmissionCreate = SubmissionRecord extends infer Record
  ? Record extends SubmissionRecord
    ? Omit<Record, 'id'>
    : never
  : never;
```

#### SubmissionDraft

```ts
type SubmissionDraft = {
  readonly requestId?: string;
  readonly notify?: SubmissionNotify;
} & (
  | {
      readonly type: 'input';
      readonly content: UserInput;
      readonly whenBusy?: 'steer' | 'followUp' | 'reject';
      readonly whenIdle?: 'reject';
      readonly onAbort?: 'withdraw' | 'keep';
      readonly entry?: InputEntry;
    }
  | {
      readonly type: 'write';
      readonly entry: EntryDraft;
      readonly content?: never;
      readonly whenBusy?: never;
      readonly whenIdle?: never;
    }
  | {
      readonly type: 'continue';
      readonly content?: never;
      readonly entry?: never;
      readonly whenBusy?: never;
      readonly whenIdle?: never;
    }
);
```

#### SubmissionId

```ts
type SubmissionId = Id<'submission'>;
```

#### SubmissionNotify

```ts
type SubmissionNotify = {
  readonly taskId: TaskId;
  readonly key: string;
};
```

#### SubmissionQuery

```ts
type SubmissionQuery = {
  readonly conversationId?: ConversationId;
  readonly status?: SubmissionRecord['status'];
  readonly order?: ScanOrder;
};
```

#### SubmissionRecord

```ts
type SubmissionRecord =
  | (SubmissionRecordBase & {
      readonly type: 'input';
    } & (
        | {
            readonly status: 'queued';
            readonly entry?: never;
            readonly answer?: never;
            readonly reason?: never;
            readonly detail?: never;
          }
        | {
            readonly status: 'placed';
            readonly entry: EntryId;
            readonly answer?: never;
            readonly reason?: never;
            readonly detail?: never;
          }
        | {
            readonly status: 'done';
            readonly entry: EntryId;
            readonly answer: EntryId;
            readonly reason?: never;
            readonly detail?: never;
          }
        | {
            readonly status: 'unanswered';
            readonly entry?: EntryId;
            readonly answer?: never;
            readonly reason: string;
            readonly detail?: JsonValue;
          }
      ))
  | (SubmissionRecordBase & {
      readonly type: 'write';
    } & (
        | {
            readonly status: 'queued';
            readonly entry?: never;
            readonly answer?: never;
            readonly reason?: never;
            readonly detail?: never;
          }
        | {
            readonly status: 'done';
            readonly entry: EntryId;
            readonly answer?: never;
            readonly reason?: never;
            readonly detail?: never;
          }
        | {
            readonly status: 'unanswered';
            readonly entry?: never;
            readonly answer?: never;
            readonly reason: string;
            readonly detail?: JsonValue;
          }
      ))
  | (SubmissionRecordBase & {
      readonly type: 'continue';
    } & (
        | {
            readonly status: 'placed';
            readonly entry?: never;
            readonly answer?: never;
            readonly reason?: never;
            readonly detail?: never;
          }
        | {
            readonly status: 'done';
            readonly entry?: never;
            readonly answer: EntryId;
            readonly reason?: never;
            readonly detail?: never;
          }
        | {
            readonly status: 'unanswered';
            readonly entry?: never;
            readonly answer?: never;
            readonly reason: string;
            readonly detail?: JsonValue;
          }
      ));
```

#### SubmissionSettlement

```ts
type SubmissionSettlement =
  | {
      readonly status: 'done';
      readonly answer: EntryId;
    }
  | {
      readonly status: 'unanswered';
      readonly reason: string;
      readonly detail?: JsonValue;
    };
```

#### UserInput

```ts
type UserInput = UserMessage['content'];
```

#### WithdrawnInput

```ts
type WithdrawnInput = Exclude<
  InboxItem,
  {
    mode: 'write';
  }
> & {
  readonly conversationId: ConversationId;
};
```

### Runs and compaction

[`DEFAULT_COMPACTION_POLICY`](#default_compaction_policy) · [`DEFAULT_PROGRESS_POLICY`](#default_progress_policy) · [`DEFAULT_RESTART_LIMIT`](#default_restart_limit) · [`DEFAULT_RETRY_POLICY`](#default_retry_policy) · [`LiveDoc`](#livedoc) · [`ProviderDoc`](#providerdoc) · [`recordUsage`](#recordusage) · [`UsageDoc`](#usagedoc) · [`CompactionCheckpoint`](#compactioncheckpoint) · [`CompactionFailure`](#compactionfailure) · [`CompactionHooks`](#compactionhooks) · [`CompactionInput`](#compactioninput) · [`CompactionPolicy`](#compactionpolicy) · [`CompactionReason`](#compactionreason) · [`CompactionResult`](#compactionresult) · [`CompactionSettings`](#compactionsettings) · [`CompactionStatus`](#compactionstatus) · [`GenerationCheckpoint`](#generationcheckpoint) · [`GenerationHooks`](#generationhooks) · [`GenerationInput`](#generationinput) · [`GenerationResult`](#generationresult) · [`LiveRun`](#liverun) · [`LiveState`](#livestate) · [`ProgressPolicy`](#progresspolicy) · [`ProviderState`](#providerstate) · [`RunCut`](#runcut) · [`RunEnd`](#runend) · [`RunEndApi`](#runendapi) · [`RunFailure`](#runfailure) · [`RunFailureReason`](#runfailurereason) · [`RunSummary`](#runsummary) · [`SummaryRequest`](#summaryrequest) · [`UsageState`](#usagestate)

#### DEFAULT_COMPACTION_POLICY

```ts
declare const DEFAULT_COMPACTION_POLICY: CompactionPolicy;
```

#### DEFAULT_PROGRESS_POLICY

```ts
declare const DEFAULT_PROGRESS_POLICY: ProgressPolicy;
```

#### DEFAULT_RESTART_LIMIT

```ts
declare const DEFAULT_RESTART_LIMIT = 5;
```

#### DEFAULT_RETRY_POLICY

```ts
declare const DEFAULT_RETRY_POLICY: ConversationRetryPolicy;
```

#### LiveDoc

```ts
declare const LiveDoc: ConversationDocToken<LiveState>;
```

#### ProviderDoc

```ts
declare const ProviderDoc: ConversationDocToken<ProviderState>;
```

#### recordUsage

```ts
declare function recordUsage(
  tx: Tx,
  conversationId: ConversationId,
  bucket: keyof UsageState,
  key: string,
  usage: Usage,
): Promise<void>;
```

#### UsageDoc

```ts
declare const UsageDoc: ConversationDocToken<UsageState>;
```

#### CompactionCheckpoint

```ts
type CompactionCheckpoint =
  | {
      phase: 'select';
    }
  | ({
      phase: 'summarize';
    } & SummaryRequest)
  | ({
      phase: 'retry';
      until: number;
    } & SummaryRequest);
```

#### CompactionFailure

```ts
type CompactionFailure = {
  taskId: TaskId<CompactionResult>;
  trigger: CompactionReason;
  error: string;
};
```

#### CompactionHooks

```ts
interface CompactionHooks {
  beforeCompact(
    compaction: {
      readonly reason: CompactionReason;
      readonly entries: readonly EntryRecord[];
      readonly messages: readonly Message[];
      readonly firstKept: EntryId;
      readonly instructions?: string;
    },
    api: HookApi,
    context: ChordContext,
  ): HookResult<
    | {
        readonly kind: 'decline';
      }
    | {
        readonly kind: 'summary';
        readonly summary: string;
      }
  >;
}
```

#### CompactionInput

```ts
type CompactionInput = {
  reason: CompactionReason;
  instructions?: string;
};
```

#### CompactionPolicy

```ts
type CompactionPolicy = {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
};
```

#### CompactionReason

```ts
type CompactionReason = 'manual' | 'threshold' | 'overflow';
```

#### CompactionResult

```ts
type CompactionResult = {
  entryId?: EntryId;
  submissionId?: SubmissionId;
};
```

#### CompactionSettings

```ts
type CompactionSettings = Partial<CompactionPolicy> & {
  readonly modelOverrides?: Readonly<
    Record<string, Partial<CompactionPolicy>>
  >;
};
```

#### CompactionStatus

```ts
type CompactionStatus = {
  taskId: TaskId<CompactionResult>;
  trigger: CompactionReason;
  blocking: boolean;
  attempt: number;
  retry?: {
    from: number;
    at: number;
    error: string;
  };
};
```

#### GenerationCheckpoint

```ts
type GenerationCheckpoint =
  | {
      phase: 'prepare';
      attempt: number;
      compacted?: TaskId<CompactionResult>;
      overflow?: string;
      threshold?: true;
    }
  | {
      phase: 'request';
      attempt: number;
      compacted?: TaskId<CompactionResult>;
      model: ModelRef;
      thinkingLevel: ModelThinkingLevel;
      streamOptions: ConversationStreamOptions;
      cutoff: EntryId;
    }
  | {
      phase: 'retry';
      attempt: number;
      compacted?: TaskId<CompactionResult>;
      until: number;
      poll?: {
        model: ModelRef;
        thinkingLevel?: ModelThinkingLevel;
        cutoff: EntryId;
        handle: DeferredHandle;
      };
    }
  | {
      phase: 'poll';
      attempt: number;
      compacted?: TaskId<CompactionResult>;
      model: ModelRef;
      thinkingLevel?: ModelThinkingLevel;
      cutoff: EntryId;
      handle: DeferredHandle;
      pollAt: number;
    }
  | {
      phase: 'tools';
      assistant: EntryId;
      tools: TaskId<ToolTaskResult>[];
      pending: string[];
    }
  | {
      phase: 'finish';
      run: RunSummary;
    }
  | {
      phase: 'drain';
      answer: EntryId;
      tasks: TaskId[];
    }
  | {
      phase: 'afterTools';
      assistant: EntryId;
      tools: TaskId<ToolTaskResult>[];
      tasks: TaskId[];
    }
  | {
      phase: 'yield';
      answer: EntryId;
      tasks: TaskId[];
    };
```

#### GenerationHooks

```ts
interface GenerationHooks {
  beforeRequest(
    request: {
      readonly messages: readonly Message[];
    },
    api: HookApi,
    context: ChordContext,
  ): HookResult<{
    readonly messages: readonly Message[];
  }>;
  beforeProviderRequest(
    request: {
      readonly model: Model<Api>;
      readonly payload: unknown;
    },
    api: HookApi,
    context: ChordContext,
  ): HookResult<{
    readonly payload: unknown;
  }>;
  afterResponse(
    message: AssistantMessage,
    api: HookApi,
    context: ChordContext,
  ): void | Promise<void>;
  onYield(
    answer: AssistantMessage,
    api: HookApi,
    context: ChordContext,
  ): HookResult<
    | {
        readonly kind: 'continue';
        readonly continue: UserInput;
      }
    | {
        readonly kind: 'tasks';
        readonly tasks: readonly HookTask[];
      }
  >;
  afterTools(
    assistant: EntryId,
    results: readonly EntryId[],
    api: HookApi,
    context: ChordContext,
  ): HookResult<{
    readonly tasks: readonly HookTask[];
  }>;
  afterRun(
    run: RunSummary,
    api: HookApi,
    context: ChordContext,
  ): HookResult<{
    readonly tasks: readonly HookTask[];
  }>;
  onRunEnd(
    end: RunEnd,
    api: RunEndApi,
    context: ChordContext,
  ): void | Promise<void>;
}
```

#### GenerationInput

```ts
type GenerationInput = Record<string, never>;
```

#### GenerationResult

```ts
type GenerationResult = {
  entryId: EntryId;
};
```

#### LiveRun

```ts
type LiveRun = {
  taskId: TaskId;
  inputs: SubmissionId[];
  turns: number;
  first?: EntryId;
  afterRun?: {
    tasks?: TaskId[];
    summary?: RunSummary;
  };
  yield?: {
    answer: EntryId;
    tasks: TaskId[];
  };
};
```

#### LiveState

```ts
type LiveState = {
  run?: LiveRun;
  generation?: {
    attempt: number;
    message?: ChordJsonRepresentation<AssistantMessage>;
    retry?: {
      from: number;
      at: number;
      error: string;
    };
    deferred?: {
      pollAt: number;
    };
  };
  tools?: ToolSlot[];
  nestedTools?: NestedToolSlot[];
  compactions?: CompactionStatus[];
  compactionFailure?: CompactionFailure;
  runFailure?: RunFailure;
};
```

#### ProgressPolicy

```ts
type ProgressPolicy = {
  partialIntervalMs: number;
  outputIntervalMs: number;
  persistWithinMs: number;
};
```

#### ProviderState

```ts
type ProviderState = {
  sessionId: string;
};
```

#### RunCut

```ts
type RunCut = 'aborted' | 'faulted' | 'orphaned' | 'restart_limit';
```

#### RunEnd

```ts
type RunEnd =
  | (RunSummary & {
      readonly kind: 'answered';
      readonly taskId: TaskId;
      readonly cut?: RunCut;
    })
  | {
      readonly kind: 'unanswered';
      readonly reason: RunFailureReason;
      readonly detail?: string;
      readonly taskId: TaskId;
      readonly first?: EntryId;
      readonly last?: EntryId;
    };
```

#### RunEndApi

```ts
interface RunEndApi extends DocumentReader {
  readonly conversationId: ConversationId;
  readonly models: Models;
  now(): number;
  entry(
    id: EntryId,
    context: ChordContext,
  ): Promise<EntryRecord | undefined>;
  entry<D extends JsonValue>(
    token: Entry<D>,
    id: EntryId,
    context: ChordContext,
  ): Promise<TypedEntry<D> | undefined>;
  entries(
    query: Omit<DurableEntryQuery, 'conversationId'>,
    limit: number,
    cursor: Cursor | undefined,
    context: ChordContext,
  ): Promise<Page<EntryRecord, Cursor>>;
}
```

#### RunFailure

```ts
type RunFailure = {
  taskId: TaskId;
  inputs: SubmissionId[];
  reason: RunFailureReason;
  detail?: string;
  first?: EntryId;
};
```

#### RunFailureReason

```ts
type RunFailureReason =
  | 'model_error'
  | 'no_model'
  | 'aborted'
  | 'reset'
  | 'faulted'
  | 'orphaned'
  | 'interrupted'
  | 'restart_limit'
  | 'nothing_to_answer'
  | 'turn_limit';
```

#### RunSummary

```ts
type RunSummary = {
  readonly reason: 'answer' | 'terminate';
  readonly first: EntryId;
  readonly answer: EntryId;
  readonly last: EntryId;
};
```

#### SummaryRequest

```ts
type SummaryRequest = {
  attempt: number;
  model: ModelRef;
  thinkingLevel: ModelThinkingLevel;
  streamOptions: ConversationStreamOptions;
  maxTokens: number;
  tail: EntryId;
  firstKept: EntryId;
};
```

#### UsageState

```ts
type UsageState = {
  models: Record<string, ChordJsonRepresentation<Usage>>;
  tools: Record<string, ChordJsonRepresentation<Usage>>;
};
```

### Sessions and storage

[`createSession`](#createsession) · [`MemoryStorage`](#memorystorage) · [`ReadAfterWrite`](#readafterwrite) · [`ReadOnlySession`](#readonlysession) · [`SessionFailed`](#sessionfailed) · [`StorageRequestError`](#storagerequesterror) · [`Cursor`](#cursor) · [`Id`](#id) · [`NativeWatchCall`](#nativewatchcall) · [`Observation`](#observation) · [`Observer`](#observer) · [`Page`](#page) · [`ScanOrder`](#scanorder) · [`Seq`](#seq) · [`Session`](#session) · [`SessionEnd`](#sessionend) · [`Storage`](#storage) · [`StorageWrite`](#storagewrite) · [`WatchCall`](#watchcall) · [`WatchEnd`](#watchend) · [`WatchHandle`](#watchhandle)

#### createSession

```ts
declare function createSession(
  storage: Storage,
  options?: {
    readonly now?: () => number;
    readonly documentRetentionMs?: number;
    readonly setTimer?: SetTimer;
    readonly persistWithinMs?: number;
  },
): Session;
```

#### MemoryStorage

```ts
declare class MemoryStorage implements Storage {
  commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    _context: ChordContext,
  ): Promise<CommitResult>;
  prepareCommit(
    writes: readonly StorageWrite[],
    seq?: Seq,
  ): PreparedMemoryCommit;
  mintId<I extends Id<string>>(): Promise<I>;
  conversation(
    id: ConversationId,
    _context: ChordContext,
  ): Promise<ConversationRecord | undefined>;
  scanConversations(
    query: ConversationQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: ChordContext,
  ): Promise<Page<ConversationRecord, Cursor>>;
  entry(
    id: EntryId,
    context: ChordContext,
  ): Promise<
    | {
        readonly entry: EntryRecord;
        readonly commitSeq: Seq;
      }
    | undefined
  >;
  entry(
    conversationId: ConversationId,
    id: EntryId,
    context: ChordContext,
  ): Promise<
    | {
        readonly entry: EntryRecord;
        readonly commitSeq: Seq;
      }
    | undefined
  >;
  findLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
    _context: ChordContext,
  ): Promise<
    | (EntryRecord & {
        readonly head: EntryId;
      })
    | undefined
  >;
  scanEntries(
    query: DurableEntryQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: ChordContext,
  ): Promise<Page<EntryRecord, Cursor>>;
  task(id: TaskId, _context: ChordContext): Promise<StoredTask | undefined>;
  scanTasks(
    query: TaskQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: ChordContext,
  ): Promise<Page<StoredTask, Cursor>>;
  submission(
    id: SubmissionId,
    _context: ChordContext,
  ): Promise<SubmissionRecord | undefined>;
  scanSubmissions(
    query: SubmissionQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: ChordContext,
  ): Promise<Page<SubmissionRecord, Cursor>>;
  submissionByRequest(
    conversationId: ConversationId,
    requestId: string,
    _context: ChordContext,
  ): Promise<SubmissionRecord | undefined>;
  findDocument(
    address: DocumentAddress,
    at: DocumentPoint,
    _context: ChordContext,
  ): Promise<DocumentRecord | undefined>;
  document(
    id: DocumentId,
    at: DocumentPoint,
    _context: ChordContext,
  ): Promise<StoredDocument | undefined>;
  scanDocuments(
    query: DocumentQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: ChordContext,
  ): Promise<Page<DocumentRecord, Cursor>>;
  close(_context: ChordContext): Promise<void>;
}
```

#### ReadAfterWrite

```ts
declare class ReadAfterWrite extends Error {
  constructor(operation: string);
}
```

#### ReadOnlySession

```ts
declare class ReadOnlySession extends Error {
  constructor(what: string);
}
```

#### SessionFailed

```ts
declare class SessionFailed extends Error {
  constructor(cause: unknown);
}
```

#### StorageRequestError

```ts
declare class StorageRequestError extends Error {
  constructor(message: string);
}
```

#### Cursor

```ts
type Cursor = Readonly<Record<string, JsonValue>>;
```

#### Id

```ts
type Id<Kind extends string, Type = unknown> = number & {
  readonly [idBrand]: {
    readonly kind: Kind;
    readonly type: Type;
  };
};
```

#### NativeWatchCall

```ts
type NativeWatchCall<T> =
  | {
      readonly kind: 'value';
      readonly value: T;
    }
  | {
      readonly kind: 'failed';
      readonly error: unknown;
    };
```

#### Observation

```ts
type Observation<T> = {
  readonly value: T;
  detach(): void;
};
```

#### Observer

```ts
type Observer<T> = {
  advance(call: WatchCall<T>, context: ChordContext): void;
  end(end: WatchEnd): void;
};
```

#### Page

```ts
type Page<T, C> = {
  readonly items: readonly T[];
  readonly next?: C;
};
```

#### ScanOrder

```ts
type ScanOrder = 'ascending' | 'descending';
```

#### Seq

```ts
type Seq = number & {
  readonly [seqBrand]: 'sequence';
};
```

#### Session

```ts
interface Session extends DocumentObserver {
  commit<T>(
    change: (tx: Tx) => T | Promise<T>,
    context: ChordContext,
    options?: CommitOptions,
  ): Promise<T>;
  close(context: ChordContext): Promise<void>;
  readonly closed: Promise<SessionEnd>;
  observeDoc<T extends JsonObject>(
    token: SessionDocToken<T>,
    observer: Observer<Readonly<T>>,
    context: ChordContext,
  ): Promise<Observation<Readonly<T>> | undefined>;
  observeDoc<T extends JsonObject>(
    token: ConversationDocToken<T>,
    conversationId: ConversationId,
    observer: Observer<Readonly<T>>,
    context: ChordContext,
  ): Promise<Observation<Readonly<T>> | undefined>;
  observeDoc<T extends JsonObject>(
    token: TaskDocToken<T>,
    taskId: TaskId,
    observer: Observer<Readonly<T>>,
    context: ChordContext,
  ): Promise<Observation<Readonly<T>> | undefined>;
  observeDoc<T extends JsonObject, I extends JsonValue>(
    token: SessionDocFamilyToken<T, I>,
    key: string,
    observer: Observer<Readonly<T>>,
    context: ChordContext,
  ): Promise<Observation<Readonly<T>> | undefined>;
  observeDoc<T extends JsonObject, I extends JsonValue>(
    token: ConversationDocFamilyToken<T, I>,
    conversationId: ConversationId,
    key: string,
    observer: Observer<Readonly<T>>,
    context: ChordContext,
  ): Promise<Observation<Readonly<T>> | undefined>;
  observeDoc<T extends JsonObject, I extends JsonValue>(
    token: TaskDocFamilyToken<T, I>,
    taskId: TaskId,
    key: string,
    observer: Observer<Readonly<T>>,
    context: ChordContext,
  ): Promise<Observation<Readonly<T>> | undefined>;
  observeCommits(observer: CommitObserver): CommitObservation;
  subscribeClose(listener: () => void): () => void;
  snapshot<T extends JsonObject>(
    token: SessionDocToken<T>,
    context: ChordContext,
  ): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject>(
    token: ConversationDocToken<T>,
    conversationId: ConversationId,
    context: ChordContext,
  ): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject>(
    token: TaskDocToken<T>,
    taskId: TaskId,
    context: ChordContext,
  ): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject, I extends JsonValue>(
    token: SessionDocFamilyToken<T, I>,
    key: string,
    context: ChordContext,
  ): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject, I extends JsonValue>(
    token: ConversationDocFamilyToken<T, I>,
    conversationId: ConversationId,
    key: string,
    context: ChordContext,
  ): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject, I extends JsonValue>(
    token: TaskDocFamilyToken<T, I>,
    taskId: TaskId,
    key: string,
    context: ChordContext,
  ): Promise<Readonly<T> | undefined>;
  snapshotAsOf<T extends JsonObject>(
    token: RewindableConversationDocToken<T>,
    conversationId: ConversationId,
    at: EntryId,
    context: ChordContext,
  ): Promise<Readonly<T> | undefined>;
  snapshotAsOf<T extends JsonObject, I extends JsonValue>(
    token: RewindableConversationDocFamilyToken<T, I>,
    conversationId: ConversationId,
    key: string,
    at: EntryId,
    context: ChordContext,
  ): Promise<Readonly<T> | undefined>;
}
```

#### SessionEnd

```ts
type SessionEnd =
  | {
      readonly kind: 'closed';
    }
  | {
      readonly kind: 'failed';
      readonly error: unknown;
    };
```

#### Storage

```ts
interface Storage {
  commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    context: ChordContext,
  ): Promise<CommitResult>;
  publishing?(publish: () => void, context: ChordContext): void;
  mintId<I extends Id<string>>(): Promise<I>;
  conversation(
    id: ConversationId,
    context: ChordContext,
  ): Promise<ConversationRecord | undefined>;
  scanConversations(
    query: ConversationQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: ChordContext,
  ): Promise<Page<ConversationRecord, Cursor>>;
  entry(
    id: EntryId,
    context: ChordContext,
  ): Promise<
    | {
        readonly entry: EntryRecord;
        readonly commitSeq: Seq;
      }
    | undefined
  >;
  entry(
    conversationId: ConversationId,
    id: EntryId,
    context: ChordContext,
  ): Promise<
    | {
        readonly entry: EntryRecord;
        readonly commitSeq: Seq;
      }
    | undefined
  >;
  findLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
    context: ChordContext,
  ): Promise<
    | (EntryRecord & {
        readonly head: EntryId;
      })
    | undefined
  >;
  scanEntries(
    query: DurableEntryQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: ChordContext,
  ): Promise<Page<EntryRecord, Cursor>>;
  task(
    id: TaskId,
    context: ChordContext,
  ): Promise<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined>;
  scanTasks(
    query: TaskQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: ChordContext,
  ): Promise<Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor>>;
  submission(
    id: SubmissionId,
    context: ChordContext,
  ): Promise<SubmissionRecord | undefined>;
  scanSubmissions(
    query: SubmissionQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: ChordContext,
  ): Promise<Page<SubmissionRecord, Cursor>>;
  submissionByRequest(
    conversationId: ConversationId,
    requestId: string,
    context: ChordContext,
  ): Promise<SubmissionRecord | undefined>;
  findDocument(
    address: DocumentAddress,
    at: DocumentPoint,
    context: ChordContext,
  ): Promise<DocumentRecord | undefined>;
  document(
    id: DocumentId,
    at: DocumentPoint,
    context: ChordContext,
  ): Promise<StoredDocument | undefined>;
  scanDocuments(
    query: DocumentQuery,
    limit: number,
    cursor: Cursor | undefined,
    context: ChordContext,
  ): Promise<Page<DocumentRecord, Cursor>>;
  close(context: ChordContext): Promise<void>;
}
```

#### StorageWrite

```ts
type StorageWrite =
  | {
      readonly type: 'conversation';
      readonly value: ConversationRecord;
    }
  | {
      readonly type: 'entry';
      readonly value: EntryRecord;
    }
  | {
      readonly type: 'task';
      readonly value: TaskRecord<JsonValue, JsonValue, JsonValue>;
    }
  | {
      readonly type: 'submission';
      readonly value: SubmissionRecord;
    }
  | {
      readonly type: 'document.create';
      readonly record: DocumentCreate;
      readonly content: Extract<
        DocumentContent,
        {
          readonly kind: 'base';
        }
      >;
    }
  | {
      readonly type: 'document.copy';
      readonly record: DocumentCreate;
      readonly source: DocumentCopySource;
    }
  | {
      readonly type: 'document.change';
      readonly id: DocumentId;
      readonly content: DocumentContent;
    }
  | {
      readonly type: 'document.retire';
      readonly id: DocumentId;
    };
```

#### WatchCall

```ts
type WatchCall<T> =
  | {
      readonly kind: 'value';
      readonly value: T;
      readonly ops: readonly Op[];
      readonly retired: boolean;
    }
  | {
      readonly kind: 'failed';
      readonly error: unknown;
    };
```

#### WatchEnd

```ts
type WatchEnd =
  | {
      readonly kind: 'stopped' | 'aborted' | 'ended';
    }
  | {
      readonly kind: 'listener_error';
      readonly error: Error;
    }
  | {
      readonly kind: 'failed';
      readonly error: unknown;
    };
```

#### WatchHandle

```ts
interface WatchHandle<T> {
  readonly value: T;
  start(
    listener: (call: WatchCall<T>, context: ChordContext) => Promise<void>,
  ): void;
  stop(): Promise<WatchEnd>;
  readonly closed: Promise<WatchEnd>;
}
```

### Harness and registry

[`AgentDoc`](#agentdoc) · [`configure`](#configure) · [`createRegistry`](#createregistry) · [`DEFAULT_HARNESS_IDENTITY`](#default_harness_identity) · [`DURABLE_TELEMETRY_SCHEMA`](#durable_telemetry_schema) · [`Harness`](#harness) · [`registryReader`](#registryreader) · [`Agent`](#agent) · [`AgentChange`](#agentchange) · [`AgentState`](#agentstate) · [`EnvTarget`](#envtarget) · [`HarnessInspection`](#harnessinspection) · [`HarnessOptions`](#harnessoptions) · [`HarnessSettings`](#harnesssettings) · [`HostCallback`](#hostcallback) · [`Registry`](#registry) · [`RegistryReader`](#registryreader-1) · [`RegistrySnapshot`](#registrysnapshot) · [`Report`](#report) · [`ReportFrom`](#reportfrom) · [`ReportInfo`](#reportinfo) · [`Settings`](#settings)

#### AgentDoc

```ts
declare const AgentDoc: RewindableConversationDocToken<AgentState>;
```

#### configure

```ts
declare function configure(
  tx: Tx,
  conversationId: ConversationId,
  change: AgentChange,
): Promise<void>;
```

#### createRegistry

```ts
declare function createRegistry<
  Tool extends ToolRegistration = ToolRegistration,
>(): Registry<Tool>;
```

#### DEFAULT_HARNESS_IDENTITY

```ts
declare const DEFAULT_HARNESS_IDENTITY: ClientIdentity;
```

#### DURABLE_TELEMETRY_SCHEMA

```ts
declare const DURABLE_TELEMETRY_SCHEMA: {
  readonly version: 1;
  readonly spans: {
    readonly 'pi.durable.submit': {
      readonly description: "Public submission admission: with its commit for submit(draft, context); the admission only for submit(tx, draft), whose result is provisional (a later throw or storage failure of the caller's commit leaves no submission) and whose commit events go to the caller's commit context. Inputs and continues start root traces linked to their callers; writes are children. Internal admissions emit phase events only.";
      readonly parents: {
        readonly kind: 'any';
      };
      readonly startAttributes: {
        readonly 'submission.type': {
          readonly type: 'string';
          readonly required: true;
          readonly values: readonly ['input', 'write', 'continue'];
          readonly description: 'Submission type.';
        };
        readonly 'conversation.id': {
          readonly type: 'number';
          readonly required: true;
          readonly description: 'Conversation ID.';
          readonly cardinality: 'high';
        };
      };
      readonly endAttributes: {
        readonly 'submission.id': {
          readonly type: 'number';
          readonly description: 'Admitted submission ID.';
          readonly cardinality: 'high';
        };
        readonly result: {
          readonly type: 'string';
          readonly values: readonly ['queued', 'placed', 'done'];
          readonly description: 'Admission result; stale writes report done.';
        };
      };
      readonly events: {
        'pi.durable.entry': {
          readonly description: 'A transcript entry was committed; content remains in the transcript.';
          readonly attributes: {
            readonly 'entry.id': {
              readonly type: 'number';
              readonly required: true;
              readonly description: 'Transcript entry ID.';
              readonly cardinality: 'high';
            };
            readonly 'entry.kind': {
              readonly type: 'string';
              readonly required: true;
              readonly description: 'Entry kind.';
            };
          };
        };
        'pi.durable.submission': {
          readonly description: 'A submission was settled.';
          readonly attributes: {
            readonly 'submission.id': {
              readonly type: 'number';
              readonly required: true;
              readonly description: 'Submission ID.';
              readonly cardinality: 'high';
            };
            readonly status: {
              readonly type: 'string';
              readonly required: true;
              readonly values: readonly ['done', 'unanswered'];
              readonly description: 'Settlement.';
            };
            readonly 'answer.entry_id': {
              readonly type: 'number';
              readonly required: false;
              readonly description: 'Answer entry ID.';
              readonly cardinality: 'high';
            };
          };
        };
        'pi.durable.report': {
          readonly description: 'A report was raised; no error payload is recorded.';
          readonly attributes: {
            readonly type: {
              readonly type: 'string';
              readonly required: true;
              readonly description: 'Report kind (`Report.kind`).';
              readonly values: readonly [
                'storage_failed',
                'task_faulted',
                'task_interrupted',
                'migration_failed',
                'task_outdated',
                'task_error',
                'extension_error',
                'host_error',
                'listener_error',
              ];
            };
            readonly reason: {
              readonly type: 'string';
              readonly required: false;
              readonly description: 'Fixed report reason, when present.';
              readonly values: readonly [
                'threw',
                'restart_limit',
                'interrupted',
                'missing_task',
                'task_too_old',
                'migration_failed',
              ];
            };
            readonly extension: {
              readonly type: 'string';
              readonly required: false;
              readonly description: 'Registered extension name, when present.';
            };
            readonly 'task.id': {
              readonly type: 'number';
              readonly required: false;
              readonly description: 'Task ID, when present.';
              readonly cardinality: 'high';
            };
          };
        };
      };
      readonly status: {
        readonly default: 'ok';
        readonly errorWhen: 'Admission failed.';
      };
    };
    readonly 'pi.durable.phase': {
      readonly description: 'One task phase invocation, including its decision commit, never a wait or restart.';
      readonly parents: {
        readonly kind: 'any';
      };
      readonly startAttributes: {
        readonly 'task.id': {
          readonly type: 'number';
          readonly required: true;
          readonly description: 'Task ID.';
          readonly cardinality: 'high';
        };
        readonly 'task.name': {
          readonly type: 'string';
          readonly required: true;
          readonly description: 'Registered task name.';
        };
        readonly phase: {
          readonly type: 'string';
          readonly required: true;
          readonly description: 'Invoked checkpoint phase.';
        };
        readonly kind: {
          readonly type: 'string';
          readonly required: true;
          readonly values: readonly ['run', 'abort'];
          readonly description: 'Invocation kind.';
        };
        readonly attempt: {
          readonly type: 'number';
          readonly required: false;
          readonly description: 'Checkpoint attempt, when present.';
        };
        readonly resumed: {
          readonly type: 'boolean';
          readonly required: true;
          readonly description: 'First invocation of a task loaded in this process.';
        };
      };
      readonly endAttributes: {
        readonly outcome: {
          readonly type: 'string';
          readonly description: 'next=<phase>, waiting, sleeping, done, faulted, or aborted.';
        };
        readonly 'tool.name': {
          readonly type: 'string';
          readonly description: 'Called tool name.';
        };
        readonly 'tool.call_id': {
          readonly type: 'string';
          readonly description: 'Transcript tool call ID.';
          readonly cardinality: 'high';
        };
      };
      readonly events: {
        readonly 'pi.durable.entry': {
          readonly description: 'A transcript entry was committed; content remains in the transcript.';
          readonly attributes: {
            readonly 'entry.id': {
              readonly type: 'number';
              readonly required: true;
              readonly description: 'Transcript entry ID.';
              readonly cardinality: 'high';
            };
            readonly 'entry.kind': {
              readonly type: 'string';
              readonly required: true;
              readonly description: 'Entry kind.';
            };
          };
        };
        readonly 'pi.durable.submission': {
          readonly description: 'A submission was settled.';
          readonly attributes: {
            readonly 'submission.id': {
              readonly type: 'number';
              readonly required: true;
              readonly description: 'Submission ID.';
              readonly cardinality: 'high';
            };
            readonly status: {
              readonly type: 'string';
              readonly required: true;
              readonly values: readonly ['done', 'unanswered'];
              readonly description: 'Settlement.';
            };
            readonly 'answer.entry_id': {
              readonly type: 'number';
              readonly required: false;
              readonly description: 'Answer entry ID.';
              readonly cardinality: 'high';
            };
          };
        };
        readonly 'pi.durable.report': {
          readonly description: 'A report was raised; no error payload is recorded.';
          readonly attributes: {
            readonly type: {
              readonly type: 'string';
              readonly required: true;
              readonly description: 'Report kind (`Report.kind`).';
              readonly values: readonly [
                'storage_failed',
                'task_faulted',
                'task_interrupted',
                'migration_failed',
                'task_outdated',
                'task_error',
                'extension_error',
                'host_error',
                'listener_error',
              ];
            };
            readonly reason: {
              readonly type: 'string';
              readonly required: false;
              readonly description: 'Fixed report reason, when present.';
              readonly values: readonly [
                'threw',
                'restart_limit',
                'interrupted',
                'missing_task',
                'task_too_old',
                'migration_failed',
              ];
            };
            readonly extension: {
              readonly type: 'string';
              readonly required: false;
              readonly description: 'Registered extension name, when present.';
            };
            readonly 'task.id': {
              readonly type: 'number';
              readonly required: false;
              readonly description: 'Task ID, when present.';
              readonly cardinality: 'high';
            };
          };
        };
        readonly 'pi.durable.checkpoint': {
          readonly description: "The running checkpoint's phase changed while the invocation continued.";
          readonly attributes: {
            readonly phase: {
              readonly type: 'string';
              readonly required: true;
              readonly description: 'Committed checkpoint phase.';
            };
          };
        };
        readonly 'pi.durable.replay': {
          readonly description: 'A nested tool call was answered from its stored result.';
          readonly attributes: {
            readonly 'tool.name': {
              readonly type: 'string';
              readonly required: true;
              readonly description: 'Called tool name.';
            };
          };
        };
      };
      readonly status: {
        readonly default: 'ok';
        readonly errorWhen: 'Faulted, failed, and orphaned outcomes use task_faulted, task_failed, and task_orphaned with a diagnostic capped at 500 characters. Aborted outcomes keep status ok.';
      };
    };
  };
  readonly metrics: {
    readonly 'pi.durable.reports': {
      readonly kind: 'counter';
      readonly description: 'Reports raised, grouped by their fixed kind.';
      readonly attributes: {
        type: {
          readonly type: 'string';
          readonly required: true;
          readonly description: 'Report kind (`Report.kind`).';
          readonly values: readonly [
            'storage_failed',
            'task_faulted',
            'task_interrupted',
            'migration_failed',
            'task_outdated',
            'task_error',
            'extension_error',
            'host_error',
            'listener_error',
          ];
        };
      };
    };
    readonly 'pi.durable.phase.duration': {
      readonly kind: 'histogram';
      readonly unit: 'ms';
      readonly description: 'Duration of a phase invocation and its decision commit.';
      readonly attributes: {
        readonly task: {
          readonly type: 'string';
          readonly required: true;
          readonly description: 'Registered task name.';
        };
        readonly phase: {
          readonly type: 'string';
          readonly required: true;
          readonly description: 'Invoked checkpoint phase.';
        };
        readonly outcome: {
          readonly type: 'string';
          readonly required: true;
          readonly description: 'Phase outcome.';
        };
      };
    };
    readonly 'pi.durable.tasks.active': {
      readonly kind: 'upDownCounter';
      readonly description: 'Live tasks held by this Harness; decremented at terminal settlement or close.';
      readonly attributes: {
        readonly task: {
          readonly type: 'string';
          readonly required: true;
          readonly description: 'Registered task name.';
        };
      };
    };
  };
};
```

#### Harness

```ts
type Harness = DurableHarness;
declare const Harness: {
  open<Tool extends ToolRegistration>(
    storage: Storage,
    options: HarnessOptions<Tool>,
    context: ChordContext,
  ): Promise<Harness>;
};
```

Related types (not exported):

```ts
interface DurableHarness extends Session {
  resume(): void;
  wake(): Wake;
  root(
    context: ChordContext,
    options?: {
      readonly agent?: AgentChange;
      readonly init?: ConversationInit;
    },
  ): Promise<Conversation>;
  conversation(
    id: ConversationId,
    context: ChordContext,
  ): Promise<Conversation | undefined>;
  createConversation(
    options: ConversationCreateOptions,
    context: ChordContext,
  ): Promise<Conversation>;
  getTask<R>(
    id: TaskId<R>,
    context: ChordContext,
  ): Promise<TaskRecord<JsonValue, JsonValue, R> | undefined>;
  inspect(context: ChordContext): Promise<HarnessInspection>;
  submission(
    id: SubmissionId,
    context: ChordContext,
  ): Promise<Submission | undefined>;
  abortSubmission(
    id: SubmissionId,
    context: ChordContext,
    conversationId?: ConversationId,
  ): Promise<'aborted' | 'already_placed' | 'settled' | 'not_found'>;
  abortTask(
    id: TaskId,
    context: ChordContext,
  ): Promise<'marked' | 'terminal'>;
  signal<T>(
    taskId: TaskId,
    token: SignalToken<T>,
    key: string,
    value: T,
    context: ChordContext,
  ): Promise<SignalResult>;
  waitForTask<R>(
    id: TaskId<R>,
    context: ChordContext,
  ): Promise<SettledTask<R>>;
  waitForIdle(context: ChordContext): Promise<void>;
  usage(context: ChordContext): Promise<UsageState>;
  watchTaskGraph(context: ChordContext): Promise<TaskGraphWatch>;
  observeConversation(
    id: ConversationId,
    observer: Observer<ConversationView>,
    context: ChordContext,
    window?: ConversationWindow,
  ): Promise<Observation<ConversationView>>;
  observeTaskGraph(
    observer: Observer<TaskGraph>,
    context: ChordContext,
  ): Promise<Observation<TaskGraph>>;
}
```

#### registryReader

```ts
declare function registryReader<
  Tool extends ToolRegistration = ToolRegistration,
>(
  value: RegistryValue<RegistrySnapshot<Tool>>,
  context: ChordContext,
): RegistryReader<Tool>;
```

#### Agent

```ts
type Agent<Tool extends ToolRegistration = ToolRegistration> = {
  readonly model?: ModelRef;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly extensions: readonly Extension<Tool>[];
  readonly tools: readonly Tool[];
  readonly callable: readonly Tool[];
  readonly deferred: readonly Tool[];
  readonly sections: readonly PromptSection<Tool>[];
  readonly instructions?: string;
  readonly cwd?: string;
  readonly maxTurns?: number;
  readonly compaction?: CompactionSettings;
};
```

#### AgentChange

```ts
type AgentChange = {
  readonly model?: ModelRef | null;
  readonly thinkingLevel?: ModelThinkingLevel | null;
  readonly extensions?:
    | readonly Extension[]
    | {
        readonly add?: readonly Extension[];
        readonly remove?: readonly Extension[];
      }
    | null;
  readonly tools?:
    | readonly ToolRegistration[]
    | {
        readonly remove: readonly ToolRegistration[];
      }
    | null;
  readonly modelTools?:
    | readonly ToolRegistration[]
    | {
        readonly remove?: readonly ToolRegistration[];
        readonly add?: readonly ToolRegistration[];
      }
    | null;
  readonly instructions?: string | null;
  readonly cwd?: string | null;
  readonly maxTurns?: number | null;
  readonly compaction?: CompactionSettings | null;
};
```

#### AgentState

```ts
type AgentState = {
  model?: ModelRef;
  thinkingLevel?: ModelThinkingLevel;
  extensions?:
    | string[]
    | {
        add?: string[];
        remove?: string[];
      };
  tools?:
    | string[]
    | {
        remove: string[];
      };
  modelTools?:
    | string[]
    | {
        remove?: string[];
        add?: string[];
      };
  instructions?: string;
  cwd?: string;
  maxTurns?: number;
  compaction?: CompactionSettings;
};
```

#### EnvTarget

```ts
type EnvTarget = {
  readonly conversationId: ConversationId;
  readonly cwd?: string;
  readonly read: DocumentReader;
};
```

#### HarnessInspection

```ts
type HarnessInspection = {
  readonly scheduling: 'paused' | 'running' | 'closing';
  readonly tasks: readonly TaskInspection[];
  readonly submissions: readonly SubmissionRecord[];
};
```

#### HarnessOptions

```ts
type HarnessOptions<Tool extends ToolRegistration = ToolRegistration> = {
  readonly telemetry?: TelemetryContext;
  readonly models: Models | (() => Models);
  readonly identity?: ClientIdentity;
  readonly registry: RegistryReader<Tool>;
  readonly settings?: HarnessSettings | (() => HarnessSettings | undefined);
  readonly env?: (
    target: EnvTarget,
    context: ChordContext,
  ) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>;
  readonly conversationCreated?: (
    tx: Tx,
    conversation: ConversationRecord,
  ) => void | Promise<void>;
  readonly now?: () => number;
  readonly setTimer?: SetTimer;
  readonly onWake?: (wake: Wake) => void;
  readonly onReport?: (report: Report) => void;
  readonly readOnly?: boolean;
};
```

#### HarnessSettings

```ts
type HarnessSettings = {
  readonly extensions?: readonly Extension[];
  readonly stream?: ConversationStreamOptions;
  readonly retry?: Partial<ConversationRetryPolicy>;
  readonly compaction?: CompactionSettings;
  readonly progress?: Partial<ProgressPolicy>;
  readonly toolExecution?: ToolExecutionMode;
  readonly steeringMode?: QueueMode;
  readonly followUpMode?: QueueMode;
  readonly contextRetentionMs?: number;
  readonly documentRetentionMs?: number;
  readonly afterFailedRun?: AfterFailedRun;
  readonly restartLimit?: number;
};
```

#### HostCallback

```ts
type HostCallback =
  | 'now'
  | 'settings'
  | 'registry'
  | 'env'
  | 'models'
  | 'setTimer'
  | 'onWake'
  | 'telemetry';
```

#### Registry

```ts
interface Registry<
  Tool extends ToolRegistration = ToolRegistration,
> extends RegistryReader<Tool> {
  install(extension: Extension<Tool>): void;
  uninstall(extension: Extension): void;
}
```

#### RegistryReader

```ts
interface RegistryReader<Tool extends ToolRegistration = ToolRegistration> {
  snapshot(): RegistrySnapshot<Tool>;
  subscribe(listener: () => void): () => void;
}
```

#### RegistrySnapshot

```ts
interface RegistrySnapshot<
  Tool extends ToolRegistration = ToolRegistration,
> {
  installed(): readonly Extension<Tool>[];
  extension(name: string): Extension<Tool> | undefined;
  tools(): readonly {
    readonly extension: Extension<Tool>;
    readonly tool: Tool;
  }[];
  sections(): readonly {
    readonly extension: Extension<Tool>;
    readonly section: PromptSection<Tool>;
  }[];
  tasks(): readonly AnyTask[];
  task(name: string): AnyTask | undefined;
}
```

#### Report

```ts
type Report = ReportInfo & {
  readonly error: unknown;
};
```

#### ReportFrom

```ts
type ReportFrom =
  | {
      readonly kind: 'extension';
      readonly extension?: string;
    }
  | {
      readonly kind: 'host';
      readonly callback: HostCallback;
    };
```

#### ReportInfo

```ts
type ReportInfo =
  | {
      readonly kind: 'storage_failed';
    }
  | {
      readonly kind: 'task_faulted';
      readonly task: ReportTask;
      readonly extension?: string;
      readonly reason: 'threw' | 'restart_limit';
    }
  | {
      readonly kind: 'task_interrupted';
      readonly task: ReportTask;
      readonly extension?: string;
      readonly reason: 'restart_limit' | 'interrupted';
      readonly restarts: number;
    }
  | {
      readonly kind: 'migration_failed';
      readonly task: ReportTask;
      readonly extension?: string;
    }
  | {
      readonly kind: 'task_outdated';
      readonly task: ReportTask;
      readonly extension?: string;
      readonly reason: 'missing_task' | 'task_too_old' | 'migration_failed';
    }
  | {
      readonly kind: 'task_error';
      readonly task: ReportTask;
      readonly extension?: string;
    }
  | {
      readonly kind: 'extension_error';
      readonly extension?: string;
      readonly task?: ReportTask;
      readonly conversationId?: ConversationId;
    }
  | {
      readonly kind: 'host_error';
      readonly callback: HostCallback;
      readonly task?: ReportTask;
    }
  | {
      readonly kind: 'listener_error';
    };
```

#### Settings

```ts
type Settings = {
  readonly extensions?: readonly Extension[];
  readonly stream: ConversationStreamOptions;
  readonly retry: ConversationRetryPolicy;
  readonly compaction: CompactionPolicy &
    Pick<CompactionSettings, 'modelOverrides'>;
  readonly progress: ProgressPolicy;
  readonly toolExecution: ToolExecutionMode;
  readonly steeringMode: QueueMode;
  readonly followUpMode: QueueMode;
  readonly contextRetentionMs: number;
  readonly documentRetentionMs: number;
  readonly afterFailedRun: AfterFailedRun;
  readonly restartLimit: number;
};
```

## Test an extension

Import these names from `koa:extension/test`. `openTest` uses a scripted model and a session in memory. Give `replies` and `dialogs` in order. Use `call` for a model reply that calls a tool, or `run` to test a tool without the model. Call `close` when the test ends.

[`call`](#call) · [`openTest`](#opentest) · [`Reply`](#reply) · [`Test`](#test) · [`TestOptions`](#testoptions)

#### call

```ts
declare const call: (tool: string, args: JsonObject) => AssistantMessage;
```

#### openTest

```ts
declare function openTest(
  source: KoaExtension,
  { replies, parent, settings, dialogs, cwd, data }?: TestOptions,
): Promise<Test>;
```

#### Reply

```ts
type Reply = string | Error | AssistantMessage | FauxResponseFactory;
```

Related types (not exported):

```ts
type FauxResponseFactory = (
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  state: FauxProviderState,
  model: Model<string>,
) => AssistantMessage | Promise<AssistantMessage>;
interface FauxProviderState {
  callCount: number;
  deferredFetchCount: number;
  cancelledDeferred: DeferredHandle[];
}
```

#### Test

`requests` contains the inputs to the model. `section` reads the last request. `reopen` and `fork` close this test and return a new one.

```ts
type Test = {
  readonly koa: Koa;
  readonly notices: readonly {
    text: string;
    level: 'info' | 'warning' | 'error';
  }[];
  readonly requests: readonly TranscriptContext[];
  section(name: string): string | undefined;
  prompt(text: string): Promise<string>;
  command(name: string, args?: string): Promise<void>;
  run(
    tool: string,
    args: JsonObject,
    options?: {
      signal?: AbortSignal;
    },
  ): Promise<{
    text: string;
    isError: boolean;
    details: ToolResultMessage['details'];
    shown: string[];
  }>;
  entries(): Promise<SessionEntry[]>;
  reopen(): Promise<Test>;
  fork(): Promise<Test>;
  close(): Promise<void>;
};
```

#### TestOptions

```ts
type TestOptions = {
  replies?: readonly Reply[];
  parent?: string;
  settings?: JsonObject;
  dialogs?: readonly (string | boolean | undefined)[];
  cwd?: string;
  data?: {
    execute?(
      sql: string,
      params: readonly SqlValue[] | undefined,
    ): SqlResult | Promise<SqlResult>;
    watch?(
      sql: string,
      params: readonly SqlValue[] | undefined,
    ): AsyncIterable<readonly SqlRow[]>;
    call?(
      name: string,
      args: {
        readonly [key: string]: Json;
      },
    ): Json | Promise<Json>;
  };
};
```

## Notices

```text
Pi 1.11.0 (chord, pi-agent-core, pi-ai, pi-coding-agent, pi-durable, pi-schema, pi-telemetry, pi-tui)

MIT License

Copyright (c) 2026 Earendil Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

TypeBox

The MIT License (MIT)

Copyright (c) 2017-2026 Haydn Paterson

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
