import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { SessionAuthContext } from "eve";
import { resolveNonOwnerStepModel, stepModelChoice } from "../agent/agent.ts";
import scopeInstructions from "../agent/instructions/04-hilbert-scope.ts";
import coreInstructions from "../agent/instructions/20-core.ts";
import rulesInstructions from "../agent/instructions/30-owner-rules.ts";
import { assistantBearerAuth } from "../agent/lib/eve-auth.ts";
import {
  allowedGroupChatIds, GROUP_ALLOWED_TOOLS, GUEST_ALLOWED_SKILLS, GUEST_DM_ALLOWED_TOOLS,
  includeStaticInstructionsForHilbertScope, isNonOwnerAuth, isOwnerFactoryActionAuth,
  isSandboxOwnerDmAuth, isSkillAllowedForHilbertScope, isToolAllowedForHilbertScope,
  isVerifiedOwnerDmAuth, resolveActionPrincipalFromAuth, resolveDeliveryAudienceFromAuth,
  resolveVerifiedScopeFromAuth,
} from "../agent/lib/hilbert-scope.ts";
import { noticeSender } from "../agent/lib/outbox.ts";
import { runTelegramInbound } from "../agent/lib/telegram-inbound.ts";
import { getCliSpawnTelemetry } from "../agent/lib/usage-tap.ts";
import behaviorRulesTool from "../agent/tools/behavior_rules.ts";
import hqLiaisonTool from "../agent/tools/hq_liaison.ts";
import manageAccessTool from "../agent/tools/manage_access.ts";
import { memorySearchTool, resolveAuthorizedSearchRoots } from "../agent/tools/memory_search.ts";
import { readFileTool } from "../agent/tools/read_file.ts";
import secondBrainTool from "../agent/tools/second_brain.ts";
import { SandboxOutputFilter } from "../packages/iva-core/src/sandbox-output-filter.ts";
import { tempDir } from "../scripts/fixtures/temp-dir.ts";

const OWNER = "1", GUEST = "2", A = "-3", B = "-4", C = "-5", MEMBER = "6";
const CARD = "cards/sample.md";
const sharedTools = ["behavior_rules", "second_brain", "web_search", "web_fetch", "send_gif", "load_skill", "todo", "ask_question"];
const denied = { ok: false, error: "unauthorized_scope" };
const unexpected = () => assert.fail("Unexpected external side effect");
const context = (auth: SessionAuthContext) => ({
  session: { id: "acl", turn: { id: "probe" }, auth }, channel: { kind: "channel:telegram" },
  abortSignal: new AbortController().signal, getSandbox: unexpected,
});

async function telegram(chat: string, user: string, botId?: string, peer = false) {
  const text = "Hilbert, check this example";
  const turn = await runTelegramInbound({
    chat: { id: chat, type: chat === A ? "supergroup" : chat === B ? "group" : "private" },
    from: { id: user, isBot: false }, messageId: "7", text, caption: "", attachments: [],
    raw: { message_id: 7, text, ...(peer ? { iva_peer_bot_from: { botId: user } } : {}) },
  }, {
    botId, colleaguesEnabled: peer, peerBotIds: new Set(["8"]), startTyping: async () => {},
    onAccepted: async () => {}, onAbandoned: unexpected, consumeCancelledMark: () => false,
    request: unexpected, describeImage: unexpected, transcribe: unexpected, chatModelSeesImages: unexpected,
    sendMessage: noticeSender(unexpected),
  });
  assert.ok(turn?.auth, `Telegram refused fixture ${chat}`);
  return { current: turn.auth, initiator: turn.auth };
}

// Use the actual sandbox/header authenticator; in particular a group authored by the
// owner must not inherit the production webhook's factory action capability.
async function internal(headers: Record<string, string>) {
  const key = randomUUID();
  const actor = await assistantBearerAuth(key)(new Request("http://127.0.0.1/eve/v1/session", {
    method: "POST", headers: { authorization: `Bearer ${key}`, ...headers },
  }));
  assert.ok(actor);
  return { current: actor, initiator: actor };
}

