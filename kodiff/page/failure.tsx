import type { ReactNode } from "react";
import { TextButton } from "../../webview/ui/text-button.tsx";
import type { Failure } from "../records.ts";

export function FailurePage({ source, failure, close }: { source: string; failure: Failure; close(): void }) {
  let title = "";
  let sentence: ReactNode;
  let detail: string | undefined;
  switch (failure.type) {
    case "empty": {
      title = "No changes";
      sentence = <><code>{source}</code> has no difference to show.</>;
      break;
    }
    case "bad_range":
      title = "git could not read the range";
      sentence = "Run kodiff again with a range that git knows.";
      detail = failure.message;
      break;
    case "no_repository": {
      title = "Not a git repository";
      sentence = <>kodiff ran in <code>{failure.directory}</code>. Run it inside a repository, or pipe a patch: <code>git diff | kodiff</code>.</>;
      detail = failure.message;
      break;
    }
    case "not_a_patch":
      title = "The input is not a patch";
      sentence = "kodiff reads a unified diff from stdin.";
      detail = failure.message;
      break;
    case "too_large":
      title = "The patch is too large";
      sentence = `The patch is ${(failure.bytes / 1024 / 1024).toFixed(1)} MiB. The limit is 64 MiB.`;
      break;
    case "git":
      title = "git could not read the diff";
      sentence = "Check git's message, then run kodiff again.";
      detail = failure.message;
      break;
    default: {
      const unreachable: never = failure;
      return unreachable;
    }
  }

  return <><header className="failure-source"><span className="source">{source}</span></header><section className="full"><h2>{title}</h2><p>{sentence}</p>{detail !== undefined && <pre>{detail}</pre>}<TextButton kind="rest" onClick={close}>Close</TextButton></section></>;
}
