import { next, type Step, type Scenarios } from "../scenario.ts";
import { stateIdle, nextResetOf5ItemsFourth } from "../scenario-parts.ts";

const stepsFromNextResetOf5ItemsFourth = (dir: string): Step[] => ([
  nextResetOf5ItemsFourth(dir),
  next([
    { type: "reset", epoch: "epoch3", items: [{ seq: 0, revision: 0, at: 1794330720000, final: true, kind: "user", text: "Make the sidebar look like this", images: [{ id: "0.0", revision: 0, bytes: 263613, mimeType: "image/png", width: 1200, height: 500 }, { id: "0.1", revision: 0, bytes: 357617, mimeType: "image/png", width: 800, height: 800 }], attachments: [] }, { seq: 1, revision: 0, at: 1794330720000, final: true, kind: "assistant", blocks: [{ type: "text", text: "Reading both fixtures." }], stop: "stop", error: "" }], more: false },
    stateIdle(dir),
  ]),
  next([
    { type: "reset", epoch: "epoch4", items: [{ seq: 0, revision: 0, at: 1794330720000, final: true, kind: "user", text: "Compare with the earlier screenshot", images: [{ id: "0.0", revision: 0, bytes: 693145, mimeType: "image/png", width: 1440, height: 900 }, { id: "0.1", revision: 0, bytes: 693145, mimeType: "image/png", width: 1440, height: 900 }], attachments: [] }, { seq: 1, revision: 0, at: 1794330720000, final: true, kind: "assistant", blocks: [{ type: "text", text: "I can see the second one; the first is no longer available in this session." }], stop: "stop", error: "" }], more: false },
    stateIdle(dir),
  ]),
]);

export const scenarios: Scenarios = {
  Media: dir => ({
    open: [
      { type: "reset", epoch: "epoch1", items: [], more: false },
      stateIdle(dir),
    ],
    steps: stepsFromNextResetOf5ItemsFourth(dir),
    files: {
      "epoch2:1.0.0:0": `${dir}/shot.png`,
      "epoch2:2.0.0:0": `${dir}/shot.png`,
      "epoch2:3.0.0:0": `${dir}/sidebar.png`,
      "epoch2:3.0.1:0": `${dir}/diagram.png`,
      "epoch3:0.0:0": `${dir}/sidebar.png`,
      "epoch3:0.1:0": `${dir}/diagram.png`,
      "epoch4:0.0:0": `${dir}/gone.png`,
      "epoch4:0.1:0": `${dir}/shot.png`,
    },
  }),
};
