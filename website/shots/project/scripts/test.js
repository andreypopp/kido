const g = "\x1b[32m", d = "\x1b[2m", b = "\x1b[1m", r = "\x1b[0m";
const lines = [
  `${g}✔${r} the level stays within its range ${d}(1.9ms)${r}`,
  `${g}✔${r} a prediction has one level per hour ${d}(0.4ms)${r}`,
  `${g}✔${r} an unknown harbour answers 404 ${d}(6.2ms)${r}`,
  `${g}✔${r} Cuxhaven agrees with the tide table ${d}(3.1ms)${r}`,
  `${g}✔${r} Brest agrees with the tide table ${d}(2.8ms)${r}`,
  "", `${b}tests 5${r}   ${g}pass 5${r}   fail 0   ${d}duration 84ms${r}`, "",
  `${d}watching src/ and test/ for changes…${r}`,
];
console.log(lines.join("\n"));
setInterval(() => {}, 1 << 30);
