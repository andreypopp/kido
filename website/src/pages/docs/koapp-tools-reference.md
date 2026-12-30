---
layout: ../../layouts/Docs.astro
title: SDK reference
group: 'koapp: data'
order: 7
---

<!-- PENDING: data-module -->

This page lists each export of the module `ko:app/data`. The module has no package to install: koapp supplies it to a service file in `.koapp/services` and to a page.

Not each export works in each place:

| Place | Exports that work |
| --- | --- |
| A service file | `service`, `tool`, the schema functions, `id`, `newId`, and all types. A tool gets the data through its context, and `start` through its first argument. |
| A page | `execute`, `executeBatch`, `watch`, `transact`, `client`, `call`, `search`, `describe`, `newId`, `DataWatchError`, and all types. |

An `options` argument is always optional and always has `signal?: AbortSignal`, which stops the operation.

## Services

### `service`

<!-- PENDING: service-form -->

```ts
service<N extends string, T extends Tools = {}>(name: N, options?: {
  title?: string;
  description?: string;
  tables?: { [table: string]: Schema | { schema: Schema; indexes?: Index[]; unique?: Index[] } };
  tools?: T;
  start?: (service: RunningService, signal: AbortSignal) => void | Cleanup | Promise<void | Cleanup>;
}): ServiceDefinition<N, T>

type Index = readonly string[] | { on: readonly string[]; where: string };
type Cleanup = () => void | Promise<void>;
```

