import { directoryLabel } from "./page/text.ts";
import type { Source, Contents } from "./records.ts";
import type { Comment } from "./review.ts";
import { line, type File } from "./page/files.ts";

export function markdown(source: Source, files: File[], comments: Comment[], contents: ReadonlyMap<number, Contents>): string {
  const output = [source.type === "stdin" ? "Review of a patch from stdin" : `Review of \`${source.label}\` in ${directoryLabel(source.directory, source.home)}`];
  for (const file of files) {
    const selected = comments.filter(comment => comment.file === file.index).sort((a, b) =>
      (a.place.type === "file" ? -1 : a.place.first) - (b.place.type === "file" ? -1 : b.place.first));
    if (!selected.length) continue;
    output.push(`## ${file.oldPath && file.newPath && file.oldPath !== file.newPath ? `${file.oldPath} → ${file.newPath}` : file.path}`);
    for (const comment of selected) {
      const place = comment.place;
      if (place.type === "file") output.push("On the file:", comment.text);
      else {
        output.push(`${place.first === place.last ? `Line ${place.first}` : `Lines ${place.first}-${place.last}`} (${place.side}):`);
        const quote: string[] = [];
        for (let number = place.first; number <= Math.min(place.last, place.first + 11); number++) {
          const value = line(file, place.side, number, contents.get(file.index));
          if (!value) throw Error(`Cannot read ${file.path}:${number}. Copy and Send need the complete comment context.`);
          quote.push(value.mark + value.text);
        }
        if (place.last - place.first >= 12) quote.push(`… ${place.last - place.first - 11} more lines`);
        const fence = "`".repeat(Math.max(3, ...quote.flatMap(text => [...text.matchAll(/`+/g)].map(match => match[0].length + 1))));
        output.push(`${fence}diff\n${quote.join("\n")}\n${fence}`, comment.text);
      }
    }
  }
  return output.join("\n\n") + "\n";
}
