export type Source = { type: "stdin" } | { type: "git"; label: string; directory: string; entries: Entry[]; untrackedLeftOut: number };
export type Entry = { path: string; binary?: { bytes: number } };
export type Failure = { type: "empty" } | { type: "bad_range"; message: string } | { type: "no_repository"; message: string; directory: string } | { type: "not_a_patch"; message: string } | { type: "too_large"; bytes: number } | { type: "git"; message: string };
export type Input = { type: "diff"; source: Source } | { type: "failed"; label: string; failure: Failure };
export type State = { input: Input };
export type Contents = { old?: string; new?: string };
