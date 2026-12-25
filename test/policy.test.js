 import test from "node:test";
import assert from "node:assert/strict";
import { apply } from "../index.js";
import {
  DEFAULT_CORE_TOOLS,
  FAST_PATH_RULES,
  META_TOOLS,
  READ_ONLY_FAST_PATH_TOOLS,
  normalizeConfig,
  schemaChars,
  familyOf,
  familyDirectory,
  searchTools,
  isFastPathEligible,
  planPrefetch,
  planActivation,
  planDeactivation,
  reconstructActive,
  statusPayload,
  stripNegatedClauses,
} from "../src/policy.js";

function def(name, description = `Description for ${name} with enough words to search.`) {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, query: { type: "string" } },
      additionalProperties: false,
    },
    output: { schema: { type: "object" }, render: () => [{ type: "text", text: "{}" }] },
    async execute() { return {}; },
  };
}

function catalog(names) {
  return names.map((name) => def(name));
}

const SAMPLE_NAMES = [
  "read",
  "write",
  "pwsh",
  "automation_list",
  "automation_create",
  "automation_update",
  "task_board_list",
  "mcp__playwright__browser_click",
  "mcp__playwright__browser_snapshot",
  "mnemon_recall",
  "diagram_read",
  "tool_search",
  "tool_activate",
  "tool_deactivate",
  "tool_status",
];

test("normalizeConfig fills conservative defaults and rejects typos", () => {
  const config = normalizeConfig();
  assert.equal(config.enabled, true);
  assert.equal(config.gateSubagents, true);
  assert.equal(config.guide, true);
  assert.equal(config.coreTools.length, 18);
  assert.deepEqual(config.coreTools, DEFAULT_CORE_TOOLS);
  assert.equal(config.maxActiveTools, 8);
  assert.equal(config.maxActiveSchemaChars, 12000);
  assert.equal(config.maxSearchResults, 12);
  assert.equal(config.prefetch, true);
  assert.equal(config.prefetchMaxTools, 1);
  assert.equal(config.prefetchMaxSchemaChars, 8000);
  assert.equal(config.defaultOpen, true);
  assert.deepEqual(config.readOnlyTools, ["automation_list"]);
  assert.throws(() => normalizeConfig({ maxActiveTool: 3 }), /unknown key/);
  assert.throws(() => normalizeConfig({ maxActiveTools: 1.5 }), /maxActiveTools/);
  assert.throws(() => normalizeConfig({ prefetch: "yes" }), /prefetch/);
  assert.throws(() => normalizeConfig({ prefetchMaxTools: 99 }), /prefetchMaxTools/);
  assert.throws(() => normalizeConfig({ coreTools: ["read", "run_code"] }), /run_code/);
  assert.throws(() => normalizeConfig({ defaultOpen: "yes" }), /defaultOpen/);
  assert.throws(() => normalizeConfig({ readOnlyTools: "automation_list" }), /readOnlyTools/);
  assert.throws(() => normalizeConfig({ readOnlyTools: [" automation_list"] }), /readOnlyTools/);
  assert.throws(() => normalizeConfig({ readOnlyTools: [""] }), /readOnlyTools/);
  assert.deepEqual(normalizeConfig({ coreTools: ["read", "read", "grep"] }).coreTools, ["read", "grep"]);
  assert.deepEqual(
    normalizeConfig({ readOnlyTools: ["automation_list", "automation_list"], defaultOpen: false }).readOnlyTools,
    ["automation_list"],
  );
  assert.equal(normalizeConfig({ defaultOpen: false }).defaultOpen, false);
});

test("familyOf keeps MCP servers separate and classifies common capabilities", () => {
  const config = normalizeConfig();
  assert.equal(familyOf("read", config.coreTools), "core");
  assert.equal(familyOf("tool_activate", config.coreTools), "meta");
  assert.equal(familyOf("automation_list", config.coreTools), "automation");
  assert.equal(familyOf("mcp__playwright__browser_click", config.coreTools), "mcp:playwright");
  assert.equal(familyOf("task_board_list", config.coreTools), "taskboard");
  assert.equal(familyOf("mnemon_recall", config.coreTools), "memory");
});

