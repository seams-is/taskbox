// Stands in for the bun-compiled engine: prints who and where it runs, then a JIT-heavy loop.
const t = performance.now();
let x = 0;
for (let i = 0; i < 5e7; i++) x = (x + i * 7) % 1000003;
console.log(JSON.stringify({ engine: "taskbox-spike", pid: process.pid, uid: process.getuid?.(), argv0: process.execPath, ms: Math.round(performance.now() - t), x }));
