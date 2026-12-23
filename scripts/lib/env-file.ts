// Surgical .env editor for the Telegram bridge (/model, /think).
// The shared file-only primitives live in packages/model-config/index.ts so the
// authored tree can read/write its own IVA_ENV_FILE without importing scripts/.
export {
  ambiguousEnvLines,
  envKeyProblem,
  envLineRejection,
  envValueRejection,
  ENV_VALUE_PROBLEM,
  formatEnvLine,
  parseEnvText,
  quotedEnvValue,
  readEnvValues,
  upsertEnv,
  writeEnvAtomicSync,
  type AtomicWriteHooks,
  type EnvValueRejection,
} from "../../packages/model-config/index.ts";

import { readEnvValues } from "../../packages/model-config/index.ts";

// Base env refreshed with the current .env file: file values win, base-only keys survive.
// For long-running processes (the Telegram bridge) whose process.env snapshot goes stale
// after the /model wizard edits .env — display code must read through this, not process.env.
export async function readEnvFresh(
  path: string,
  base: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  return { ...base, ...(await readEnvValues(path)) };
}
