const d = "\x1b[2m", g = "\x1b[32m", y = "\x1b[33m", r = "\x1b[0m";
console.log("tides: listening on http://localhost:4100");
const log = [
  `${d}19:02:11${r} GET /cuxhaven?hours=24 ${g}200${r} ${d}2ms${r}`,
  `${d}19:02:14${r} GET /brest?hours=48 ${g}200${r} ${d}3ms${r}`,
  `${d}19:02:20${r} GET /hamburg ${y}404${r} ${d}0ms${r}`,
];
let i = 0;
const timer = setInterval(() => { console.log(log[i++]); if (i === log.length) clearInterval(timer); }, 700);
setInterval(() => {}, 1 << 30);