Declares a service. Its result is the default export of a file in `.koapp/services`. See [A service file](../koapp-services/#a-service-file), [Indexes and unique lists](../koapp-tables/#indexes-and-unique-lists) and [Work at the start](../koapp-services/#work-at-the-start).

`RunningService`, the first argument of `start`, has `identity`, `execute`, `executeBatch`, `watch`, `transact`, `client`, `call`, `search`, `describe` and `listServices`.

### `tool`

```ts
tool<I, O>(definition: {
  description: string;
  input: I;      // an obj() schema
  output: O;     // a schema of a JSON value
  run(args: Static<I>, ctx: CallContext): Promise<Static<O>>;
}): Tool<I, O>
```

Makes one tool. koapp checks the arguments against `input` before `run`, and the result against `output` after it. See [A tool](../koapp-services/#a-tool).

### `CallContext`

The type of the second argument of `run`.

```ts
interface CallContext {
  readonly caller: { readonly id: string; readonly name: string };
  readonly signal: AbortSignal;
  execute<R = SqlRow>(sql: string, params?: readonly SqlScalar[], options?: Options): Promise<SqlResult<R>>;
  transact<T>(work: (tx: Transaction) => Promise<T>, options?: TransactOptions): Promise<T>;
  client<S>(name: NameOf<S>): ClientOf<S>;
  call(name: ToolName, args: JsonObject, options?: Options): Promise<Json>;
  search(query?: string, options?: Options): Promise<readonly ToolSummary[]>;
  describe(name: ToolName, options?: Options): Promise<Contract>;
}
```

See [The context of a tool](../koapp-services/#the-context-of-a-tool).

### `ClientOf`

<!-- PENDING: service-form -->

```ts
type ClientOf<S extends ServiceDefinition | Tools>
```

The type of a client: one method for each tool. A tool with an empty `input` takes no argument, each other tool takes one object. `S` is the type of a service, or of an object of tools. You need it when you pass a client to a function:

```ts
import type todo from "../services/todo.ts";
function render(todos: ClientOf<typeof todo>) { /* ... */ }
```

### `Tools`, `CheckedTools`

The type of an object of tools, and a helper type that koapp uses to check it. You do not usually name them.

## Schemas

Each function returns a schema. [Schemas](../koapp-services/#schemas) has an example, and [Field types](../koapp-tables/#field-types) lists what a table accepts. Each `options` object also takes `title` and `description`.

- `str(options?)`: a string. Options: `minLength`, `maxLength`, `pattern`, `format`.
- `int(options?)`: an integer. Options: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`.
- `num(options?)`: a number. The same options as `int`.
- `bool(options?)`: a boolean.
- `lit(value, options?)`: exactly `value`: a string, a number, a boolean or `null`.
- `obj(properties, options?)`: an object with these keys and no others.
- `arr(items, options?)`: an array of `items`. Options: `minItems`, `maxItems`, `uniqueItems`.
- `opt(schema)`: marks a key of `obj()` as optional.
- `nullable(schema, options?)`: the value of `schema`, or `null`.

### `Static`

```ts
type Static<S>
```

The TypeScript type of the values that a schema accepts.

```ts
const note = obj({ id: id("Note"), text: str() });
type Note = Static<typeof note>;   // { id: string; text: string }
```

### `id`

```ts
id(table: string, options?: { description?: string }): Schema<string>
```

The schema of a row id of `table`: `id("Todo")` accepts `todo_01jgc3k9x2v7m4q8t5wz`. Each table has the field `id: id("ItsName")`. In another field it is a [reference](../koapp-tables/#references).

### `newId`

```ts
newId(table: string): string
```

Makes a new row id of `table`. You need it only when you must know the id before the `INSERT`. The ids that one page or one service makes sort in the order of their creation.

```ts
const id = newId("Todo");   // "todo_01jgc3k9x2v7m4q8t5wz"
```

## Data

### `execute`

```ts
execute<R = SqlRow>(sql: string, params?: readonly SqlScalar[], options?: Options): Promise<SqlResult<R>>
```

Runs one SQL statement and saves its change. See [`execute`](../koapp-sql/#execute).

```ts
const { rows } = await execute<{ id: string }>(`SELECT id FROM "todo.Todo" WHERE done = $1`, [false]);
```

### `executeBatch`

```ts
executeBatch(statements: readonly SqlStatement[], options?: Options): Promise<readonly SqlResult[]>
```

Runs a list of statements as one unit: all are saved, or none. Returns one result for each statement. Not available in a tool's context and not inside `transact`. See [`executeBatch`](../koapp-sql/#executebatch).

### `watch`

```ts
watch<R = SqlRow>(sql: string, params?: readonly SqlScalar[], options?: Options): SqlWatch<R>
```

Starts a live query. It returns at once; the query starts when you read the first value. See [Live queries](../koapp-sql/#live-queries).

```ts
for await (const rows of watch<{ n: number }>(`SELECT count(*) AS n FROM "todo.Todo"`)) {
  console.log(rows[0]?.n);
}
```

### `transact`

```ts
transact<T>(work: (tx: Transaction) => Promise<T>, options?: TransactOptions): Promise<T>
```

Runs `work` as one transaction. Commits when `work` returns, and returns its result. Saves nothing when `work` throws, and throws the same error. See [Transactions](../koapp-services/#transactions).

```ts
await transact(async tx => {
  await tx.execute(`DELETE FROM "todo.Todo" WHERE done = true`);
});
```

### `Transaction`

The type of `tx`. It stops working when `work` returns.

```ts
interface Transaction {
  readonly signal: AbortSignal;
  execute<R = SqlRow>(sql: string, params?: readonly SqlScalar[], options?: Options): Promise<SqlResult<R>>;
  client<S>(name: NameOf<S>): ClientOf<S>;
  call(name: ToolName, args: JsonObject, options?: Options): Promise<Json>;
}
```

### `TransactOptions`

```ts
interface TransactOptions {
  readonly readOnly?: boolean;
  readonly signal?: AbortSignal;
}
```

With `readOnly: true`, the transaction reads the data of one moment, makes no writer wait, and cannot write.

### `SqlScalar`, `SqlRow`, `SqlResult`, `SqlStatement`

```ts
type SqlScalar = null | boolean | string | number;
type SqlRow = Readonly<Record<string, SqlScalar>>;
type SqlResult<R = SqlRow> = { readonly rows: readonly R[]; readonly rowCount: number };
type SqlStatement = { readonly sql: string; readonly params?: readonly SqlScalar[] };
```

A `SqlScalar` is a value of a parameter or of a column. A number parameter must be finite. An integer in a result that a JavaScript number cannot hold exactly throws a `RangeError`.

### `SqlWatch`

```ts
interface SqlWatch<R = SqlRow> extends AsyncIterable<readonly R[]> {
  close(): Promise<void>;
}
```

The result of `watch`. Read it with one `for await` loop. `close()` ends the live query and the loop.

### `DataWatchError`

```ts
class DataWatchError extends Error {
  readonly code: "reset" | "patch" | "gap";
}
```

A live query throws it when an update from the dashboard does not fit the result that the page has. The watch is closed then. Start a new one. You do not usually see this error.

## Tool calls

### `client`

<!-- PENDING: service-form -->

```ts
client<S extends ServiceDefinition | Tools>(name: NameOf<S>): ClientOf<S>
```

Gives a typed client for the tools of the service `name`. `S` is the type of the service, from a type import of its file. TypeScript checks that `name` is the name of that service. The call sends nothing until you call a method. `ctx.client`, `tx.client` and the `client` of `start` are the same.

```ts
import type todo from "../services/todo.ts";
const todos = client<typeof todo>("todo");
await todos.add({ title: "Buy milk" });
```

### `call`

```ts
call(name: ToolName, args: JsonObject, options?: Options): Promise<Json>
```

Calls a tool by its full name, `"service.tool"`.

### `search`

```ts
search(query?: string, options?: Options): Promise<readonly ToolSummary[]>
```

Lists the tools of the services that run. With `query`, lists the tools that match it.

### `describe`

```ts
describe(name: ToolName, options?: Options): Promise<Contract>
```

Gives one tool with its schemas.

### `ToolName`, `ToolSummary`, `Contract`

```ts
type ToolName = `${string}.${string}`;
interface ToolSummary { readonly name: ToolName; readonly description: string }
interface Contract extends ToolSummary { readonly input: JsonSchema; readonly output: JsonSchema }
```

`input` and `output` of a `Contract` are JSON Schema objects.

A `ToolName` is a string with a period. A string literal such as `"todo.add"` fits. For a name in a variable of type `string`, write `name as ToolName` after you checked it.

### `Json`, `JsonObject`

```ts
type Json = null | boolean | number | string | readonly Json[] | JsonObject;
type JsonObject = { readonly [key: string]: Json };
```

The arguments of a tool are a `JsonObject`. Its result is a `Json` value.

### `Options`

```ts
interface Options { readonly signal?: AbortSignal }
```

## Errors

A failed operation throws an `Error` with the property `kind`. The kinds are `invalid`, `conflict`, `refused`, `unavailable`, `busy`, `expired`, `cancelled`, `unknown_outcome`, `internal` and `credential`. [Errors](../koapp-services/#errors) gives the meaning of each one. The module exports no type for this error. Read the kind in this way:

```ts
function kindOf(error: unknown): string | undefined {
  return error instanceof Error && "kind" in error && typeof error.kind === "string" ? error.kind : undefined;
}
```

## SQL functions

These functions are not exports. You use them in SQL text. See [Dates and times](../koapp-sql/#dates-and-times) and [Row ids](../koapp-tables/#row-ids).

<!-- PENDING: sql-names -->

| Function | Result |
| --- | --- |
| `to_timestamp(text)` | The date-time in one fixed form in UTC, `2031-06-07T08:09:10.000000Z`. `NULL` stays `NULL`. |
| `to_uuid(text)` | The UUID in its usual form, in small letters. `NULL` stays `NULL`. |
| `gen_random_uuid()` | A new random UUID. |
| `new_id('table')` | A new row id, as `newId("Table")`. |
