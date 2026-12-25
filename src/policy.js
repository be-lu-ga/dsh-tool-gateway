/**
 * Pure policy for the tool exposure gateway.
 *
 * No Cordis, no filesystem, no model calls: everything here can be exercised by
 * `node --test`. Runtime state mutation lives in `index.js`; durable truth is
 * replayed from Session tool events by `reconstructActive`.
 */

export const META_TOOLS = Object.freeze([
  "tool_search",
  "tool_activate",
  "tool_deactivate",
  "tool_status",
]);

export const DEFAULT_CORE_TOOLS = Object.freeze([
  "read",
  "write",
  "edit",
  "apply_patch",
  "grep",
  "glob",
  "pwsh",
  "job_kill",
  "job_list",
  "job_output",
  "ask_user_question",
  "skill",
  "present",
  "compress",
  "decompress",
  "search_context",
  "web_search",
  "web_fetch",
]);

const META_SET = new Set(META_TOOLS);
const CONFIG_KEYS = new Set([
  "enabled",
  "coreTools",
  "maxActiveTools",
  "maxActiveSchemaChars",
  "maxSearchResults",
  "gateSubagents",
  "guide",
  "prefetch",
  "prefetchMaxTools",
  "prefetchMaxSchemaChars",
  "defaultOpen",
  "readOnlyTools",
]);

/**
 * The only tool names the fast path may ever auto-activate. Gate 3 proved
 * `automation_list` as a single read-only tool for the automation task; every
 * other fast-path task (local file read) needs only always-visible core tools.
 */