test("the family directory and search only expose hidden inactive tools", () => {
  const config = normalizeConfig();
  const tools = catalog(SAMPLE_NAMES);
  const active = new Set(["mnemon_recall"]);
  const directory = familyDirectory(tools, config, active);
  assert.equal(directory.coreToolCount, 3);
  assert.equal(directory.activeCount, 1);
  assert.ok(directory.families.some((entry) => entry.family === "automation" && entry.toolCount === 3));
  assert.ok(!directory.families.some((entry) => entry.family === "memory"));
  const automation = searchTools(tools, config, active, { query: "automation" });
  assert.equal(automation.ok, true);
  assert.deepEqual(automation.tools.map((entry) => entry.name), [
    "automation_create",
    "automation_list",
    "automation_update",
  ]);
  assert.ok(automation.tools.every((entry) => entry.schemaChars > 0));
  const hiddenActive = searchTools(tools, config, active, { query: "mnemon_recall" });
  assert.equal(hiddenActive.returned, 0);
  const limited = searchTools(tools, config, active, { family: "mcp:playwright", limit: 99 });
  assert.equal(limited.returned, 2);
  assert.equal(limited.truncated, false);
  const unknown = searchTools(tools, config, active, { family: "nope" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "UNKNOWN_FAMILY");
});

test("natural-language queries rank the named capability above incidental description words", () => {
  const tools = catalog(["automation_list", "schedule_list"]);
  tools[0].description = "列出当前工作区的自动化规则和计划。";
  tools[1].description = "List scheduled tasks, including tasks created from other sessions.";
  const result = searchTools(tools, normalizeConfig(), new Set(), {
    query: "automation scheduled tasks list",
  });
  assert.equal(result.ok, true);
  assert.equal(result.tools[0].name, "automation_list");
  assert.deepEqual(result.tools.map((entry) => entry.name), ["automation_list", "schedule_list"]);
});

test("fast-path rules only cover proven read-only tasks; write and side-effect prompts fall back", () => {
  const tools = catalog([
    ...SAMPLE_NAMES,
    "mcp__playwright__browser_navigate",
    "mcp__playwright__browser_take_screenshot",
    "motion_export",
    "motion_render",
  ]);
  const config = normalizeConfig();
  assert.deepEqual(FAST_PATH_RULES.map((rule) => rule.id), ["automation-list", "file-read"]);
  assert.deepEqual(READ_ONLY_FAST_PATH_TOOLS, ["automation_list"]);

  const automation = planPrefetch(
    "请只读查看当前工作区的自动化任务，列出名称和状态。",
    tools,
    config,
    new Set(),
  );
  assert.equal(automation.prefetch, true);
  assert.equal(automation.fastPath, true);
  assert.equal(automation.reason, "activated");
  assert.deepEqual(automation.triggered, [{ id: "automation-list", tools: ["automation_list"] }]);
  assert.deepEqual(automation.activated.map((entry) => entry.name), ["automation_list"]);
  assert.ok(automation.activated[0].schemaChars > 0);

  const negated = planPrefetch(
    "只读列出自动化任务；不要创建、修改、删除或立即运行任何任务。",
    tools,
    config,
    new Set(),
  );
  assert.equal(negated.fastPath, true);
  assert.deepEqual(negated.activated.map((entry) => entry.name), ["automation_list"]);

  for (const text of [
    "请帮我创建每天 8 点运行的自动化任务",
    "查看自动化任务，然后停用其中一个",
    "用 Playwright 打开网页并截图",
    "把整个剪辑导出成片",
    "列出自动化任务，另外顺便打开浏览器看看",
    "读取 package.json，然后把它改成新版本",
    "Automation: update the 8am task",
    "只读列出自动化任务。\n" + "很长的上下文".repeat(200),
  ]) {
    const plan = planPrefetch(text, tools, config, new Set());
    assert.equal(plan.fastPath, false, text.slice(0, 40));
    assert.deepEqual(plan.activated, [], text.slice(0, 40));
  }
  assert.equal(planPrefetch("", tools, config, new Set()).reason, "no-intent");
  assert.equal(planPrefetch("帮我想个名字", tools, config, new Set()).reason, "no-intent");
  assert.equal(planPrefetch("你好", tools, config, new Set()).fastPath, false);
});

test("negated clauses are stripped before write-intent detection", () => {
  assert.ok(!/\bcreate\b/.test(stripNegatedClauses("List automation tasks; do not create or update anything.")));
  assert.ok(isFastPathEligible("只读列出自动化任务；不要创建、修改、删除或立即运行任何任务。"));
  assert.ok(!isFastPathEligible("列出自动化任务，然后删除一个。"));
  assert.ok(!isFastPathEligible("读取 package.json。不要改它，然后帮我安装依赖。"));
});

test("file reads need only core tools; missing automation tool or exhausted budget falls back to full", () => {
  const tools = catalog(SAMPLE_NAMES);
  const config = normalizeConfig();
  const fileRead = planPrefetch(
    "这是只读检查任务。请读取 tools/tool-gateway/package.json，并用一句话报告 name 和 version 两个字段。不要修改、创建或安装任何东西。",
    tools,
    config,
    new Set(),
  );
  assert.equal(fileRead.prefetch, true);
  assert.equal(fileRead.fastPath, true);
  assert.equal(fileRead.reason, "core-only");
  assert.deepEqual(fileRead.triggered, [{ id: "file-read", tools: [] }]);
  assert.deepEqual(fileRead.activated, []);

  const noWhitelist = planPrefetch(
    "只读列出自动化任务",
    tools,
    normalizeConfig({ readOnlyTools: [] }),
    new Set(),
  );
  assert.equal(noWhitelist.fastPath, false);
  assert.deepEqual(noWhitelist.triggered, []);
  assert.deepEqual(noWhitelist.activated, []);
  // Core-only reads do not depend on the whitelist.
  assert.equal(
    planPrefetch("请查看 README.md 的内容", tools, normalizeConfig({ readOnlyTools: [] }), new Set()).fastPath,
    true,
  );

  const widerWhitelist = planPrefetch(
    "只读列出自动化任务",
    tools,
    normalizeConfig({ readOnlyTools: ["automation_list", "automation_create"] }),
    new Set(),
  );
  assert.deepEqual(widerWhitelist.activated.map((entry) => entry.name), ["automation_list"]);

  const missingTool = planPrefetch("只读列出自动化任务", catalog(["read", "write"]), config, new Set());
  assert.equal(missingTool.fastPath, false);
  assert.equal(missingTool.reason, "tool-unavailable");
  assert.deepEqual(missingTool.activated, []);
  assert.ok(missingTool.skipped.some((entry) => entry.code === "NOT_IN_CATALOG"));

  const alreadyActive = planPrefetch("列出自动化任务", tools, config, new Set(["automation_list"]));
  assert.equal(alreadyActive.fastPath, true);
  assert.deepEqual(alreadyActive.activated, []);
  assert.deepEqual(alreadyActive.alreadyActive, ["automation_list"]);
  assert.equal(alreadyActive.reason, "already-active-or-budget");

  const disabled = planPrefetch("列出自动化任务", tools, normalizeConfig({ prefetch: false }), new Set());
  assert.equal(disabled.prefetch, false);
  assert.equal(disabled.fastPath, false);
  assert.equal(disabled.reason, "disabled");

  const charCap = planPrefetch("列出自动化任务", tools, normalizeConfig({ prefetchMaxSchemaChars: 10 }), new Set());
  assert.equal(charCap.fastPath, false);
  assert.equal(charCap.reason, "budget");
  assert.ok(charCap.skipped.some((entry) => entry.code === "PREFETCH_SCHEMA_CAP"));

  const activeBudget = planPrefetch(
    "列出自动化任务",
    tools,
    normalizeConfig({ maxActiveTools: 1 }),
    new Set(["mnemon_recall"]),
  );
  assert.equal(activeBudget.fastPath, false);
  assert.equal(activeBudget.reason, "budget");
  assert.ok(activeBudget.skipped.some((entry) => entry.code === "ACTIVE_TOOL_LIMIT"));
});

test("activation is atomic and enforces count and schema budgets", () => {
  const tools = catalog(SAMPLE_NAMES);
  const config = normalizeConfig({ maxActiveTools: 1, maxActiveSchemaChars: 100000 });
  const active = new Set();
  const reject = planActivation(tools, config, active, { names: ["automation_list", "automation_create"] });
  assert.equal(reject.ok, false);
  assert.equal(reject.code, "ACTIVE_TOOL_LIMIT");
  assert.equal(active.size, 0);
  const ok = planActivation(tools, config, active, { names: ["automation_list"] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.activated, ["automation_list"]);
  active.add("automation_list");
  const already = planActivation(tools, config, active, { names: ["automation_list"] });
  assert.equal(already.ok, true);
  assert.deepEqual(already.activated, []);
  assert.deepEqual(already.alreadyActive, ["automation_list"]);
  const unknown = planActivation(tools, config, active, { names: ["automation_list", "not_a_tool"] });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "UNKNOWN_TOOLS");
  assert.deepEqual(unknown.unknownNames, ["not_a_tool"]);

  const tiny = normalizeConfig({ maxActiveTools: 5, maxActiveSchemaChars: 200 });
  const toolChars = schemaChars(def("automation_list"));
  assert.ok(toolChars > 200);
  const tooLarge = planActivation(tools, tiny, new Set(), { names: ["automation_list"] });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.code, "ACTIVE_SCHEMA_BUDGET_EXCEEDED");
});

