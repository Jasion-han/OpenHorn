import { spawn } from "node:child_process";
import { sanitizeChildEnv } from "./childEnv";

const activeShellPids = new Set<number>();
let exitHookRegistered = false;

function registerExitCleanup() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const pid of activeShellPids) {
      try {
        if (process.platform !== "win32") process.kill(-pid, "SIGKILL");
        else process.kill(pid, "SIGKILL");
      } catch {
        /* Already exited. */
      }
    }
    activeShellPids.clear();
  });
}

/** Run one owned shell job; cancellation also stops its background descendants. */
export async function runShellCommand(
  command: string,
  cwd: string,
  options: { signal?: AbortSignal; timeoutMs: number; maxBuffer: number },
): Promise<string> {
  if (options.signal?.aborted) return "Command cancelled";
  registerExitCleanup();
  return new Promise((resolve) => {
    const child = spawn(command, [], {
      cwd,
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: sanitizeChildEnv(process.env),
    });
    if (child.pid) activeShellPids.add(child.pid);
    let failure: string | undefined;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    const stop = (reason: string) => {
      failure ??= reason;
      try {
        // The detached shell owns a process group. Killing only child.pid
        // leaves background commands alive to write files after Stop.
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* The entire job may already have exited. */
      }
    };
    const cancel = () => stop("Command cancelled");
    const timer = setTimeout(() => stop("Command timed out"), options.timeoutMs);
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    const collect = (chunks: Buffer[], currentLen: number, chunk: Buffer): number => {
      const remaining = options.maxBuffer - currentLen;
      if (chunk.length > remaining) stop("Command output exceeded maxBuffer");
      if (remaining > 0) {
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(slice);
        return currentLen + slice.length;
      }
      return currentLen;
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutLen = collect(stdoutChunks, stdoutLen, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrLen = collect(stderrChunks, stderrLen, chunk);
    });
    child.once("error", (error) => {
      failure = error.message;
    });
    child.once("close", (code) => {
      if (child.pid) activeShellPids.delete(child.pid);
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      const output = [
        Buffer.concat(stdoutChunks).toString().trim(),
        Buffer.concat(stderrChunks).toString().trim(),
      ]
        .filter(Boolean)
        .join("\n");
      if (failure === "Command output exceeded maxBuffer") {
        resolve(output || `Error: ${failure}`);
      } else if (failure) {
        resolve(output ? `${output}\n\nError: ${failure}` : `Error: ${failure}`);
      } else if (code) {
        resolve(
          output
            ? `${output}\n\nError: Command failed with exit code ${code}`
            : `Error: Command failed with exit code ${code}`,
        );
      } else if (output) {
        resolve(output);
      } else {
        resolve("(no output)");
      }
    });
  });
}