export const READ_ONLY_FAST_PATH_TOOLS = Object.freeze(["automation_list"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integerInRange(name, value, fallback, min, max) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`tool-gateway config "${name}" must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function booleanValue(name, value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") {
    throw new TypeError(`tool-gateway config "${name}" must be a boolean`);
  }
  return value;
}

/**
 * Validate plugin config and fill conservative defaults. Unknown keys fail
 * loudly instead of silently disabling a budget the operator thought was set.
 */
export function normalizeConfig(input = {}) {
  if (!isPlainObject(input)) throw new TypeError("tool-gateway config must be an object");
  for (const key of Object.keys(input)) {
    if (!CONFIG_KEYS.has(key)) throw new TypeError(`tool-gateway config has unknown key "${key}"`);
  }
  const enabled = booleanValue("enabled", input.enabled, true);
  const gateSubagents = booleanValue("gateSubagents", input.gateSubagents, true);
  const guide = booleanValue("guide", input.guide, true);
  const defaultOpen = booleanValue("defaultOpen", input.defaultOpen, true);
  const maxActiveTools = integerInRange("maxActiveTools", input.maxActiveTools, 8, 0, 64);
  const maxActiveSchemaChars = integerInRange(
    "maxActiveSchemaChars",
    input.maxActiveSchemaChars,
    12000,
    0,
    250000,
  );
  const maxSearchResults = integerInRange("maxSearchResults", input.maxSearchResults, 12, 1, 30);
  const prefetch = booleanValue("prefetch", input.prefetch, true);
  const prefetchMaxTools = integerInRange("prefetchMaxTools", input.prefetchMaxTools, 1, 0, 32);
  const prefetchMaxSchemaChars = integerInRange(
    "prefetchMaxSchemaChars",
    input.prefetchMaxSchemaChars,
    8000,
    0,
    250000,
  );

  const readOnlyInput = input.readOnlyTools === undefined ? READ_ONLY_FAST_PATH_TOOLS : input.readOnlyTools;
  if (!Array.isArray(readOnlyInput)) {
    throw new TypeError('tool-gateway config "readOnlyTools" must be an array of tool names');
  }
  const readOnlyTools = [];
  for (const item of readOnlyInput) {
    if (typeof item !== "string" || item.trim().length === 0 || item !== item.trim()) {
      throw new TypeError('tool-gateway config "readOnlyTools" must contain non-empty trimmed strings');
    }
    if (!readOnlyTools.includes(item)) readOnlyTools.push(item);
  }

  const coreInput = input.coreTools === undefined ? DEFAULT_CORE_TOOLS : input.coreTools;
  if (!Array.isArray(coreInput)) throw new TypeError('tool-gateway config "coreTools" must be an array of tool names');
  const coreTools = [];
  const seen = new Set();
  for (const item of coreInput) {
    if (typeof item !== "string" || item.trim().length === 0 || item !== item.trim()) {
      throw new TypeError('tool-gateway config "coreTools" must contain non-empty trimmed strings');
    }
    if (item === "run_code") throw new TypeError('tool-gateway config "coreTools" cannot name reserved "run_code"');
    if (seen.has(item)) continue;
    seen.add(item);
    coreTools.push(item);
  }
  return Object.freeze({
    enabled,
    gateSubagents,
    guide,
    defaultOpen,
    coreTools: Object.freeze(coreTools),
    maxActiveTools,
    maxActiveSchemaChars,
    maxSearchResults,
    prefetch,
    prefetchMaxTools,
    prefetchMaxSchemaChars,
    readOnlyTools: Object.freeze(readOnlyTools),
  });
}

/** Number of characters this definition contributes to the model-facing tool list. */
export function schemaChars(definition) {
  return JSON.stringify({
    name: definition.name,
    description: definition.description ?? "",
    parameters: definition.parameters ?? {},
  }).length;
}

/**
 * Group names into human-sized capability families. Families are only a
 * discovery/activation convenience; exact tool names always take precedence.
 * MCP servers get their own family (`mcp:<server>`).
 */
export function familyOf(name, coreTools = DEFAULT_CORE_TOOLS) {
  if (META_SET.has(name)) return "meta";
  if (coreTools.includes(name)) return "core";
  if (name.startsWith("mcp__")) {
    const parts = name.split("__");
    return parts.length >= 3 && parts[1] ? `mcp:${parts[1]}` : "mcp";
  }
  if (/^(automation_|schedule_)/.test(name)) return "automation";
  if (name.startsWith("mnemon_")) return "memory";
  if (name.startsWith("task_board_")) return "taskboard";
  if (name.startsWith("timeline_")) return "timeline";
  if (name.startsWith("motion_") || name === "mg_style" || name === "shotcraft_search") return "motion";
  if (name.startsWith("diagram_")) return "diagram";
  if (name.startsWith("cua_") || name === "windows_notification") return "desktop";
  if (name.startsWith("acp_")) return "context";
  if (["compress", "decompress", "search_context", "visualize", "present"].includes(name)) return "context";
  if (["skill", "create_skill"].includes(name)) return "skills";
  if (["transcribe_pdf", "search_paper", "list_papers"].includes(name)) return "research";
  if (
    [
      "subagent",
      "subagent_fork",
      "workflow",
      "wait_agent",
      "send_message",
      "list_agents",
      "summon_expert",
      "summon_experts",
      "summon_expert_team",
      "list_experts",
      "list_expert_teams",
      "list_subagent_models",
      "get_expert_team",
      "propose_custom_expert",
      "propose_expert_team",
      "open_custom_expert_editor",
      "open_expert_team_editor",
    ].includes(name)
  ) {
    return "agents";
  }
  if (["create_goal", "get_goal", "update_goal"].includes(name)) return "goals";
  if (["audio_asset"].includes(name)) return "media";
  if (
    [
      "read_image",
      "describe_image",
      "sidebar_open",
      "load_workspace_dependencies",
      "edit",
      "write",
      "read",
      "glob",
      "grep",
      "apply_patch",
    ].includes(name)
  ) {
    return "files";
  }
  if (["plugin_manager", "cordis_inspect", "dsh_feedback", "pua_reference"].includes(name)) return "harness";
  if (name.startsWith("list_mcp_resource") || name === "read_mcp_resource") return "mcp";
  if (["web_search", "web_fetch"].includes(name)) return "web";
  if (/^(pwsh|bash|terminal_|job_|user_terminal_)/.test(name)) return "terminal";
  if (name === "generate_image") return "media";
  return "other";
}

export function alwaysVisibleSet(config) {
  return new Set([...config.coreTools, ...META_TOOLS]);
}

function catalogMap(tools) {
  const map = new Map();
  for (const definition of tools) {
    if (definition && typeof definition.name === "string") map.set(definition.name, definition);
  }
  return map;
}

function hiddenAvailable(tools, config, active) {
  const always = alwaysVisibleSet(config);
  return tools.filter((definition) => !always.has(definition.name) && !active.has(definition.name));
}

/** Command-free family directory used by `tool_search({})`. */
export function familyDirectory(tools, config, active) {
  const toolsByName = catalogMap(tools);
  const groups = new Map();
  for (const definition of hiddenAvailable([...toolsByName.values()], config, active)) {
    const family = familyOf(definition.name, config.coreTools);
    const group = groups.get(family) ?? { family, toolCount: 0, schemaChars: 0, examples: [] };
    group.toolCount += 1;
    group.schemaChars += schemaChars(definition);
    if (group.examples.length < 3) group.examples.push(definition.name);
    groups.set(family, group);
  }
  const families = [...groups.values()].sort(
    (a, b) => b.toolCount - a.toolCount || a.family.localeCompare(b.family),
  );
  for (const group of families) group.examples.sort();
  return {
    catalogToolCount: toolsByName.size,
    coreToolCount: config.coreTools.filter((name) => toolsByName.has(name)).length,
    metaToolCount: META_TOOLS.length,
    activeCount: [...active].filter((name) => toolsByName.has(name)).length,
    hiddenAvailableCount: toolsByName.size - config.coreTools.filter((name) => toolsByName.has(name)).length - META_TOOLS.length - [...active].filter((name) => toolsByName.has(name)).length,
    families,
  };
}

function text(value) {
  return typeof value === "string" ? value.toLowerCase() : "";
}

function collapsed(value, max = 170) {
  const clean = String(value ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * Search only hidden, currently inactive tools. Empty query + family returns
 * the whole family directory instead of dumping every schema into context.
 */
export function searchTools(tools, config, active, args = {}) {
  const available = hiddenAvailable(tools, config, active);
  const query = text(args.query).trim();
  const family = text(args.family).trim();
  const requestedLimit = Number(args.limit);
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(config.maxSearchResults, Math.trunc(requestedLimit)))
    : config.maxSearchResults;
  if (!query && !family) {
    const directory = familyDirectory(tools, config, active);
    return {
      ok: true,
      ...directory,
      hint: "Pass query (English capability/tool keyword) or family to list matching tools, then tool_activate with names or families.",
    };
  }
  const families = new Set(available.map((definition) => familyOf(definition.name, config.coreTools)));
  if (family && !families.has(family)) {
    return {
      ok: false,
      code: "UNKNOWN_FAMILY",
      message: `No hidden inactive tool belongs to family "${family}".`,
      availableFamilies: [...families].sort(),
    };
  }
  const tokens = [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 2))];
  const scored = [];
  for (const definition of available) {
    const name = definition.name.toLowerCase();
    const toolFamily = familyOf(definition.name, config.coreTools);
    if (family && toolFamily !== family) continue;
    const description = String(definition.description ?? "");
    const haystack = `${name} ${toolFamily} ${description}`.toLowerCase();
    const nameTokens = name.split(/[^a-z0-9]+/).filter(Boolean);
    const familyTokens = toolFamily.split(/[^a-z0-9]+/).filter(Boolean);
    const descriptionLower = description.toLowerCase();
    let score = 0;
    if (query) {
      if (name === query) score += 1000;
      else if (name.startsWith(query)) score += 500;
      else if (name.includes(query)) score += 240;
      if (toolFamily === query || toolFamily.split(":")[1] === query) score += 160;
      if (description.toLowerCase().includes(query)) score += 80;
      // Natural-language queries rarely match a tool name as one exact
      // substring. Score each meaningful word, with name tokens weighted well
      // above family and description matches so the named capability wins.
      for (const token of tokens) {
        if (nameTokens.includes(token)) score += 150;
        else if (name.includes(token)) score += 70;
        if (familyTokens.includes(token)) score += 35;
        if (descriptionLower.includes(token)) score += 8;
      }
      if (tokens.length > 1 && tokens.every((token) => haystack.includes(token))) score += 60;
      if (score === 0) continue;
    }
    scored.push({ definition, score, family: toolFamily });
  }
  scored.sort((a, b) => b.score - a.score || a.definition.name.localeCompare(b.definition.name));
  const returned = scored.slice(0, limit).map(({ definition, family: toolFamily }) => ({
    name: definition.name,
    family: toolFamily,
    summary: collapsed(definition.description),
    schemaChars: schemaChars(definition),
  }));
  return {
    ok: true,
    ...(query ? { query } : {}),
    ...(family ? { family } : {}),
    matched: scored.length,
    returned: returned.length,
    truncated: scored.length > returned.length,
    tools: returned,
    hint: "Activate exact names or families with tool_activate. Activation becomes visible on the next model request.",
  };
}

/**
 * Read-only accelerator policy (v0.4.0).
 *
 * The gateway is default-open: an agent keeps its full tool catalog unless an
 * idle user turn is clearly a single-tool read-only task. Only exact names from
 * `READ_ONLY_FAST_PATH_TOOLS` can ever be auto-activated; there is no fuzzy
 * search, no ranking, and no write/side-effect rule in this list.
 */

/** Long, multi-part prompts are treated as complex and keep the full catalog. */
export const FAST_PATH_MAX_CHARS = 600;

const AUTOMATION_TOPIC = /自动化|定时任务|计划任务|自动任务|automation/i;
const READ_INTENT =
  /列出|查看|查询|看看|看一下|有哪些|哪些|清单|列表|总数|多少个|\blist\b|\bshow\b|\binspect\b|\bstatus\b|\bcount\b/i;
const FILE_HINT =
  /\.(?:jsonc?|md|txt|ya?ml|toml|ini|cfg|conf|js|mjs|cjs|ts|tsx|jsx|py|ps1|sh|css|html|xml|csv|log|lock)\b|package\.json|文件|file|路径|path|\bdir(?:ectory)?\b|目录|仓库/i;
const FILE_READ_INTENT =
  /读取|查看|看一下|看看|打开|读出|报告|告诉我|内容|列出|显示|\bread\b|\bcat\b|\bshow\b|\bopen\b|\blist\b|\breport\b|\bview\b/i;
const WRITE_INTENT =
  /创建|新建|新增|添加|修改|更新|编辑|删除|删掉|移除|运行|执行|启用|停用|暂停|恢复|安装|卸载|写入|保存|导出|渲染|提交|推送|重命名|移动|复制|覆盖|设置|配置|调整|修复|生成|制作|发送|改|\b(?:create|add|insert|update|modify|edit|change|delete|remove|run|execute|enable|disable|pause|resume|install|uninstall|write|save|export|render|commit|push|rename|move|copy|overwrite|set|configure|fix|generate|send|post)\b/i;
const NEGATED_CLAUSE =
  /(?:不要|不用|无需|不需要|不必|请勿|切勿|勿|禁止|不得|\bdo not\b|\bdon't\b|\bnever\b|\bwithout\b|\bno need to\b)[^。；;.!！?\n]*?(?=然后|接着|随后|之后|最后|并且|并|再|而是|不过|但是|但|同时|另外|顺便|。|；|;|\.(?=\s|$)|!|！|\?|\n|$|\b(?:then|but|and then|afterwards?|instead|also)\b)/gi;
const OTHER_CAPABILITY =
  /playwright|浏览器|网页|截图|browser|diagram|drawio|drawai|流程图|白板|视频|剪辑|remotion|shotcraft|motion_|\bpdf\b|论文|文献|mnemon|记忆|看板|task\s*board|timeline|时间线|\bcua_|桌面操作|desktop/i;
// Read-only prompts often describe whether something is enabled rather than
// asking to enable it ("是否启用/状态", "enabled/disabled status").
const STATUS_DESCRIPTOR =
  /是否(?:已)?(?:启用|停用|开启|关闭|激活)|(?:启用|停用|开启|关闭)(?:状态|与否)|启用状态|停用状态|启用\/停用状态|\b(?:enabled|disabled)\b/gi;

/**
 * Remove negated clauses so "不要创建、修改、删除" never counts as a write
 * intent. A negated clause ends at sentence punctuation or at a positive
 * connector (然后 / 并 / then / but ...), so "不要改它，然后安装依赖" still
 * exposes the later positive write verb and falls back to the full catalog.
 */
export function stripNegatedClauses(text) {
  return text.replace(NEGATED_CLAUSE, " ");
}

/**
 * Whether a user message is eligible for a single-tool read-only fast path at
 * all: short, no non-negated write verb, and no mention of an unrelated
 * capability that the tiny fast-path set could not serve.
 */
export function isFastPathEligible(userText) {
  const raw = typeof userText === "string" ? userText.trim() : "";
  if (!raw || raw.length > FAST_PATH_MAX_CHARS) return false;
  if (OTHER_CAPABILITY.test(raw)) return false;
  const positive = stripNegatedClauses(raw).replace(STATUS_DESCRIPTOR, " ");
  if (WRITE_INTENT.test(positive)) return false;
  return true;
}

/**
 * Fast-path rules. Each rule names the exact tools it may add; an empty list
 * means the task is served by the always-visible core tools alone (e.g. `read`).
 * A rule never searches or ranks: unknown tools are skipped, never guessed.
 */
export const FAST_PATH_RULES = Object.freeze([
  Object.freeze({
    id: "automation-list",
    tools: Object.freeze(["automation_list"]),
    match: (text) => {
      if (!isFastPathEligible(text)) return false;
      const positive = stripNegatedClauses(text);
      return AUTOMATION_TOPIC.test(positive) && READ_INTENT.test(positive);
    },
  }),
  Object.freeze({
    id: "file-read",
    tools: Object.freeze([]),
    match: (text) => {
      if (!isFastPathEligible(text)) return false;
      const positive = stripNegatedClauses(text);
      return FILE_HINT.test(positive) && FILE_READ_INTENT.test(positive);
    },
  }),
]);

/**
 * Plan the read-only fast path and its bounded automatic exposure for a real
 * user message. Pure: returns the exact names to add. Default-open callers only
 * gate the session when `fastPath` is true. If a required tool is absent from
 * the catalog or budgets reject it, `fastPath` becomes false so the caller
 * keeps the full catalog instead of leaving the model without the tool it
 * predicted.
 */
export function planPrefetch(userText, tools, config, activeSet) {
  const base = {
    prefetch: true,
    fastPath: false,
    triggered: [],
    activated: [],
    alreadyActive: [],
    skipped: [],
    reason: "no-intent",
  };
  if (!config.prefetch || config.prefetchMaxTools === 0 || config.prefetchMaxSchemaChars === 0) {
    return { ...base, prefetch: false, reason: "disabled" };
  }
  const raw = typeof userText === "string" ? userText.slice(0, 16000) : "";
  if (!raw.trim()) return base;
  const byName = catalogMap(tools);
  const always = alwaysVisibleSet(config);
  const simActive = new Set([...activeSet].filter((name) => byName.has(name)));
  let usedTools = 0;
  let usedChars = 0;
  let remainingTools = config.maxActiveTools - simActive.size;
  let remainingChars = config.maxActiveSchemaChars - budgetSnapshot(
    new Map([...simActive].map((name) => [name, byName.get(name)])),
    config,
  ).activeSchemaChars;
  for (const rule of FAST_PATH_RULES) {
    if (!rule.match(raw)) continue;
    const allowed = rule.tools.filter((name) => config.readOnlyTools.includes(name));
    // A rule whose required tool the operator removed from the whitelist is
    // disabled entirely; it must not gate the session without its tool.
    if (rule.tools.length > 0 && allowed.length === 0) continue;
    base.triggered.push({ id: rule.id, tools: allowed });
    for (const name of allowed) {
      const definition = byName.get(name);
      if (!definition) {
        base.skipped.push({ name, code: "NOT_IN_CATALOG" });
        continue;
      }
      if (always.has(name) || simActive.has(name)) {
        base.alreadyActive.push(name);
        continue;
      }
      const chars = schemaChars(definition);
      if (usedTools >= config.prefetchMaxTools) {
        base.skipped.push({ name, code: "PREFETCH_TOOL_CAP", schemaChars: chars });
        continue;
      }
      if (usedChars + chars > config.prefetchMaxSchemaChars) {
        base.skipped.push({ name, code: "PREFETCH_SCHEMA_CAP", schemaChars: chars });
        continue;
      }
      if (remainingTools <= 0) {
        base.skipped.push({ name, code: "ACTIVE_TOOL_LIMIT" });
        continue;
      }
      if (remainingChars < chars) {
        base.skipped.push({ name, code: "ACTIVE_SCHEMA_BUDGET_EXCEEDED", schemaChars: chars });
        continue;
      }
      simActive.add(name);
      base.activated.push({ name, schemaChars: chars, intent: rule.id });
      usedTools += 1;
      usedChars += chars;
      remainingTools -= 1;
      remainingChars -= chars;
    }
  }
  if (base.triggered.length === 0) return base;
  const needsTools = base.triggered.some((item) => item.tools.length > 0);
  const served = base.activated.length + base.alreadyActive.length;
  base.fastPath = !needsTools || served > 0;
  if (!base.fastPath) {
    base.reason = base.skipped.some((item) => item.code === "NOT_IN_CATALOG") ? "tool-unavailable" : "budget";
  } else if (base.activated.length > 0) base.reason = "activated";
  else if (base.alreadyActive.length > 0) base.reason = "already-active-or-budget";
  else base.reason = "core-only";
  return base;
}

function stringArray(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const output = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) return null;
    const trimmed = item.trim();
    if (!output.includes(trimmed)) output.push(trimmed);
  }
  return output;
}

function budgetSnapshot(activeMap, config) {
  let activeSchemaChars = 0;
  for (const name of activeMap.keys()) {
    const definition = activeMap.get(name);
    activeSchemaChars += schemaChars(definition);
  }
  return {
    maxActiveTools: config.maxActiveTools,
    maxActiveSchemaChars: config.maxActiveSchemaChars,
    activeToolCount: activeMap.size,
    activeSchemaChars,
    remainingToolSlots: Math.max(0, config.maxActiveTools - activeMap.size),
    remainingSchemaChars: Math.max(0, config.maxActiveSchemaChars - activeSchemaChars),
  };
}

/**
 * Validate a whole activation request before mutating anything. Count and
 * schema-char budgets are measured against the current active set; a rejected
 * request leaves every active tool untouched.
 */
export function planActivation(tools, config, activeSet, args = {}) {
  const names = stringArray(args.names);
  const families = stringArray(args.families);
  if (names === null || families === null) {
    return { ok: false, code: "INVALID_ARGUMENT", message: "names and families must be arrays of non-empty strings." };
  }
  if (names.length === 0 && families.length === 0) {
    return { ok: false, code: "NOTHING_REQUESTED", message: "Pass names (exact tool names) or families (from tool_search)." };
  }
  const byName = catalogMap(tools);
  const always = alwaysVisibleSet(config);
  const active = new Map([...activeSet].filter((name) => byName.has(name)).map((name) => [name, byName.get(name)]));
  const availableFamilies = new Set(
    [...byName.keys()].filter((name) => !always.has(name)).map((name) => familyOf(name, config.coreTools)),
  );
  const toActivate = [];
  const alreadyActive = [];
  const alreadyVisible = [];
  const unknownNames = [];
  const unknownFamilies = [];
  const add = (name) => {
    if (always.has(name)) {
      if (!alreadyVisible.includes(name)) alreadyVisible.push(name);
      return;
    }
    if (!byName.has(name)) {
      if (!unknownNames.includes(name)) unknownNames.push(name);
      return;
    }
    if (active.has(name)) {
      if (!alreadyActive.includes(name)) alreadyActive.push(name);
      return;
    }
    if (!toActivate.includes(name)) toActivate.push(name);
  };
  for (const name of names) add(name);
  for (const family of families) {
    if (family === "core" || family === "meta") {
      alreadyVisible.push(`family:${family}`);
      continue;
    }
    if (!availableFamilies.has(family)) {
      if (!unknownFamilies.includes(family)) unknownFamilies.push(family);
      continue;
    }
    for (const name of [...byName.keys()].sort()) {
      if (familyOf(name, config.coreTools) === family) add(name);
    }
  }
  if (unknownNames.length > 0 || unknownFamilies.length > 0) {
    return {
      ok: false,
      code: unknownNames.length > 0 ? "UNKNOWN_TOOLS" : "UNKNOWN_FAMILY",
      message: "Activation rejected; nothing was added. Use tool_search to find exact names or available families.",
      unknownNames,
      unknownFamilies,
      availableFamilies: [...availableFamilies].sort(),
      toActivate,
      alreadyActive,
      alreadyVisible,
    };
  }
  if (toActivate.length === 0) {
    const snapshot = budgetSnapshot(active, config);
    return { ok: true, activated: [], alreadyActive, alreadyVisible, budgets: snapshot, effectiveAt: "next_model_request" };
  }
  if (active.size + toActivate.length > config.maxActiveTools) {
    return {
      ok: false,
      code: "ACTIVE_TOOL_LIMIT",
      message: `Activation rejected; nothing was added. It would make ${active.size + toActivate.length} active tools, above maxActiveTools=${config.maxActiveTools}. Deactivate something first or request a smaller set.`,
      requested: { tools: toActivate, toolCount: toActivate.length, schemaChars: toActivate.reduce((sum, name) => sum + schemaChars(byName.get(name)), 0) },
      budgets: budgetSnapshot(active, config),
    };
  }
  const requestedChars = toActivate.reduce((sum, name) => sum + schemaChars(byName.get(name)), 0);
  const snapshot = budgetSnapshot(active, config);
  if (snapshot.activeSchemaChars + requestedChars > config.maxActiveSchemaChars) {
    return {
      ok: false,
      code: "ACTIVE_SCHEMA_BUDGET_EXCEEDED",
      message: `Activation rejected; nothing was added. It would use ${snapshot.activeSchemaChars + requestedChars} active schema characters, above maxActiveSchemaChars=${config.maxActiveSchemaChars}. Activate a narrower tool or deactivate something first.`,
      requested: { tools: toActivate, toolCount: toActivate.length, schemaChars: requestedChars },
      budgets: snapshot,
    };
  }
  return {
    ok: true,
    activated: toActivate,
    alreadyActive,
    alreadyVisible,
    budgets: {
      ...snapshot,
      activeToolCount: snapshot.activeToolCount + toActivate.length,
      activeSchemaChars: snapshot.activeSchemaChars + requestedChars,
      remainingToolSlots: snapshot.remainingToolSlots - toActivate.length,
      remainingSchemaChars: snapshot.remainingSchemaChars - requestedChars,
    },
    effectiveAt: "next_model_request",
  };
}

/** Validate a whole deactivation request before mutating anything. Core/meta are always on. */
export function planDeactivation(tools, config, activeSet, args = {}) {
  const names = stringArray(args.names);
  const families = stringArray(args.families);
  if (names === null || families === null) {
    return { ok: false, code: "INVALID_ARGUMENT", message: "names and families must be arrays of non-empty strings." };
  }
  if (names.length === 0 && families.length === 0) {
    return { ok: false, code: "NOTHING_REQUESTED", message: "Pass names or families of active tools to hide again." };
  }
  const byName = catalogMap(tools);
  const always = alwaysVisibleSet(config);
  const active = new Map([...activeSet].filter((name) => byName.has(name)).map((name) => [name, byName.get(name)]));
  const activeFamilies = new Set([...active.keys()].map((name) => familyOf(name, config.coreTools)));
  const allFamilies = new Set([...byName.keys()].map((name) => familyOf(name, config.coreTools)));
  const toDeactivate = [];
  const alreadyInactive = [];
  const alwaysVisibleNames = [];
  const unknownNames = [];
  const unknownFamilies = [];
  const add = (name) => {
    if (always.has(name)) {
      if (!alwaysVisibleNames.includes(name)) alwaysVisibleNames.push(name);
      return;
    }
    if (!byName.has(name)) {
      if (!unknownNames.includes(name)) unknownNames.push(name);
      return;
    }
    if (!active.has(name)) {
      if (!alreadyInactive.includes(name)) alreadyInactive.push(name);
      return;
    }
    if (!toDeactivate.includes(name)) toDeactivate.push(name);
  };
  for (const name of names) add(name);
  for (const family of families) {
    if (family === "core" || family === "meta") {
      alwaysVisibleNames.push(`family:${family}`);
      continue;
    }
    if (!allFamilies.has(family) && !activeFamilies.has(family)) {
      if (!unknownFamilies.includes(family)) unknownFamilies.push(family);
      continue;
    }
    const members = [...active.keys()].filter((name) => familyOf(name, config.coreTools) === family);
    if (members.length === 0) {
      if (!alreadyInactive.includes(`family:${family}`)) alreadyInactive.push(`family:${family}`);
      continue;
    }
    for (const name of members) add(name);
  }
  if (alwaysVisibleNames.length > 0) {
    return {
      ok: false,
      code: "ALWAYS_VISIBLE",
      message: "Core tools and gateway meta tools are always visible and cannot be deactivated. Only activated tools can be removed.",
      alwaysVisibleNames,
    };
  }
  if (unknownNames.length > 0 || unknownFamilies.length > 0) {
    return {
      ok: false,
      code: unknownNames.length > 0 ? "UNKNOWN_TOOLS" : "UNKNOWN_FAMILY",
      message: "Deactivation rejected; nothing was removed.",
      unknownNames,
      unknownFamilies,
      activeFamilies: [...activeFamilies].sort(),
    };
  }
  const remaining = new Map([...active].filter(([name]) => !toDeactivate.includes(name)));
  return {
    ok: true,
    deactivated: toDeactivate,
    alreadyInactive,
    budgets: budgetSnapshot(remaining, config),
    effectiveAt: "next_model_request",
  };
}

function parseResultValue(content) {
  let raw;
  if (typeof content === "string") raw = content;
  else if (Array.isArray(content)) {
    raw = content
      .filter((block) => block && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
  }
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * Rebuild active tools from durable Session events. Only successful gateway
 * activate/deactivate results change the set; failed or rejected calls are
 * ignored. The result is the durable truth a resumed agent starts from.
 */
export function reconstructActive(events, tools, config) {
  const byName = catalogMap(tools);
  const always = alwaysVisibleSet(config);
  const active = new Set();
  const pending = new Map();
  for (const event of events ?? []) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "tool/call") {
      const data = event.data ?? {};
      if ((data.name === "tool_activate" || data.name === "tool_deactivate") && typeof data.callId === "string") {
        pending.set(data.callId, data.name);
      }
      continue;
    }
    if (event.type !== "tool/result") continue;
    const data = event.data ?? {};
    const message = data.message ?? {};
    const callName = pending.get(message.toolCallId);
    if (!callName) continue;
    pending.delete(message.toolCallId);
    if (message.isError === true || data.error !== undefined) continue;
    const value = parseResultValue(message.content);
    if (!value || value.ok !== true) continue;
    if (callName === "tool_activate" && Array.isArray(value.activated)) {
      for (const name of value.activated) {
        if (typeof name === "string" && byName.has(name) && !always.has(name)) active.add(name);
      }
    } else if (callName === "tool_deactivate" && Array.isArray(value.deactivated)) {
      for (const name of value.deactivated) {
        if (typeof name === "string") active.delete(name);
      }
    }
  }
  return active;
}

/** Canonical status payload; names are sorted so snapshots are stable. */
export function statusPayload(tools, config, activeSet) {
  const byName = catalogMap(tools);
  const active = new Map([...activeSet].filter((name) => byName.has(name)).map((name) => [name, byName.get(name)]));
  const visible = tools
    .filter((definition) => alwaysVisibleSet(config).has(definition.name) || active.has(definition.name))
    .map((definition) => definition.name)
    .sort();
  const names = [...byName.keys()].sort();
  const hidden = names.filter((name) => !visible.includes(name));
  return {
    ok: true,
    visible,
    visibleCount: visible.length,
    active: [...active.keys()].sort(),
    hiddenCount: hidden.length,
    catalogToolCount: names.length,
    families: familyDirectory(tools, config, activeSet).families,
    budgets: budgetSnapshot(active, config),
    config: {
      coreTools: [...config.coreTools],
      gateSubagents: config.gateSubagents,
      guide: config.guide,
      maxSearchResults: config.maxSearchResults,
      prefetch: config.prefetch,
      prefetchMaxTools: config.prefetchMaxTools,
      prefetchMaxSchemaChars: config.prefetchMaxSchemaChars,
    },
  };
}

export const GATEWAY_META_SET = META_SET;
