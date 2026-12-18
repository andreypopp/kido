import { refresh, serve } from "../../server.ts";
import { read } from "./notes.ts";

if (process.argv.includes("--fail")) throw new Error("installed stack check");
const view = await serve({ target: "browser" });
process.stdout.write(JSON.stringify({ url: view.url, note: await read({ text: "main", status: undefined }) }) + "\n");
process.stdin.on("data", async () => {
  try { process.stdout.write(JSON.stringify(await refresh()) + "\n"); }
  catch (error) { process.stdout.write(JSON.stringify(String(error)) + "\n"); }
});
process.stdin.once("end", () => { void view.close(); });