test("deactivation removes only active tools and protects the fixed core", () => {
  const tools = catalog(SAMPLE_NAMES);
  const config = normalizeConfig();
  const active = new Set(["automation_list", "mnemon_recall"]);
  const ok = planDeactivation(tools, config, active, { names: ["automation_list"] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.deactivated, ["automation_list"]);
  const core = planDeactivation(tools, config, active, { names: ["read"] });
  assert.equal(core.ok, false);
  assert.equal(core.code, "ALWAYS_VISIBLE");
  const byFamily = planDeactivation(tools, config, active, { families: ["automation"] });
  assert.equal(byFamily.ok, true);
  assert.deepEqual(byFamily.deactivated, ["automation_list"]);
  const missing = planDeactivation(tools, config, active, { names: ["automation_create"] });
  assert.equal(missing.ok, true);
  assert.deepEqual(missing.alreadyInactive, ["automation_create"]);
});

test("reconstructActive follows only successful activate/deactivate results", () => {
  const tools = catalog(SAMPLE_NAMES);
  const config = normalizeConfig();
  const text = (value) => [{ type: "text", text: JSON.stringify(value) }];
  const events = [
    { type: "tool/call", data: { callId: "c1", name: "tool_activate", arguments: "{}" } },
    { type: "tool/result", data: { message: { toolCallId: "c1", content: text({ ok: true, activated: ["automation_list", "mnemon_recall"] }) } } },
    { type: "tool/call", data: { callId: "c2", name: "tool_activate", arguments: "{}" } },
    { type: "tool/result", data: { message: { toolCallId: "c2", content: text({ ok: true, activated: ["diagram_read"] }), isError: true } } },
    { type: "tool/call", data: { callId: "c3", name: "tool_deactivate", arguments: "{}" } },
    { type: "tool/result", data: { message: { toolCallId: "c3", content: text({ ok: true, deactivated: ["automation_list"] }) } } },
    { type: "tool/call", data: { callId: "c4", name: "tool_activate", arguments: "{}" } },
    { type: "tool/result", data: { message: { toolCallId: "c4", content: text({ ok: false, code: "UNKNOWN_TOOLS" }) } } },
    { type: "tool/call", data: { callId: "c5", name: "tool_activate", arguments: "{}" } },
    { type: "tool/result", data: { message: { toolCallId: "c5", content: text({ ok: true, activated: ["not_in_catalog"] }) } } },
  ];
  assert.deepEqual([...reconstructActive(events, tools, config)], ["mnemon_recall"]);
});

test("status reports visible core/meta plus active tools and hidden count", () => {
  const tools = catalog(SAMPLE_NAMES);
  const config = normalizeConfig({ gateSubagents: false });
  const status = statusPayload(tools, config, new Set(["automation_list"]));
  assert.equal(status.ok, true);
  assert.ok(status.visible.includes("read"));
  assert.ok(status.visible.includes("tool_status"));
  assert.ok(status.visible.includes("automation_list"));
  assert.ok(!status.visible.includes("automation_create"));
  assert.equal(status.config.gateSubagents, false);
  assert.equal(status.catalogToolCount, SAMPLE_NAMES.length);
  assert.equal(status.budgets.activeToolCount, 1);
});

function makeEnv(options = {}) {
  const handlers = new Map();
  const warnings = [];
  const baseTools = new Map(
    catalog(options.toolNames ?? SAMPLE_NAMES)
      .filter((item) => !META_TOOLS.includes(item.name))
      .map((item) => [item.name, item]),
  );
  const makeAgent = (id, header = {}) => {
    const own = new Map();
    const sections = new Map();
    let host;
    const scoped = {
      register(definition) {
        if (own.has(definition.name) || baseTools.has(definition.name)) throw new Error(`duplicate ${definition.name}`);
        own.set(definition.name, definition);
        return () => own.delete(definition.name);
      },
      getAll(agent) {
        if (host) return host.getAll(agent);
        return [...baseTools.values(), ...own.values()];
      },
      get(name, agent) {
        if (host) return host.get(name, agent);
        return baseTools.get(name) ?? own.get(name);
      },
      setHosts(nextHost) {
        if (options.setHostsThrows) throw new Error("hosts already occupied");
        if (host) throw new Error("Only one tool host registry may be set in each scope");
        host = nextHost;
        const undo = host.include({
          get: (name) => baseTools.get(name) ?? own.get(name),
          getAll: () => [...baseTools.values(), ...own.values()],
        });
        return () => {
          undo?.();
          host = undefined;
        };
      },
    };
    const systemPrompt = {
      section(definition) {
        sections.set(definition.name, definition);
        return () => sections.delete(definition.name);
      },
    };
    const agent = {
      id,
      status: "idle",
      session: { id, header, async readEvents() { return options.events ?? []; } },
      ctx: { tools: scoped, systemPrompt },
    };
    return { agent, scoped, own, sections };
  };
  const ctx = {
    logger: { warn: (message) => warnings.push(message), info: () => {} },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {
        const list = handlers.get(event) ?? [];
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
  };
  const dispose = apply(ctx, options.config ?? { coreTools: ["read", "write", "pwsh"] });
  return {
    warnings,
    baseTools,
    makeAgent,
    async created(item) {
      for (const handler of handlers.get("agent/created") ?? []) await handler({ agent: item.agent, source: "startup" });
    },
    async disposed(item) {
      for (const handler of handlers.get("agent/disposed") ?? []) await handler({ agent: item.agent });
    },
    async inbox(item, message) {
      for (const handler of handlers.get("agent/inbox/inserted") ?? []) await handler({ agent: item.agent, message });
    },
    // Fire without awaiting, mirroring the real emitter: the agent loop can
    // capture its tool step immediately after dispatch returns.
    fireInbox(item, message) {
      return (handlers.get("agent/inbox/inserted") ?? []).map((handler) => handler({ agent: item.agent, message }));
    },
    dispose,
  };
}

const userMessage = (text) => ({
  role: "user",
  source: { kind: "user" },
  content: [{ type: "text", text }],
});

const AUTOMATION_READ_PROMPT =
  "这是只读检查任务。请查看当前工作区登记了哪些自动化任务，只读列出每个任务的名称、id 和是否启用/状态（若可得），最后给出总数。不要创建、修改、删除或立即运行任何任务；不要改任何文件。若当前没有可用的自动化查询工具，请直接说明无法查询，不要编造。";

test("default-open plugin keeps the full catalog until an idle read-only fast-path message", async () => {
  const env = makeEnv({ config: { coreTools: ["read", "write", "pwsh"], maxActiveTools: 3, maxActiveSchemaChars: 100000 } });
  const a = env.makeAgent("a");
  await env.created(a);
  assert.equal(a.own.size, 0);
  assert.equal(a.sections.size, 0);
  assert.deepEqual(
    a.scoped.getAll(a.agent).map((item) => item.name).sort(),
    [...env.baseTools.keys()].sort(),
  );

  // A complex user turn keeps the session wide open and injects no gateway tools.
  await env.inbox(a, userMessage("帮我写一个脚本并运行测试"));
  assert.equal(a.own.size, 0);
  assert.equal(a.sections.size, 0);
  assert.equal(a.scoped.get("tool_search", a.agent), undefined);
  assert.ok(a.scoped.getAll(a.agent).some((item) => item.name === "task_board_list"));

  // Steering messages while running and non-user sources never gate.
  a.agent.status = "running";
  await env.inbox(a, userMessage("只读列出自动化任务"));
  assert.equal(a.own.size, 0);
  a.agent.status = "idle";
  await env.inbox(a, {
    role: "user",
    source: { kind: "runtime-context" },
    content: [{ type: "text", text: "只读列出自动化任务" }],
  });
  assert.equal(a.own.size, 0);

  // Fast-path turn: host installs core + meta + whitelisted read-only tool only.
  await env.inbox(a, userMessage(AUTOMATION_READ_PROMPT));
  assert.deepEqual(
    a.scoped.getAll(a.agent).map((item) => item.name).sort(),
    ["pwsh", "read", "write", "automation_list", "tool_activate", "tool_deactivate", "tool_search", "tool_status"].sort(),
  );
  assert.ok(a.sections.get("tool-gateway:guide").text.includes("read-only fast path"));
  const status = await a.own.get("tool_status").execute({}, { agent: a.agent });
  assert.equal(status.prefetch.fastPath, true);
  assert.equal(status.prefetch.reason, "activated");
  assert.deepEqual(status.prefetch.triggered, [{ id: "automation-list", tools: ["automation_list"] }]);
  assert.deepEqual(status.prefetch.activated, ["automation_list"]);
  assert.equal(status.prefetch.atSeq, null);
  assert.equal(status.budgets.activeToolCount, 1);
  assert.ok(status.visible.includes("automation_list"));
  assert.ok(!status.visible.includes("automation_create"));
  assert.ok(!status.visible.includes("mcp__playwright__browser_click"));

  // Manual activation through meta tools still obeys the normal gate budget.
  const activated = await a.own.get("tool_activate").execute({ families: ["automation"] }, { agent: a.agent });
  assert.equal(activated.ok, true);
  assert.deepEqual(activated.alreadyActive, ["automation_list"]);
  assert.deepEqual(activated.activated.sort(), ["automation_create", "automation_update"]);
  const status2 = await a.own.get("tool_status").execute({}, { agent: a.agent });
  assert.equal(status2.budgets.activeToolCount, 3);

  // The next idle user turn leaves the fast path: gateway tears itself down.
  await env.inbox(a, userMessage("现在请把每天 8 点的日报自动化创建出来，并运行它。"));
  assert.equal(a.own.size, 0);
  assert.equal(a.sections.size, 0);
  assert.deepEqual(
    a.scoped.getAll(a.agent).map((item) => item.name).sort(),
    [...env.baseTools.keys()].sort(),
  );
  // A released session is never re-gated, even by another fast-path prompt.
  await env.inbox(a, userMessage("只读列出自动化任务"));
  assert.equal(a.own.size, 0);
  assert.equal(a.sections.size, 0);
  assert.equal(a.scoped.getAll(a.agent).length, env.baseTools.size);
  env.dispose();
});

test("the fast-path host is installed synchronously during the idle inbox event", async () => {
  const env = makeEnv({ config: { coreTools: ["read", "write", "pwsh"], maxActiveTools: 3, maxActiveSchemaChars: 100000 } });
  const a = env.makeAgent("a");
  await env.created(a);
  assert.equal(a.own.size, 0);

  // No await here: the host must already be installed when the event handler
  // returns, otherwise the first request captures the full catalog.
  const pending = env.fireInbox(a, userMessage(AUTOMATION_READ_PROMPT));
  assert.equal(a.own.size, 4);
  assert.equal(a.sections.size, 1);
  assert.deepEqual(
    a.scoped.getAll(a.agent).map((item) => item.name).sort(),
    ["pwsh", "read", "write", "automation_list", "tool_activate", "tool_deactivate", "tool_search", "tool_status"].sort(),
  );
  await Promise.all(pending);
  env.dispose();
});

test("core-only file reads gate without activating any extra tool; sessions are isolated", async () => {
  const env = makeEnv({ config: { coreTools: ["read"], prefetchMaxTools: 1, prefetchMaxSchemaChars: 8000 } });
  const a = env.makeAgent("a");
  const b = env.makeAgent("b");
  await env.created(a);
  await env.created(b);

  await env.inbox(a, userMessage("这是只读检查任务。请读取 tools/tool-gateway/package.json，并用一句话报告 name 和 version 两个字段。不要修改、创建或安装任何东西。"));
  assert.deepEqual(
    a.scoped.getAll(a.agent).map((item) => item.name).sort(),
    ["read", "tool_activate", "tool_deactivate", "tool_search", "tool_status"].sort(),
  );
  let status = await a.own.get("tool_status").execute({}, { agent: a.agent });
  assert.equal(status.prefetch.fastPath, true);
  assert.equal(status.prefetch.reason, "core-only");
  assert.deepEqual(status.prefetch.triggered, [{ id: "file-read", tools: [] }]);
  assert.deepEqual(status.prefetch.activated, []);
  assert.equal(status.budgets.activeToolCount, 0);

  // b still has its complete catalog and no gateway state.
  assert.equal(b.own.size, 0);
  assert.equal(b.sections.size, 0);
  assert.ok(b.scoped.getAll(b.agent).some((item) => item.name === "automation_list"));

  // A fast path whose required tool is missing must not gate: it falls back to full.
  const missingEnv = makeEnv({
    toolNames: ["read", "write", "pwsh"],
    config: { coreTools: ["read", "write", "pwsh"] },
  });
  const c = missingEnv.makeAgent("c");
  await missingEnv.created(c);
  await missingEnv.inbox(c, userMessage(AUTOMATION_READ_PROMPT));
  assert.equal(c.own.size, 0);
  assert.equal(c.sections.size, 0);
  assert.deepEqual(c.scoped.getAll(c.agent).map((item) => item.name).sort(), ["pwsh", "read", "write"]);
  missingEnv.dispose();

  // Disposing a gated session removes host, meta tools and guide.
  env.dispose();

  const e = makeEnv({ config: { coreTools: ["read"] } });
  const d = e.makeAgent("d");
  await e.created(d);
  await e.inbox(d, userMessage(AUTOMATION_READ_PROMPT));
  assert.equal(d.own.size, 4);
  await e.disposed(d);
  assert.equal(d.own.size, 0);
  assert.equal(d.sections.size, 0);
  assert.ok(d.scoped.getAll(d.agent).some((item) => item.name === "automation_list"));
  e.dispose();
});

test("gate-all mode (defaultOpen:false) keeps the Gate 2/3 lifecycle", async () => {
  const env = makeEnv({
    config: { defaultOpen: false, coreTools: ["read", "write", "pwsh"], maxActiveTools: 3, maxActiveSchemaChars: 100000 },
  });
  const a = env.makeAgent("a");
  await env.created(a);
  assert.deepEqual(
    a.scoped.getAll(a.agent).map((item) => item.name).sort(),
    ["tool_activate", "tool_deactivate", "tool_search", "tool_status", "read", "write", "pwsh"].sort(),
  );
  assert.equal(a.scoped.get("automation_list", a.agent), undefined);
  assert.ok(a.sections.get("tool-gateway:guide").text.includes("hidden by default"));
  const activate = a.own.get("tool_activate");
  const rejected = await activate.execute({
    names: ["automation_list", "mnemon_recall", "diagram_read", "task_board_list"],
  }, { agent: a.agent });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "ACTIVE_TOOL_LIMIT");
  assert.equal(a.scoped.get("automation_list", a.agent), undefined);
  const ok = await activate.execute({ families: ["automation"] }, { agent: a.agent });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.activated.sort(), ["automation_create", "automation_list", "automation_update"]);
  const status = await a.own.get("tool_status").execute({}, { agent: a.agent });
  assert.deepEqual(status.active, ["automation_create", "automation_list", "automation_update"]);
  const removed = await a.own.get("tool_deactivate").execute({ names: ["automation_list"] }, { agent: a.agent });
  assert.equal(removed.ok, true);
  assert.ok(!a.scoped.getAll(a.agent).some((item) => item.name === "automation_list"));

  const b = env.makeAgent("b");
  await env.created(b);
  assert.equal(b.own.size, 4);
  assert.ok(!b.scoped.getAll(b.agent).some((item) => item.name === "automation_list"));
  await env.disposed(a);
  assert.ok(!a.scoped.getAll(a.agent).some((item) => item.name.startsWith("tool_")));
  env.dispose();
});

