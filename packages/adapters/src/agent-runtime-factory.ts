import type { AgentRuntime } from "@unibot/adapter-kit";
import type { HermesAgentRuntimeOptions } from "./hermes-runtime.js";
import { HermesAgentRuntime } from "./hermes-runtime.js";
import { PiAgentRuntime } from "./pi-runtime.js";
import { ScriptedAgentRuntime } from "./scripted-runtime.js";

export type AgentRuntimeKind = "pi" | "hermes" | "scripted";

/**
 * The one place `AGENT_RUNTIME` is interpreted. An unknown value stops startup instead of
 * silently running a different brain than the operator chose.
 */
export function resolveAgentRuntimeKind(
  source: { AGENT_RUNTIME?: string } = process.env,
): AgentRuntimeKind {
  const value = (source.AGENT_RUNTIME ?? "").trim().toLowerCase();
  if (!value || value === "pi") return "pi";
  if (value === "hermes") return "hermes";
  if (value === "scripted") return "scripted";
  throw new Error(`AGENT_RUNTIME must be "pi", "hermes" or "scripted" (got "${value}")`);
}

/** Hermes gateway settings from the environment, shared by the API and worker. */
export function hermesOptionsFromEnv(
  source: {
    HERMES_API_URL?: string;
    HERMES_API_KEY?: string;
    HERMES_MODEL?: string;
    HERMES_TIMEOUT_MS?: string;
  } = process.env,
): HermesAgentRuntimeOptions {
  const baseUrl = source.HERMES_API_URL?.trim() ?? "";
  if (!baseUrl) {
    throw new Error(
      "AGENT_RUNTIME=hermes needs HERMES_API_URL: the Hermes Agent gateway's OpenAI-compatible base URL.",
    );
  }
  const timeout = Number(source.HERMES_TIMEOUT_MS ?? "");
  return {
    baseUrl,
    ...(source.HERMES_API_KEY?.trim() ? { apiKey: source.HERMES_API_KEY.trim() } : {}),
    ...(source.HERMES_MODEL?.trim() ? { model: source.HERMES_MODEL.trim() } : {}),
    ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}),
  };
}

export interface CreateAgentRuntimeInput {
  kind: string;
  /** Pi JSONL session root; pass it only when PI_SESSION_RECORDING is on. */
  piSessionRoot?: string;
  /** Explicit Hermes settings; from the environment when omitted. */
  hermes?: HermesAgentRuntimeOptions;
}

export function createAgentRuntime(input: CreateAgentRuntimeInput): AgentRuntime {
  const kind = resolveAgentRuntimeKind(
    input.kind.trim() ? { AGENT_RUNTIME: input.kind } : process.env,
  );
  switch (kind) {
    case "scripted":
      return new ScriptedAgentRuntime();
    case "hermes":
      return new HermesAgentRuntime(input.hermes ?? hermesOptionsFromEnv());
    case "pi":
      return new PiAgentRuntime({ sessionRoot: input.piSessionRoot });
  }
}
