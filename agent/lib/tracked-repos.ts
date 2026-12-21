import { join } from "node:path";
import { XMLParser } from "fast-xml-parser";
import { z } from "zod";
import { resolvedDataRoot } from "./hilbert-scope.ts";
import {
  safeReadFileUtf8,
  safeWriteFileAtomic,
  withFileLock,
} from "./safe-fs.ts";
import { sanitizeInbound } from "./security-gate.ts";

const STARTER_REPOS = [
  "smixs/iva-agent",
  "nyxandro/osinara",
  "ilkruglov/osinara",
  "modelcontextprotocol/typescript-sdk",
  "vercel/ai",
  "colinhacks/zod",
  "openai/codex",
  "anthropics/claude-code",
  "google-gemini/gemini-cli",
  "pydantic/pydantic-ai",
];
const MAX_REPOS = 50;
const DAY_MS = 86_400_000;
const DATA_ONLY = { trust_level: "DATA_ONLY" } as const;

/** Validate before URL construction: URL parsers normalize dot segments and backslashes. */
export function validateRepoSlug(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > 140) return false;
  const parts = raw.split("/");
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  return (
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u.test(owner) &&
    !owner.includes("--") &&
    /^[A-Za-z0-9._-]{1,100}$/u.test(repo) &&
    repo !== "." &&
    repo !== ".." &&
    !repo.includes("..") &&
    !repo.endsWith(".git")
  );
}

const repoSlug = z.string().refine(validateRepoSlug);
const note = z.string().trim().min(1).max(240);
const tracked = z.strictObject({ repo: repoSlug, note: note.optional() });
const registry = z.strictObject({
  version: z.literal(1),
  repos: z
    .array(tracked)
    .max(MAX_REPOS)
    .refine(
      (repos) =>
        new Set(repos.map(({ repo }) => repo.toLowerCase())).size ===
        repos.length,
    ),
});
const windowDays = z.int().min(1).max(365);
const resultLimit = z.int().min(1).max(MAX_REPOS);
export const TrackedReposInput = z.strictObject({
  action: z.enum(["list", "add", "remove", "check_releases", "weekly_stars"]),
  repo: repoSlug.optional(),
  note: note.optional(),
  sinceDays: windowDays.optional(),
  days: windowDays.optional(),
  limit: resultLimit.optional(),
});

type Options = { env?: NodeJS.ProcessEnv; signal?: AbortSignal };
type FetchOptions = Options & { fetchImpl?: typeof fetch; now?: number };
type RegistryRequest = {
  action: "list" | "add" | "remove";
  repo?: string;
  note?: string;
};
type RegistryResult =
  { ok: true; repos: z.infer<typeof tracked>[] } | { ok: false; error: string };

