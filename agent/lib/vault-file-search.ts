import { existsSync, realpathSync, statSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveVaultDir } from "@iva/vault-dir";
import type { SessionAuthContext } from "eve";
import {
  allowedGroupChatIds, buildHilbertScope, GROUP_CHAT_ID_RE, isHilbertEnforcementActive,
  resolveVerifiedScopeFromAuth,
} from "./hilbert-scope.ts";

export interface AuthorizedSearchRoot {
  readonly root: string;
  readonly realRoot: string;
  readonly prefix: string;
  readonly writable: boolean;
}

// A configured owner vault can be a symlink. A per-chat folder, in contrast,
// is an untrusted directory entry and cannot redirect its grant to another chat.
const scopedPath = /(?:^|[\\/])scopes[\\/](?:dm-|group-)[^\\/]+(?:[\\/]|$)/u;
function searchRoot(root: string, scoped: boolean, prefix = ""): AuthorizedSearchRoot | null {
  try {
    const realRoot = realpathSync(root);
    if (!statSync(realRoot).isDirectory()) return null;
    if (scoped ? realRoot !== root : scopedPath.test(root) || scopedPath.test(realRoot)) return null;
    return { root, realRoot, prefix, writable: prefix === "" };
  } catch {
    return null;
  }
}

/** Re-evaluate grants on every operation, including cache hits and projected reads. */
export function resolveAuthorizedSearchRoots(
  auth: SessionAuthContext | null | undefined,
  env = process.env,
): AuthorizedSearchRoot[] | null {
  const active = isHilbertEnforcementActive(auth, env);
  const scope = active ? resolveVerifiedScopeFromAuth(auth, env) : null;
  if (active && !scope) return null;
  if (scope && scope.deliveryAudience !== "owner_dm") {
    const own = searchRoot(scope.vaultDir, true);
    return own ? [own] : null;
  }
  const vault = resolveVaultDir(process.cwd(), env.ASSISTANT_VAULT_DIR);
  const owner = searchRoot(vault, false);
  if (!owner) return active ? null : [];
  const roots = [owner];
  if (scope) {
    for (const id of allowedGroupChatIds(env)) {
      if (!GROUP_CHAT_ID_RE.test(id)) continue;
      const group = buildHilbertScope("group", id, scope.userId, env);
      const projection = searchRoot(group.vaultDir, true, `factory-group:${id}/`);
      // Approved groups need not have received a first message yet.
      if (projection) roots.push(projection);
    }
  }
  return roots;
}

export function safeVaultRelativePath(path: string): boolean {
  return !!path && !isAbsolute(path) && !path.split(/[\\/]/u).includes("..") && !path.includes("\0");
}

/** Check both the requested name and the final target. Nested chat stores are
 * never part of a parent vault, even when DATA_DIR is inside VAULT_DIR. */
export function authorizedRealPath(root: AuthorizedSearchRoot, candidate: string): string | null {
  const inside = (base: string, file: string) => file.startsWith(base + sep) &&
    !scopedPath.test(relative(base, file)) && (scopedPath.test(base) || !scopedPath.test(file));
  if (!inside(root.root, candidate) && !inside(root.realRoot, candidate)) return null;
  try {
    const canonical = realpathSync(candidate);
    return inside(root.realRoot, canonical) ? canonical : null;
  } catch {
    return null;
  }
}

export function resolveAuthorizedReadPath(path: string, roots: readonly AuthorizedSearchRoot[]): string | null {
  if (!path || path.includes("\0") || path.split(/[\\/]/u).includes("..")) return null;
  if (path.startsWith("factory-group:")) {
    const group = roots.find(({ prefix }) => prefix && path.startsWith(prefix));
    if (!group) return null;
    const rel = path.slice(group.prefix.length);
    return safeVaultRelativePath(rel) ? authorizedRealPath(group, resolve(group.realRoot, rel)) : null;
  }
  const own = roots[0];
  if (!own) return null;
  const file = resolve(own.root, path);
  if (isAbsolute(path) || existsSync(file)) return authorizedRealPath(own, file);
  // Preserve the project-relative vault/ spelling only if it leads into this same root.
  return authorizedRealPath(own, resolve(process.cwd(), path));
}

// Свой короткий список, а не технический список обхода vault (packages/vault-walk): glob и
// grep — глаза модели, и любой файл человека, в том числе внутри `.claude` или `.obsidian`,
// она должна уметь найти и прочитать по имени.
const IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  ".cache",
]);

