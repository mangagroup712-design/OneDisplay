import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function removePersistDirectory(directory) {
  if (directory) {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

export async function startServer(kind) {
  const port = await availablePort();
  const persistDirectory = kind === "worker"
    ? await mkdtemp(path.join(os.tmpdir(), "onedisplay-wrangler-"))
    : null;
  const args = kind === "node"
    ? ["serve.mjs"]
    : [
        path.join(root, "node_modules", "wrangler", "bin", "wrangler.js"),
        "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--log-level", "error",
        "--persist-to", persistDirectory,
      ];
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    TLS_CERT_PATH: "",
    TLS_KEY_PATH: "",
  };
  const child = spawn(process.execPath, args, {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await removePersistDirectory(persistDirectory);
      throw new Error(`${kind} server exited before becoming ready:\n${output}`);
    }
    try {
      const response = await fetch(baseUrl, { signal: AbortSignal.timeout(1000) });
      if (response.status === 200) {
        return {
          baseUrl,
          close: async () => {
            if (child.exitCode === null) {
              const exited = new Promise((resolve) => child.once("exit", resolve));
              child.kill();
              await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
            await removePersistDirectory(persistDirectory);
          },
        };
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  child.kill();
  await removePersistDirectory(persistDirectory);
  throw new Error(`${kind} server did not become ready:\n${output}`);
}

export async function openEvents(baseUrl, room, id, token) {
  const params = new URLSearchParams({ room, id, token });
  const response = await fetch(`${baseUrl}/api/events?${params}`);
  if (!response.ok || !response.body) {
    throw new Error(`Could not open SSE stream (${response.status})`);
  }
  const reader = response.body.getReader();
  let buffer = "";
  return {
    async nextMessage(timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const frameEnd = buffer.indexOf("\n\n");
        if (frameEnd >= 0) {
          const frame = buffer.slice(0, frameEnd);
          buffer = buffer.slice(frameEnd + 2);
          const data = frame.split("\n").find((line) => line.startsWith("data: "));
          if (data) return JSON.parse(data.slice(6));
          continue;
        }
        let timer;
        const result = await Promise.race([
          reader.read(),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve({ timeout: true }), deadline - Date.now());
          }),
        ]);
        clearTimeout(timer);
        if (result.timeout) throw new Error("Timed out waiting for an SSE message");
        if (result.done) throw new Error("SSE stream ended before the expected message");
        buffer += new TextDecoder().decode(result.value, { stream: true });
      }
      throw new Error("Timed out waiting for an SSE message");
    },
    close: async () => {
      try {
        await reader.cancel();
      } catch {
        // A server-side room close may already have ended the stream.
      }
    },
  };
}