/** Even the first read is a transaction. Network access always happens after releasing the lock. */
export async function manageTrackedRepos(
  input: RegistryRequest,
  opts: Options = {},
): Promise<RegistryResult> {
  if (!["list", "add", "remove"].includes(input.action))
    return { ok: false, error: "invalid_action" };
  if (
    (input.action !== "list" || input.repo !== undefined) &&
    !validateRepoSlug(input.repo)
  )
    return { ok: false, error: "invalid_repo" };
  if (input.note !== undefined && !note.safeParse(input.note).success)
    return { ok: false, error: "invalid_note" };
  const root = resolvedDataRoot(opts.env);
  const file = join(root, "tracked-repos.json");
  try {
    return await withFileLock<RegistryResult>(
      file + ".lock",
      () => {
        let data: z.infer<typeof registry>;
        let dirty = false;
        try {
          data = registry.parse(
            JSON.parse(safeReadFileUtf8(root, file, 128 * 1024)),
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            return { ok: false, error: "invalid_registry" };
          data = { version: 1, repos: STARTER_REPOS.map((repo) => ({ repo })) };
          dirty = true;
        }
        const repos = data.repos;
        if (input.action !== "list" && input.repo) {
          const key = input.repo.toLowerCase();
          const index = repos.findIndex(
            ({ repo }) => repo.toLowerCase() === key,
          );
          if (input.action === "remove") {
            if (index !== -1) {
              repos.splice(index, 1);
              dirty = true;
            }
          } else if (index === -1) {
            if (repos.length >= MAX_REPOS)
              return { ok: false, error: "repo_limit" };
            repos.push(tracked.parse({ repo: input.repo, note: input.note }));
            dirty = true;
          } else if (input.note !== undefined) {
            repos[index].note = note.parse(input.note);
            dirty = true;
          }
        }
        opts.signal?.throwIfAborted();
        if (dirty)
          safeWriteFileAtomic(
            root,
            file,
            JSON.stringify(registry.parse(data), null, 2) + "\n",
          );
        return { ok: true, repos };
      },
      { signal: opts.signal },
    );
  } catch {
    return {
      ok: false,
      error: opts.signal?.aborted ? "aborted" : "registry_unavailable",
    };
  }
}

function failure(error: string, retryAfterSec?: number) {
  return {
    ...DATA_ONLY,
    ok: false,
    error,
    ...(retryAfterSec === undefined ? {} : { retryAfterSec }),
  } as const;
}
type Failure = ReturnType<typeof failure>;
type Body = { ok: true; text: string } | Failure;

function rateLimit(res: Response, now: number): Failure | undefined {
  const reset =
    res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0";
  if (!reset && res.status !== 429) return;
  const value =
    res.headers.get(reset ? "x-ratelimit-reset" : "retry-after")?.trim() ?? "";
  let seconds = NaN;
  if (/^\d+$/u.test(value)) seconds = Number(value) - (reset ? now / 1000 : 0);
  else if (!reset) seconds = (Date.parse(value) - now) / 1000;
  const retry = Math.max(0, Math.ceil(seconds));
  return failure(
    "github_rate_limited",
    Number.isSafeInteger(retry) ? retry : 60,
  );
}

// Cap the decoded HTTP body as bytes arrive, independent of Content-Length, compression or UTF-8 width.
async function readBody(
  res: Response,
  cap: number,
  signal: AbortSignal,
): Promise<Body> {
  if (!res.body) return failure("github_empty_response");
  const reader = res.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) return { ok: true, text: text + decoder.decode() };
      bytes += value.byteLength;
      if (bytes > cap) {
        cancel();
        return failure("github_response_too_large");
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

type Endpoint = "atom" | "search";
async function requestGithub(
  endpoint: Endpoint,
  url: URL,
  opts: FetchOptions,
): Promise<Body> {
  const search = endpoint === "search";
  const host = search ? "api.github.com" : "github.com";
  if (
    url.protocol !== "https:" ||
    url.host !== host ||
    url.username ||
    url.password
  )
    return failure("invalid_github_url");
  const timeout = AbortSignal.timeout(8000);
  const signal = opts.signal
    ? AbortSignal.any([timeout, opts.signal])
    : timeout;
  const headers: Record<string, string> = {
    "User-Agent": "hilbert-agent",
    Accept: search ? "application/vnd.github+json" : "application/atom+xml",
  };
  if (search) {
    const token = (opts.env ?? process.env).GITHUB_TOKEN?.trim();
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  try {
    signal.throwIfAborted();
    const res = await (opts.fetchImpl ?? fetch)(url.href, {
      signal,
      headers,
      redirect: "error",
    });
    if (!res.ok || res.redirected || (res.url && res.url !== url.href)) {
      void res.body?.cancel().catch(() => {});
      return (
        rateLimit(res, opts.now ?? Date.now()) ?? failure("github_http_error")
      );
    }
    // Real starter feeds such as pydantic/pydantic-ai exceed 1.2 MiB of Atom release notes.
    return await readBody(res, search ? 1024 * 1024 : 2 * 1024 * 1024, signal);
  } catch {
    return failure(
      opts.signal?.aborted
        ? "aborted"
        : timeout.aborted
          ? "github_timeout"
          : "github_fetch_failed",
    );
  }
}

// Share the four slots across concurrent owner turns as well as within a single batch.
const active = new Set<Promise<Body>>();
async function github(
  endpoint: Endpoint,
  url: URL,
  opts: FetchOptions,
): Promise<Body> {
  while (active.size >= 4) {
    if (opts.signal?.aborted) return failure("aborted");
    await Promise.race(active);
  }
  const work = requestGithub(endpoint, url, opts);
  active.add(work);
  try {
    return await work;
  } finally {
    active.delete(work);
  }
}

const xmlEntities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
function decodeXml(text: string): string {
  return text.replace(
    /&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/gu,
    (_, name: string) => {
      if (name[0] !== "#") return xmlEntities[name];
      const code =
        name[1] === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : "�";
    },
  );
}

function githubLink(raw: string): boolean {
  if (
    raw.length > 2048 ||
    !/^https:\/\/github\.com\//iu.test(raw) ||
    /[\s\p{C}<>"\\]/u.test(raw)
  )
    return false;
  const url = URL.parse(raw);
  return (
    url?.protocol === "https:" &&
    url.host === "github.com" &&
    !url.username &&
    !url.password
  );
}

function webText(raw: string) {
  const text = raw
    .normalize("NFKC")
    .replace(/<[^<>]*>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return sanitizeInbound(text, 600, { surface: "web" });
}

// Disable entity processing in the parser altogether. Only the five XML references
// and Unicode numeric references above are expanded, including inside CDATA text.
const atomParser = new XMLParser({
  processEntities: false,
  parseTagValue: false,
  trimValues: false,
  ignoreAttributes: false,
  maxNestedTags: 32,
  isArray: (name) => name === "entry" || name === "link",
});
const atomField = z.union([
  z.string(),
  z
    .object({ "#text": z.string().optional() })
    .transform((v) => v["#text"] ?? ""),
]);
const atomEntry = z.object({
  title: atomField,
  updated: z
    .string()
    .trim()
    .pipe(z.iso.datetime({ offset: true })),
  link: z.array(
    z.object({ "@_href": z.string(), "@_rel": z.string().optional() }),
  ),
  content: atomField.optional(),
});
const atomFeed = z.object({
  feed: z.union([
    z
      .string()
      .trim()
      .length(0)
      .transform(() => []),
    z
      .object({ entry: z.array(z.unknown()).optional() })
      .transform((value) => value.entry ?? []),
  ]),
});

type Release = {
  repo: string;
  title: string;
  url: string;
  updated: string;
  content: string;
  flags: string[];
};
type Releases =
  { ok: true; trust_level: "DATA_ONLY"; releases: Release[] } | Failure;

export async function fetchRepoReleases(
  repo: string,
  sinceDays = 4,
  opts: FetchOptions = {},
): Promise<Releases> {
  if (!validateRepoSlug(repo)) return failure("invalid_repo");
  if (!windowDays.safeParse(sinceDays).success)
    return failure("invalid_window");
  const cutoff = (opts.now ?? Date.now()) - sinceDays * DAY_MS;
  const response = await github(
    "atom",
    new URL(`https://github.com/${repo}/releases.atom`),
    opts,
  );
  if (!response.ok) return response;
  if (/<!(?:DOCTYPE|ENTITY)\b/iu.test(response.text))
    return failure("unsafe_atom");
  try {
    const { feed } = atomFeed.parse(atomParser.parse(response.text, true));
    const recent = [];
    for (const raw of feed) {
      const parsed = atomEntry.safeParse(raw);
      if (!parsed.success) continue;
      const entry = parsed.data;
      const time = Date.parse(entry.updated);
      if (!Number.isFinite(time) || time < cutoff) continue;
      const link = entry.link.find(
        (l) => !l["@_rel"] || l["@_rel"] === "alternate",
      );
      const url = decodeXml(link?.["@_href"] ?? "");
      if (!githubLink(url)) continue;
      recent.push({ entry, time, url });
    }
    const releases = recent
      .sort((a, b) => b.time - a.time)
      .slice(0, 3)
      .map(({ entry, url }) => {
        const title = webText(decodeXml(entry.title));
        const content = webText(decodeXml(entry.content ?? ""));
        return {
          repo,
          title: title.text,
          url,
          updated: entry.updated,
          content: content.text,
          flags: [...new Set([...title.flags, ...content.flags])],
        };
      });
    return { ...DATA_ONLY, ok: true, releases };
  } catch {
    return failure("invalid_atom");
  }
}

export async function checkTrackedReleases(
  repos: readonly string[],
  sinceDays = 4,
  opts: FetchOptions = {},
) {
  if (repos.length > MAX_REPOS || !repos.every(validateRepoSlug))
    return failure("invalid_repo");
  if (!windowDays.safeParse(sinceDays).success)
    return failure("invalid_window");
  const options = { ...opts, now: opts.now ?? Date.now() };
  const releases: Release[] = [];
  const failures: { repo: string; error: string }[] = [];
  for (let i = 0; i < repos.length; i += 4) {
    const results = await Promise.all(
      repos
        .slice(i, i + 4)
        .map((repo) => fetchRepoReleases(repo, sinceDays, options)),
    );
    for (const [offset, result] of results.entries()) {
      if (result.ok) releases.push(...result.releases);
      else if (
        result.error === "github_rate_limited" ||
        result.error === "aborted"
      )
        return result;
      else failures.push({ repo: repos[i + offset], error: result.error });
    }
  }
  // An unavailable feed is not proof of an empty release window.
  if (failures.length)
    return { ...failure("incomplete_check"), failures, releases };
  return { ...DATA_ONLY, ok: true, releases } as const;
}

const searchItem = z.object({
  full_name: repoSlug,
  html_url: z.string().refine(githubLink),
  stargazers_count: z.int().nonnegative(),
  description: z.string().nullish(),
});

/** GitHub Search exposes cumulative stars, not a seven-day delta. Rank new repos in the window. */
export async function fetchWeeklyStarredRepos({
  days = 7,
  limit = 10,
  ...opts
}: FetchOptions & {
  days?: number;
  limit?: number;
} = {}) {
  if (
    !windowDays.safeParse(days).success ||
    !resultLimit.safeParse(limit).success
  )
    return failure("invalid_window");
  const since = new Date((opts.now ?? Date.now()) - days * DAY_MS)
    .toISOString()
    .slice(0, 10);
  const url = new URL("https://api.github.com/search/repositories");
  url.search = new URLSearchParams({
    q: `ai OR agent OR llm in:name,description,topics created:>=${since} fork:false`,
    sort: "stars",
    order: "desc",
    per_page: String(limit),
  }).toString();
  const response = await github("search", url, opts);
  if (!response.ok) return response;
  try {
    const { items } = z
      .object({ items: z.array(z.unknown()) })
      .parse(JSON.parse(response.text));
    const repos = [];
    for (const raw of items) {
      const parsed = searchItem.safeParse(raw);
      if (!parsed.success) continue;
      const { full_name, html_url, stargazers_count, description } =
        parsed.data;
      if (
        html_url.toLowerCase() !==
        `https://github.com/${full_name.toLowerCase()}`
      )
        continue;
      const { text, flags } = webText(description ?? "");
      repos.push({
        repo: full_name,
        url: html_url,
        stars: stargazers_count,
        description: text,
        flags,
      });
      if (repos.length >= limit) break;
    }
    return { ...DATA_ONLY, ok: true, since, repos } as const;
  } catch {
    return failure("invalid_search_response");
  }
}