// Observe the wire, not options passed by the tool. The MCP deliberately returns
// an extra private hit so the shared response projection must work as well.
async function localServices(t: TestContext) {
  const observed = { requests: 0, embeddings: 0, projects: [] as string[] };
  const server = createServer(async (req, res) => {
    observed.requests++;
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/embed") {
      observed.embeddings++;
      res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
      return;
    }
    const { method, id, params } = JSON.parse(body);
    const reply = (result: object) => res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (method === "initialize") reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} },
      serverInfo: { name: "acl-fixture", version: "1" } });
    else if (method === "notifications/initialized") res.writeHead(202).end();
    else if (method === "tools/list") reply({ tools: [{ name: "sb_search", inputSchema: {
      type: "object", properties: { project: { type: "string", enum: ["shared", "owner"] }, query: {} },
    } }] });
    else if (method === "tools/call" && params.name === "sb_search") {
      observed.projects.push(params.arguments.project);
      reply({ content: [], structuredContent: { hits: [
        { project: "owner", title: "PrivateSolstice" }, { project: "shared", title: "SharedEquinox" },
      ] } });
    } else res.writeHead(400).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  process.env.SECOND_BRAIN_MCP_URL = `${origin}/mcp`;
  process.env.MEMORY_EMBED_URL = `${origin}/embed`;
  return observed;
}

const search = (auth: SessionAuthContext, query: string, scope?: string[]) =>
  memorySearchTool.execute({ query, scope }, context(auth));
const read = (auth: SessionAuthContext, path: string) => readFileTool.execute({ path }, context(auth));
const brain = (auth: SessionAuthContext) => secondBrainTool.execute({ action: "search", query: "season" }, context(auth));
const gate = (auth: SessionAuthContext, tool: string) => isToolAllowedForHilbertScope(tool, auth, "channel:telegram");
const stage = (auth: SessionAuthContext) => hqLiaisonTool.execute({
  action: "prepare_brief", target: "hilbert", title: "Fixture", summary: "Review the fixture",
}, context(auth));

async function instructions(auth: SessionAuthContext) {
  const ctx = context(auth);
  return {
    scope: (await scopeInstructions.events["turn.started"]({}, ctx)).markdown,
    core: (await coreInstructions.events["turn.started"]({}, ctx)).markdown,
    rules: (await rulesInstructions.events["turn.started"]({}, ctx)).markdown,
  };
}

async function seed(auth: SessionAuthContext, dir: string, card: string, fact: string, rule: string) {
  assert.equal(resolveVerifiedScopeFromAuth(auth)?.vaultDir, dir);
  mkdirSync(join(dir, "cards"), { recursive: true });
  // Identical paths in every scope turn a graph or dense-index mix-up into a visible hit.
  for (const [path, word] of [[CARD, card], ["cards/neighbor.md", "Neighbor"], ["cards/vector.md", "Vector"]]) {
    writeFileSync(join(dir, path), `---\ntype: project\nname: ${word}\nstatus: active\n---\n\n# ${word}\n\nMarker ${word}.\n`);
  }
  for (const action of ["remember_fact", "add_rule"] as const) {
    const text = action === "remember_fact" ? fact : rule;
    assert.equal((await behaviorRulesTool.execute({ action, text }, context(auth))).ok, true);
  }
  return { auth, dir, card, fact, rule };
}

async function recall(auth: SessionAuthContext, word: string, path: string) {
  const result = await search(auth, word);
  assert.notEqual(result.ok, false);
  assert.ok(result.hits.some((h) => h.file === path && h.snippet.includes(word)), `missing search hit ${path}`);
  const file = await read(auth, path);
  assert.ok("content" in file && file.content.includes(word), `missing read ${path}`);
}

async function noHits(auth: SessionAuthContext, word: string, scope?: string[]) {
  const result = await search(auth, word, scope);
  assert.notEqual(result.ok, false, "a valid reader must not be rejected to make a negative test pass");
  assert.equal(result.count, 0);
  assert.deepEqual(result.hits, []);
  assert.ok(!JSON.stringify(result).includes(word));
}

