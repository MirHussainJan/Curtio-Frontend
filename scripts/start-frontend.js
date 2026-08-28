/**
 * Frees the frontend dev port if it is already in use, then starts `npm run dev`.
 * Used by the VS Code task "Frontend: Start".
 *
 * Port comes from FRONTEND_PORT, otherwise 5173 (Vite default; Playwright and
 * .claude/launch.json already use this).
 */
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_PORT = 5173;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function resolvePort() {
  const raw = process.env.FRONTEND_PORT;
  if (raw == null || raw === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid FRONTEND_PORT: ${raw}`);
  }
  return port;
}

function uniquePids(ids) {
  return [...new Set(ids.map(String))].filter((pid) => {
    const n = Number(pid);
    return Number.isInteger(n) && n > 0 && n !== process.pid && n !== 4;
  });
}

function tryExec(command, args) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    return `${err.stdout || ""}${err.stderr || ""}`;
  }
}

function listenerPidsWindows(port) {
  const out = tryExec("netstat", ["-ano", "-p", "tcp"]);
  const pids = [];
  for (const line of out.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] !== "TCP" || !/LISTENING/i.test(line)) continue;
    const localPort = (parts[1] || "").split(":").pop();
    if (localPort !== String(port)) continue;
    pids.push(parts[parts.length - 1]);
  }
  return uniquePids(pids);
}

function listenerPidsUnix(port) {
  const lsof = tryExec("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  const lsofPids = lsof.trim().split(/\s+/).filter(Boolean);
  if (lsofPids.length) return uniquePids(lsofPids);

  const ss = tryExec("ss", ["-lptn", `sport = :${port}`]);
  const ssPids = [...ss.matchAll(/pid=(\d+)/g)].map((match) => match[1]);
  if (ssPids.length) return uniquePids(ssPids);

  const fuser = tryExec("fuser", ["-n", "tcp", String(port)]);
  const fuserPids = [...fuser.matchAll(/\d+/g)]
    .map((match) => match[0])
    .filter((n) => n !== String(port));
  return uniquePids(fuserPids);
}

function listenerPids(port) {
  return process.platform === "win32"
    ? listenerPidsWindows(port)
    : listenerPidsUnix(port);
}

function killPid(pid, force) {
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
      });
    } catch {
      // Process already exited.
    }
    return;
  }
  try {
    process.kill(Number(pid), force ? "SIGKILL" : "SIGTERM");
  } catch {
    // ESRCH: already gone.
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function freePort(port) {
  const pids = listenerPids(port);
  if (pids.length === 0) {
    console.log(`[frontend] Port ${port} is free.`);
    return;
  }

  console.log(
    `[frontend] Port ${port} in use by PID(s) ${pids.join(", ")}; terminating.`
  );
  for (const pid of pids) killPid(pid, false);

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (listenerPids(port).length === 0) return;
    await sleep(100);
  }

  const remaining = listenerPids(port);
  for (const pid of remaining) killPid(pid, true);
  await sleep(200);

  const still = listenerPids(port);
  if (still.length) {
    throw new Error(
      `Could not free port ${port}; still held by PID(s) ${still.join(", ")}`
    );
  }
}

function startDevServer(port) {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = ["run", "dev", "--", "--port", String(port)];
  console.log(`[frontend] Starting: npm ${args.join(" ")}`);

  const child = spawn(npmCmd, args, {
    stdio: "inherit",
    cwd: root,
    env: { ...process.env, FRONTEND_PORT: String(port) },
  });

  const forward = (signal) => {
    if (!child.pid) return;
    if (process.platform === "win32") {
      try {
        execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
        });
      } catch {
        // Child already exited.
      }
      return;
    }
    child.kill(signal);
  };

  process.on("SIGINT", () => forward("SIGINT"));
  process.on("SIGTERM", () => forward("SIGTERM"));

  child.on("exit", (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0));
  });
  child.on("error", (err) => {
    console.error(`[frontend] Failed to start npm: ${err.message}`);
    process.exit(1);
  });
}

const port = resolvePort();
await freePort(port);
startDevServer(port);