export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.split(sep).join("/");
  let expression = "";
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index];
    if (char === "*") {
      if (normalized[index + 1] === "*") {
        expression += "(?:.*)";
        index++;
        if (normalized[index + 1] === "/") index++;
      } else {
        expression += "[^/]*";
      }
    } else if (char === "?") {
      expression += "[^/]";
    } else if ("\\^$+.()|{}[]".includes(char)) {
      expression += `\\${char}`;
    } else {
      expression += char;
    }
  }
  return new RegExp(`^${expression}$`);
}

// Относительный путь тулов чтения (read_file, grep, glob) считается от корня vault, а
// write_file и bash — от корня проекта. Модель путает контракты и подаёт `vault/daily/x.md`,
// который от корня vault становится vault/vault/daily/x.md → ENOENT (#199, #242). Если
// такого пути в vault нет, а тот же путь от рабочего каталога указывает ВНУТРЬ vault,
// берём его: оба прочтения ведут в один vault, настоящий vault/vault/ по-прежнему первичен.
export function resolveVaultToolPath(path: string): string {
  if (isAbsolute(path)) return path;
  const vault = resolveVaultDir(process.cwd());
  const fromVault = resolve(vault, path);
  if (existsSync(fromVault)) return fromVault;
  const fromCwd = resolve(process.cwd(), path);
  const inside = relative(vault, fromCwd);
  const withinVault =
    inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
  return withinVault && existsSync(fromCwd) ? fromCwd : fromVault;
}

export function resolveVaultToolRoot(path?: string): string {
  return path === undefined
    ? resolveVaultDir(process.cwd())
    : resolveVaultToolPath(path);
}

// Граница одного вызова grep и glob: 29.09.2026 на c1 grep обходил домашний каталог 4,5
// минуты, ход сняли по тишине через 180 с. 20 000 файлов — в 5,6 раза больше vault владельца
// (3537 файлов, grep по нему за 1 с). Граница достигнута — отдаём найденное с подсказкой.
const WALK_MAX_FILES = 20_000;
const WALK_TIME_MS = 20_000;
export const WALK_HINT =
  "просмотрены не все файлы: путь слишком широк, сузь путь или шаблон";

export type WalkBound = ReturnType<typeof walkBound>;

export function walkBound(signal?: AbortSignal, maxFiles = WALK_MAX_FILES) {
  const deadline = Date.now() + WALK_TIME_MS;
  return { deadline, maxFiles, signal, truncated: false };
}

// Срок вышел или ход снят (ctx.abortSignal eve): обход неполон.
function outOfTime(bound: WalkBound): boolean {
  const over = bound.signal?.aborted === true || Date.now() >= bound.deadline;
  if (over) bound.truncated = true;
  return over;
}

// Каталог, ещё не пройденный по реальному пути (цикл симлинков), или null.
async function unvisitedEntries(dir: string, visited: Set<string>) {
  try {
    const canonical = await realpath(dir);
    if (visited.has(canonical)) return null;
    visited.add(canonical);
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
}

async function* walk(
  dir: string,
  visited: Set<string>,
  bound: WalkBound,
): AsyncGenerator<string> {
  for (const entry of (await unvisitedEntries(dir, visited)) ?? []) {
    if (outOfTime(bound)) return;
    const full = join(dir, entry.name);
    // Симлинк судим по цели; битый пропускаем.
    const info = entry.isSymbolicLink()
      ? await stat(full).catch(() => null)
      : entry;
    if (info?.isFile()) yield full;
    else if (info?.isDirectory() && !skippedDir(entry.name))
      yield* walk(full, visited, bound);
  }
}

function skippedDir(name: string): boolean {
  return IGNORE_DIRS.has(name) || name.includes(".trash-");
}

// Файлы по одному, пока граница не достигнута: работа потребителя между ними (чтение grep)
// идёт в тот же срок.
export async function* eachFile(
  root: string,
  bound: WalkBound,
): AsyncGenerator<string> {
  let seen = 0;
  for await (const file of walk(root, new Set(), bound)) {
    if (seen++ === bound.maxFiles) {
      bound.truncated = true;
      return;
    }
    yield file;
  }
}

export async function walkFiles(
  root: string,
  bound = walkBound(),
): Promise<string[]> {
  const files: string[] = [];
  for await (const file of eachFile(root, bound)) files.push(file);
  return files;
}