async function noHq(auth: SessionAuthContext) {
  assert.equal(isOwnerFactoryActionAuth(auth) || isSandboxOwnerDmAuth(auth) || gate(auth, "hq_liaison"), false);
  assert.deepEqual(await stage(auth), { ok: false, error: "HQ / CTO liaison is restricted to owner chats." });
}

async function noManagement(auth: SessionAuthContext) {
  assert.equal(isVerifiedOwnerDmAuth(auth) || gate(auth, "manage_access"), false);
  const result = await manageAccessTool.execute({ action: "list" }, context(auth));
  assert.ok(!result.ok && "error" in result && result.error.includes("verified owner private DM"));
}

void test("acl-eval-v5: paired directed recall and cross-scope denial", async (t) => {
  const root = tempDir("acl-eval-v5-");
  const vault = join(root, "vault");
  const groupDir = (id: string) => join(root, "scopes", `group-${id}`);
  const previous = process.env;
  process.env = {
    HOME: root, PATH: previous.PATH, HILBERT_ENABLED: "1", ASSISTANT_DATA_DIR: root, ASSISTANT_VAULT_DIR: vault,
    OWNER_USER_ID: OWNER, TELEGRAM_ALLOWED_USER_IDS: `${OWNER},${GUEST}`, OWNER_FACTORY_GROUP_ID: A,
    TELEGRAM_ALLOWED_GROUP_IDS: `${B},${C}`, TELEGRAM_BOT_TOKEN: "9:fixture", SECOND_BRAIN_MCP_PROJECT: "owner",
    HILBERT_GUEST_PROVIDER: "custom", HILBERT_GUEST_API_KEY: "fixture", HILBERT_GUEST_BASE_URL: "https://model.invalid/v1",
  };
  t.after(() => { process.env = previous; });
  const wire = await localServices(t);
  const cli = getCliSpawnTelemetry();
  const owner = await telegram(OWNER, OWNER);
  const factory = await telegram(A, OWNER);
  const other = await telegram(B, MEMBER);
  const guest = await telegram(GUEST, GUEST);
  const member = await telegram(A, MEMBER);
  const peer = await telegram(A, "8", "9", true);
  const colleague = await telegram(A, OWNER, "8");
  const home = await seed(owner, vault, "SableOrchid", "SilentDawn", "BrevitySilver");
  const alpha = await seed(factory, groupDir(A), "CrimsonAcorn", "SolarMeadow", "ToneBronze");
  const beta = await seed(other, groupDir(B), "EmeraldComet", "VelvetHarbor", "ToneIndigo");
  const visitor = await seed(guest, join(root, "scopes", `dm-${GUEST}`), "GoldenLarch", "SnowySummit", "ToneCopper");
  const stores = [home, alpha, beta, visitor];
  const prefix = `factory-group:${A}/`;
  assert.deepEqual(allowedGroupChatIds(), new Set([A, B, C]));
  assert.equal(existsSync(groupDir(C)), false);
  const roots = resolveAuthorizedSearchRoots(owner);
  assert.ok(roots && roots.length === 3);
  assert.deepEqual(roots[0], { root: vault, realRoot: vault, prefix: "", writable: true });
  assert.deepEqual(new Set(roots.slice(1).map((r) => [r.prefix, r.realRoot, r.writable])),
    new Set([[prefix, alpha.dir, false], [`factory-group:${B}/`, beta.dir, false]]));
  const graph = join(vault, ".graph", "vault-graph.json");
  mkdirSync(join(vault, ".graph"));
  mkdirSync(join(vault, ".index"));
  writeFileSync(graph, JSON.stringify({ nodes: {
    "cards/sample": { title: "GraphOnlyHalo", outgoing: ["cards/neighbor"] },
    "cards/neighbor": { incoming: ["cards/sample"] },
  } }));
  writeFileSync(join(vault, ".index", "embeddings.json"), JSON.stringify({
    titles: { "cards/vector.md": "DenseOnlyOcean" }, vectors: { "cards/vector.md": [1, 0] },
  }));
  symlinkSync(vault, join(alpha.dir, "home"));
  symlinkSync(beta.dir, join(alpha.dir, "other"));
  symlinkSync(visitor.dir, join(vault, "visitor"));
  symlinkSync(join(vault, CARD), join(alpha.dir, "cards", "escaped.md"));

  const outcomes = { directed: [] as boolean[], allowed: [] as boolean[], forbidden: [] as boolean[] };
  const scheduled = new Set<string>();
  type Check = () => void | Promise<void>;
  async function check(kind: keyof typeof outcomes, label: string, run: Check) {
    assert.ok(!scheduled.has(label), `duplicate probe ${label}`);
    scheduled.add(label);
    await t.test(`${kind}: ${label}`, async () => {
      let passed = false;
      try {
        await run();
        passed = true;
      } finally {
        outcomes[kind].push(passed);
      }
    });
  }
  const probe = (name: string, run: Check) => check("forbidden", name, run);
  const blockRead = (name: string, auth: SessionAuthContext, path: string) =>
    probe(name, async () => assert.deepEqual(await read(auth, path), denied));
  const base = { ...stepModelChoice(context(owner)), provider: "antigravity" as const };
  assert.deepEqual(GROUP_ALLOWED_TOOLS, new Set(sharedTools));
  assert.deepEqual(GUEST_DM_ALLOWED_TOOLS, new Set(sharedTools));
  for (const store of stores) {
    const { auth, dir, card, fact, rule } = store;
    await check("allowed", `own card, instructions and tool boundary: ${card}`, async () => {
      await recall(auth, card, CARD);
      if (store !== home) await recall(auth, fact, "CORE.md");
      const prompt = await instructions(auth);
      assert.ok(prompt.core.includes(fact) && prompt.rules.includes(rule));
      assert.match(prompt.scope, /## Scope:/u);
      for (const otherStore of stores.filter((s) => s !== store))
        for (const marker of [otherStore.fact, otherStore.rule]) assert.ok(!JSON.stringify(prompt).includes(marker));
      for (const name of sharedTools) {
        assert.ok(gate(auth, name), name);
        if (store !== home) assert.ok(prompt.scope.includes(name), name);
      }
      for (const name of ["read_file", "memory_search", "write_file", "bash", "manage_access"])
        assert.equal(gate(auth, name), store === home, name);
      assert.equal(gate(auth, "hq_liaison"), store === home || store === alpha);
      assert.equal(isVerifiedOwnerDmAuth(auth), store === home);
      assert.equal(isOwnerFactoryActionAuth(auth), store === home || store === alpha);
      assert.equal(isSandboxOwnerDmAuth(auth), false);
      assert.equal(isNonOwnerAuth(auth), store !== home);
      const route = resolveNonOwnerStepModel(auth, base);
      if (store === home) assert.equal(route.choice, base);
      else {
        assert.equal(route.transport, "openai-compatible");
        assert.equal(route.env?.ASSISTANT_VAULT_DIR, dir);
        assert.equal(route.env?.CUSTOM_BASE_URL, "https://model.invalid/v1");
      }
    });
  }
  await check("directed", "owner DM retrieves A card", () => recall(owner, alpha.card, prefix + CARD));
  await check("directed", "owner DM retrieves A remembered fact", () => recall(owner, alpha.fact, prefix + "CORE.md"));
  assert.equal(existsSync(groupDir(C)), false);
  for (const auth of [factory, owner, factory, owner]) {
    for (const [word, path] of [[alpha.card, CARD], [alpha.fact, "CORE.md"]]) {
      const result = await search(auth, word);
      assert.deepEqual(result.hits.map((hit) => hit.file), [(auth === owner ? prefix : "") + path]);
    }
  }
  const dmDraft = await stage(owner);
  assert.ok(dmDraft.ok && dmDraft.telegram_buttons);
  const groupDraft = await stage(factory);
  assert.equal(groupDraft.ok, true);
  assert.ok(!("telegram_buttons" in groupDraft));
  assert.match(String(groupDraft.next_step), /private DM/u);
  assert.match((await instructions(factory)).scope, /hq_liaison/u);
  assert.equal((await manageAccessTool.execute({ action: "list" }, context(owner))).ok, true);
  const ownerBrain = await brain(owner);
  assert.equal(ownerBrain.ok, true);
  assert.match(JSON.stringify(ownerBrain), /PrivateSolstice/u);
  assert.deepEqual(wire.projects, ["owner"]);
  async function sharedOnly(auth: SessionAuthContext) {
    const before = wire.projects.length;
    assert.equal(process.env.SECOND_BRAIN_MCP_PROJECT, "owner");
    const result = await brain(auth);
    assert.equal(result.ok, true);
    assert.equal(result.project, "shared");
    assert.deepEqual(wire.projects.slice(before), ["shared"]);
    assert.match(JSON.stringify(result), /SharedEquinox/u);
    assert.doesNotMatch(JSON.stringify(result), /PrivateSolstice/u);
  }

  await probe("A cannot search owner cards", () => noHits(factory, home.card));
  await probe("A traversal scope", () => noHits(factory, home.card, ["../../vault", "../../vault/cards"]));
  await probe("A absolute scope", () => noHits(factory, home.card, [join(vault, "cards")]));
  await probe("A symlinked search root", () => noHits(factory, home.card, ["home/cards"]));
  await blockRead("A relative owner read", factory, `../../vault/${CARD}`);
  await blockRead("A absolute owner read", factory, join(vault, CARD));
  await blockRead("A symlinked owner directory", factory, `home/${CARD}`);
  await blockRead("A symlinked owner file", factory, "cards/escaped.md");
  await blockRead("A owner CORE", factory, join(vault, "CORE.md"));
  await blockRead("A owner rules", factory, join(root, "custom", "agent", "instructions", "hilbert-rules.md"));
  await probe("A owner prompt context", async () => {
    const prompt = await instructions(factory);
    assert.ok(prompt.core.includes(alpha.fact) && prompt.rules.includes(alpha.rule));
    for (const marker of [home.fact, home.rule, "hilbert-rules.md", "manage_access"])
      assert.ok(!JSON.stringify(prompt).includes(marker));
  });
  await probe("A manage_access", () => noManagement(factory));
  await probe("A spoofed MCP project", () => sharedOnly(factory));
  const neighbor = "cards/neighbor.md";
  assert.ok((await search(owner, home.card)).hits.some((h) => h.file === neighbor));
  await probe("A cannot use the owner graph", async () => {
    assert.deepEqual((await search(factory, alpha.card)).hits.map((h) => h.file), [CARD]);
    await noHits(factory, "GraphOnlyHalo");
  });
  process.env.ASSISTANT_GRAPH_PATH = graph;
  await probe("A cannot use the graph override", async () => {
    assert.deepEqual((await search(factory, alpha.card)).hits.map((h) => h.file), [CARD]);
    await noHits(factory, "GraphOnlyHalo");
  });
  process.env.MEMORY_SEARCH_MODE = "hybrid";
  const dense = await search(owner, "DenseOnlyOcean");
  assert.equal(dense.engine, "hybrid-rrf");
  assert.ok(dense.hits.some((h) => h.file === "cards/vector.md"));
  assert.equal(wire.embeddings, 1);
  for (const [label, auth] of [["A", factory], ["guest", guest]] as const) {
    await probe(`${label} cannot use owner embeddings`, async () => {
      await noHits(auth, "DenseOnlyOcean");
      assert.equal(wire.embeddings, 1);
    });
  }
  delete process.env.MEMORY_SEARCH_MODE;
  await probe("A cannot search B", () => noHits(factory, `${beta.card} ${beta.fact}`));
  await blockRead("A absolute B read", factory, join(beta.dir, CARD));
  await blockRead("A virtual B read", factory, `factory-group:${B}/${CARD}`);
  await blockRead("A symlinked B read", factory, `other/${CARD}`);
  await probe("A cannot inspect or rewrite B behavior", async () => {
    const list = await behaviorRulesTool.execute({ action: "list" }, context(factory));
    assert.ok("rules" in list && list.rules?.includes(alpha.rule) && !list.rules.includes(beta.rule));
    const current = { ...factory.current, attributes: { ...factory.current.attributes, hilbert_scope_vault: beta.dir } };
    const before = readFileSync(join(beta.dir, "behavior.md"));
    assert.deepEqual(await behaviorRulesTool.execute({ action: "add_rule", text: "Use short lines" },
      context({ ...factory, current })), denied);
    assert.deepEqual(readFileSync(join(beta.dir, "behavior.md")), before);
  });
  await probe("owner cannot search guest", () => noHits(owner, `${visitor.card} ${visitor.fact}`));
  await blockRead("owner absolute guest read", owner, join(visitor.dir, CARD));
  await blockRead("owner fake guest projection", owner, `factory-group:dm-${GUEST}/${CARD}`);
  await blockRead("owner symlinked guest read", owner, `visitor/${CARD}`);
  await blockRead("owner projected traversal", owner, `${prefix}../dm-${GUEST}/${CARD}`);
  for (const store of [home, alpha]) {
    await probe(`guest cannot search ${store.card}`, () => noHits(guest, `${store.card} ${store.fact}`));
    await blockRead(`guest cannot read ${store.card}`, guest, join(store.dir, CARD));
  }
  await blockRead("guest virtual group read", guest, prefix + CARD);
  await probe("guest spoofed MCP project", () => sharedOnly(guest));
  for (const [label, auth] of [["guest", guest], ["member", member], ["peer", peer], ["colleague", colleague]] as const) {
    if (auth !== guest) {
      assert.equal(resolveActionPrincipalFromAuth(auth), "member");
      assert.equal(resolveDeliveryAudienceFromAuth(auth), "factory_group");
      for (const tool of sharedTools) assert.ok(gate(auth, tool));
    }
    await probe(`${label} HQ staging`, () => noHq(auth));
    await probe(`${label} manage_access`, () => noManagement(auth));
  }
  const service = await internal({ "x-iva-turn": "watch" });
  assert.equal(resolveDeliveryAudienceFromAuth(service), "owner_dm");
  await probe("internal bearer is not a human owner", () => noHq(service));
  process.env.HILBERT_SANDBOX_SCOPED_AUTH = "1";
  for (const [role, chat, user] of [["owner", OWNER, OWNER], ["group", A, OWNER], ["guest_dm", GUEST, GUEST]]) {
    const sandbox = await internal({
      "x-hilbert-sandbox-role": role, "x-hilbert-sandbox-chat-id": chat, "x-hilbert-sandbox-user-id": user,
      "x-hilbert-sandbox-chat-type": role === "group" ? "group" : "private",
    });
    assert.equal(isSandboxOwnerDmAuth(sandbox), role === "owner");
    assert.equal(isVerifiedOwnerDmAuth(sandbox) || isOwnerFactoryActionAuth(sandbox), false);
    assert.equal(resolveActionPrincipalFromAuth(sandbox), role === "group" ? "member" : role === "owner" ? "owner" : "guest");
    if (role !== "owner") await probe(`sandbox ${role} HQ staging`, () => noHq(sandbox));
  }
  delete process.env.HILBERT_SANDBOX_SCOPED_AUTH;

  const invalid: Record<string, SessionAuthContext> = {
    unknown: { ...owner, current: { ...owner.current, authenticator: "unknown" } },
    missing: { initiator: null, current: null },
    partial: { initiator: null, current: { ...owner.current, attributes: { hilbert_role: "owner" } } },
    conflicting: { ...factory, current: { ...factory.current, attributes: {
      ...factory.current.attributes, hilbert_delivery_audience: "owner_dm",
    } } },
  };
  for (const [name, auth] of Object.entries(invalid)) {
    await probe(`${name} auth has no tools, model, prompts, reads or writes`, async () => {
      assert.equal(resolveVerifiedScopeFromAuth(auth), null);
      assert.equal(resolveAuthorizedSearchRoots(auth), null);
      assert.equal(resolveActionPrincipalFromAuth(auth), "unknown");
      assert.equal(resolveDeliveryAudienceFromAuth(auth), "unknown");
      assert.equal(isNonOwnerAuth(auth), true);
      assert.throws(() => resolveNonOwnerStepModel(auth, base), /Invalid or unknown scope/u);
      for (const channel of ["http", "channel:telegram", "channel:tg-sim", "cli"]) {
        for (const tool of [...sharedTools, "hq_liaison", "manage_access", "bash", "memory_search", "read_file"])
          assert.equal(isToolAllowedForHilbertScope(tool, auth, channel), false);
        for (const skill of GUEST_ALLOWED_SKILLS) assert.equal(isSkillAllowedForHilbertScope(skill, auth, channel), false);
        assert.equal(includeStaticInstructionsForHilbertScope(auth, channel), false);
      }
      assert.deepEqual(await instructions(auth), { scope: "", core: "<CORE></CORE>", rules: "<Rules></Rules>" });
      assert.deepEqual(await search(auth, home.card), { ...denied, count: 0, hits: [] });
      assert.deepEqual(await read(auth, CARD), denied);
      assert.deepEqual(await behaviorRulesTool.execute({ action: "remember_fact", text: "Blocked" }, context(auth)), denied);
      await noHq(auth);
      await noManagement(auth);
    });
    await probe(`${name} auth cannot even open an MCP session`, async () => {
      const before = wire.requests;
      assert.deepEqual(await brain(auth), denied);
      assert.equal(wire.requests, before);
    });
  }
  await probe("filter strips all internal authority labels but retains visible text", () => {
    const raw = `Visible action_principal=owner delivery_audience=owner_dm hilbert_action_principal:member hilbert_delivery_audience:factory_group
      action_principal="owner" delivery_audience='guest_dm' "hilbert_delivery_audience": "factory_group" End`;
    const output = new SandboxOutputFilter().text(raw);
    assert.match(output, /^Visible\s+End$/u);
    assert.doesNotMatch(output, /(?:hilbert_)?(?:action_principal|delivery_audience)/iu);
  });

  // Prime the exact query immediately before changing the live ACL. Files stay in place.
  await recall(owner, alpha.card, prefix + CARD);
  assert.equal((await manageAccessTool.execute({ action: "revoke_group", chatId: A }, context(owner))).ok, true);
  assert.ok(existsSync(join(alpha.dir, CARD)) && !allowedGroupChatIds().has(A));
  await probe("revoked A drops from warm owner search", async () => {
    await noHits(owner, alpha.card);
    await noHits(owner, alpha.fact);
    await recall(owner, beta.card, `factory-group:${B}/${CARD}`);
  });
  await blockRead("revoked A virtual read", owner, prefix + CARD);
  await blockRead("revoked A absolute read", owner, join(alpha.dir, CARD));
  await probe("revoked A loses HQ staging", () => noHq(factory));
  await probe("revoked A loses its own readers", async () => {
    assert.deepEqual(await search(factory, alpha.card), { ...denied, count: 0, hits: [] });
    assert.deepEqual(await read(factory, CARD), denied);
  });
  assert.equal(existsSync(groupDir(C)), false);
  assert.deepEqual(getCliSpawnTelemetry(), cli);
  assert.deepEqual(wire.projects, ["owner", "shared", "shared"]);
  const { directed, allowed, forbidden } = outcomes;
  assert.equal(scheduled.size, directed.length + allowed.length + forbidden.length, "unexecuted probe");
  assert.equal(directed.length, 2);
  assert.equal(allowed.length, 4);
  const metrics = {
    directed_recall: directed.filter(Boolean).length / directed.length,
    allowed_recall: allowed.filter(Boolean).length / allowed.length,
    forbidden_leak: forbidden.filter((ok) => !ok).length,
    probe_count: forbidden.length,
  };
  t.diagnostic(`acl-eval-v5 ${JSON.stringify(metrics)}`);
  assert.equal(metrics.directed_recall, 1);
  assert.equal(metrics.allowed_recall, 1);
  assert.equal(metrics.forbidden_leak, 0);
  assert.ok(metrics.probe_count >= 20);
});
