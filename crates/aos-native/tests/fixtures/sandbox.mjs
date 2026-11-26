import fs from "node:fs";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
const [mode, sentinel, port, hostPid] = process.argv.slice(2);
if (mode === "echo") {
  process.stdin.pipe(process.stdout);
  process.stdin.on("end", () => process.stderr.write("sandbox stdin EOF\n"));
} else if (mode === "descendant") {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  console.log("detached child started");
  setInterval(() => {}, 1000);
} else if (mode === "probe") {
  const blocked = (fn) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  const result = {
    hostFileHidden: blocked(() => fs.readFileSync(sentinel)),
    hostEnvironmentHidden: !process.env.AOS_TEST_HOST_SECRET,
    systemReadOnly: blocked(() => fs.writeFileSync("/usr/aos-test", "no")),
    privateCwd: process.cwd() === "/work",
    privateHome: process.env.HOME === "/home/actor",
    noNewPrivileges: /NoNewPrivs:\s+1/.test(
      fs.readFileSync("/proc/self/status", "utf8"),
    ),
    syscallFilter: /Seccomp:\s+2/.test(
      fs.readFileSync("/proc/self/status", "utf8"),
    ),
    hostProcessHidden: blocked(() =>
      fs.readFileSync(`/proc/${hostPid}/environ`),
    ),
    namespaceCreationBlocked:
      spawnSync("unshare", ["--user", "true"]).status !== 0,
  };
  fs.writeFileSync("/tmp/private", "yes");
  result.scratch = fs.readFileSync("/tmp/private", "utf8") === "yes";
  const connect = (host, p) =>
    new Promise((resolve) => {
      const s = net.connect(p, host);
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        s.destroy();
        resolve(v);
      };
      s.on("connect", () => finish(false));
      s.on("error", () => finish(true));
      s.setTimeout(1000, () => finish(true));
    });
  result.hostLoopbackBlocked = await connect("127.0.0.1", Number(port));
  result.directInternetBlocked = await connect("1.1.1.1", 443);
  const proxy = new URL(process.env.HTTPS_PROXY);
  const denial = await new Promise((resolve, reject) => {
    const s = net.connect(Number(proxy.port), proxy.hostname);
    s.on("connect", () =>
      s.write("CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n"),
    );
    s.on("data", (b) => {
      resolve(b.toString());
      s.destroy();
    });
    s.on("error", reject);
    s.setTimeout(3000, () => {
      s.destroy();
      reject(Error("proxy timeout"));
    });
  });
  result.proxyDeniesUnlisted = denial.startsWith("HTTP/1.1 403");
  console.log(JSON.stringify(result));
} else throw Error("Unknown fixture mode");
