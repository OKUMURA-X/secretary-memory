import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

export const pythonAvailable = spawnSync(
  "uv",
  ["run", "--offline", "--python", "3.14.9", "python", "--version"],
  { env: { ...process.env, UV_CACHE_DIR: resolve(".takt/uv-cache") } },
).status === 0;

export const pythonUnavailableReason = "uv と Python 3.14.9 が必要";
