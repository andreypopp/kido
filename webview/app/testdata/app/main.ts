import { serve } from "@kido/app";
import { read } from "./notes.ts";

const view = await serve({ target: "browser" });
process.stdout.write(JSON.stringify({ url: view.url, note: await read({ text: "main", status: undefined }) }) + "\n");
process.stdin.resume();
process.stdin.once("end", () => { void view.close(); });
