import { RpcError, url } from "@kido/app";
import "./page.css";
import { events, nullable, picture, read, save } from "./notes.ts";

document.title = (await read({ text: "ready", status: undefined })).text;
export { events, nullable, picture, RpcError };
export const attach = () => save(new File(["note"], "note.txt"));
export const pictureUrl = () => url(picture);
