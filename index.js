import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const supervisor = readFileSync(new URL("./runner.py", import.meta.url), "utf8");
const timeoutSchema = { type: "integer", minimum: 0, maximum: 2147483647 };
const string = { type: "string", minLength: 1 };
const maxOutput = 32768;
const retention = 60 * 60 * 1000;

function location(directory, distro) {
  const unc = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(.*)$/i.exec(directory);
  if (unc) {
    if (unc[1].toLowerCase() !== distro.toLowerCase()) {
      throw new Error("This directory belongs to another distro. Specify an absolute Linux workdir.");
    }
    return unc[2].replaceAll("\\", "/") || "/";
  }
  if (directory.startsWith("/") || /^[A-Za-z]:[\\/]/.test(directory)) return directory;
  throw new Error("workdir must be an absolute Linux or Windows drive path.");
}

function snapshot(job, reason) {
  const data = { job_id: job.id, state: job.state };
  if (reason) data.reason = reason;
  if (job.exitCode != null) data.exit_code = job.exitCode;
  if (job.error) data.error = job.error;
  if (job.output.length) data.output = job.output.toString("utf8");
  if (job.truncated) data.output_truncated = true;
  return { content: JSON.stringify(data) };
}

function stop(job, reason) {
  if (job.state === "running" && !job.stopReason) {
    job.stopReason = reason;
    job.child.stdin.end();
  }
}

// A wait can be released without signalling the child. Several calls can
// observe the same job, and one wait timing out doesn't affect other observers.
function observe(job, { timeout, signal, ownsProcess = false, steerable = true } = {}) {
  if (job.state !== "running") return Promise.resolve(snapshot(job));
  return new Promise(resolve => {
    let timer;
    const finish = reason => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      job.observers.delete(finish);
      resolve(snapshot(job, reason));
    };
    const abort = () => {
      if (ownsProcess) stop(job, "stopped");
      else finish("wait_cancelled");
    };
    job.observers.set(finish, steerable);
    if (timeout != null) timer = setTimeout(() => finish("wait_timeout"), timeout);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function start(input, session, cwd) {
  if (!input.distro.trim() || input.distro.startsWith("-") || input.distro.includes("\0"))
    throw new Error("Invalid WSL distribution name.");
  if (input.command.includes("\0")) throw new Error("Bash commands cannot contain NUL.");
  const args = ["--distribution", input.distro, "--cd", location(input.workdir ?? cwd, input.distro),
    "--exec", "python3", "-I", "-c", supervisor];
  const child = spawn(path.join(process.env.SystemRoot, "System32", "wsl.exe"), args, {
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const job = { id: randomUUID(), session, child, state: "running", output: Buffer.alloc(0),
    observers: new Map(), truncated: false };
  function append(chunk) {
    const combined = Buffer.concat([job.output, chunk]);
    job.truncated ||= combined.length > maxOutput;
    job.output = combined.subarray(-maxOutput);
  }
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  child.once("error", e => { job.error = e.message; });
  // WSL can exit before it reads the request (e.g. unknown distribution).
  child.stdin.on("error", e => { if (e.code !== "EPIPE") job.error = e.message; });
  const timer = input.timeout == null ? undefined : setTimeout(() => stop(job, "timed_out"), input.timeout);
  child.once("close", code => {
    clearTimeout(timer);
    job.exitCode = code;
    job.state = job.stopReason ?? (code === 0 && !job.error ? "completed" : "failed");
    job.finished = Date.now();
    for (const finish of job.observers.keys()) finish();
    job.child = undefined;
  });
  // Escapes and newlines are data, never parsed by a Windows shell.
  child.stdin.write(JSON.stringify(input.command) + "\n");
  return job;
}

export default {
  id: "wsl-shell",
  async setup(ctx) {
    if (process.platform !== "win32") return;
    const jobs = new Map();
    const events = new AbortController();
    const queuedUsers = new Set();
    const sweep = setInterval(() => {
      for (const [id, job] of jobs) {
        if (job.finished < Date.now() - retention) jobs.delete(id);
      }
    }, 60000);
    sweep.unref();

    function lookup(id, call) {
      const job = jobs.get(id);
      if (!job || job.session !== call.sessionID) throw new Error("Unknown or expired job in this session.");
      return job;
    }
    function steer(session) {
      for (const job of jobs.values()) {
        if (job.session !== session) continue;
        for (const [finish, steerable] of job.observers) {
          if (steerable) finish("steer");
        }
      }
    }
    async function listen() {
      const types = ["session.inbox.enqueued", "session.inbox.delivery.changed",
        "session.inbox.cancelled", "session.inbox.delivered"];
      for await (const event of ctx.event.subscribe({ types, signal: events.signal })) {
        const { sessionID, inboxID, item, delivery } = event.data;
        if (event.type === "session.inbox.enqueued") {
          if (item.type !== "user") continue;
          if (item.delivery === "steer") steer(sessionID);
          else queuedUsers.add(inboxID);
        } else if (event.type === "session.inbox.delivery.changed") {
          if (delivery === "steer" && queuedUsers.delete(inboxID)) steer(sessionID);
        } else queuedUsers.delete(inboxID);
      }
    }
    const listening = listen().catch(error => {
      if (!events.signal.aborted) console.error("wsl-shell: inbox subscription failed", error);
    });
    await ctx.tool.transform(editor => {
      function add(name, description, properties, required, execute) {
        editor.add({ name, description, options: { codemode: false },
          input: { type: "object", properties, required, additionalProperties: false }, execute });
      }
      add("wsl_shell", "Execute noninteractive Bash directly in a named WSL distribution. workdir defaults to the session directory. timeout (ms) stops the job. background returns a job_id immediately. A steering message releases a foreground wait; use wsl_wait for its final result.",
        { distro: string, command: string, workdir: string, timeout: timeoutSchema, background: { type: "boolean" } },
        ["distro", "command"], async (input, call) => {
          if (call.signal.aborted) throw new Error("Tool call cancelled.");
          const job = start(input, call.sessionID, ctx.location.directory);
          jobs.set(job.id, job);
          return input.background ? snapshot(job) : observe(job, { signal: call.signal, ownsProcess: true });
        });
      add("wsl_wait", "Wait for a wsl_shell job in this session. timeout is milliseconds and limits only this wait (0 checks status). When state is running you may wait again. Steering releases the wait.",
        { job_id: string, timeout: timeoutSchema }, ["job_id"], (input, call) =>
          observe(lookup(input.job_id, call), { timeout: input.timeout, signal: call.signal }));
      add("wsl_stop", "Stop the WSL job's Linux process group and return its final status and output.",
        { job_id: string }, ["job_id"], (input, call) => {
          const job = lookup(input.job_id, call);
          stop(job, "stopped");
          return observe(job, { steerable: false });
        });
    });
    return async () => {
      clearInterval(sweep);
      events.abort();
      await Promise.all([...jobs.values()].map(job => {
        stop(job, "stopped");
        return observe(job);
      }));
      await listening;
    };
  },
};