test("gate-all mode can skip subagents and both modes fail open on a host conflict", async () => {
  const env = makeEnv({ config: { defaultOpen: false, coreTools: ["read"], gateSubagents: false } });
  const child = env.makeAgent("child", { origin: "subagent", delegationDepth: 1 });
  await env.created(child);
  assert.equal(child.own.size, 0);
  assert.equal(child.sections.size, 0);
  assert.ok(child.scoped.getAll(child.agent).some((item) => item.name === "automation_list"));
  env.dispose();

  const conflict = makeEnv({ setHostsThrows: true, config: { defaultOpen: false, coreTools: ["read"] } });
  const agent = conflict.makeAgent("conflict");
  await conflict.created(agent);
  assert.equal(agent.own.size, 0);
  assert.equal(agent.sections.size, 0);
  assert.equal(conflict.warnings.some((message) => message.includes("failing open")), true);
  assert.ok(agent.scoped.getAll(agent.agent).some((item) => item.name === "automation_list"));
  conflict.dispose();

  // Default-open: a host conflict during fast-path attach must leave the agent ungated.
  const openConflict = makeEnv({ setHostsThrows: true, config: { coreTools: ["read"] } });
  const victim = openConflict.makeAgent("victim");
  await openConflict.created(victim);
  await openConflict.inbox(victim, userMessage(AUTOMATION_READ_PROMPT));
  assert.equal(victim.own.size, 0);
  assert.equal(victim.sections.size, 0);
  assert.equal(openConflict.warnings.some((message) => message.includes("failing open")), true);
  assert.ok(victim.scoped.getAll(victim.agent).some((item) => item.name === "automation_list"));
  assert.ok(victim.scoped.getAll(victim.agent).some((item) => item.name === "task_board_list"));
  openConflict.dispose();
});

