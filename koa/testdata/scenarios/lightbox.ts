import { type Scenarios } from "../scenario.ts";
import { stateIdle, nextResetOf5ItemsFourth } from "../scenario-parts.ts";

export const scenarios: Scenarios = {
  testKoaWebviewLightbox: dir => ({
    open: [
      { type: "reset", epoch: "epoch1", items: [], more: false },
      stateIdle(dir),
    ],
    steps: [
      nextResetOf5ItemsFourth(dir),
    ],
    files: {
      "epoch2:1.0.0:0": `${dir}/shot.png`,
      "epoch2:2.0.0:0": `${dir}/shot.png`,
      "epoch2:3.0.0:0": `${dir}/sidebar.png`,
      "epoch2:3.0.1:0": `${dir}/diagram.png`,
    },
  }),
};
