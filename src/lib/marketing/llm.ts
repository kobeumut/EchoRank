// Model router for agent calls (design notes: "model router picks the model by task type, risk and cost"
// instead of the user choosing per task). Deterministic: a per-agent override from settings, otherwise the agent's
// preference order, first provider configured for the transport wins. Tests inject their own `MarketingLlm`.
import { askModel, providerConfig, type TransportMode } from "../visibility-providers";
import type { VisibilityModel } from "../visibility-analysis";
import type { CliModels } from "../visibility-cli";
import { AGENT_SPECS, type AgentId } from "./agents";
import type { MarketingSettings } from "./settings";

export type LlmAnswer = { text: string; modelId: string };
/** `attempt` (1-based) and `lastError` let the router move a retried task to another model after a timeout. */
export type CallContext = { attempt?: number; lastError?: string | null };
export interface MarketingLlm {
  complete(agent: AgentId, prompt: string, context?: CallContext): Promise<LlmAnswer>;
}

/** Search-only engine last: it cannot follow the JSON protocol reliably. */
const FALLBACK: VisibilityModel[] = ["claude", "chatgpt", "gemini"];
/** Errors where another model is likely to do better than the same one again. */
const SWITCH_ON = new Set(["timeout", "rate_limited", "provider_error", "unauthorized"]);

/**
 * Agent deliverables (a month of captions, storyboards) are long: the visibility-check budget (LLM_CLI_TIMEOUT_MS,
 * 80 s by default) is too short for them. MARKETING_LLM_TIMEOUT_MS, default 5 minutes, 30 s - 15 min.
 */
export function marketingTimeoutMs() {
  const value = Number(process.env.MARKETING_LLM_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 30_000 && value <= 900_000 ? value : 300_000;
}
/** API output cap for one agent answer (the deliverable plus its JSON envelope). */
export const MARKETING_MAX_OUTPUT_TOKENS = 12_000;

type Route = { provider: VisibilityModel; modelId: string };

/** Every configured provider for the agent, in routing order (pinned model first). */
export function routes(agent: AgentId, settings: Pick<MarketingSettings, "models" | "transport">, cliModels?: CliModels): Route[] {
  const order = [settings.models[agent], ...AGENT_SPECS[agent].models, ...FALLBACK].filter((m): m is VisibilityModel => !!m);
  const out: Route[] = [];
  for (const provider of [...new Set(order)]) {
    try {
      const config = providerConfig(provider, settings.transport as TransportMode, cliModels);
      // CLI ids already read "cli:<name>[:model]"; API ids are the bare model name.
      out.push({ provider, modelId: config.transport === "cli" ? `${provider}:${config.modelId}` : `${provider}:api:${config.modelId}` });
    } catch { /* not configured for this transport */ }
  }
  return out;
}

export function routeModel(agent: AgentId, settings: Pick<MarketingSettings, "models" | "transport">, cliModels?: CliModels, context: CallContext = {}): Route | null {
  const all = routes(agent, settings, cliModels);
  if (!all.length) return null;
  // A pinned model stays pinned; otherwise a retry after a timeout / rate limit moves on to the next configured model.
  const attempt = context.attempt ?? 1;
  if (settings.models[agent] || attempt <= 1 || !SWITCH_ON.has(context.lastError ?? "")) return all[0];
  return all[(attempt - 1) % all.length];
}

/** Providers that could bill an API key for these agents, fallbacks included (used for the API_TOKEN rule). */
export function paidProviders(settings: Pick<MarketingSettings, "models" | "transport">, agents: AgentId[], cliModels?: CliModels): string[] {
  const paid = new Set<string>();
  for (const agent of agents) {
    const all = routes(agent, settings, cliModels);
    for (const route of settings.models[agent] ? all.slice(0, 1) : all) if (route.modelId.split(":")[1] === "api") paid.add(route.provider);
  }
  return [...paid];
}

export class NoModelError extends Error {}

export function providerLlm(settings: Pick<MarketingSettings, "models" | "transport">, cliModels?: CliModels, timeoutMs = marketingTimeoutMs()): MarketingLlm {
  return {
    async complete(agent, prompt, context) {
      const route = routeModel(agent, settings, cliModels, context);
      if (!route) throw new NoModelError("No LLM is configured for the marketing agents");
      const answer = await askModel(route.provider, prompt, settings.transport as TransportMode, { timeoutMs, cliTimeoutMs: timeoutMs, maxOutputTokens: MARKETING_MAX_OUTPUT_TOKENS, cliModels });
      return { text: answer.text, modelId: route.modelId };
    },
  };
}
