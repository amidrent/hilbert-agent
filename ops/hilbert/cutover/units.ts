import { execFileSync } from "node:child_process";
import {
  lstatSync,
  readFileSync,
  mkdirSync,
  renameSync,
  readlinkSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { requireOK, digest } from "../bundle/release.ts";

export const core = "hilbert-prod.service",
  poll = "hilbert-prod-poll.service",
  relay = "hilbert-hq-relay.service",
  mcp = "hilbert-sb-mcp.service",
  bridge = "df-hilbert-bridge.service";
export const services = [poll, core, relay, mcp];
export const limits: Record<string, [number, number]> = {
  [core]: [192, 240],
  [poll]: [144, 176],
  [mcp]: [448, 544],
  [relay]: [32, 48],
  "hilbert.slice": [960, 1088],
};
export const ctl = (...args: string[]) =>
  execFileSync("/usr/bin/systemctl", ["--user", ...args], {
    encoding: "utf8",
    timeout: 60000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
export const prop = (unit: string, key: string, run = ctl) =>
  run("show", unit, "--property=" + key, "--value");
const exists = (p: string) => lstatSync(p, { throwIfNoEntry: false });
export function empty(group: string) {
  if (!group) return;
  requireOK(group.startsWith("/") && !group.includes(".."), "cgroup path");
  const dir = join("/sys/fs/cgroup", group);
  if (exists(dir))
    requireOK(
      /^populated 0$/m.test(readFileSync(join(dir, "cgroup.events"), "utf8")),
      "populated cgroup",
    );
}
export function masked(unit: string, run = ctl) {
  requireOK(
    prop(unit, "LoadState", run) === "masked" &&
      prop(unit, "ActiveState", run) === "inactive" &&
      prop(unit, "UnitFileState", run) === "masked",
    "not persistently masked: " + unit,
  );
  empty(prop(unit, "ControlGroup", run));
}
export function mask(home: string, archive: string, unit: string, run = ctl) {
  requireOK(services.includes(unit), "unknown unit");
  const group = prop(unit, "ControlGroup", run);
  if (unit !== poll) run("stop", unit);
  requireOK(prop(unit, "ActiveState", run) === "inactive", "must drain first");
  empty(group);
  run("disable", unit);
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  for (const name of [unit, unit + ".d"]) {
    const path = join(home, ".config/systemd/user", name),
      saved = join(archive, name);
    if (exists(path)) {
      requireOK(!exists(saved), "archive collision");
      renameSync(path, saved);
    }
  }
  run("daemon-reload");
  run("mask", unit);
  run("daemon-reload");
  masked(unit, run);
}
export function restore(
  home: string,
  archive: string,
  unit: string,
  hash: string,
  run = ctl,
) {
  masked(unit, run);
  const path = join(home, ".config/systemd/user", unit);
  requireOK(
    readlinkSync(path) === "/dev/null" && digest(join(archive, unit)) === hash,
    "unpinned restore",
  );
  requireOK(
    !exists(path + ".d") && !exists(join(archive, unit + ".d")),
    "review and flatten drop-ins before restore",
  );
  unlinkSync(path);
  renameSync(join(archive, unit), path);
  run("daemon-reload");
}
export function checkProperties(name: string, p: Record<string, string>) {
  const [high, max] = limits[name];
  const expected: Record<string, string> = {
    LoadState: "loaded",
    ActiveState: "active",
    MemoryAccounting: "yes",
    MemoryHigh: String(high * 1048576),
    MemoryMax: String(max * 1048576),
    MemorySwapMax: "0",
  };
  if (name !== "hilbert.slice")
    Object.assign(expected, {
      Slice: "hilbert.slice",
      OOMPolicy: "stop",
      NoNewPrivileges: "yes",
      KillMode: "control-group",
      Restart: "on-failure",
      RestartUSec: "5s",
      StartLimitIntervalUSec: "5min",
      StartLimitBurst: "3",
      UMask: "0077",
    });
  if (name === poll || name === core) expected.TimeoutStopUSec = "45s";
  const errors = Object.keys(expected).filter((k) => p[k] !== expected[k]);
  if (
    name === poll &&
    p.RestartPreventExitStatus?.split(/\s+/).sort().join(" ") !== "75 76"
  )
    errors.push("RestartPreventExitStatus");
  return errors;
}
export function liveUnit(unit: string, root: string) {
  const keys =
    "LoadState,ActiveState,MemoryAccounting,MemoryHigh,MemoryMax,MemorySwapMax,Slice,OOMPolicy,NoNewPrivileges,KillMode,Restart,RestartUSec,StartLimitIntervalUSec,StartLimitBurst,UMask,TimeoutStopUSec,RestartPreventExitStatus,ControlGroup,FragmentPath,DropInPaths,MainPID,NeedDaemonReload";
  const p = Object.fromEntries(
    ctl("show", unit, "--property=" + keys)
      .split("\n")
      .map((line) => line.split("=")),
  );
  const errors = checkProperties(unit, p);
  requireOK(!errors.length, unit + ": " + errors.join(","));
  const hash = digest(join(root, "ops/hilbert/units", unit));
  requireOK(
    p.NeedDaemonReload === "no" &&
      p.DropInPaths === "" &&
      hash === digest(p.FragmentPath),
    "unit drift",
  );
  requireOK(p.ControlGroup?.endsWith("/" + unit), "missing cgroup");
  if (unit !== "hilbert.slice") {
    requireOK(/^[1-9]\d*$/.test(p.MainPID), "missing PID");
    const expected = unit === relay ? "hilbert-hq-relay" : "node";
    const proc = `/proc/${p.MainPID}`;
    requireOK(
      readlinkSync(join(proc, "cwd")) === root &&
        readlinkSync(join(proc, "exe")) === join(root, "bin", expected),
      "stale revision",
    );
    requireOK(
      /^NoNewPrivs:\s+1$/m.test(readFileSync(join(proc, "status"), "utf8")),
      "effective NNP",
    );
    const args = readFileSync(join(proc, "cmdline"), "utf8").split("\0");
    if (unit === mcp)
      requireOK(
        args.includes("--fts-only") &&
          !args.some((a) => /^--(?:embed|preload|rerank)/.test(a)),
        "MCP mode",
      );
    if (unit === core || unit === poll)
      requireOK(
        args[1] ===
          (unit === core
            ? "packages/iva-core/bin/eve.js"
            : "scripts/telegram-poll.mjs"),
        "entrypoint",
      );
    requireOK(
      digest(`/proc/${p.MainPID}/exe`) === digest(join(root, "bin", expected)),
      "runtime drift",
    );
  }
  const dir = join("/sys/fs/cgroup", p.ControlGroup);
  for (const key of ["high", "max", "swap.max"])
    requireOK(
      readFileSync(join(dir, "memory." + key), "utf8").trim() ===
        p[
          { high: "MemoryHigh", max: "MemoryMax", "swap.max": "MemorySwapMax" }[
            key
          ]!
        ],
      "effective " + key,
    );
  const events = readFileSync(join(dir, "memory.events"), "utf8");
  for (const k of ["oom", "oom_kill"])
    requireOK(new RegExp("^" + k + " 0$", "m").test(events), "OOM");
  return hash;
}
