// Generated with npm run generate in website/scripts.
declare module 'koa:extension' {
  function StringEnum<T extends readonly string[]>(
    values: T,
    options?: {
      description?: string;
      default?: T[number];
    },
  ): Schema<T[number]>;
  type Schema<T = unknown> = {
    readonly [keyword: string]: unknown;
  } & {
    readonly [STATIC]?: T;
  };
  const STATIC: unique symbol;
  function arr<T>(
    items: Schema<T>,
    options?: Annotations<T[]> & {
      readonly minItems?: number;
      readonly maxItems?: number;
      readonly uniqueItems?: boolean;
    },
  ): Schema<T[]>;
  interface Annotations<T = unknown> {
    readonly title?: string;
    readonly description?: string;
    readonly examples?: readonly T[];
    readonly deprecated?: boolean;
    readonly default?: T;
  }
  function bool(options?: Annotations<boolean>): Schema<boolean>;
  function int(options?: Annotations<number> & NumberBounds): Schema<number>;
  interface NumberBounds {
    readonly minimum?: number;
    readonly maximum?: number;
    readonly exclusiveMinimum?: number;
    readonly exclusiveMaximum?: number;
    readonly multipleOf?: number;
  }
  function num(options?: Annotations<number> & NumberBounds): Schema<number>;
  function obj<const P extends Properties>(
    properties: P,
    options?: Annotations<StaticObject<P>> & {
      readonly open?: boolean;
    },
  ): Schema<StaticObject<P>>;
  type Properties = {
    readonly [name: string]: Schema | Optional;
  };
  class Optional<S extends Schema = Schema> {
    readonly [OPTIONAL_TYPE]?: S;
    readonly schema: S;
    constructor(schema: S);
  }
  const OPTIONAL_TYPE: unique symbol;
  type StaticObject<P extends Properties> = Simplify<
    {
      -readonly [K in keyof P as P[K] extends Optional ? never : K]: Static<
        P[K]
      >;
    } & {
      -readonly [
        K in keyof P as P[K] extends Optional ? K : never
      ]?: P[K] extends Optional<infer S> ? Static<S> : never;
    }
  >;
  type Simplify<T> = {
    [K in keyof T]: T[K];
  } & {};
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
  type TypeBoxStatic<S> = S extends {
    readonly '~kind': infer K;
  }
    ? KindStatic<S, K>
    : S extends {
          readonly '~unsafe': infer T;
        }
      ? T
      : unknown;
  type KindStatic<S, K> = K extends keyof Primitives
    ? Primitives[K]
    : K extends 'Literal'
      ? S extends {
          readonly const: infer V;
        }
        ? V
        : unknown
      : K extends 'Array'
        ? S extends {
            readonly items: infer I;
          }
          ? Static<I>[]
          : unknown
        : K extends 'Object'
          ? S extends {
              readonly properties: infer P;
            }
            ? ObjectStatic<P>
            : unknown
          : K extends 'Union'
            ? S extends {
                readonly anyOf: readonly (infer B)[];
              }
              ? Static<B>
              : unknown
            : K extends 'Record'
              ? S extends {
                  readonly patternProperties: infer P;
                }
                ? Record<RecordKey<keyof P>, Static<P[keyof P]>>
                : unknown
              : K extends 'Enum'
                ? S extends {
                    readonly enum: readonly (infer V)[];
                  }
                  ? V
                  : unknown
                : K extends 'Tuple'
                  ? S extends {
                      readonly items: infer I extends readonly unknown[];
                    }
                    ? {
                        -readonly [N in keyof I]: Static<I[N]>;
                      }
                    : unknown
                  : unknown;
  interface Primitives {
    String: string;
    Number: number;
    Integer: number;
    Boolean: boolean;
    Null: null;
    BigInt: bigint;
    Undefined: undefined;
    Unknown: unknown;
    Any: any;
  }
  type ObjectStatic<P> = keyof P extends never
    ? object
    : SchemaSimplify<
        {
          -readonly [
            K in keyof P as P[K] extends SchemaOptional | SchemaReadonly
              ? never
              : K
          ]: Static<P[K]>;
        } & {
          -readonly [
            K in keyof P as P[K] extends SchemaOptional
              ? P[K] extends SchemaReadonly
                ? never
                : K
              : never
          ]?: Static<P[K]>;
        } & {
          readonly [
            K in keyof P as P[K] extends SchemaReadonly
              ? P[K] extends SchemaOptional
                ? never
                : K
              : never
          ]: Static<P[K]>;
        } & {
          readonly [
            K in keyof P as P[K] extends SchemaOptional
              ? P[K] extends SchemaReadonly
                ? K
                : never
              : never
          ]?: Static<P[K]>;
        }
      >;
  type SchemaSimplify<T> = {
    [K in keyof T]: T[K];
  } & {};
  type SchemaOptional = {
    readonly '~optional': true;
  };
  type SchemaReadonly = {
    readonly '~readonly': true;
  };
  type RecordKey<Pattern> = Pattern extends
    '^-?(?:0|[1-9][0-9]*)$' | '^-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?$'
    ? number
    : string;
  function oneOf<const V extends readonly (string | number | boolean | null)[]>(
    values: V,
    options?: Annotations<V[number]>,
  ): Schema<V[number]>;
  function opt<S extends Schema>(schema: S): Optional<S>;
  function str(
    options?: Annotations<string> &
      LengthBounds & {
        readonly pattern?: string;
        readonly format?: string;
      },
  ): Schema<string>;
  interface LengthBounds {
    readonly minLength?: number;
    readonly maxLength?: number;
  }
  type Api = KnownApi | (string & {});
  type KnownApi =
    | 'openai-completions'
    | 'mistral-conversations'
    | 'openai-responses'
    | 'azure-openai-responses'
    | 'openai-codex-responses'
    | 'anthropic-messages'
    | 'bedrock-converse-stream'
    | 'google-generative-ai'
    | 'google-vertex'
    | 'google-interactions'
    | 'pi-messages';
  interface ImageContent {
    type: 'image';
    data: string;
    mimeType: string;
  }
  type JsonValue =
    | null
    | boolean
    | number
    | string
    | JsonValue[]
    | {
        [key: string]: JsonValue;
      };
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
  type ProviderId = KnownProvider | string;
  type KnownProvider =
    | 'amazon-bedrock'
    | 'ant-ling'
    | 'anthropic'
    | 'google'
    | 'google-ai-ultra'
    | 'google-vertex'
    | 'openai'
    | 'azure'
    | 'openai-codex'
    | 'radius'
    | 'typesafe'
    | 'nvidia'
    | 'deepseek'
    | 'github-copilot'
    | 'xai'
    | 'groq'
    | 'cerebras'
    | 'openrouter'
    | 'vercel-ai-gateway'
    | 'zai'
    | 'zai-coding-cn'
    | 'mistral'
    | 'minimax'
    | 'minimax-cn'
    | 'moonshotai'
    | 'moonshotai-cn'
    | 'huggingface'
    | 'fireworks'
    | 'together'
    | 'baseten'
    | 'opencode'
    | 'opencode-go'
    | 'kimi-coding'
    | 'meta'
    | 'cloudflare-workers-ai'
    | 'cloudflare-ai-gateway'
    | 'qwen-token-plan'
    | 'qwen-token-plan-cn'
    | 'qwen-token-plan-individual'
    | 'qwen-token-plan-individual-cn'
    | 'xiaomi'
    | 'xiaomi-token-plan-cn'
    | 'xiaomi-token-plan-ams'
    | 'xiaomi-token-plan-sgp';
  type ModelInputModality = Static<typeof ModelInputModalitySchema>;
  const ModelInputModalitySchema: Schema<'image' | 'text'>;
  type ModelInputLimits = Static<typeof ModelInputLimitsSchema>;
  const ModelInputLimitsSchema: Schema<{
    maxRequestBytes?: number | undefined;
    images?:
      | {
          resize?:
            | {
                maxWidth?: number | undefined;
                maxHeight?: number | undefined;
                maxBytes?: number | undefined;
                jpegQuality?: number | undefined;
              }
            | undefined;
          maxPerMessage?: number | undefined;
          maxPerRequest?: number | undefined;
        }
      | undefined;
  }>;
  type ModelCost = Static<typeof ModelCostSchema>;
  const ModelCostSchema: Schema<{
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    imageOutput?: number | undefined;
    tiers?:
      | {
          input: number;
          output: number;
          cacheRead: number;
          cacheWrite: number;
          inputTokensAbove: number;
        }[]
      | undefined;
  }>;
  type ThinkingLevelMap = Static<typeof ThinkingLevelMapSchema>;
  const ThinkingLevelMapSchema: Schema<{
    off?: string | null | undefined;
    minimal?: string | null | undefined;
    low?: string | null | undefined;
    medium?: string | null | undefined;
    high?: string | null | undefined;
    xhigh?: string | null | undefined;
    max?: string | null | undefined;
  }>;
  type ModelPromptCache = Static<typeof ModelPromptCacheSchema>;
  const ModelPromptCacheSchema: Schema<{
    short?: number | undefined;
    long?: number | undefined;
  }>;
  type SamplingParams = Record<string, unknown>;
  type SamplingParamsByThinkingLevel = Partial<
    Record<ModelThinkingLevel, SamplingParams>
  >;
  type ModelThinkingLevel = Static<typeof ModelThinkingLevelSchema>;
  const ModelThinkingLevelSchema: Schema<
    'high' | 'low' | 'max' | 'medium' | 'minimal' | 'off' | 'xhigh'
  >;
  interface OpenAICompletionsCompat extends Static<
    typeof OpenAICompletionsCompatSchema
  > {}
  const OpenAICompletionsCompatSchema: Schema<{
    supportsStore?: boolean | undefined;
    supportsDeveloperRole?: boolean | undefined;
    supportsReasoningEffort?: boolean | undefined;
    supportsUsageInStreaming?: boolean | undefined;
    supportsFinishReason?: boolean | undefined;
    maxTokensField?: 'max_completion_tokens' | 'max_tokens' | undefined;
    requiresToolResultName?: boolean | undefined;
    requiresAssistantAfterToolResult?: boolean | undefined;
    requiresNonNullAssistantContent?: boolean | undefined;
    requiresToolsWithToolHistory?: boolean | undefined;
    requiresThinkingAsText?: boolean | undefined;
    requiresReasoningContentOnAssistantMessages?: boolean | undefined;
    thinkingFormat?:
      | 'ant-ling'
      | 'baseten'
      | 'chat-template'
      | 'deepseek'
      | 'openai'
      | 'openrouter'
      | 'qwen'
      | 'qwen-chat-template'
      | 'string-thinking'
      | 'together'
      | 'zai'
      | undefined;
    chatTemplateKwargs?:
      | Record<
          string,
          | string
          | number
          | boolean
          | {
              $var: 'thinking.budget' | 'thinking.effort' | 'thinking.enabled';
              omitWhenOff?: boolean | undefined;
            }
          | null
        >
      | undefined;
    chatTemplateArgs?:
      | Record<
          string,
          | string
          | number
          | boolean
          | {
              $var: 'thinking.budget' | 'thinking.effort' | 'thinking.enabled';
              omitWhenOff?: boolean | undefined;
            }
          | null
        >
      | undefined;
    openRouterRouting?:
      | {
          allow_fallbacks?: boolean | undefined;
          require_parameters?: boolean | undefined;
          data_collection?: 'allow' | 'deny' | undefined;
          zdr?: boolean | undefined;
          enforce_distillable_text?: boolean | undefined;
          order?: string[] | undefined;
          only?: string[] | undefined;
          ignore?: string[] | undefined;
          quantizations?: string[] | undefined;
          sort?:
            | string
            | {
                by?: string | undefined;
                partition?: string | null | undefined;
              }
            | undefined;
          max_price?:
            | {
                prompt?: string | number | undefined;
                completion?: string | number | undefined;
                image?: string | number | undefined;
                audio?: string | number | undefined;
                request?: string | number | undefined;
              }
            | undefined;
          preferred_min_throughput?:
            | number
            | {
                p50?: number | undefined;
                p75?: number | undefined;
                p90?: number | undefined;
                p99?: number | undefined;
              }
            | undefined;
          preferred_max_latency?:
            | number
            | {
                p50?: number | undefined;
                p75?: number | undefined;
                p90?: number | undefined;
                p99?: number | undefined;
              }
            | undefined;
        }
      | undefined;
    vercelGatewayRouting?:
      | {
          only?: string[] | undefined;
          order?: string[] | undefined;
        }
      | undefined;
    zaiToolStream?: boolean | undefined;
    thinkingTokenBudgetField?:
      | 'thinking_budget'
      | 'thinking_budget_tokens'
      | 'thinking_token_budget'
      | undefined;
    supportsThinkingTokenBudget?: boolean | undefined;
    supportsOpenAIGrammarTools?: boolean | undefined;
    supportsMidConvoSystemMessages?: boolean | undefined;
    supportsMidConvoToolAdditions?: boolean | undefined;
    supportsStrictMode?: boolean | undefined;
    cacheControlFormat?: 'anthropic' | undefined;
    sendSessionAffinityHeaders?: boolean | undefined;
    sessionAffinityFormat?:
      'openai' | 'openai-nosession' | 'openrouter' | undefined;
    promptCacheKeyMode?: 'auto' | 'disabled' | 'enabled' | undefined;
    supportsLongCacheRetention?: boolean | undefined;
    vllmPriority?: number | undefined;
  }>;
  interface OpenAIResponsesCompat extends Static<
    typeof OpenAIResponsesCompatSchema
  > {}
  const OpenAIResponsesCompatSchema: Schema<{
    supportsDeveloperRole?: boolean | undefined;
    supportsMidConvoSystemMessages?: boolean | undefined;
    sessionAffinityFormat?:
      'openai' | 'openai-nosession' | 'openrouter' | undefined;
    promptCacheKeyMode?: 'auto' | 'disabled' | 'enabled' | undefined;
    supportsLongCacheRetention?: boolean | undefined;
    supportsStrictMode?: boolean | undefined;
    supportsOpenAIGrammarTools?: boolean | undefined;
    supportsAdditionalTools?: boolean | undefined;
    supportsToolSearch?: boolean | undefined;
    supportsExplicitPromptCacheMode?: boolean | undefined;
    supportsMidConvoEffort?: boolean | undefined;
    supportsMaxOutputTokens?: boolean | undefined;
  }>;
  interface AnthropicMessagesCompat extends Static<
    typeof AnthropicMessagesCompatSchema
  > {}
  const AnthropicMessagesCompatSchema: Schema<{
    supportsEagerToolInputStreaming?: boolean | undefined;
    supportsLongCacheRetention?: boolean | undefined;
    sendSessionAffinityHeaders?: boolean | undefined;
    sessionAffinityFormat?: 'openrouter' | undefined;
    supportsCacheControlOnTools?: boolean | undefined;
    supportsTemperature?: boolean | undefined;
    forceAdaptiveThinking?: boolean | undefined;
    allowEmptySignature?: boolean | undefined;
    supportsStrictTools?: boolean | undefined;
    supportsMidConvoEffort?: boolean | undefined;
    supportsMidConvoSystemMessages?: boolean | undefined;
    supportsMidConvoToolChanges?: boolean | undefined;
    supportsMessageThreads?: boolean | undefined;
    allowedFallbackModels?:
      | {
          provider: string;
          model: string;
          cost: {
            input: number;
            output: number;
            cacheRead: number;
            cacheWrite: number;
            imageOutput?: number | undefined;
            tiers?:
              | {
                  input: number;
                  output: number;
                  cacheRead: number;
                  cacheWrite: number;
                  inputTokensAbove: number;
                }[]
              | undefined;
          };
        }[]
      | undefined;
  }>;
  interface BedrockCompat extends Static<typeof BedrockCompatSchema> {}
  const BedrockCompatSchema: Schema<{
    supportsStrictMode?: boolean | undefined;
    supportsReasoningReplay?: boolean | undefined;
  }>;
  interface MistralConversationsCompat extends Static<
    typeof MistralConversationsCompatSchema
  > {}
  const MistralConversationsCompatSchema: Schema<{
    supportsMidConvoSystemMessages?: boolean | undefined;
    supportsStrictMode?: boolean | undefined;
  }>;
  interface GoogleCompat extends Static<typeof GoogleCompatSchema> {}
  const GoogleCompatSchema: Schema<{
    supportsStrictMode?: boolean | undefined;
    thinkingConfig?: 'budget' | 'level' | undefined;
    requiresToolCallId?: boolean | undefined;
  }>;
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
  interface Provider<TApi extends Api = Api> {
    readonly id: string;
    readonly name: string;
    readonly baseUrl?: string;
    readonly headers?: ProviderHeaders;
    readonly auth: ProviderAuth;
    getModels(): readonly Model<TApi>[];
    getAllModels?(): readonly ProviderModel<TApi>[];
    getDefaultModelId?(): string | undefined;
    refreshModels?(context: RefreshModelsContext): Promise<void>;
    readonly refreshModelsAuth?: 'credential' | 'configured';
    filterModels?(
      models: readonly Model<TApi>[],
      credential: AiCredential | undefined,
    ): readonly Model<TApi>[];
    filterAllModels?(
      models: readonly ProviderModel<TApi>[],
      credential: AiCredential | undefined,
    ): readonly ProviderModel<TApi>[];
    readonly chatApis?: readonly Api[];
    stream<T extends TApi>(
      model: Model<T>,
      context: TranscriptContext,
      options?: ApiStreamOptions<T>,
    ): AssistantMessageEventStream;
    streamSimple(
      model: Model<TApi>,
      context: TranscriptContext,
      options?: SimpleStreamOptions,
    ): AssistantMessageEventStream;
    fetchDeferred?(
      model: Model<TApi>,
      handle: DeferredHandle,
      options?: DeferredFetchOptions,
    ): AssistantMessageEventStream;
    cancelDeferred?(
      model: Model<TApi>,
      handle: DeferredHandle,
      options?: DeferredCancelOptions,
    ): Promise<void>;
    readonly imageApis?: readonly ImageApi[];
    generateImages?(
      model: ImageModel<ImageApi>,
      context: ImagesContext,
      options?: ImagesOptions,
    ): Promise<AssistantImages>;
    readonly classifierApis?: readonly ClassifierApi[];
    classify?(
      model: ClassifierModel<ClassifierApi>,
      context: ClassifierContext,
      options?: ClassifierOptions,
    ): Promise<ClassifierResult>;
  }
  type ProviderHeaders = Record<string, string | null>;
  interface ProviderAuth {
    apiKey?: ApiKeyAuth;
    oauth?: OAuthAuth;
  }
  interface ApiKeyAuth {
    name: string;
    login?(interaction: ProviderAuthInteraction): Promise<ApiKeyCredential>;
    check?(input: {
      ctx: AuthContext;
      credential?: ApiKeyCredential;
      signal: AbortSignal;
    }): Promise<AuthCheck | undefined>;
    resolve(input: {
      ctx: AuthContext;
      credential?: ApiKeyCredential;
      signal: AbortSignal;
    }): Promise<AuthResult | undefined>;
  }
  type ProviderAuthInteraction = AuthInteraction & {
    signal: AbortSignal;
  };
  interface AuthInteraction {
    signal?: AbortSignal;
    prompt(prompt: AuthPrompt): Promise<string>;
    notify(event: AuthEvent): void;
    catchRedirect?(
      request: AuthRedirectRequest,
    ): Promise<AuthRedirect | undefined>;
  }
  type AuthPrompt = {
    signal?: AbortSignal;
  } & (
    | {
        type: 'text';
        message: string;
        placeholder?: string;
      }
    | {
        type: 'secret';
        message: string;
        placeholder?: string;
      }
    | {
        type: 'select';
        message: string;
        options: readonly {
          id: string;
          label: string;
          description?: string;
        }[];
        default?: string;
      }
    | {
        type: 'manual_code';
        message: string;
        placeholder?: string;
      }
  );
  type AuthEvent =
    | {
        type: 'info';
        message: string;
        links?: readonly AuthInfoLink[];
      }
    | {
        type: 'auth_url';
        url: string;
        instructions?: string;
      }
    | {
        type: 'device_code';
        userCode: string;
        verificationUri: string;
        openBrowserOnConfirm?: boolean;
        copyCodeOnConfirm?: boolean;
        intervalSeconds?: number;
        expiresInSeconds?: number;
      }
    | {
        type: 'progress';
        message: string;
      };
  interface AuthInfoLink {
    url: string;
    label?: string;
  }
  interface AuthRedirectRequest {
    accepts: AuthRedirectAccepts;
    state?: string;
    signal: AbortSignal;
  }
  type AuthRedirectAccepts =
    | {
        type: 'exact';
        uri: string;
      }
    | {
        type: 'loopback';
        path?: string;
      }
    | {
        type: 'any';
      };
  interface AuthRedirect {
    uri: string;
    wait(): Promise<string>;
  }
  interface ApiKeyCredential {
    type: 'api_key';
    key?: string;
    env?: ProviderEnv;
  }
  type ProviderEnv = Record<string, string>;
  interface AuthContext {
    env(name: string): Promise<string | undefined>;
    fileExists(path: string): Promise<boolean>;
  }
  interface AuthCheck {
    source?: string;
    type: 'api_key' | 'oauth';
  }
  interface AuthResult {
    auth: ModelAuth;
    env?: ProviderEnv;
    source?: string;
  }
  interface ModelAuth {
    apiKey?: string;
    headers?: ProviderHeaders;
    baseUrl?: string;
  }
  interface OAuthAuth {
    name: string;
    isSubscription?: boolean;
    loginLabel?: string;
    signedInLabel?: string;
    login(
      interaction: ProviderAuthInteraction,
      options?: LoginOptions,
    ): Promise<OAuthCredential>;
    refresh(
      credential: OAuthCredential,
      signal: AbortSignal,
    ): Promise<OAuthCredential>;
    toAuth(credential: OAuthCredential): Promise<ModelAuth>;
  }
  interface LoginOptions {
    getDeviceId?: () => string;
    agentName?: string;
  }
  interface OAuthCredential extends OAuthCredentials {
    type: 'oauth';
  }
  interface OAuthCredentials {
    refresh: string;
    access: string;
    expires: number;
    [key: string]: unknown;
  }
  type ProviderModel<TApi extends Api> =
    Model<TApi> | ImageModel<ImageApi> | ClassifierModel<ClassifierApi>;
  interface ImageModel<TApi extends ImageApi> extends BaseModel<TApi> {
    type: 'image';
    output: ('text' | 'image')[];
  }
  type ImageApi = KnownImageApi | (string & {});
  type KnownImageApi =
    'openrouter-chat-images' | 'openrouter-images' | 'pi-image';
  interface ClassifierModel<
    TApi extends ClassifierApi,
  > extends BaseModel<TApi> {
    type: 'classifier';
    contextWindow: number;
    compat?: TApi extends
      'typesafe-system-one' | 'cloudflare-workers-ai-system-one'
      ? SystemOneCompat
      : never;
  }
  type ClassifierApi = KnownClassifierApi | (string & {});
  type KnownClassifierApi =
    | 'typesafe-system-one'
    | 'cloudflare-workers-ai-system-one'
    | 'llama-cpp-classify'
    | 'openai-decisions'
    | 'pi-decision';
  interface SystemOneCompat extends Static<typeof SystemOneCompatSchema> {}
  const SystemOneCompatSchema: Schema<{
    imageInput?: 'assets' | 'images' | 'state-image-urls' | undefined;
    sendImageOptInHeader?: boolean | undefined;
  }>;
  interface RefreshModelsContext {
    credential?: AiCredential;
    stored?: Readonly<ModelsStoreEntry>;
    publish(publication: ModelsPublication): Promise<boolean>;
    allowNetwork: boolean;
    force?: boolean;
    signal: AbortSignal;
    baseUrl?: string;
  }
  type AiCredential = ApiKeyCredential | OAuthCredential;
  interface ModelsStoreEntry {
    models: readonly AnyModel[];
    lastModified?: number;
    checkedAt?: number;
    etag?: string;
    source?: string;
  }
  type AnyModel = ModelTypeMap[ModelType];
  interface ModelTypeMap {
    chat: Model<Api>;
    image: ImageModel<ImageApi>;
    classifier: ClassifierModel<ClassifierApi>;
  }
  type ModelType = keyof ModelTypeMap;
  interface ModelsPublication {
    persist?: ModelsStoreEntry | null;
    update?: () => void;
  }
  type TranscriptContext = {
    messages: Message[];
    readonly [transcriptContextBrand]: true;
  };
  type Message =
    SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;
  interface SystemMessage {
    role: 'system';
    content: string | TextContent[];
    sections?: Record<string, string | null>;
    toolsAdded?: Tool[];
    toolsRemoved?: ToolReference[];
    timestamp: number;
  }
  interface TextContent {
    type: 'text';
    text: string;
    textSignature?: string;
  }
  interface Tool<TParameters extends object = object> {
    name: string;
    description: string;
    parameters: TParameters;
    constrainedSampling?: false | ConstrainedSamplingConfig;
  }
  type ConstrainedSamplingConfig =
    | {
        type: 'json_schema';
        strict: 'prefer' | 'require';
      }
    | {
        type: 'grammar';
        variants: GrammarVariants;
      };
  type GrammarVariants = Partial<Record<GrammarFormat, string>>;
  type GrammarFormat = 'openai_lark' | 'openai_regex';
  interface ToolReference {
    name: string;
  }
  interface UserMessage {
    role: 'user';
    content: string | (TextContent | ImageContent)[];
    timestamp: number;
  }
  interface AssistantMessage {
    role: 'assistant';
    content: (TextContent | ThinkingContent | ToolCall)[];
    api: Api;
    provider: ProviderId;
    model: string;
    responseModel?: string;
    responseId?: string;
    providerThinkingLevel?: string;
    thinkingLevel?: ModelThinkingLevel;
    diagnostics?: AssistantMessageDiagnostic[];
    usage: Usage;
    stopReason: StopReason;
    deferred?: DeferredHandle;
    errorMessage?: string;
    rawStopReason?: string;
    endTurn?: boolean;
    timestamp: number;
    durationMs?: number;
  }
  interface ThinkingContent {
    type: 'thinking';
    thinking: string;
    thinkingSignature?: string;
    redacted?: boolean;
  }
  interface ToolCall {
    type: 'toolCall';
    id: string;
    name: string;
    arguments: AiJsonObject;
    thoughtSignature?: string;
    namespace?: string;
    argumentsError?: string;
  }
  type AiJsonObject = {
    [key: string]: AiJsonValue;
  };
  type AiJsonValue =
    null | boolean | number | string | readonly AiJsonValue[] | AiJsonObject;
  interface AssistantMessageDiagnostic {
    type: string;
    timestamp: number;
    error?: DiagnosticErrorInfo;
    details?: AiJsonObject;
  }
  interface DiagnosticErrorInfo {
    name?: string;
    message: string;
    stack?: string;
    code?: string | number;
  }
  interface Usage {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cacheWrite1h?: number;
    reasoning?: number;
    imageOutput?: number;
    totalTokens: number;
    cost: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      total: number;
      totalFromProvider?: boolean;
    };
  }
  type StopReason =
    | 'pending'
    | 'stop'
    | 'length'
    | 'toolUse'
    | 'error'
    | 'aborted'
    | 'deferred';
  interface DeferredHandle {
    provider: string;
    modelId: string;
    api: string;
    id: string;
    expiresAt?: number;
    pollAfterMs?: number;
    data?: AiJsonValue;
  }
  type ToolResultMessage<TDetails = AiJsonValue> =
    IsJsonCompatible<TDetails> extends true
      ? {
          role: 'toolResult';
          toolCallId: string;
          toolName: string;
          content: (TextContent | ImageContent)[];
          details?: JsonRepresentation<TDetails>;
          usage?: Usage;
          nestedCalls?: NestedToolCalls;
          isError: boolean;
          timestamp: number;
          durationMs?: number;
        }
      : never;
  type IsJsonCompatible<T> =
    IsAny<T> extends true
      ? false
      : unknown extends T
        ? false
        : IsExactlyJsonValue<T> extends true
          ? true
          : T extends null | boolean | number | string
            ? true
            : T extends undefined
              ? false
              : T extends readonly (infer TItem)[]
                ? IsJsonCompatible<TItem>
                : T extends (...args: never[]) => unknown
                  ? false
                  : T extends object
                    ? [InvalidJsonKeys<T>] extends [never]
                      ? true
                      : false
                    : false;
  type IsAny<T> = 0 extends 1 & T ? true : false;
  type IsExactlyJsonValue<T> = [T] extends [AiJsonValue]
    ? [AiJsonValue] extends [T]
      ? true
      : false
    : false;
  type InvalidJsonKeys<T extends object> = {
    [TKey in keyof T]-?: TKey extends string | number
      ? IsJsonProperty<T[TKey]> extends true
        ? never
        : TKey
      : TKey;
  }[keyof T];
  type IsJsonProperty<T> =
    IsAny<T> extends true
      ? false
      : unknown extends T
        ? false
        : [Exclude<T, undefined>] extends [never]
          ? true
          : IsJsonCompatible<Exclude<T, undefined>>;
  type JsonRepresentation<T> =
    IsAny<T> extends true
      ? AiJsonValue
      : unknown extends T
        ? AiJsonValue
        : [T] extends [AiJsonValue]
          ? T
          : T extends readonly unknown[]
            ? {
                [TKey in keyof T]: JsonRepresentation<
                  Exclude<T[TKey], undefined>
                >;
              }
            : T extends object
              ? {
                  [TKey in keyof T]: JsonRepresentation<
                    Exclude<T[TKey], undefined>
                  >;
                }
              : never;
  interface NestedToolCalls {
    calls: NestedToolCallRecord[];
    complete: boolean;
  }
  interface NestedToolCallRecord {
    id: string;
    name: string;
    arguments?: AiJsonObject;
    argumentsBytes?: number;
    status: 'ok' | 'error' | 'unfinished';
    durationMs?: number;
    error?: string;
  }
  const transcriptContextBrand: unique symbol;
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
  interface AnthropicOptions extends StreamOptions {
    thinkingEnabled?: boolean;
    thinkingBudgetTokens?: number;
    effort?: AnthropicEffort;
    thinkingDisplay?: AnthropicThinkingDisplay;
    interleavedThinking?: boolean;
    toolChoice?:
      | 'auto'
      | 'any'
      | 'none'
      | {
          type: 'tool';
          name: string;
        };
    client?: Anthropic;
    claudeCodeToolNames?: boolean;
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
  interface TelemetrySpan extends TelemetryContext {
    addLink(link: SpanLink): void;
    addEvent(name: string, attributes?: SpanAttributes): void;
    setAttributes(attributes: SpanAttributes): void;
    setStatus(status: SpanStatus): void;
  }
  interface TelemetryContext {
    readonly metrics?: TelemetryMetrics;
    readonly propagation?: TelemetryPropagation;
    startSpan<T>(
      options: SpanOptions,
      callback: (span: TelemetrySpan) => T | Promise<T>,
    ): Promise<T>;
  }
  interface TelemetryMetrics {
    counter(name: string, options?: InstrumentOptions): TelemetryCounter;
    upDownCounter(
      name: string,
      options?: InstrumentOptions,
    ): TelemetryUpDownCounter;
    histogram(name: string, options?: HistogramOptions): TelemetryHistogram;
  }
  interface InstrumentOptions {
    description?: string;
    unit?: string;
  }
  interface TelemetryCounter {
    add(value: number, attributes?: SpanAttributes): void;
  }
  interface SpanAttributes {
    [name: string]: AttributeValue | undefined;
  }
  type AttributeValue =
    | string
    | number
    | boolean
    | readonly string[]
    | readonly number[]
    | readonly boolean[];
  interface TelemetryUpDownCounter {
    add(value: number, attributes?: SpanAttributes): void;
  }
  interface HistogramOptions extends InstrumentOptions {
    boundaries?: readonly number[];
  }
  interface TelemetryHistogram {
    record(
      value: number,
      attributes?: SpanAttributes,
      context?: TelemetryContext,
    ): void;
  }
  interface TelemetryPropagation {
    inject(context: TelemetryContext): TelemetryCarrier | undefined;
    extract(carrier: TelemetryCarrier | undefined): TelemetryContext;
  }
  type TelemetryCarrier = Record<string, string>;
  interface SpanOptions {
    name: string;
    attributes?: SpanAttributes;
    links?: readonly SpanLink[];
  }
  interface SpanLink {
    context: TelemetryContext;
    attributes?: SpanAttributes;
  }
  type SpanStatus =
    | {
        status: 'ok';
      }
    | {
        status: 'error';
        error?: {
          name: string;
          message: string;
        };
      };
  type FetchFunction = typeof globalThis.fetch;
  interface ProviderResponse {
    status: number;
    headers: Record<string, string>;
  }
  interface ClientIdentity {
    userAgent?: UserAgentMode;
    attribution?: ClientAttribution | null;
    version?: string;
    client?: string;
  }
  type UserAgentMode =
    | 'short'
    | 'detailed'
    | {
        custom: string;
      };
  interface ClientAttribution {
    name: string;
    url: string;
    categories?: string[];
  }
  type Transport = 'sse' | 'websocket' | 'websocket-cached' | 'auto';
  type CacheRetention = Static<typeof CacheRetentionSchema>;
  const CacheRetentionSchema: Schema<'long' | 'none' | 'short'>;
  type AnthropicEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  type AnthropicThinkingDisplay = 'summarized' | 'omitted';
  interface Anthropic {
    readonly completions: object;
    readonly messages: object;
    readonly models: object;
    readonly files: object;
    readonly skills: object;
    readonly beta: {
      readonly messages: {
        create(...args: never[]): { asResponse(): Promise<Response> };
      };
    };
    readonly apiKey: null | string;
    readonly authToken: null | string;
    readonly webhookKey: null | string;
    readonly credentials: null | ((...args: never[]) => unknown);
    readonly baseURL: string;
    readonly maxRetries: number;
    readonly timeout: number;
    readonly logger: object;
    readonly logLevel: undefined | 'off' | 'error' | 'warn' | 'info' | 'debug';
    readonly fetchOptions: undefined | object;
    readonly middleware: object;
    readonly withOptions: (...args: never[]) => unknown;
    readonly buildURL: (...args: never[]) => unknown;
    readonly _calculateNonstreamingTimeout: (...args: never[]) => unknown;
    readonly get: (...args: never[]) => unknown;
    readonly post: (...args: never[]) => unknown;
    readonly patch: (...args: never[]) => unknown;
    readonly put: (...args: never[]) => unknown;
    readonly delete: (...args: never[]) => unknown;
    readonly request: (...args: never[]) => unknown;
    readonly getAPIList: (...args: never[]) => unknown;
    readonly requestAPIList: (...args: never[]) => unknown;
    readonly fetchWithTimeout: (...args: never[]) => unknown;
    readonly calculateNonstreamingTimeout: (...args: never[]) => unknown;
    readonly buildRequest: (...args: never[]) => unknown;
  }
  interface OpenAICompletionsOptions extends StreamOptions {
    toolChoice?: ChatCompletionToolChoiceOption;
    reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    thinkingBudgets?: ThinkingBudgets;
  }
  type ChatCompletionToolChoiceOption =
    | 'none'
    | 'auto'
    | 'required'
    | ChatCompletionAllowedToolChoice
    | ChatCompletionNamedToolChoice
    | ChatCompletionNamedToolChoiceCustom;
  interface ChatCompletionAllowedToolChoice {
    allowed_tools: ChatCompletionAllowedTools;
    type: 'allowed_tools';
  }
  interface ChatCompletionAllowedTools {
    mode: 'auto' | 'required';
    tools: Array<{
      [key: string]: unknown;
    }>;
  }
  interface ChatCompletionNamedToolChoice {
    function: ResourcesFunction;
    type: 'function';
  }
  interface ResourcesFunction {
    name: string;
  }
  interface ChatCompletionNamedToolChoiceCustom {
    custom: Custom;
    type: 'custom';
  }
  interface Custom {
    name: string;
  }
  interface ThinkingBudgets {
    minimal?: number;
    low?: number;
    medium?: number;
    high?: number;
  }
  interface OpenAIResponsesOptions extends StreamOptions {
    reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    reasoningSummary?: 'auto' | 'detailed' | 'concise' | null;
    serviceTier?: ResponseCreateParamsStreaming['service_tier'];
    toolChoice?: ResponseCreateParamsStreaming['tool_choice'];
  }
  interface ResponseCreateParamsStreaming {
    service_tier?: ServiceTier | null;
    tool_choice?:
      | ToolChoiceOptions
      | ToolChoiceAllowed
      | ToolChoiceTypes
      | ToolChoiceFunction
      | ToolChoiceMcp
      | ToolChoiceCustom
      | SpecificProgrammaticToolCallingParam
      | ToolChoiceApplyPatch
      | ToolChoiceShell;
  }
  type ServiceTier =
    | 'auto'
    | 'default'
    | 'flex'
    | 'scale'
    | 'priority'
    | 'fast'
    | 'ultrafast'
    | null;
  type ToolChoiceOptions = 'none' | 'auto' | 'required';
  interface ToolChoiceAllowed {
    mode: 'auto' | 'required';
    tools: Array<{
      [key: string]: unknown;
    }>;
    type: 'allowed_tools';
  }
  interface ToolChoiceTypes {
    type:
      | 'file_search'
      | 'web_search_preview'
      | 'computer'
      | 'computer_use_preview'
      | 'computer_use'
      | 'web_search_preview_2025_03_11'
      | 'image_generation'
      | 'code_interpreter'
      | 'mcp';
  }
  interface ToolChoiceFunction {
    name: string;
    type: 'function';
  }
  interface ToolChoiceMcp {
    server_label: string;
    type: 'mcp';
    name?: string | null;
  }
  interface ToolChoiceCustom {
    name: string;
    type: 'custom';
  }
  interface SpecificProgrammaticToolCallingParam {
    type: 'programmatic_tool_calling';
  }
  interface ToolChoiceApplyPatch {
    type: 'apply_patch';
  }
  interface ToolChoiceShell {
    type: 'shell';
  }
  interface OpenAICodexResponsesOptions extends StreamOptions {
    reasoningEffort?:
      'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    reasoningSummary?: 'auto' | 'concise' | 'detailed' | 'off' | 'on' | null;
    serviceTier?: ResponseCreateParamsStreaming['service_tier'];
    textVerbosity?: 'low' | 'medium' | 'high';
    toolChoice?: 'auto' | 'none' | 'required';
  }
  interface AzureOpenAIResponsesOptions extends AzureEndpointOptions {
    reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    toolChoice?: ResponseCreateParamsStreaming['tool_choice'];
    reasoningSummary?: 'auto' | 'detailed' | 'concise' | null;
  }
  interface AzureEndpointOptions extends StreamOptions {
    azureApiVersion?: string;
    azureResourceName?: string;
    azureBaseUrl?: string;
    azureDeploymentName?: string;
  }
  interface GoogleOptions extends StreamOptions {
    toolChoice?: 'auto' | 'none' | 'any';
    thinking?: {
      enabled: boolean;
      budgetTokens?: number;
      level?: GoogleApiThinkingLevel;
    };
  }
  type GoogleApiThinkingLevel =
    | 'THINKING_LEVEL_UNSPECIFIED'
    | 'MINIMAL'
    | 'LOW'
    | 'MEDIUM'
    | 'HIGH'
    | 'XHIGH';
  interface GoogleVertexOptions extends StreamOptions {
    toolChoice?: 'auto' | 'none' | 'any';
    thinking?: {
      enabled: boolean;
      budgetTokens?: number;
      level?: GoogleApiThinkingLevel;
    };
    project?: string;
    location?: string;
  }
  interface GoogleInteractionsOptions extends StreamOptions {
    toolChoice?: 'auto' | 'none' | 'any';
    thinkingLevel?: ResolvedGoogleThinkingLevel;
  }
  type ResolvedGoogleThinkingLevel = Exclude<ThinkingLevel, 'max'>;
  type ThinkingLevel = Static<typeof ThinkingLevelSchema>;
  const ThinkingLevelSchema: Schema<
    'high' | 'low' | 'max' | 'medium' | 'minimal' | 'xhigh'
  >;
  interface MistralOptions extends StreamOptions {
    toolChoice?:
      | 'auto'
      | 'none'
      | 'any'
      | 'required'
      | {
          type: 'function';
          function: {
            name: string;
          };
        };
    promptMode?: 'reasoning';
    reasoningEffort?: MistralReasoningEffort;
  }
  type MistralReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'max';
  interface BedrockOptions extends StreamOptions {
    region?: string;
    profile?: string;
    toolChoice?:
      | 'auto'
      | 'any'
      | 'none'
      | {
          type: 'tool';
          name: string;
        };
    reasoning?: ThinkingLevel;
    thinkingBudgets?: ThinkingBudgets;
    interleavedThinking?: boolean;
    thinkingDisplay?: BedrockThinkingDisplay;
    requestMetadata?: Record<string, string>;
    bearerToken?: string;
  }
  type BedrockThinkingDisplay = 'summarized' | 'omitted';
  interface PiMessagesOptions extends StreamOptions {
    reasoning?: ThinkingLevel;
    toolChoice?:
      | 'auto'
      | 'none'
      | 'required'
      | {
          type: 'function';
          function: {
            name: string;
          };
        };
    debug?: boolean;
  }
  class AssistantMessageEventStream extends EventStream<
    AssistantMessageEvent,
    AssistantMessage
  > {
    constructor();
    push(event: AssistantMessageEvent): void;
    end(result?: AssistantMessage): void;
  }
  class EventStream<T, R = T> implements AsyncIterable<T> {
    constructor(
      isComplete: (event: T) => boolean,
      extractResult: (event: T) => R,
    );
    push(event: T): void;
    end(result?: R): void;
    [Symbol.asyncIterator](): AsyncIterator<T>;
    result(): Promise<R>;
  }
  type AssistantMessageEvent =
    | {
        type: 'start';
        partial: AssistantMessage;
      }
    | {
        type: 'text_start';
        contentIndex: number;
        partial: AssistantMessage;
      }
    | {
        type: 'text_delta';
        contentIndex: number;
        delta: string;
        partial: AssistantMessage;
      }
    | {
        type: 'text_end';
        contentIndex: number;
        content: string;
        partial: AssistantMessage;
      }
    | {
        type: 'thinking_start';
        contentIndex: number;
        partial: AssistantMessage;
      }
    | {
        type: 'thinking_delta';
        contentIndex: number;
        delta: string;
        partial: AssistantMessage;
      }
    | {
        type: 'thinking_end';
        contentIndex: number;
        content: string;
        partial: AssistantMessage;
      }
    | {
        type: 'toolcall_start';
        contentIndex: number;
        partial: AssistantMessage;
      }
    | {
        type: 'toolcall_delta';
        contentIndex: number;
        delta: string;
        partial: AssistantMessage;
      }
    | {
        type: 'toolcall_end';
        contentIndex: number;
        toolCall: ToolCall;
        partial: AssistantMessage;
      }
    | {
        type: 'done';
        reason: Extract<StopReason, 'stop' | 'length' | 'toolUse' | 'deferred'>;
        message: AssistantMessage;
      }
    | {
        type: 'error';
        reason: Extract<StopReason, 'aborted' | 'error'>;
        error: AssistantMessage;
      };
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
  type ToolChoice = 'auto' | 'none';
  interface DeferredFetchOptions extends ProviderRequestOptions<Model<Api>> {
    wait?: number;
  }
  type DeferredCancelOptions = ProviderRequestOptions<Model<Api>>;
  interface ImagesContext {
    input: ImagesInputContent[];
  }
  type ImagesInputContent = TextContent | ImageContent;
  interface ImagesOptions extends ProviderRequestOptions<ImageModel<ImageApi>> {
    aspectRatio?: string;
    size?: string;
    sessionId?: string;
    metadata?: Record<string, unknown>;
  }
  interface AssistantImages {
    api: ImageApi;
    provider: ProviderId;
    model: string;
    output: ImagesOutputContent[];
    responseId?: string;
    usage?: Usage;
    stopReason: ImagesStopReason;
    errorMessage?: string;
    timestamp: number;
  }
  type ImagesOutputContent = TextContent | ImageContent;
  type ImagesStopReason = 'stop' | 'error' | 'aborted';
  interface ClassifierContext {
    state: AiJsonObject;
    images?: ImageContent[];
    questions: Record<string, ClassifierQuestion>;
  }
  type ClassifierQuestion =
    ClassifierChoiceQuestion | ClassifierScoreQuestion | ClassifierBoolQuestion;
  interface ClassifierChoiceQuestion {
    type: 'choice';
    instructions: string;
    criteria: Record<string, string>;
  }
  interface ClassifierScoreQuestion {
    type: 'score';
    instructions: string;
    criteria: string[];
  }
  interface ClassifierBoolQuestion {
    type: 'bool';
    instructions: string;
    criteria: {
      true: string;
      false: string;
    };
  }
  interface ClassifierOptions extends ProviderRequestOptions<
    ClassifierModel<ClassifierApi>
  > {
    temperature?: number;
    sessionId?: string;
  }
  interface ClassifierResult {
    api: ClassifierApi;
    provider: ProviderId;
    model: string;
    answers: Record<string, ClassifierAnswer>;
    usage?: Usage;
    responseId?: string;
    stopReason: ClassifierStopReason;
    errorMessage?: string;
    timestamp: number;
  }
  type ClassifierAnswer =
    ClassifierChoiceAnswer | ClassifierScoreAnswer | ClassifierBoolAnswer;
  interface ClassifierChoiceAnswer {
    type: 'choice';
    choice: string;
    probabilities: Record<string, number>;
    confidence: number;
  }
  interface ClassifierScoreAnswer {
    type: 'score';
    score: number;
    confidence: number;
  }
  interface ClassifierBoolAnswer {
    type: 'bool';
    probability: number;
  }
  type ClassifierStopReason = 'stop' | 'error' | 'aborted';
  interface ModelsRefreshOptions {
    allowNetwork?: boolean;
    providers?: readonly string[];
    force?: boolean;
    signal?: AbortSignal;
  }
  interface ModelsRefreshResult {
    aborted: boolean;
    errors: ReadonlyMap<string, Error>;
  }
  interface AuthOperationOptions {
    signal?: AbortSignal;
  }
  interface AuthResolutionOverrides {
    apiKey?: string;
    env?: ProviderEnv;
    minOAuthValidityMs?: number;
    signal?: AbortSignal;
  }
  type AuthType = 'api_key' | 'oauth';
  interface Context {
    systemPrompt?: string;
    messages: Message[];
    tools?: Tool[];
  }
  type ModelsApiStreamOptions<TApi extends Api> = ApiStreamOptions<TApi> &
    ModelsRequestTransforms;
  interface ModelsRequestTransforms {
    transformHeaders?: (
      headers: ProviderHeaders,
    ) => ProviderHeaders | Promise<ProviderHeaders>;
  }
  type ModelsSimpleStreamOptions = SimpleStreamOptions &
    ModelsRequestTransforms;
  type ModelsDeferredFetchOptions = DeferredFetchOptions &
    ModelsRequestTransforms;
  type ModelsDeferredCancelOptions = DeferredCancelOptions &
    ModelsRequestTransforms;
  type ModelsImagesOptions = ImagesOptions & ModelsRequestTransforms;
  type ModelsClassifierOptions = ClassifierOptions & ModelsRequestTransforms;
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
  interface ProviderImages {
    generateImages(
      model: ImageModel<ImageApi>,
      context: ImagesContext,
      options?: ImagesOptions,
    ): Promise<AssistantImages>;
  }
  interface ProviderClassifier {
    classify(
      model: ClassifierModel<ClassifierApi>,
      context: ClassifierContext,
      options?: ClassifierOptions,
    ): Promise<ClassifierResult>;
  }
  type ProviderModelConfig =
    | ProviderChatModelConfig
    | ProviderImageModelConfig
    | ProviderClassifierModelConfig;
  interface ProviderChatModelConfig extends ProviderModelConfigBase {
    type?: 'chat';
    api?: Api;
    reasoning: boolean;
    thinkingLevelMap?: Model<Api>['thinkingLevelMap'];
    promptCache?: Model<Api>['promptCache'];
    contextWindow: number;
    maxTokens: number;
    samplingParams?: Model<Api>['samplingParams'];
    samplingParamsByThinkingLevel?: Model<Api>['samplingParamsByThinkingLevel'];
    compat?: Model<Api>['compat'];
  }
  interface ProviderModelConfigBase {
    id: string;
    name: string;
    api?: string;
    baseUrl?: string;
    input: ('text' | 'image')[];
    inputLimits?: AnyModel['inputLimits'];
    cost: AnyModel['cost'];
    headers?: Record<string, string>;
    rank?: number;
    label?: string;
  }
  interface ProviderImageModelConfig extends ProviderModelConfigBase {
    type: 'image';
    api?: ImageApi;
    output: ('text' | 'image')[];
  }
  interface ProviderClassifierModelConfig extends ProviderModelConfigBase {
    type: 'classifier';
    api?: ClassifierApi;
    contextWindow: number;
    compat?: ClassifierModel<ClassifierApi>['compat'];
  }
  interface OAuthLoginCallbacks {
    onAuth(info: OAuthAuthInfo): void;
    onDeviceCode(info: OAuthDeviceCodeInfo): void;
    onPrompt(prompt: OAuthPrompt): Promise<string>;
    onProgress?(message: string): void;
    onManualCodeInput?(): Promise<string>;
    onSelect(prompt: OAuthSelectPrompt): Promise<string | undefined>;
    signal?: AbortSignal;
  }
  interface OAuthAuthInfo {
    url: string;
    instructions?: string;
  }
  interface OAuthDeviceCodeInfo {
    userCode: string;
    verificationUri: string;
    openBrowserOnConfirm?: boolean;
    copyCodeOnConfirm?: boolean;
    intervalSeconds?: number;
    expiresInSeconds?: number;
  }
  interface OAuthPrompt {
    message: string;
    placeholder?: string;
    allowEmpty?: boolean;
  }
  interface OAuthSelectPrompt {
    message: string;
    options: OAuthSelectOption[];
  }
  interface OAuthSelectOption {
    id: string;
    label: string;
  }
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
  interface SessionMessageEntry extends SessionEntryBase {
    type: 'message';
    message: AgentMessage;
  }
  interface SessionEntryBase {
    type: string;
    id: string;
    parentId: string | null;
    timestamp: string;
  }
  type AgentMessage = Message | CustomAgentMessages[keyof CustomAgentMessages];
  interface CustomAgentMessages {}
  interface CustomAgentMessages {
    bashExecution: BashExecutionMessage;
    custom: CustomMessage;
    branchSummary: BranchSummaryMessage;
    compactionSummary: CompactionSummaryMessage;
  }
  interface BashExecutionMessage {
    role: 'bashExecution';
    command: string;
    output: string;
    exitCode: number | undefined;
    cancelled: boolean;
    truncated: boolean;
    fullOutputPath?: string;
    fullOutputError?: string;
    timestamp: number;
    excludeFromContext?: boolean;
  }
  interface CustomMessage<T = unknown> {
    role: 'custom';
    customType: string;
    content: string | (TextContent | ImageContent)[];
    display: boolean;
    details?: T;
    timestamp: number;
  }
  interface BranchSummaryMessage {
    role: 'branchSummary';
    summary: string;
    fromId: string | null;
    timestamp: number;
  }
  interface CompactionSummaryMessage {
    role: 'compactionSummary';
    summary: string;
    tokensBefore: number;
    timestamp: number;
  }
  interface ThinkingLevelChangeEntry extends SessionEntryBase {
    type: 'thinking_level_change';
    thinkingLevel: string;
  }
  interface ModelChangeEntry extends SessionEntryBase {
    type: 'model_change';
    provider: string;
    modelId: string;
  }
  interface UsageEntry extends SessionEntryBase {
    type: 'usage';
    kind: string;
    provider: string;
    model: string;
    usage: Usage;
    note?: string;
  }
  interface CodingAgentCompactionEntry<T = unknown> extends SessionEntryBase {
    type: 'compaction';
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    details?: T;
    usage?: Usage;
    fromHook?: boolean;
    systemMessage?: SystemMessage;
  }
  interface BranchSummaryEntry<T = unknown> extends SessionEntryBase {
    type: 'branch_summary';
    fromId: string;
    summary: string;
    details?: T;
    usage?: Usage;
    fromHook?: boolean;
  }
  interface CustomEntry<T = unknown> extends SessionEntryBase {
    type: 'custom';
    customType: string;
    data?: T;
  }
  interface CustomMessageEntry<T = unknown> extends SessionEntryBase {
    type: 'custom_message';
    customType: string;
    content: string | (TextContent | ImageContent)[];
    details?: T;
    display: boolean;
  }
  interface ContextEditEntry extends SessionEntryBase {
    type: 'context_edit';
    targetId: string;
    replacement: {
      content: ContextEditableContent;
    } | null;
  }
  type ContextEditableContent =
    | UserMessage['content']
    | AssistantMessage['content']
    | ToolResultMessage['content']
    | CustomMessage['content'];
  interface LabelEntry extends SessionEntryBase {
    type: 'label';
    targetId: string;
    label: string | undefined;
  }
  interface SessionInfoEntry extends SessionEntryBase {
    type: 'session_info';
    name?: string;
  }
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
  interface ExtensionUIDialogOptions {
    signal?: AbortSignal;
    timeout?: number;
    blockedKind?: NonNullable<ProgramStatus['kind']>;
  }
  interface ProgramStatus {
    state: 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'clear';
    app?: string;
    kind?: 'permission' | 'question' | 'auth';
    message?: string;
  }
  type SqlValue =
    | null
    | boolean
    | number
    | string
    | readonly SqlValue[]
    | {
        readonly [key: string]: SqlValue | undefined;
      };
  type SqlRow = Readonly<Record<string, SqlValue>>;
  type SqlResult<R = SqlRow> = {
    readonly columns: readonly string[];
    readonly rows: readonly R[];
    readonly rowCount: number;
  };
  interface SqlWatch<R = SqlRow> extends AsyncIterable<readonly R[]> {
    close(): Promise<void>;
  }
  type Json =
    | null
    | boolean
    | number
    | string
    | readonly Json[]
    | {
        readonly [key: string]: Json;
      };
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
  type ModelText = string | (TextContent | ImageContent)[];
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
    latestEntryId(conversationId: ConversationId): Promise<EntryId | undefined>;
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
    settleSubmission(id: SubmissionId, settlement: SubmissionSettlement): void;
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
  type ConversationId = Id<'conversation'>;
  type Id<Kind extends string, Type = unknown> = number & {
    readonly [idBrand]: {
      readonly kind: Kind;
      readonly type: Type;
    };
  };
  const idBrand: unique symbol;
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
  type EntryId = Id<'entry'>;
  type TaskId<Result = unknown> = Id<'task', Result>;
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
  interface Entry<D extends JsonValue = never> {
    readonly kind: string;
    is(entry: EntryRecord | undefined): entry is TypedEntry<D>;
  }
  type TypedEntry<D extends JsonValue> = Omit<EntryRecord, 'data'> &
    ([D] extends [never]
      ? {
          readonly data?: never;
        }
      : {
          readonly data: D;
        });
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
  type TaskRecordBase<I, R> = {
    readonly trace?: TelemetryCarrier;
    readonly links?: readonly TelemetryCarrier[];
    readonly id: TaskId<R>;
    readonly conversationId: ConversationId;
    readonly kind: string;
    readonly version: number;
    readonly input: I;
    readonly owner?: TaskId;
    readonly background: boolean;
    readonly abortRequested: boolean;
    readonly abortReason?: 'restart';
    readonly abandonOnRestart?: true;
    readonly startedAt?: number;
    readonly endedAt?: number;
    readonly restarts?: number;
  };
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
  type JoinPolicy = 'failFast' | 'allSettled' | 'any';
  type SignalKey<T> = {
    readonly signal: string;
    readonly key: string;
    readonly '~value'?: T;
  };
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
  type TaskOutcomeError = {
    readonly message: string;
    readonly detail?: JsonValue;
  };
  type ConversationQuery = {
    readonly ownerConversationId?: ConversationId;
    readonly ownerTaskId?: TaskId;
    readonly order?: ScanOrder;
  };
  type ScanOrder = 'ascending' | 'descending';
  type Cursor = Readonly<Record<string, JsonValue>>;
  type Page<T, C> = {
    readonly items: readonly T[];
    readonly next?: C;
  };
  type DurableEntryQuery = {
    readonly conversationId: ConversationId;
    readonly minEntryId?: EntryId;
    readonly maxEntryId?: EntryId;
    readonly order?: ScanOrder;
  };
  type TaskQuery = {
    readonly conversationId?: ConversationId;
    readonly kind?: string;
    readonly status?: TaskState<JsonValue, JsonValue>['status'];
    readonly abortRequested?: boolean;
    readonly background?: boolean;
    readonly order?: ScanOrder;
  };
  type SubmissionId = Id<'submission'>;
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
  type SubmissionRecordBase = {
    readonly trace?: TelemetryCarrier;
    readonly id: SubmissionId;
    readonly conversationId: ConversationId;
    readonly requestId?: string;
    readonly notify?: SubmissionNotify;
  };
  type SubmissionNotify = {
    readonly taskId: TaskId;
    readonly key: string;
  };
  type ConversationOwnership =
    | {
        readonly kind: 'ownerless';
      }
    | {
        readonly kind: 'task';
        readonly taskId: TaskId;
      };
  type EntryDraft = Omit<
    EntryRecord,
    'id' | 'conversationId' | 'byTaskId' | 'head'
  > & {
    readonly head?: EntryId | 'self';
  };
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
  type PhaseHandler<I, P, S, R, H extends object> = (
    task: RunningTask<I, P, R>,
    runtime: TaskRuntime<I, S, R, H>,
    context: ChordContext,
  ) => Promise<void>;
  type RunningTask<I, S, R> = TaskRecord<I, S, R> & {
    readonly state: Extract<
      TaskState<S, R>,
      {
        readonly status: 'running';
      }
    >;
  };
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
    entry(id: EntryId, context: ChordContext): Promise<EntryRecord | undefined>;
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
  type JsonObject = {
    [key: string]: JsonValue;
  };
  type SessionDocToken<T extends JsonObject> = DocToken<
    T,
    CommonDocDefinition<T> & {
      readonly scope: 'session';
    }
  >;
  interface DocToken<T extends JsonObject, D extends DocDefinition<T>> {
    readonly definition: D;
    readonly [docType]?: T;
  }
  type DocDefinition<T extends JsonObject> = CommonDocDefinition<T> &
    DocumentSemantics;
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
  type Op =
    | readonly ['r', JsonValue]
    | readonly ['s', NonEmptyPath, JsonValue]
    | readonly ['d', NonEmptyPath]
    | readonly ['a', NonEmptyPath, string]
    | readonly ['t', NonEmptyPath, number]
    | readonly ['p', Path, number, number, JsonValue[]]
    | readonly ['m', Path, number[]];
  type NonEmptyPath = readonly [Seg, ...Seg[]];
  type Seg = string | number;
  type Path = readonly Seg[];
  type CheckpointInfo = {
    readonly deltasSinceBase: number;
  };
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
  type LatestConversationSemantics = {
    readonly scope: 'conversation';
    readonly history: 'latest';
    readonly fork: 'current' | 'initial';
  };
  type RewindableConversationSemantics = {
    readonly scope: 'conversation';
    readonly history: 'rewindable';
    readonly fork: 'asOf' | 'current' | 'initial';
  };
  const docType: unique symbol;
  interface ChordContext {
    readonly abortSignal: AbortSignal | undefined;
    readonly telemetry: TelemetrySpan;
    value<T>(key: ContextKey<T>): T | undefined;
    toString(): string;
  }
  interface ContextKey<T> {
    readonly token: symbol;
    readonly valueType?: (value: T) => T;
  }
  type DocumentWatch<T extends JsonObject> = WatchHandle<Readonly<T>>;
  interface WatchHandle<T> {
    readonly value: T;
    start(
      listener: (call: WatchCall<T>, context: ChordContext) => Promise<void>,
    ): void;
    stop(): Promise<WatchEnd>;
    readonly closed: Promise<WatchEnd>;
  }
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
  type ConversationDocToken<T extends JsonObject> = DocToken<
    T,
    CommonDocDefinition<T> &
      (LatestConversationSemantics | RewindableConversationSemantics)
  >;
  type TaskDocToken<T extends JsonObject> = DocToken<
    T,
    CommonDocDefinition<T> & {
      readonly scope: 'task';
    }
  >;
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
  interface DocFamilyToken<
    T extends JsonObject,
    I extends JsonValue,
    D extends DocFamilyDefinition<T, I>,
  > {
    readonly definition: D;
    readonly [docType]?: T;
  }
  type DocFamilyDefinition<T extends JsonObject, I extends JsonValue> = Omit<
    CommonDocDefinition<T>,
    'initial'
  > &
    DocumentSemantics & {
      readonly family: true;
      initial(seed: I): T;
    };
  type ConversationDocFamilyToken<
    T extends JsonObject,
    I extends JsonValue,
  > = DocFamilyToken<
    T,
    I,
    DocFamilyDefinition<T, I> &
      (LatestConversationSemantics | RewindableConversationSemantics)
  >;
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
  type DocumentReader = Pick<Session, 'snapshot' | 'snapshotAsOf'>;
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
  type CommitOptions = {
    readonly persistence?: CommitPersistence;
  };
  type CommitPersistence =
    | {
        readonly kind: 'immediate';
      }
    | {
        readonly kind: 'deferred';
        readonly withinMs?: number;
      };
  type SessionEnd =
    | {
        readonly kind: 'closed';
      }
    | {
        readonly kind: 'failed';
        readonly error: unknown;
      };
  type Observer<T> = {
    advance(call: WatchCall<T>, context: ChordContext): void;
    end(end: WatchEnd): void;
  };
  type Observation<T> = {
    readonly value: T;
    detach(): void;
  };
  type CommitObserver = {
    advance(publication: CommitPublication, context: ChordContext): void;
    end(end: WatchEnd): void;
  };
  type CommitPublication = {
    readonly seq: Seq;
    readonly changes: readonly CommitChange[];
  };
  type Seq = number & {
    readonly [seqBrand]: 'sequence';
  };
  const seqBrand: unique symbol;
  type CommitChange = TableCommitChange | DocumentCommitChange;
  type TableCommitChange = Extract<
    StorageWrite,
    {
      readonly type: 'conversation' | 'entry' | 'task' | 'submission';
    }
  >;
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
  type DocumentCreate = DocumentRecord extends infer Record
    ? Record extends DocumentRecord
      ? Omit<Record, 'createdAt' | 'retiredAt'>
      : never
    : never;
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
  type DocumentId = Id<'document'>;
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
  type DocumentCopySource = {
    readonly id: DocumentId;
    readonly at: DocumentPoint;
  };
  type DocumentPoint = Seq | 'current';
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
  type CommitObservation = {
    detach(): void;
  };
  type RewindableConversationDocToken<T extends JsonObject> = DocToken<
    T,
    CommonDocDefinition<T> & RewindableConversationSemantics
  >;
  type RewindableConversationDocFamilyToken<
    T extends JsonObject,
    I extends JsonValue,
  > = DocFamilyToken<
    T,
    I,
    DocFamilyDefinition<T, I> & RewindableConversationSemantics
  >;
  interface RegistrySnapshot<Tool extends ToolRegistration = ToolRegistration> {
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
  type ToolNamespace = {
    readonly name: string;
    readonly description: string;
    readonly instructions?: string;
    readonly pending?: boolean;
  };
  type ToolExecutionMode = 'parallel' | 'sequential';
  type ToolArgs<TParameters> =
    DurableIsAny<TParameters> extends true ? any : Static<TParameters>;
  type DurableIsAny<T> = boolean extends (T extends never ? true : false)
    ? true
    : false;
  type ToolOutcome<TDetails extends JsonValue = JsonValue> = {
    readonly structuredOutput: JsonValue | undefined;
    readonly details: TDetails | undefined;
  };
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
  type ModelRef = {
    readonly provider: string;
    readonly modelId: string;
  };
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
  type PromptSection<Tool extends ToolRegistration = ToolRegistration> = {
    readonly key: string;
    render(
      input: PromptInput<Tool>,
      context: ChordContext,
    ): string | undefined | Promise<string | undefined>;
    readonly tag?: boolean;
  };
  type PromptInput<Tool extends ToolRegistration = ToolRegistration> = {
    readonly conversationId: ConversationId;
    readonly agent: Agent<Tool>;
    readonly env: ExecutionEnv | undefined;
    readonly shown: Readonly<Record<string, string>>;
    readonly read: DocumentReader;
  };
  interface ExecutionEnv extends DurableFileSystem, Shell {}
  interface DurableFileSystem {
    readonly id: string;
    cwd: string;
    absolutePath(
      path: string,
      context: ChordContext,
    ): Promise<Result<string, FileError>>;
    joinPath(
      parts: string[],
      context: ChordContext,
    ): Promise<Result<string, FileError>>;
    readTextFile(
      path: string,
      context: ChordContext,
    ): Promise<Result<string, FileError>>;
    openTextLineReader(
      path: string,
      context: ChordContext,
    ): Promise<Result<TextLineReader, FileError>>;
    readTextLines(
      path: string,
      options:
        | {
            maxLines?: number;
          }
        | undefined,
      context: ChordContext,
    ): Promise<Result<string[], FileError>>;
    readBinaryFile(
      path: string,
      context: ChordContext,
    ): Promise<Result<Uint8Array, FileError>>;
    openBinaryReader(
      path: string,
      options:
        | {
            noFollow?: boolean;
          }
        | undefined,
      context: ChordContext,
    ): Promise<Result<BinaryReader, FileError>>;
    writeFile(
      path: string,
      content: string | Uint8Array,
      context: ChordContext,
    ): Promise<Result<void, FileError>>;
    appendFile(
      path: string,
      content: string | Uint8Array,
      context: ChordContext,
    ): Promise<Result<void, FileError>>;
    truncateFile(
      path: string,
      size: number,
      context: ChordContext,
    ): Promise<Result<void, FileError>>;
    flushFile(
      path: string,
      context: ChordContext,
    ): Promise<Result<void, FileError>>;
    flushDir(
      path: string,
      context: ChordContext,
    ): Promise<Result<void, FileError>>;
    renameFile(
      sourcePath: string,
      destinationPath: string,
      context: ChordContext,
    ): Promise<Result<void, FileError>>;
    fileInfo(
      path: string,
      context: ChordContext,
    ): Promise<Result<FileInfo, FileError>>;
    listDir(
      path: string,
      context: ChordContext,
    ): Promise<Result<FileInfo[], FileError>>;
    listFiles?(
      path: string,
      options: ListFilesOptions | undefined,
      context: ChordContext,
    ): Promise<Result<FileListing, FileError>>;
    openFileSearch?(
      path: string,
      options: FileSearchOptions | undefined,
      context: ChordContext,
    ): Promise<Result<FileSearch, FileError>>;
    openDirReader(
      path: string,
      context: ChordContext,
    ): Promise<Result<DirReader, FileError>>;
    watch(
      targets: readonly WatchTarget[],
      onChange: (change: FileChange) => void,
      context: ChordContext,
    ): Promise<Result<FileWatcher, FileError>>;
    canonicalPath(
      path: string,
      context: ChordContext,
    ): Promise<Result<string, FileError>>;
    exists(
      path: string,
      context: ChordContext,
    ): Promise<Result<boolean, FileError>>;
    createDir(
      path: string,
      options:
        | {
            recursive?: boolean;
          }
        | undefined,
      context: ChordContext,
    ): Promise<Result<void, FileError>>;
    remove(
      path: string,
      options:
        | {
            recursive?: boolean;
            force?: boolean;
          }
        | undefined,
      context: ChordContext,
    ): Promise<Result<void, FileError>>;
    createTempDir(
      prefix: string | undefined,
      context: ChordContext,
    ): Promise<Result<string, FileError>>;
    createTempFile(
      options:
        | {
            prefix?: string;
            suffix?: string;
          }
        | undefined,
      context: ChordContext,
    ): Promise<Result<string, FileError>>;
    cleanup(context: ChordContext): Promise<void>;
  }
  type Result<TValue, TError> =
    | {
        ok: true;
        value: TValue;
      }
    | {
        ok: false;
        error: TError;
      };
  class FileError extends Error {
    code: FileErrorCode;
    path?: string;
    constructor(
      code: FileErrorCode,
      message: string,
      path?: string,
      cause?: Error,
    );
  }
  type FileErrorCode =
    | 'aborted'
    | 'not_found'
    | 'permission_denied'
    | 'not_directory'
    | 'is_directory'
    | 'invalid'
    | 'not_supported'
    | 'unknown';
  interface TextLineReader {
    readLine(
      context: ChordContext,
    ): Promise<Result<TextLine | undefined, FileError>>;
    close(context: ChordContext): Promise<void>;
  }
  interface TextLine {
    text: string;
    terminated: boolean;
  }
  interface BinaryReader {
    info(context: ChordContext): Promise<Result<FileInfo, FileError>>;
    read(
      offset: number,
      length: number,
      context: ChordContext,
    ): Promise<Result<Uint8Array, FileError>>;
    scanLines(
      options: {
        startLine: number;
        endLine?: number;
      },
      context: ChordContext,
    ): Promise<Result<LineScan, FileError>>;
    close(context: ChordContext): Promise<void>;
  }
  interface FileInfo {
    name: string;
    path: string;
    kind: FileKind;
    size: number;
    mtimeMs: number;
  }
  type FileKind = 'file' | 'directory' | 'symlink';
  interface LineScan {
    newlines: number;
    start: number;
    end: number;
    firstLineEnd: number;
    lastLineStart: number;
    selectedBytes: number;
    firstLineBytes: number;
  }
  interface ListFilesOptions {
    hidden?: boolean;
    gitignore?: boolean;
    exclude?: readonly string[];
    maxEntries?: number;
    maxBytes?: number;
    timeoutMs?: number;
  }
  interface FileListing {
    entries: FileListEntry[];
    truncated: boolean;
  }
  interface FileListEntry {
    path: string;
    kind: FileKind;
  }
  interface FileSearchOptions {
    gitignore?: boolean;
    exclude?: readonly string[];
    defer?: readonly string[];
    maxEntries?: number;
  }
  interface FileSearch {
    query(
      text: string,
      options:
        | {
            limit?: number;
          }
        | undefined,
      context: ChordContext,
    ): Promise<Result<FileSearchResult, FileError>>;
    close(context: ChordContext): Promise<void>;
  }
  interface FileSearchResult {
    matches: FileSearchMatch[];
    scanned: number;
    complete: boolean;
    truncated: boolean;
  }
  interface FileSearchMatch {
    path: string;
    dir: boolean;
    marks?: number[];
  }
  interface DirReader {
    next(
      maxEntries: number,
      context: ChordContext,
    ): Promise<
      Result<
        {
          entries: FileInfo[];
          done: boolean;
        },
        FileError
      >
    >;
    close(context: ChordContext): Promise<void>;
  }
  interface WatchTarget {
    path: string;
    recursive?: boolean;
    exclude?: {
      hidden?: boolean;
      names?: readonly string[];
    };
  }
  type FileChange =
    | {
        readonly kind: 'paths';
        readonly paths: string[];
      }
    | {
        readonly kind: 'overflow';
      }
    | {
        readonly kind: 'failed';
        readonly error: FileError;
      };
  interface FileWatcher {
    readonly mode: 'native' | 'polling';
    stop(context: ChordContext): Promise<void>;
  }
  interface Shell {
    exec(
      command: string | readonly string[],
      options: ShellExecOptions | undefined,
      context: ChordContext,
    ): Promise<Result<ShellExecResult, ExecutionError>>;
    cleanup(context: ChordContext): Promise<void>;
  }
  interface ShellExecOptions {
    cwd?: string;
    env?: Record<string, string>;
    inheritEnv?: boolean;
    timeout?: number;
    onOutput?: (
      text: string,
      context: ChordContext,
      info: ShellOutputInfo,
    ) => void;
    spill?: ShellSpillOptions;
    window?: ShellOutputWindow;
  }
  interface ShellOutputInfo {
    stream: 'stdout' | 'stderr';
    skipped?: ShellOutputSkip;
  }
  interface ShellOutputSkip {
    bytes: number;
    newlines: number;
    endsWithNewline: boolean;
  }
  interface ShellSpillOptions {
    afterBytes: number;
    afterLines: number;
  }
  interface ShellOutputWindow {
    maxBytes: number;
    maxLines: number;
    minIntervalMs: number;
    bytesPerSecond: number;
  }
  interface ShellExecResult {
    exitCode: number;
    spillPath?: string;
  }
  class ExecutionError extends Error {
    code: ExecutionErrorCode;
    spillPath?: string;
    constructor(code: ExecutionErrorCode, message: string, cause?: Error);
  }
  type ExecutionErrorCode =
    | 'aborted'
    | 'timeout'
    | 'shell_unavailable'
    | 'spawn_error'
    | 'callback_error'
    | 'unknown';
  type HookRegistration = {
    readonly task: string;
    readonly handlers: object;
  };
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
  type CompactionSettings = Partial<CompactionPolicy> & {
    readonly modelOverrides?: Readonly<
      Record<string, Partial<CompactionPolicy>>
    >;
  };
  type CompactionPolicy = {
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
    backgroundTokens: number;
  };
  type ToolDiagnostic = {
    readonly severity: 'info' | 'warn' | 'error';
    readonly message: string;
    readonly code?: string;
  };
  interface SignalToken<T> {
    readonly name: string;
    readonly version: number;
    key(key: string): SignalKey<T>;
  }
  type SignalState<T> =
    | {
        readonly kind: 'value';
        readonly value: T;
      }
    | {
        readonly kind: 'expired';
      };
  type TaskOptions = {
    readonly trace?: TelemetryCarrier | 'root';
    readonly links?: readonly TelemetryCarrier[];
    readonly ownership: TaskOwnership;
    readonly conversationId?: ConversationId;
    readonly background?: boolean;
    readonly abandonOnRestart?: boolean;
  };
  type TaskOwnership =
    | {
        readonly kind: 'conversation';
      }
    | {
        readonly kind: 'task';
        readonly taskId: TaskId;
      };
  type SettledTask<R> = TaskRecord<JsonValue, JsonValue, R> & {
    readonly state: Extract<
      TaskState<JsonValue, R>,
      {
        readonly status: 'terminal';
      }
    >;
  };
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
  type UserInput = UserMessage['content'];
  type InputEntry = {
    readonly kind: string;
    readonly data?: JsonValue;
  };
  interface Submission {
    readonly id: SubmissionId;
    status(context: ChordContext): Promise<SubmissionRecord>;
    wait(context: ChordContext): Promise<SettledSubmissionRecord>;
    abort(
      context: ChordContext,
    ): Promise<'aborted' | 'already_placed' | 'settled'>;
  }
  type SettledSubmissionRecord = SubmissionRecord & {
    readonly status: 'done' | 'unanswered';
  };
  type ConversationAbortOptions = {
    readonly background?: boolean;
  };
  type ConversationAbortResult = {
    readonly withdrawn: readonly WithdrawnInput[];
  };
  type WithdrawnInput = Exclude<
    InboxItem,
    {
      mode: 'write';
    }
  > & {
    readonly conversationId: ConversationId;
  };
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
  type ChordJsonRepresentation<T> =
    ChordIsAny<T> extends true
      ? JsonValue
      : unknown extends T
        ? JsonValue
        : T extends null | boolean | number | string
          ? T
          : T extends readonly (infer TItem)[]
            ? ChordJsonRepresentation<TItem>[]
            : T extends object
              ? {
                  [TKey in keyof T]: ChordJsonRepresentation<T[TKey]>;
                }
              : never;
  type ChordIsAny<T> = 0 extends 1 & T ? true : false;
  type NestedCallOptions = {
    readonly key?: string;
    readonly progress?: boolean;
    readonly namespace?: string;
  };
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
  type NestedToolCall = {
    readonly taskId: TaskId;
    result(context: ChordContext): Promise<NestedToolExecutionResult>;
  };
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
  type ToolControl = {
    readonly addTools?: readonly string[];
    readonly terminate?: boolean;
    readonly handoff?: string;
  };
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
  type NoResultFields = {
    readonly [K in Exclude<keyof ToolExecutionResult, 'kind'>]?: never;
  };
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
  type ConversationRetryPolicy = {
    enabled: boolean;
    maxRetries: number;
    baseDelayMs: number;
    maxAgentDelayMs?: number;
  };
  type ProgressPolicy = {
    partialIntervalMs: number;
    outputIntervalMs: number;
    persistWithinMs: number;
  };
  type QueueMode = 'all' | 'one-at-a-time';
  type AfterFailedRun = 'keep' | 'continue' | 'withdraw';
  interface HookRunner<H extends object> {
    each<K extends keyof H>(
      name: K,
      invoke: (handler: NonNullable<H[K]>) => void | Promise<void>,
    ): Promise<void>;
  }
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
  type ContextView = {
    readonly head: EntryRecord | undefined;
    readonly entries: readonly EntryRecord[];
    readonly contributions: readonly (readonly Message[])[];
    readonly messages: readonly Message[];
  };
  type ReportFrom =
    | {
        readonly kind: 'extension';
        readonly extension?: string;
      }
    | {
        readonly kind: 'host';
        readonly callback: HostCallback;
      };
  type HostCallback =
    | 'now'
    | 'settings'
    | 'registry'
    | 'env'
    | 'models'
    | 'setTimer'
    | 'onWake'
    | 'telemetry';
  type SubmissionCreate = SubmissionRecord extends infer Record
    ? Record extends SubmissionRecord
      ? Omit<Record, 'id'>
      : never
    : never;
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
  type SignalResult =
    'delivered' | 'duplicate' | 'invalid' | 'closed' | 'not_found';
  type Draft<
    T,
    Depth extends readonly unknown[] = [],
  > = Depth['length'] extends 8
    ? T
    : T extends null | boolean | number | string
      ? T
      : T extends (...args: never[]) => unknown
        ? T
        : T extends object
          ? {
              -readonly [Key in keyof T]: Draft<T[Key], [...Depth, unknown]>;
            }
          : T;
  type ToolFields = {
    readonly replay: 'safe' | 'unsafe';
    readonly promptSnippet?: string;
    readonly promptGuidelines?: readonly string[];
  };
  const defineTool: <
    P extends object,
    D extends JsonValue = JsonValue,
    C extends JsonValue = JsonValue,
  >(
    tool: ToolRegistration<P, D, C> & ToolFields,
  ) => ToolRegistration<P, D, C> & ToolFields;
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
  type Parts = Omit<Extension, 'name' | 'tools'> & {
    readonly tools?: readonly (ToolRegistration & ToolFields)[];
    readonly commands?: readonly Command[];
    annotate?(markdown: string): Promise<JsonValue[]>;
    close?(): Promise<void>;
  };
  type KoaExtension = {
    readonly create: (koa: Koa) => Parts | Promise<Parts>;
    readonly providers: Readonly<Record<string, ProviderConfig>>;
  };
  const extension: (
    create: KoaExtension['create'],
    { providers }?: Partial<Pick<KoaExtension, 'providers'>>,
  ) => KoaExtension;
  type NativeWatchCall<T> =
    | {
        readonly kind: 'value';
        readonly value: T;
      }
    | {
        readonly kind: 'failed';
        readonly error: unknown;
      };
  function defineDoc<T extends JsonObject>(
    definition: CommonDocDefinition<T> & {
      readonly scope: 'session';
    },
  ): SessionDocToken<T>;
  function defineDoc<T extends JsonObject>(
    definition: CommonDocDefinition<T> & LatestConversationSemantics,
  ): ConversationDocToken<T>;
  function defineDoc<T extends JsonObject>(
    definition: CommonDocDefinition<T> & RewindableConversationSemantics,
  ): RewindableConversationDocToken<T>;
  function defineDoc<T extends JsonObject>(
    definition: CommonDocDefinition<T> & {
      readonly scope: 'task';
    },
  ): TaskDocToken<T>;
  function defineDocFamily<T extends JsonObject, I extends JsonValue>(
    definition: FamilyInput<T, I> & {
      readonly scope: 'session';
    },
  ): SessionDocFamilyToken<T, I>;
  function defineDocFamily<T extends JsonObject, I extends JsonValue>(
    definition: FamilyInput<T, I> & LatestConversationSemantics,
  ): ConversationDocFamilyToken<T, I>;
  function defineDocFamily<T extends JsonObject, I extends JsonValue>(
    definition: FamilyInput<T, I> & RewindableConversationSemantics,
  ): RewindableConversationDocFamilyToken<T, I>;
  function defineDocFamily<T extends JsonObject, I extends JsonValue>(
    definition: FamilyInput<T, I> & {
      readonly scope: 'task';
    },
  ): TaskDocFamilyToken<T, I>;
  type FamilyInput<T extends JsonObject, I extends JsonValue> = Omit<
    CommonDocDefinition<T>,
    'initial'
  > & {
    readonly family: true;
    initial(seed: I): T;
  };
  const AssistantEntry: Entry<never>;
  const CompactionEntry: Entry<{
    reason: CompactionReason;
  }>;
  type CompactionReason = 'manual' | 'threshold' | 'overflow';
  function defineEntry<D extends JsonValue = never>(kind: string): Entry<D>;
  const ResetEntry: Entry<never>;
  const SystemEntry: Entry<never>;
  const ToolResultEntry: Entry<{
    diagnostics: ToolDiagnostic[];
  }>;
  const UserEntry: Entry<never>;
  class ConversationBusy extends Error {
    readonly conversationId: ConversationId;
    constructor(conversationId: ConversationId);
  }
  class ConversationIdle extends Error {
    readonly conversationId: ConversationId;
    constructor(conversationId: ConversationId);
  }
  class ReadAfterWrite extends Error {
    constructor(operation: string);
  }
  class ReadOnlySession extends Error {
    constructor(what: string);
  }
  class SessionFailed extends Error {
    constructor(cause: unknown);
  }
  class StorageRequestError extends Error {
    constructor(message: string);
  }
  const AgentDoc: RewindableConversationDocToken<AgentState>;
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
  function configure(
    tx: Tx,
    conversationId: ConversationId,
    change: AgentChange,
  ): Promise<void>;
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
  const DEFAULT_COMPACTION_POLICY: CompactionPolicy;
  const DEFAULT_PROGRESS_POLICY: ProgressPolicy;
  const DEFAULT_RESTART_LIMIT = 5;
  const DEFAULT_RETRY_POLICY: ConversationRetryPolicy;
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
  type SummaryRequest = {
    attempt: number;
    model: ModelRef;
    thinkingLevel: ModelThinkingLevel;
    streamOptions: ConversationStreamOptions;
    maxTokens: number;
    tail: EntryId;
    firstKept: EntryId;
  };
  type CompactionInput = {
    reason: CompactionReason;
    instructions?: string;
  };
  const CompactionTask: Task<
    CompactionInput,
    CompactionCheckpoint,
    CompactionResult,
    CompactionHooks
  >;
  type CompactionResult = {
    entryId?: EntryId;
    submissionId?: SubmissionId;
  };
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
    entry(id: EntryId, context: ChordContext): Promise<EntryRecord | undefined>;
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
  type HookResult<T> = T | undefined | Promise<T | undefined>;
  function defineExtension<Tool extends ToolRegistration = ToolRegistration>(
    extension: Extension<Tool>,
  ): Extension<Tool>;
  function hook<K extends AnyTask>(
    task: K,
    handlers: Partial<HooksOf<K>>,
  ): HookRegistration;
  type HooksOf<K> =
    K extends Task<infer _I, infer _S, infer _R, infer H> ? H : never;
  function hookTask<
    I extends JsonValue,
    S extends {
      phase: string;
    },
    R,
    H extends object,
  >(task: Task<I, S, R, H>, input: I): HookTask;
  type HookTask = {
    readonly task: AnyTask;
    readonly input: JsonValue;
  };
  function section<Tool extends ToolRegistration = ToolRegistration>(
    key: string,
    render: PromptSection<Tool>['render'],
    options?: {
      readonly tag?: boolean;
    },
  ): PromptSection<Tool>;
  function wrapSection<Tool extends ToolRegistration = ToolRegistration>(
    key: string,
    wrapper: (section: PromptSection<Tool>) => PromptSection<Tool>,
  ): Wrap<Tool>;
  function wrapTool<Tool extends ToolRegistration>(
    tool: Tool,
    wrapper: (tool: Tool) => Tool,
  ): Wrap<Tool>;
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
  type ToolTaskResult =
    | {
        kind: 'model';
        entryId: EntryId;
        control?: ToolControl;
      }
    | {
        kind: 'nested';
      };
  type RunSummary = {
    readonly reason: 'answer' | 'terminate';
    readonly first: EntryId;
    readonly answer: EntryId;
    readonly last: EntryId;
  };
  type GenerationInput = Record<string, never>;
  type GenerationResult = {
    entryId: EntryId;
  };
  const GenerationTask: Task<
    GenerationInput,
    GenerationCheckpoint,
    GenerationResult,
    GenerationHooks
  >;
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
  type RunCut = 'aborted' | 'faulted' | 'orphaned' | 'restart_limit';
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
  interface RunEndApi extends DocumentReader {
    readonly conversationId: ConversationId;
    readonly models: Models;
    now(): number;
    entry(id: EntryId, context: ChordContext): Promise<EntryRecord | undefined>;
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
  const DEFAULT_HARNESS_IDENTITY: ClientIdentity;
  type Harness = DurableHarness;
  const Harness: {
    open<Tool extends ToolRegistration>(
      storage: Storage,
      options: HarnessOptions<Tool>,
      context: ChordContext,
    ): Promise<Harness>;
  };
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
  type Wake = {
    readonly active: boolean;
    readonly at?: number;
  };
  type ConversationInit = (
    tx: Tx,
    conversationId: ConversationId,
  ) => void | Promise<void>;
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
  type ConversationCreateOptions = {
    readonly ownership: ConversationOwnership;
    readonly agent?: AgentChange;
    readonly init?: ConversationInit;
  };
  type ConversationWindow = {
    readonly from?: EntryId;
    readonly min?: number;
    readonly max?: number;
  };
  type ConversationWatch = WatchHandle<ConversationView>;
  type ConversationView = {
    readonly conversation: ConversationRecord;
    readonly entries: readonly EntryRecord[];
    readonly before?: EntryId;
    readonly docs: Readonly<Record<string, JsonObject>>;
  };
  type HarnessInspection = {
    readonly scheduling: 'paused' | 'running' | 'closing';
    readonly tasks: readonly TaskInspection[];
    readonly submissions: readonly SubmissionRecord[];
  };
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
          readonly reason: 'missing_task' | 'task_too_old' | 'migration_failed';
          readonly error?: unknown;
        };
  };
  type UsageState = {
    models: Record<string, ChordJsonRepresentation<Usage>>;
    tools: Record<string, ChordJsonRepresentation<Usage>>;
  };
  type TaskGraphWatch = WatchHandle<TaskGraph>;
  type TaskGraph = {
    readonly tasks: Readonly<Record<string, TaskGraphNode>>;
  };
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
  type BlockedReason = 'missing_task' | 'task_too_old' | 'migration_failed';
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
  type SubmissionQuery = {
    readonly conversationId?: ConversationId;
    readonly status?: SubmissionRecord['status'];
    readonly order?: ScanOrder;
  };
  type DocumentAddress = {
    readonly kind: string;
    readonly scope: DocumentRecord['scope'];
    readonly key?: string;
  };
  type StoredDocument = {
    readonly record: DocumentRecord;
    readonly version: number;
    readonly value: JsonObject;
    readonly deltasSinceBase: number;
  };
  type DocumentQuery = {
    readonly scope: DocumentRecord['scope'];
    readonly at: DocumentPoint;
    readonly kind?: string;
  };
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
  interface RegistryReader<Tool extends ToolRegistration = ToolRegistration> {
    snapshot(): RegistrySnapshot<Tool>;
    subscribe(listener: () => void): () => void;
  }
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
  type EnvTarget = {
    readonly conversationId: ConversationId;
    readonly cwd?: string;
    readonly read: DocumentReader;
  };
  type SetTimer = (
    callback: () => void,
    delayMs: number,
    options: {
      readonly background: boolean;
    },
  ) => (() => void) | undefined;
  type Report = ReportInfo & {
    readonly error: unknown;
  };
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
  type ReportTask = {
    readonly id: TaskId;
    readonly kind: string;
    readonly conversationId: ConversationId;
  };
  const InboxDoc: ConversationDocToken<InboxState>;
  type InboxState = {
    items: InboxItem[];
  };
  type CompactionFailure = {
    taskId: TaskId<CompactionResult>;
    trigger: CompactionReason;
    error: string;
  };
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
  const LiveDoc: ConversationDocToken<LiveState>;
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
  type ToolSlot = SlotProgress & {
    taskId?: TaskId;
    unoffered?: true;
    entry?: EntryId;
  };
  type SlotProgress = {
    callId: string;
    name: string;
    status: 'pending' | 'running' | 'sleeping' | 'waiting' | 'done';
    output?: string;
    droppedBytes?: number;
    droppedLines?: number;
    details?: JsonValue;
    diagnostics?: ToolDiagnostic[];
  };
  type NestedToolSlot = SlotProgress & {
    parentCallId: string;
    parentTaskId: TaskId;
    taskId: TaskId;
    arguments: JsonObject;
    summary?: NestedToolSummary;
  };
  type NestedToolSummary = {
    isError: boolean;
    durationMs?: number;
    usage?: ChordJsonRepresentation<Usage>;
    error?: string;
  };
  type RunFailure = {
    taskId: TaskId;
    inputs: SubmissionId[];
    reason: RunFailureReason;
    detail?: string;
    first?: EntryId;
  };
  const ProviderDoc: ConversationDocToken<ProviderState>;
  type ProviderState = {
    sessionId: string;
  };
  function createRegistry<
    Tool extends ToolRegistration = ToolRegistration,
  >(): Registry<Tool>;
  interface Registry<
    Tool extends ToolRegistration = ToolRegistration,
  > extends RegistryReader<Tool> {
    install(extension: Extension<Tool>): void;
    uninstall(extension: Extension): void;
  }
  function registryReader<Tool extends ToolRegistration = ToolRegistration>(
    value: RegistryValue<RegistrySnapshot<Tool>>,
    context: ChordContext,
  ): RegistryReader<Tool>;
  interface RegistryValue<V> extends NativeWatchable<V> {
    observe(
      observer: NativeObserver<V>,
      context: ChordContext,
    ): NativeObservation<V>;
  }
  interface NativeWatchable<T> {
    readonly value: T;
    watch(context: ChordContext): Promise<NativeWatchHandle<T>>;
  }
  interface NativeWatchHandle<T> {
    readonly value: T;
    start(
      listener: (
        call: NativeWatchCall<T>,
        context: ChordContext,
      ) => Promise<void>,
    ): void;
    stop(): Promise<WatchEnd>;
    readonly closed: Promise<WatchEnd>;
  }
  interface NativeObserver<T> {
    advance(call: NativeWatchCall<T>, context: ChordContext): void;
    end(end: WatchEnd): void;
  }
  type NativeObservation<T> = {
    readonly value: T;
    detach(): void;
  };
  const DURABLE_TELEMETRY_SCHEMA: {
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
  const NestedCallDoc: TaskDocFamilyToken<NestedCallState, null>;
  type NestedCallState = {
    kind?: 'nested' | 'task';
    taskId?: TaskId;
    result?: ChordJsonRepresentation<NestedToolExecutionResult>;
  };
  const ToolTask: Task<
    ToolTaskInput,
    ToolTaskCheckpoint,
    ToolTaskResult,
    ToolHooks
  >;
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
  type ToolHookCall = ToolCall & {
    readonly parent?: {
      readonly taskId: TaskId;
      readonly callId: string;
    };
  };
  type GateSleep = {
    readonly until?: number;
    readonly signals?: readonly SignalKey<unknown>[];
  };
  class ConversationTranscript {
    #private;
    constructor(load: EntryLoader, options?: ConversationTranscriptOptions);
    get newest(): EntryId | undefined;
    get resume(): ConversationWindow | undefined;
    merge(view: ConversationView): TranscriptView;
    loadEarlier(context: ChordContext): Promise<TranscriptView>;
    fillGap(gap: Gap, context: ChordContext): Promise<TranscriptView>;
  }
  type EntryLoader = (
    query: Omit<DurableEntryQuery, 'conversationId'>,
    limit: number,
    context: ChordContext,
  ) => Promise<Page<EntryRecord, Cursor>>;
  type ConversationTranscriptOptions = {
    readonly pageSize?: number;
  };
  type TranscriptView = Omit<ConversationView, 'entries' | 'before'> & {
    readonly items: readonly TranscriptItem[];
  };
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
  type Gap = Extract<
    TranscriptItem,
    {
      kind: 'gap';
    }
  >;
  type AfterToolsDecision = {
    readonly terminate?: true;
  };
  type InputSubmissionDraft = Extract<
    SubmissionDraft,
    {
      readonly type: 'input';
    }
  >;
  type YieldDecision = {
    readonly continue?: UserInput;
  };
  function recordUsage(
    tx: Tx,
    conversationId: ConversationId,
    bucket: keyof UsageState,
    key: string,
    usage: Usage,
  ): Promise<void>;
  const UsageDoc: ConversationDocToken<UsageState>;
  function createSession(
    storage: Storage,
    options?: {
      readonly now?: () => number;
      readonly documentRetentionMs?: number;
      readonly setTimer?: SetTimer;
      readonly persistWithinMs?: number;
    },
  ): Session;
  function defineSignal<S extends object>(
    definition: SignalDefinition<S>,
  ): SignalToken<Static<S>>;
  type SignalDefinition<S extends object> = {
    readonly name: string;
    readonly version: number;
    readonly schema: S;
    readonly migrate?: (value: JsonValue, fromVersion: number) => Static<S>;
  };
  const SubmissionSettled: SignalToken<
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
  class MemoryStorage implements Storage {
    private readonly state;
    private nextId;
    private nextSeq;
    private closed;
    commit(
      batches: readonly (readonly StorageWrite[])[],
      receive: (index: number, seq: Seq) => void,
      _context: ChordContext,
    ): Promise<CommitResult>;
    prepareCommit(
      writes: readonly StorageWrite[],
      seq?: Seq,
    ): PreparedMemoryCommit;
    private resolveDocumentCopies;
    private applyPreparedCommit;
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
    private materializeDocument;
    private visibleEntries;
    private visibleEntriesAscending;
    private checkGlobalIds;
    private prepareDocumentActions;
    private checkDocumentActions;
    private applyDocumentActions;
    private assertOpen;
  }
  interface PreparedMemoryCommit {
    readonly seq: Seq;
    readonly writes: readonly StorageWrite[];
    apply(): Seq;
  }
  type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
  function defineTask<
    I,
    S extends {
      phase: string;
    },
    R,
    H extends object = object,
  >(definition: TaskDefinition<I, S, R, H>): Task<I, S, R, H>;
  const ROOT_CONVERSATION_ID: ConversationId;
  export {
    StringEnum,
    arr,
    bool,
    int,
    num,
    obj,
    oneOf,
    opt,
    str,
    type Static,
    type Api,
    type ImageContent,
    type JsonValue,
    type Model,
    type Models,
    type ProviderConfig,
    type SessionEntry,
    type TextContent,
    type Ui,
    type SqlValue,
    type SqlRow,
    type SqlResult,
    type SqlWatch,
    type Json,
    type Data,
    type EntryQuery,
    type ModelText,
    type Koa,
    type ToolFields,
    defineTool,
    type Command,
    type Parts,
    type KoaExtension,
    extension,
    type NativeWatchCall,
    type WatchCall,
    type WatchEnd,
    type WatchHandle,
    defineDoc,
    defineDocFamily,
    AssistantEntry,
    CompactionEntry,
    defineEntry,
    ResetEntry,
    SystemEntry,
    ToolResultEntry,
    UserEntry,
    ConversationBusy,
    ConversationIdle,
    ReadAfterWrite,
    ReadOnlySession,
    SessionFailed,
    StorageRequestError,
    AgentDoc,
    configure,
    DEFAULT_COMPACTION_POLICY,
    DEFAULT_PROGRESS_POLICY,
    DEFAULT_RESTART_LIMIT,
    DEFAULT_RETRY_POLICY,
    type CompactionCheckpoint,
    type CompactionInput,
    CompactionTask,
    type SummaryRequest,
    defineExtension,
    hook,
    hookTask,
    section,
    wrapSection,
    wrapTool,
    type GenerationCheckpoint,
    type GenerationInput,
    type GenerationResult,
    GenerationTask,
    DEFAULT_HARNESS_IDENTITY,
    Harness,
    InboxDoc,
    type InboxItem,
    type InboxState,
    type WithdrawnInput,
    type CompactionFailure,
    type CompactionStatus,
    LiveDoc,
    type LiveRun,
    type LiveState,
    type NestedToolSlot,
    type NestedToolSummary,
    type RunFailure,
    type RunFailureReason,
    type ToolSlot,
    ProviderDoc,
    type ProviderState,
    createRegistry,
    registryReader,
    type BlockedReason,
    type TaskGraph,
    type TaskGraphNode,
    type TaskGraphState,
    type TaskGraphWatch,
    DURABLE_TELEMETRY_SCHEMA,
    NestedCallDoc,
    type NestedCallState,
    ToolTask,
    type ToolTaskCheckpoint,
    type ToolTaskInput,
    type ToolTaskResult,
    ConversationTranscript,
    type ConversationTranscriptOptions,
    type EntryLoader,
    type TranscriptItem,
    type TranscriptView,
    type AfterFailedRun,
    type AfterToolsDecision,
    type Agent,
    type AgentChange,
    type AgentState,
    type AnyTask,
    type CompactionHooks,
    type CompactionPolicy,
    type CompactionReason,
    type CompactionResult,
    type CompactionSettings,
    type ContextView,
    type Conversation,
    type ConversationAbortOptions,
    type ConversationAbortResult,
    type ConversationCreateOptions,
    type ConversationHandle,
    type ConversationInit,
    type ConversationRetryPolicy,
    type ConversationStreamOptions,
    type ConversationWatch,
    type EnvTarget,
    type Extension,
    type GenerationHooks,
    type HarnessInspection,
    type HarnessOptions,
    type HarnessSettings,
    type HookApi,
    type HookRegistration,
    type HookResult,
    type HooksOf,
    type HookTask,
    type InputEntry,
    type InputSubmissionDraft,
    type ModelRef,
    type NestedCallOptions,
    type NestedToolCall,
    type NestedToolExecutionResult,
    type ProgressPolicy,
    type PromptInput,
    type PromptSection,
    type QueueMode,
    type Registry,
    type RegistryReader,
    type RegistrySnapshot,
    type RunCut,
    type RunEnd,
    type RunEndApi,
    type RunSummary,
    type Settings,
    type SettledSubmissionRecord,
    type SettledTask,
    type Submission,
    type SubmissionDraft,
    type TaskInspection,
    type ToolControl,
    type ToolDiagnostic,
    type ToolExecutionApi,
    type ToolExecutionMode,
    type ToolExecutionResult,
    type ToolHookCall,
    type ToolHooks,
    type ToolNamespace,
    type ToolOutcome,
    type ToolPark,
    type ToolRegistration,
    type UserInput,
    type Wake,
    type Wrap,
    type YieldDecision,
    recordUsage,
    UsageDoc,
    type UsageState,
    type ConversationView,
    type ConversationWindow,
    createSession,
    defineSignal,
    type SignalDefinition,
    type SignalKey,
    type SignalResult,
    type SignalState,
    type SignalToken,
    SubmissionSettled,
    MemoryStorage,
    defineTask,
    type CheckpointInfo,
    type CommitChange,
    type CommitObservation,
    type CommitObserver,
    type CommitOptions,
    type CommitPersistence,
    type CommitPublication,
    type CommitResult,
    type CommonDocDefinition,
    type ContextEdit,
    type ConversationDocFamilyToken,
    type ConversationDocToken,
    type ConversationId,
    type ConversationOwnership,
    type ConversationQuery,
    type ConversationRecord,
    type Cursor,
    type DocDefinition,
    type DocFamilyDefinition,
    type DocFamilyToken,
    type DocToken,
    type DocumentAddress,
    type DocumentCommitChange,
    type DocumentContent,
    type DocumentCopySource,
    type DocumentCreate,
    type DocumentId,
    type DocumentObserver,
    type DocumentPoint,
    type DocumentQuery,
    type DocumentReader,
    type DocumentRecord,
    type DocumentSemantics,
    type DocumentWatch,
    type Entry,
    type EntryDraft,
    type EntryId,
    type EntryRecord,
    type HookRunner,
    type HostCallback,
    type Id,
    type JoinPolicy,
    type JsonObject,
    type LatestConversationSemantics,
    type NextTaskState,
    type Observation,
    type Observer,
    type Page,
    type PhaseHandler,
    type Report,
    type ReportFrom,
    type ReportInfo,
    type ReportTask,
    type RewindableConversationDocFamilyToken,
    type RewindableConversationDocToken,
    type RewindableConversationSemantics,
    type RunningTask,
    type ScanOrder,
    type Seq,
    type Session,
    type SessionDocFamilyToken,
    type SessionDocToken,
    type SessionEnd,
    type SetTimer,
    type Storage,
    type StorageWrite,
    type StoredDocument,
    type SubmissionCreate,
    type SubmissionId,
    type SubmissionNotify,
    type SubmissionQuery,
    type SubmissionRecord,
    type SubmissionSettlement,
    type TableCommitChange,
    type Task,
    type TaskDefinition,
    type TaskDocFamilyToken,
    type TaskDocToken,
    type TaskId,
    type TaskOptions,
    type TaskOutcome,
    type TaskOutcomeError,
    type TaskOwnership,
    type TaskQuery,
    type TaskRecord,
    type TaskRuntime,
    type TaskState,
    type Tx,
    type TypedEntry,
    type TypedEntryDraft,
    type WakeReason,
    ROOT_CONVERSATION_ID,
  };
}

declare module 'koa:extension/test' {
  import type {
    Models,
    ProviderConfig,
    KoaExtension,
    Model,
    JsonObject,
    SqlValue,
    SqlResult,
    SqlRow,
    Json,
    Koa,
    SessionEntry,
  } from 'koa:extension';
  function openTest(
    source: KoaExtension,
    { replies, parent, settings, dialogs, cwd, data }?: TestOptions,
  ): Promise<Test>;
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
  type Reply = string | Error | AssistantMessage | FauxResponseFactory;
  type AssistantMessage = Awaited<ReturnType<Models['complete']>>;
  type FauxResponseFactory = (
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
    state: FauxProviderState,
    model: Model<string>,
  ) => AssistantMessage | Promise<AssistantMessage>;
  type TranscriptContext = Parameters<
    NonNullable<ProviderConfig['streamSimple']>
  >[1];
  type SimpleStreamOptions = NonNullable<
    Parameters<NonNullable<ProviderConfig['streamSimple']>>[2]
  >;
  interface FauxProviderState {
    callCount: number;
    deferredFetchCount: number;
    cancelledDeferred: DeferredHandle[];
  }
  type DeferredHandle = Parameters<Models['fetchDeferred']>[1];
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
  type ToolResultMessage = Extract<
    Parameters<
      NonNullable<ProviderConfig['streamSimple']>
    >[1]['messages'][number],
    { role: 'toolResult' }
  >;
  const call: (tool: string, args: JsonObject) => AssistantMessage;
  export { openTest, type Reply, type TestOptions, type Test, call };
}

/*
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

@anthropic-ai/sdk 0.129.0 (adapted declarations)

Copyright 2023 Anthropic, PBC.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

openai 7.59.0 (adapted declarations)

Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright 2026 OpenAI

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
*/
