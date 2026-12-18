import { read, late, quit, events } from "./lifecycle.ts";
import "./init-only.ts";
Object.assign(globalThis, { read, late, quit, events });
