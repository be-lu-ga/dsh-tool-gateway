import {
  META_TOOLS,
  normalizeConfig,
  searchTools,
  planPrefetch,
  planActivation,
  planDeactivation,
  reconstructActive,
  statusPayload,
} from "./src/policy.js";

export const name = "dsh-tool-gateway";
export const inject = ["tools", "agents"];

const OUTPUT_SCHEMA = { type: "object", additionalProperties: true };

function renderJson(_args, value) {
  return [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }];
}

function scopedService(agent, serviceName) {
  return agent?.ctx?.[serviceName] ?? agent?.ctx?.get?.(serviceName);
}

function warn(ctx, message) {
  try {
    ctx?.logger?.warn?.(`[tool-gateway] ${message}`);
  } catch {
    // A diagnostic must never break the host or the agent.
  }
}

function info(ctx, message) {
  try {
    ctx?.logger?.info?.(`[tool-gateway] ${message}`);
  } catch {
    // optional telemetry only
  }
}

/**
 * Mount the gateway. The plugin only considers agents announced after it is
 * applied; already-live sessions are deliberately untouched.
 *
 * Default (`defaultOpen: true`): a new agent keeps its complete tool catalog.
 * Only when an idle user message matches a read-only fast path does the gateway
 * install a host registry for that agent, exposing core + meta tools and the
 * one whitelisted read-only tool. A later idle message that no longer matches
 * releases the host and restores the full catalog.
 *
 * `defaultOpen: false` keeps the Gate 2/3 behaviour: every new agent is gated
 * from creation, with no automatic release.
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  if (!config.enabled) return;

  const state = {
    disposed: false,
    sessions: new Map(),
  };

  function makeHost(rec) {
    const isAllowed = (toolName) =>
      rec.always.has(toolName) || rec.active.has(toolName);
    return {
      register() {
        throw new Error("tool-gateway host registry is read-only");
      },
      include(base) {
        rec.base = base;
        return () => {
          if (rec.base === base) rec.base = undefined;
        };
      },
      get(toolName, scope) {
        if (!isAllowed(toolName)) return undefined;
        return rec.base?.get(toolName, scope);
      },
      getAll(scope) {
        const list = rec.base?.getAll(scope) ?? [];
        return list.filter((definition) => isAllowed(definition.name));
      },
    };
  }

  function initialCatalog(rec) {
    const list = rec.scoped.getAll(rec.agent);
    return new Map(list.map((definition) => [definition.name, definition]));
  }

  function refreshCatalog(rec) {
    try {
      const list = rec.base?.getAll
        ? rec.base.getAll(rec.agent)
        : rec.scoped.getAll(rec.agent);
      if (Array.isArray(list) && list.length > 0) {
        rec.catalog = new Map(list.map((definition) => [definition.name, definition]));
      }
    } catch (error) {
      warn(ctx, `catalog refresh failed for ${rec.id}: ${error?.message ?? String(error)}`);
    }
    return rec.catalog;
  }

  function attachGuide(rec) {
    if (!config.guide) return;
    const systemPrompt = scopedService(rec.agent, "systemPrompt");
    if (!systemPrompt?.section) return;
    const text = config.defaultOpen
      ? [
          "Tool gateway: this session matched a read-only fast path, so only the fixed core tools, the gateway meta tools, and a small auto-activated set of read-only tools are exposed for this request.",
          "Call the visible tools directly. If the task turns out to need another capability, call tool_search (with no arguments for capability families), then tool_activate with exact tool names or families.",
          "Activation takes effect on the next model request, not in the same tool step. Activated tools stay available for this session; call tool_deactivate when no longer needed.",
          "When a later user turn is not a simple read-only task, the gateway releases itself and restores the full tool catalog. Do not assume a hidden tool can be called directly.",
        ].join("\n")
      : [
          "Tool gateway: only the fixed core tools, the gateway meta tools, and tools activated in this session are exposed. Most tools are hidden by default.",
          "When a capability is not visible, call tool_search (with no arguments for capability families), then tool_activate with exact tool names or families.",
          "Activation takes effect on the next model request, not in the same tool step. Activated tools stay available for this session; call tool_deactivate when a family is no longer needed.",
          "When a real user message clearly names one of a few common capabilities (automation, browser, memory, task board, timeline, diagram, research papers, video editing), the gateway pre-activates a small, bounded set of likely tools before the first model request. Call visible tools directly; use tool_search/tool_activate only for capabilities that are still hidden.",
          "Use tool_status to inspect active tools and remaining budget. Do not assume a hidden tool can be called directly.",
        ].join("\n");
    rec.disposeGuide = systemPrompt.section({
      name: "tool-gateway:guide",
      order: 4500,
      interpolate: false,
      text,
    });
  }

  function makeMetaDefinitions(rec) {
    const requireRecord = (exec) => {
      if (rec.disposed || !rec.gated) return false;
      return !exec?.agent?.id || exec.agent.id === rec.id;
    };
    return [
      {
        name: "tool_search",
        description:
          "Search this session's hidden tool catalog. Hidden tools cannot be called until activated. Call with no arguments to list capability families and counts, or pass a short English capability/tool keyword or family to list candidate tools. Core and gateway tools are already visible and are not returned. After finding tools, call tool_activate.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Short English capability or tool keyword, e.g. automation, browser, memory, diagram." },
            family: { type: "string", description: "Exact family from the family directory, e.g. automation, agents, mcp:playwright." },
            limit: { type: "integer", minimum: 1, maximum: 30, description: "Maximum results; capped by the gateway maxSearchResults." },
          },
          additionalProperties: false,
        },
        output: { schema: OUTPUT_SCHEMA, render: renderJson },
        isConcurrencySafe: () => true,
        async execute(args = {}, exec) {
          if (!requireRecord(exec)) return { ok: false, code: "GATE_NOT_ACTIVE", message: "This gateway session is not active." };
          refreshCatalog(rec);
          return searchTools([...rec.catalog.values()], config, rec.active, args ?? {});
        },
      },
      {
        name: "tool_activate",
        description:
          "Activate hidden tools for this session so they appear in the next model request. Accepts exact names and/or capability families from tool_search. The request is atomic: unknown names, unknown families, or exceeding the tool-count/schema-character budget rejects everything. Newly activated tools are not available until the next model request; don't call them in the same step. Activation persists for this session until tool_deactivate.",
        parameters: {
          type: "object",
          properties: {
            names: { type: "array", items: { type: "string" }, description: "Exact hidden tool names to activate." },
            families: { type: "array", items: { type: "string" }, description: "Capability families to activate entirely." },
          },
          additionalProperties: false,
        },
        output: { schema: OUTPUT_SCHEMA, render: renderJson },
        async execute(args = {}, exec) {
          if (!requireRecord(exec)) return { ok: false, code: "GATE_NOT_ACTIVE", message: "This gateway session is not active." };
          refreshCatalog(rec);
          const plan = planActivation([...rec.catalog.values()], config, rec.active, args ?? {});
          if (plan.ok) {
            for (const toolName of plan.activated) rec.active.add(toolName);
          }
          return plan;
        },
      },
      {
        name: "tool_deactivate",
        description:
          "Hide previously activated tools again from the next model request. Only activated tools can be removed; core and gateway tools are always visible. The request is atomic. Use tool_status to see what is active.",
        parameters: {
          type: "object",
          properties: {
            names: { type: "array", items: { type: "string" }, description: "Exact activated tool names to hide again." },
            families: { type: "array", items: { type: "string" }, description: "Hide every active tool in these families." },
          },
          additionalProperties: false,
        },
        output: { schema: OUTPUT_SCHEMA, render: renderJson },
        async execute(args = {}, exec) {
          if (!requireRecord(exec)) return { ok: false, code: "GATE_NOT_ACTIVE", message: "This gateway session is not active." };
          refreshCatalog(rec);
          const plan = planDeactivation([...rec.catalog.values()], config, rec.active, args ?? {});
          if (plan.ok) {
            for (const toolName of plan.deactivated) rec.active.delete(toolName);
          }
          return plan;
        },
      },
      {
        name: "tool_status",
        description:
          "Show this session's gateway state: visible and active tools, hidden tool count, capability families, and remaining activation budgets. Read-only.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        output: { schema: OUTPUT_SCHEMA, render: renderJson },
        isConcurrencySafe: () => true,
        async execute(_args, exec) {
          if (!requireRecord(exec)) return { ok: false, code: "GATE_NOT_ACTIVE", message: "This gateway session is not active." };
          refreshCatalog(rec);
          const status = statusPayload([...rec.catalog.values()], config, rec.active);
          return rec.lastPrefetch ? { ...status, prefetch: rec.lastPrefetch } : status;
        },
      },
    ];
  }

  function extractUserText(message) {
    const parts = Array.isArray(message.content) ? message.content : [];
    return parts
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
  }

  function summarizePlan(plan, seq) {
    return {
      fastPath: plan.fastPath,
      reason: plan.reason,
      triggered: plan.triggered,
      activated: plan.activated.map((item) => item.name),
      skipped: plan.skipped,
      atSeq: seq ?? null,
    };
  }

  function disposeGatewayArtifacts(rec) {
    try {
      rec.disposeHost?.();
    } catch (error) {
      warn(ctx, `host cleanup failed for ${rec.id}: ${error?.message ?? String(error)}`);
    }
    rec.disposeHost = undefined;
    rec.host = undefined;
    for (const dispose of rec.disposeTools.splice(0)) {
      try {
        dispose?.();
      } catch (error) {
        warn(ctx, `meta tool cleanup failed for ${rec.id}: ${error?.message ?? String(error)}`);
      }
    }
    try {
      rec.disposeGuide?.();
    } catch (error) {
      warn(ctx, `guide cleanup failed for ${rec.id}: ${error?.message ?? String(error)}`);
    }
    rec.disposeGuide = undefined;
  }

  /**
   * Install the host registry for one agent. `plan` is the read-only fast-path
   * plan in default-open mode, or null for the gate-all mode. Any failure tears
   * the partial gate down and leaves the agent on its full original catalog.
   */
  function attachGate(rec, plan, label) {
    rec.phase = "attaching";
    try {
      rec.catalog = initialCatalog(rec);
      // This must stay synchronous: the idle inbox event runs in the same turn
      // that captures the tool step for the next model request. Awaiting the
      // session log here let the first request capture the full catalog before
      // setHosts ran (observed in Gate 4: header 1 had 189 tools, header 2 had
      // 23). A fast-path session has never been gated before, so it cannot
      // contain successful activate/deactivate events to replay; gate-all also
      // attaches at creation before any turn exists. Start from an empty log.
      const events = [];
      if (state.disposed || rec.cleanupDone || rec.disposed) return false;
      const definitions = new Map(makeMetaDefinitions(rec).map((definition) => [definition.name, definition]));
      for (const metaName of META_TOOLS) {
        const definition = definitions.get(metaName);
        const dispose = rec.scoped.register(definition);
        if (typeof dispose === "function") rec.disposeTools.push(dispose);
      }
      attachGuide(rec);
      rec.active = reconstructActive(events, [...rec.catalog.values()], config);
      if (plan) {
        for (const item of plan.activated) rec.active.add(item.name);
        rec.lastPrefetch = summarizePlan(plan, label);
      }
      rec.host = makeHost(rec);
      rec.disposeHost = rec.scoped.setHosts(rec.host);
      rec.gated = true;
      rec.phase = "gated";
      info(
        ctx,
        `gated ${rec.subagent ? "subagent" : "session"} ${rec.id}: catalog=${rec.catalog.size}, active=${rec.active.size}, corePresent=${config.coreTools.filter((item) => rec.catalog.has(item)).length}${plan ? `, fastPath=${plan.triggered.map((item) => item.id).join(",")}` : ""}`,
      );
      return true;
    } catch (error) {
      cleanupSession(rec, "attach-failed");
      warn(
        ctx,
        `could not gate agent ${rec.id}; failing open (agent keeps its original tool set): ${error?.stack ?? error?.message ?? String(error)}`,
      );
      return false;
    }
  }

  /**
   * Restore the full catalog for a session that has left the read-only fast
   * path. The gateway's host, meta tools and guide are all removed; the record
   * stays in `full` phase and is never gated again.
   */
  function detachGate(rec, reason) {
    if (!rec.gated) return;
    rec.gated = false;
    rec.phase = "full";
    disposeGatewayArtifacts(rec);
    info(ctx, `gateway released for ${rec.id} (${reason}); full catalog restored`);
  }

  /**
   * Decide tool exposure for an idle user message. Default-open: stay full
   * unless the message hits the read-only fast path, then gate for this turn;
   * a gated session whose next idle message is not a fast path is released.
   * Gate-all mode keeps its old behaviour: the gate is always installed and a
   * message only auto-activates whitelisted read-only tools.
   */
  async function handleIdleUserMessage(rec, message, seq) {
    if (rec.disposed || rec.cleanupDone) return;
    if (message?.source?.kind !== "user") return;
    const userText = extractUserText(message);
    if (!userText.trim()) return;
    refreshCatalog(rec);
    const plan = planPrefetch(userText, [...rec.catalog.values()], config, rec.active);

    if (rec.gated) {
      for (const item of plan.activated) rec.active.add(item.name);
      rec.lastPrefetch = summarizePlan(plan, seq);
      if (plan.activated.length > 0) {
        info(
          ctx,
          `prefetch ${rec.id}: activated=${plan.activated.map((item) => item.name).join(",")} intents=${plan.triggered.map((item) => item.id).join(",")}`,
        );
      }
      if (config.defaultOpen && !plan.fastPath) detachGate(rec, `left-fast-path:${plan.reason}`);
      return;
    }
    if (config.defaultOpen) {
      if (rec.phase !== "open") return;
      if (!config.prefetch) return;
      if (plan.fastPath) {
        // No await before attachGate: setHosts must be installed before this
        // event dispatch returns, or the first request captures the full list.
        attachGate(rec, plan, seq);
      } else {
        rec.lastPrefetch = summarizePlan(plan, seq);
        info(ctx, `gateway stayed open for ${rec.id} (${plan.reason}); full catalog kept`);
      }
    }
  }

  function cleanupSession(rec, reason) {
    if (!rec || rec.cleanupDone) return;
    rec.cleanupDone = true;
    rec.disposed = true;
    disposeGatewayArtifacts(rec);
    state.sessions.delete(rec.id);
    if (reason) info(ctx, `session ${rec.id} cleaned up (${reason})`);
  }

  async function onAgentCreated(payload) {
    const agent = payload?.agent ?? payload;
    if (!agent?.id || !agent.session) return;
    if (state.disposed) return;
    if (state.sessions.has(agent.id)) return;
    const header = agent.session.header ?? {};
    const isSubagent = header.origin === "subagent" || (header.delegationDepth ?? 0) > 0;
    if (isSubagent && !config.gateSubagents) return;

    const scoped = scopedService(agent, "tools");
    if (!scoped?.setHosts || !scoped?.register || !scoped?.getAll) {
      warn(ctx, `agent ${agent.id} has no scoped tools service; leaving it ungated`);
      return;
    }
    const rec = {
      id: agent.id,
      agent,
      scoped,
      base: undefined,
      catalog: new Map(),
      active: new Set(),
      host: undefined,
      disposeHost: undefined,
      disposeTools: [],
      disposeGuide: undefined,
      cleanupDone: false,
      disposed: false,
      gated: false,
      phase: "open",
      subagent: isSubagent,
      always: new Set([...config.coreTools, ...META_TOOLS]),
    };
    state.sessions.set(rec.id, rec);
    if (!config.defaultOpen) {
      await attachGate(rec, null, null);
    } else {
      info(ctx, `watching ${isSubagent ? "subagent" : "session"} ${rec.id}; full catalog kept until a read-only fast path matches`);
    }
  }

  const offCreated = ctx.on("agent/created", onAgentCreated);
  const offDisposed = ctx.on("agent/disposed", (payload) => {
    const agent = payload?.agent ?? payload;
    const rec = state.sessions.get(agent?.id);
    if (rec) cleanupSession(rec, "agent-disposed");
  });
  // `session/event` for a new user message arrives too late to affect the
  // first request's captured tool step. `agent/inbox/inserted` fires while the
  // idle agent is still queuing the message, before its turn captures tools.
  // Only prefetch for an idle agent: queued steering messages must not mutate
  // the tool prefix in the middle of an active turn.
  const offInboxInserted = ctx.on("agent/inbox/inserted", async (payload) => {
    const agent = payload?.agent;
    const rec = state.sessions.get(agent?.id);
    if (!rec || rec.cleanupDone) return;
    if (agent.status !== "idle") return;
    try {
      await handleIdleUserMessage(rec, payload.message, null);
    } catch (error) {
      warn(ctx, `fast-path decision failed for ${rec.id}; leaving tool exposure unchanged: ${error?.message ?? String(error)}`);
    }
  });

  // Cordis disposes plugin-owned effects with the plugin fiber. Registering
  // cleanup as an effect makes disable/uninstall tear down hosts already
  // installed in live agent scopes. The return value is kept for plain
  // callers/tests that invoke apply() without a Cordis context.
  const unload = () => {
    state.disposed = true;
    try {
      offCreated?.();
      offDisposed?.();
      offInboxInserted?.();
    } catch {
      // listener cleanup is best effort during host teardown
    }
    for (const rec of [...state.sessions.values()]) cleanupSession(rec, "plugin-disposed");
  };
  ctx.effect?.(() => unload, "tool-gateway.sessions");
  return unload;
}
