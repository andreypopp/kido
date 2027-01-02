---
layout: ../../layouts/Docs.astro
title: SDK reference
group: 'koapp: data'
order: 10
---

This page lists each export of the module `ko:app/data`. The module has no package to install: koapp supplies it to a service file in `.koapp/services` and to a page.

Not each export works in each place:

| Place | Exports that work |
| --- | --- |
| A service file | `service`, `table`, `tableFunction`, `tool`, the schema functions, `id`, `newId`, and all types. A tool gets the data through its context, and `start` through its first argument. |
| A page | `execute`, `executeBatch`, `watch`, `transact`, `tables`, `describeTable`, `client`, `call`, `search`, `describe`, `newId`, `DataWatchError`, and all types. |

An `options` argument is always optional and always has `signal?: AbortSignal`, which stops the operation.

## Services

### `service`

```ts
service<N extends string, T extends Tools = {}>(name: N, options?: {
  title?: string;
  description?: string;
  tables?: readonly Table[];
  functions?: Readonly<Record<string, TableFunction>>;
  tools?: T;
  start?: Start;
}): ServiceDefinition<N, T>
```

Declares a service. Its result is the default export of a file in `.koapp/services`. An option with another name is an error. See [A service file](../koapp-services/#a-service-file).

### `table`

```ts
table(name: string, fields: Properties, options?: TableOptions & { source?: Source<Row> }): Table
```

Makes one table for the `tables` list of a service. It adds the field `id`, the row id of the table. Only a table with a `source` can declare its own `id`, a required `str()`. The result is also the schema of a row: use it in `Static`, `arr()`, `nullable()` and as the `input` or `output` of a tool. See [Tables](../koapp-tables/).

```ts
const todo = table("Todo", { title: str(), done: bool() }, { indexes: [["done"]] });
```

### `Table`, `TableOptions`, `IndexEntry`

```ts
type Table<Row> = Schema<Row>;   // only from table()
type TableOptions = {
  title?: string;
  description?: string;
  indexes?: readonly IndexEntry[];
  unique?: readonly IndexEntry[];
};
type IndexEntry = readonly string[] | { on: readonly string[]; where: string };
```

A field name in an entry can end with ` asc` or ` desc`. TypeScript accepts only names of fields of the table. See [Indexes and unique lists](../koapp-tables/#indexes-and-unique-lists).

### `Source`, `Rows`, `Change`

```ts
type Source<Row> = {
  start(rows: Rows<Row>, signal: AbortSignal): void | Promise<void>;
  write?(changes: Change<Row>[], signal: AbortSignal): void | Promise<void>;
};
type Rows<Row> = {
  replace(rows: readonly Row[]): Promise<void>;
  put(rows: Row | readonly Row[]): Promise<void>;
  delete(ids: string | readonly string[]): Promise<void>;
};
type Change<Row> = { before?: Row; after?: Row };
```

The option `source` of a table whose rows come from outside the database. The module does not export these three types: TypeScript knows them inside `source`. `start` writes them with `rows`: `replace` gives the complete set, `put` inserts or updates by `id`, and `delete` takes ids. `write` gets the changes that SQL makes, before the commit: an entry without `before` is an insert, and one without `after` is a delete. A throw refuses the change. See [Tables of outside data](../koapp-sources/) for the rules.

### `tableFunction`, `TableFunction`

```ts
tableFunction<I, O>(definition: {
  description: string;
  input: I;      // an obj() schema: the arguments, in the order of the query
  output: O;     // an obj() schema: one row
  run(args: Static<I>, context: { caller: ServiceIdentity; signal: AbortSignal }): Static<O>[] | Promise<Static<O>[]>;
}): TableFunction
```

Makes one table function for the option `functions` of a service. Its key there is its name in SQL: `"git.commits"(20, $1)`. An argument is a text, a number or a boolean, and the `opt` ones are last. koapp checks the arguments against `input` before `run`, and the rows against `output` after it. `run` cannot use the database or call a tool. See [Table functions](../koapp-functions/) for the rules.

### `Start`, `Cleanup`, `RunningService`

```ts
type Start = (service: RunningService, signal: AbortSignal) => void | Cleanup | Promise<void | Cleanup>;
type Cleanup = () => void | Promise<void>;
```

The type of the option `start`, and of the function that it can return. `RunningService`, its first argument, has `identity`, `execute`, `executeBatch`, `watch`, `transact`, `tables`, `describeTable`, `client`, `call`, `search`, `describe`, `listServices` and `changed`. `changed(name: string): Promise<void>` says that the rows of the table function `name` of the service are old: each [live query](../koapp-functions/#live-queries) over it calls `run` again. See [Work at the start](../koapp-services/#work-at-the-start).

### `ServiceIdentity`, `ConnectedService`

```ts
type ServiceIdentity = { id: string; name: string };
```

`ServiceIdentity` is the type of `service.identity` in `start`, and of the owner of a table. `ConnectedService` is one entry of `service.listServices()`: a service that is connected, with its id, name, tools and `connectedAt`.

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
  changed(name: string): Promise<void>;
  execute<R = SqlRow>(sql: string, params?: readonly SqlValue[], options?: Options): Promise<SqlResult<R>>;
  transact<T>(work: (tx: Transaction) => Promise<T>, options?: TransactOptions): Promise<T>;
  client<S>(name: NameOf<S>): ClientOf<S>;
  call(name: string, args: JsonObject, options?: Options): Promise<Json>;
  search(query?: string, options?: Options): Promise<readonly ToolSummary[]>;
  describe(name: string, options?: Options): Promise<Contract>;
  tables(query?: string, options?: Options): Promise<readonly TableSummary[]>;
  describeTable(name: string, options?: Options): Promise<TableContract>;
}
```

See [The context of a tool](../koapp-services/#the-context-of-a-tool). `changed` is the same as that of `RunningService`. `Operations`, `TableOperations` and `TransactionContext` are the three groups of these members, as types.

### `ClientOf`

```ts
type ClientOf<S extends ServiceDefinition | Tools>
```

The type of a client: one method for each tool. A tool with an empty `input` takes no argument, each other tool takes one object. `S` is the type of a service, or of an object of tools. You need it when you pass a client to a function:

```ts
import type todo from "../services/todo.ts";
function render(todos: ClientOf<typeof todo>) { /* ... */ }
```

### `ServiceDefinition`, `Tool`, `Tools`, `CheckedTools`

The types of the result of `service()`, of the result of `tool()`, of an object of tools, and a helper type that koapp uses to check that object. You do not usually name them.

## Schemas

Each function returns a schema, of the type `Schema`. [Schemas](../koapp-services/#schemas) has an example, and [Field types](../koapp-tables/#field-types) lists what a table accepts. Each `options` object also takes `title` and `description`.

- `str(options?)`: a string. Options: `minLength`, `maxLength`, `pattern`, `format`.
- `int(options?)`: an integer. Options: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`.
- `num(options?)`: a number. The same options as `int`.
- `bool(options?)`: a boolean.
- `lit(value, options?)`: exactly `value`: a string, a number, a boolean or `null`.
- `oneOf(values, options?)`: one of the values of the list: `oneOf(["open", "done"])`.
- `obj(properties, options?)`: an object with these keys and no others.
- `arr(items, options?)`: an array of `items`. Options: `minItems`, `maxItems`, `uniqueItems`.
- `map(values, options?)`: an object with free keys, in which each value fits `values`: `map(int())` accepts `{ a: 1, b: 2 }`.
- `opt(schema)`: marks a key of `obj()` as optional. See [Optional and nullable](../koapp-tables/#optional-and-nullable).
- `nullable(schema, options?)`: the value of `schema`, or `null`.
- `union(schemas, options?)`: a value that fits one of the schemas of the list.

### `Static`

```ts
type Static<S>
```

The TypeScript type of the values that a schema accepts.

```ts
const note = table("Note", { text: str() });
type Note = Static<typeof note>;   // { id: string; text: string }
```

### `id`

```ts
id(table: string, options?: { description?: string }): Schema<string>
```

The schema of a row id of `table`: `id("Todo")` accepts `todo_01jgc3k9x2v7m4q8t5wz`. `table()` adds this field as `id` to each table. In a field of another table it is a [reference](../koapp-tables/#references).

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
execute<R = SqlRow>(sql: string, params?: readonly SqlValue[], options?: Options): Promise<SqlResult<R>>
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
watch<R = SqlRow>(sql: string, params?: readonly SqlValue[], options?: Options): SqlWatch<R>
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
  execute<R = SqlRow>(sql: string, params?: readonly SqlValue[], options?: Options): Promise<SqlResult<R>>;
  client<S>(name: NameOf<S>): ClientOf<S>;
  call(name: string, args: JsonObject, options?: Options): Promise<Json>;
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

### `tables`

```ts
tables(query?: string, options?: Options): Promise<readonly TableSummary[]>
```

Lists the tables of all services. With `query`, lists the tables whose name, title or description, or that of a field, match it.

### `describeTable`

```ts
describeTable(name: string, options?: Options): Promise<TableContract>
```

Gives one table, by its name such as `"todo.Todo"`, with its schema and indexes.

```ts
const { schema, indexes } = await describeTable("todo.Todo");
```

### `TableSummary`, `TableContract`, `Index`

```ts
type TableSummary = {
  name: string;
  owner: ServiceIdentity;
  title?: string;
  description?: string;
  fields: { name: string; type: string }[];
};
type TableContract = {
  readonly name: string;
  readonly owner: ServiceIdentity;
  readonly schema: JsonSchema;
  readonly indexes: readonly Index[];
};
type Index = { unique: boolean; on: { field: string; desc: boolean }[]; where?: string };
```

`schema` is the JSON Schema of a row. `indexes` has the entries of both lists of the table, `indexes` and `unique`.

### `SqlScalar`, `SqlValue`, `SqlRow`, `SqlResult`, `SqlStatement`

```ts
type SqlScalar = null | boolean | string | number;
type SqlValue = SqlScalar | readonly SqlValue[] | { readonly [key: string]: SqlValue | undefined };
type SqlRow = Readonly<Record<string, SqlValue>>;
type SqlResult<R = SqlRow> = {
  readonly columns: readonly string[];
  readonly rows: readonly R[];
  readonly rowCount: number;
};
type SqlStatement = { readonly sql: string; readonly params?: readonly SqlValue[] };
```

A `SqlValue` is a value of a parameter or of a column: a simple value (`SqlScalar`), or a list or a plain object for a [list or object field](../koapp-sql/#lists-and-objects). A list or an object in a result cannot be changed. A number parameter must be finite. An integer in a result that a JavaScript number cannot hold exactly throws a `RangeError`.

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
call(name: string, args: JsonObject, options?: Options): Promise<Json>
```

Calls a tool by its full name, `"service.tool"`.

### `search`

```ts
search(query?: string, options?: Options): Promise<readonly ToolSummary[]>
```

Lists the tools of the services that run. With `query`, lists the tools that match it.

### `describe`

```ts
describe(name: string, options?: Options): Promise<Contract>
```

Gives one tool with its schemas.

### `ToolName`, `ToolSummary`, `Contract`

```ts
type ToolName = `${string}.${string}`;
interface ToolSummary { readonly name: ToolName; readonly description: string }
interface Contract extends ToolSummary { readonly input: JsonSchema; readonly output: JsonSchema }
```

`input` and `output` of a `Contract` are JSON Schema objects, of the type `JsonSchema`.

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

### `ServiceError`, `ErrorKind`

```ts
type ServiceError = Error & { readonly kind: ErrorKind };
type ErrorKind = "invalid" | "failed" | "conflict" | "refused" | "unavailable" | "busy"
  | "expired" | "cancelled" | "unknown_outcome" | "internal" | "credential";
```

A failed operation throws a `ServiceError`. [Errors](../koapp-services/#errors) gives the meaning of each kind. `ServiceError` is a type and not a class, so `instanceof` does not work with it:

```ts
try {
  await todos.add({ title: "" });
} catch (error) {
  if ((error as ServiceError).kind === "invalid") { /* ... */ }
}
```

## SQL functions

These functions are not exports. You use them in SQL text. See [Dates and times](../koapp-sql/#dates-and-times) and [Row ids](../koapp-tables/#row-ids).

| Function | Result |
| --- | --- |
| `to_timestamp(text)` | The date-time in one fixed form in UTC, `2031-06-07T08:09:10.000000Z`. `NULL` stays `NULL`. |
| `to_uuid(text)` | The UUID in its usual form, in small letters. `NULL` stays `NULL`. |
| `gen_random_uuid()` | A new random UUID. |
| `new_id('table')` | A new row id, as `newId("Table")`. |