test("gate-all prefetch still activates only whitelisted read-only tools and ignores running turns", async () => {
  const env = makeEnv({
    config: { defaultOpen: false, coreTools: ["read"], prefetchMaxTools: 2, prefetchMaxSchemaChars: 8000 },
  });
  const a = env.makeAgent("prefetch");
  await env.created(a);
  assert.ok(!a.scoped.getAll(a.agent).some((item) => item.name === "automation_list"));

  await env.inbox(a, userMessage("请只读列出当前工作区登记了哪些自动化任务。"));
  assert.ok(a.scoped.getAll(a.agent).some((item) => item.name === "automation_list"));
  let status = await a.own.get("tool_status").execute({}, { agent: a.agent });
  assert.equal(status.prefetch.fastPath, true);
  assert.equal(status.prefetch.reason, "activated");
  assert.equal(status.prefetch.atSeq, null);
  assert.deepEqual(status.prefetch.activated, ["automation_list"]);
  assert.equal(status.budgets.activeToolCount, 1);

  const deactivated = await a.own.get("tool_deactivate").execute({ names: ["automation_list"] }, { agent: a.agent });
  assert.equal(deactivated.ok, true);
  await env.inbox(a, {
    role: "user",
    source: { kind: "runtime-context" },
    content: [{ type: "text", text: "automation tasks context should not trigger prefetch" }],
  });
  assert.ok(!a.scoped.getAll(a.agent).some((item) => item.name === "automation_list"));
  status = await a.own.get("tool_status").execute({}, { agent: a.agent });
  assert.equal(status.prefetch.atSeq, null);
  assert.equal(status.budgets.activeToolCount, 0);

  a.agent.status = "running";
  await env.inbox(a, userMessage("自动化 tasks queued while running must not change this turn"));
  assert.ok(!a.scoped.getAll(a.agent).some((item) => item.name === "automation_list"));
  a.agent.status = "idle";

  // In gate-all mode a browser task is not whitelisted: prefetch leaves it for tool_search.
  await env.inbox(a, userMessage("请用 Playwright 打开网页并截图。"));
  status = await a.own.get("tool_status").execute({}, { agent: a.agent });
  assert.equal(status.prefetch.fastPath, false);
  assert.deepEqual(status.prefetch.activated, []);
  assert.deepEqual(status.active, []);
  assert.equal(a.scoped.get("mcp__playwright__browser_click", a.agent), undefined);
  env.dispose();
});
