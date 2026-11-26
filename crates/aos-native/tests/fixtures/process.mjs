import { spawn } from "node:child_process";

if (process.argv[2] === "hang") {
  setInterval(() => {}, 1000);
} else if (process.argv[2] === "descendant") {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    stdio: "ignore",
  });
  process.stdout.write(String(child.pid));
  setInterval(() => {}, 1000);
} else {
  process.stdin.on("data", (bytes) => {
    if (!process.stdout.write(bytes)) process.stdin.pause();
  });
  process.stdout.on("drain", () => process.stdin.resume());
  process.stdin.on("end", () => {
    process.stderr.end("stdin reached EOF\n");
    process.exitCode = 7;
  });
}
