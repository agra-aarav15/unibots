import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type {
  AdapterContext,
  AgentInputImage,
  AgentRunRequest,
  AgentRuntime,
  AgentRuntimeEvent,
  AgentSteeringMessage,
  AgentUsage,
} from "@unibot/adapter-kit";
import { ModelAccountError, ModelOutputError, TransientModelError } from "@unibot/adapter-kit";
import { MISSING_TOOL_FINAL_RESPONSE_ERROR, MODEL_OUTPUT_CUT_ERROR } from "@unibot/core";
import { isToolPauseResult } from "./approval-effect.js";
import { assertAllowedOpenAiCompatibleUrl } from "./openai-compatible-url.js";
import { normalizeOpenAiToolParameters } from "./openai-tool-parameters.js";
import { PiAgentRuntime } from "./pi-runtime.js";
import { sanitizeError } from "./pi-runtime-errors.js";
import { conversationSessionId } from "./pi-runtime-stream.js";
import {
  maxToolCallsPerTurn,
  namedAgentTools,
  prepareAgentToolArguments,
  serializeToolResult,
} from "./pi-runtime-tools.js";
import {
  restoreTurnCheckpoint,
  serializeTurnCheckpoint,
  unresolvedTurnCheckpointCalls,
} from "./turn-checkpoint.js";

/**
 * Hermes Agent's OpenAI-compatible gateway as a UniBot runtime.
 *
 * Hermes runs the agent loop; UniBot keeps the tools, approvals, tickets, payments, computer and
 * row-level security. Every tool call the gateway asks for is executed through the same
 * `executeTool` path Pi uses, so an approval pauses the run and the approved effect replays on
 * resume exactly as it does under Pi.
 */

export const HERMES_RUNTIME_ID = "hermes";
/** Provider label recorded on checkpoints and usage rows. */
export const HERMES_PROVIDER_ID = "hermes";

/** A gateway that has not answered in this long is treated as unavailable. */
export const DEFAULT_HERMES_TIMEOUT_MS = 15 * 60_000;
/** Hard stop for a model that keeps calling tools without ever answering. */
const MAX_TURN_ROUNDS = 100;

export interface HermesAgentRuntimeOptions {
  /** Base URL of the Hermes gateway's OpenAI-compatible API, ending in `/v1` by convention. */
  baseUrl: string;
  /** Bearer token the gateway expects. Omit for a loopback gateway with auth off. */
  apiKey?: string;
  /** Model name sent to the gateway. Defaults to the bot's resolved model id. */
  model?: string;
  timeoutMs?: number;
  /** Test transport; production uses the global fetch. */
  fetch?: typeof globalThis.fetch;
}

export class HermesAgentRuntime implements AgentRuntime {
  private readonly baseUrl: URL;
  private readonly apiKey: string | undefined;
  private readonly model: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  /**
   * Single-shot model calls that name their own connection — memory curation, the safety
   * reviewer, speech summaries, the group-chat judge — are not agent turns. They stay on the
   * model transport they selected instead of being routed through an agent gateway.
   */
  private readonly plainModel = new PiAgentRuntime();
  private readonly running = new Map<
    string,
    { controller: AbortController; work: Promise<void> }
  >();

  constructor(options: HermesAgentRuntimeOptions) {
    if (!options.baseUrl.trim()) {
      throw new Error("HERMES_API_URL is required when AGENT_RUNTIME=hermes");
    }
    this.baseUrl = assertAllowedOpenAiCompatibleUrl(options.baseUrl, {
      allowPrivate: true,
      allowPublic: true,
    });
    this.apiKey = options.apiKey?.trim() || undefined;
    this.model = options.model?.trim() || undefined;
    this.timeoutMs =
      options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_HERMES_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  describe() {
    return {
      id: HERMES_RUNTIME_ID,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        streaming: true,
        compaction: false,
        tools: true,
        scripted: false,
      },
    };
  }

  async abort(runId: string): Promise<void> {
    const active = this.running.get(runId);
    active?.controller.abort();
    await active?.work;
    await this.plainModel.abort(runId).catch(() => undefined);
  }

  run(
    request: AgentRunRequest,
    context?: Partial<AdapterContext>,
  ): AsyncIterableIterator<AgentRuntimeEvent> {
    if (!request.executeTool && request.tools.length === 0) {
      return this.plainModel.run(request, context);
    }
    const controller = new AbortController();
    const queue = createEventQueue();
    const work = this.runTurn(request, controller, context, queue).finally(() => queue.close());
    const active = { controller, work };
    this.running.set(request.runId, active);
    const events = queue.iterate();
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: () => events.next(),
      return: () => {
        controller.abort();
        return events.return(undefined);
      },
      throw: (error) => {
        controller.abort();
        return events.throw(error);
      },
    };
  }

  private async runTurn(
    request: AgentRunRequest,
    controller: AbortController,
    context: Partial<AdapterContext> | undefined,
    queue: EventQueue,
  ): Promise<void> {
    const signal = context?.signal
      ? AbortSignal.any([controller.signal, context.signal])
      : controller.signal;
    const tools = namedAgentTools(request.tools);
    const byExposedName = new Map(tools.map(({ tool, name }) => [name, tool]));
    const toolNamesById = new Map<string, string>();
    const seenSteeringIds: string[] = [];
    const budget = maxToolCallsPerTurn();
    let messages: OpenAiMessage[] = [];
    let streamed = "";
    let toolCalls = 0;
    let toolWorkPendingFinal = false;
    let pausePending = false;
    let thinking = false;

    const setThinking = (active: boolean) => {
      const next = active && !signal.aborted;
      if (thinking === next) return;
      thinking = next;
      queue.push({ type: "thinking", active: next });
    };

    const steeringMessages = async (): Promise<void> => {
      if (!request.claimSteering) return;
      const steering = await request.claimSteering([...seenSteeringIds]);
      if (steering.length === 0) return;
      for (const item of steering) {
        seenSteeringIds.push(item.id);
        messages.push(userMessage(steeringText(item), undefined, request.model.acceptsImages));
      }
      queue.push({
        type: "steered",
        fromRunUser: steering.some((item) => item.origin === "user"),
      });
    };

    const registerCheckpoint = (wireId: string, executionId: string) => {
      if (!request.onCheckpoint) return;
      request.onCheckpoint(
        () =>
          serializeTurnCheckpoint({
            version: 1,
            provider: HERMES_PROVIDER_ID,
            model: request.model.id,
            systemPrompt: request.instructions,
            pendingToolCallId: wireId,
            executionMode: "sequential",
            messages: toPiMessages(messages, toolNamesById),
          }),
        executionId,
      );
    };

    const runToolCall = async (
      name: string,
      args: Record<string, unknown>,
      wireId: string,
      resume: { text: string } | undefined,
    ): Promise<{ paused: boolean; terminate: boolean; text: string; images: ToolImage[] }> => {
      const tool = byExposedName.get(name);
      const executionId = JSON.stringify(["hermes-tool", "main", wireId]);
      const startedAt = Date.now();
      queue.push({ type: "tool", name: tool?.name ?? name, args, executionId });
      registerCheckpoint(wireId, executionId);
      const finish = (outcome: {
        result?: unknown;
        error?: unknown;
        paused: boolean;
        text: string;
        images: ToolImage[];
      }) => {
        void Promise.resolve(
          request.onToolCompleted?.({
            name: tool?.name ?? name,
            executionId,
            durationMs: Math.max(0, Date.now() - startedAt),
            ...(outcome.result === undefined ? {} : { result: outcome.result }),
            ...(outcome.error === undefined ? {} : { error: outcome.error }),
            ...(outcome.paused ? { paused: true } : {}),
          }),
        ).catch(() => undefined);
        return {
          paused: outcome.paused,
          terminate: false,
          text: outcome.text,
          images: outcome.images,
        };
      };

      if (resume) return finish({ paused: false, text: resume.text, images: [] });
      if (!tool) {
        return finish({
          paused: false,
          text: JSON.stringify({ error: `Unknown tool ${name}.` }),
          images: [],
        });
      }
      // A question or a screen hand-off is not a connector call: the runtime raises it, the
      // executor pauses the run, and the person's answer comes back as the tool result.
      if (tool.name === "request_takeover") {
        const reason = String(args.reason ?? "I need you on the screen.");
        queue.push({
          type: "takeover",
          ...(request.onCheckpoint ? { executionId } : {}),
          reason,
        });
        return {
          ...finish({
            result: { content: [], details: args, terminate: true },
            paused: true,
            text: "Takeover requested.",
            images: [],
          }),
          terminate: true,
        };
      }
      if (tool.name === "ask_user") {
        const options = Array.isArray(args.options)
          ? args.options.map((item) => String(item).trim())
          : [];
        if (
          options.length < 2 ||
          options.length > 4 ||
          options.some((option) => option.length === 0 || option.length > 80) ||
          new Set(options).size !== options.length
        ) {
          return finish({
            paused: false,
            text: JSON.stringify({
              error: "ask_user requires two to four unique, non-empty options",
            }),
            images: [],
          });
        }
        const text = String(args.question ?? "What should I use?");
        queue.push({
          type: "ask",
          ...(request.onCheckpoint ? { executionId } : {}),
          text,
          actions: options.map((label, index) => ({ id: `choice-${index + 1}`, label })),
        });
        return {
          ...finish({
            result: { content: [], details: args, terminate: true },
            paused: true,
            text: "Waiting for the user's choice.",
            images: [],
          }),
          terminate: true,
        };
      }
      try {
        const prepared = prepareAgentToolArguments(tool, args);
        const result = await request.executeTool?.(tool.name, prepared, executionId, tool.route);
        if (result === undefined) {
          return finish({
            paused: false,
            text: JSON.stringify({ error: `${tool.name} is unavailable without an executor.` }),
            images: [],
          });
        }
        const paused = isToolPauseResult(result);
        const converted = toolResultContent(result, request.contextStrategy, tool.name, prepared);
        const outcome = finish({
          result,
          paused,
          text: converted.text,
          images: converted.images,
        });
        return { ...outcome, terminate: Boolean((result as { terminate?: unknown }).terminate) };
      } catch (error) {
        return finish({
          error,
          paused: false,
          text: JSON.stringify({
            error: sanitizeError(error instanceof Error ? error.message : String(error)),
          }),
          images: [],
        });
      }
    };

    try {
      // A resumed turn continues from the saved transcript instead of starting over: the
      // unresolved call is executed here, so an approved effect replays with the same key.
      if (request.turnCheckpoint) {
        let restored: ReturnType<typeof restoreTurnCheckpoint>;
        try {
          restored = restoreTurnCheckpoint(request.turnCheckpoint, {
            provider: HERMES_PROVIDER_ID,
            id: request.model.id,
          });
        } catch (error) {
          throw new Error(
            `The saved turn cannot be resumed with Hermes Agent: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        messages = fromPiMessages(restored.messages, restored.systemPrompt);
        const unresolved = unresolvedTurnCheckpointCalls(restored.messages);
        const pendingText = textFromToolResult(request.resumeToolResult);
        for (const call of unresolved) {
          if (signal.aborted) return;
          const interaction =
            call.id === restored.pendingToolCallId &&
            (call.name === "ask_user" || call.name === "request_takeover");
          const outcome = await runToolCall(
            call.name,
            (call.arguments ?? {}) as Record<string, unknown>,
            call.id,
            interaction ? { text: pendingText ?? request.prompt } : undefined,
          );
          messages.push(toolMessage(call.id, outcome.text));
          if (outcome.paused) {
            pausePending = true;
            return;
          }
          toolCalls += 1;
          if (budget > 0 && toolCalls >= budget) break;
          if (outcome.terminate) break;
        }
        if (pausePending) return;
      } else {
        messages = [
          ...(request.instructions.trim()
            ? [{ role: "system", content: request.instructions } satisfies OpenAiMessage]
            : []),
          ...request.history.map(
            (message) => ({ role: message.role, content: message.content }) satisfies OpenAiMessage,
          ),
          userMessage(request.prompt, request.currentTurnImages, request.model.acceptsImages),
        ];
      }

      for (let round = 0; round < MAX_TURN_ROUNDS; round += 1) {
        if (signal.aborted) return;
        await steeringMessages();
        if (streamed.trim() && round > 0) queue.push({ type: "turn" });
        setThinking(false);
        const completion = await this.complete(request, messages, tools, signal, queue);
        setThinking(false);
        streamed += completion.text;
        if (completion.usage) await emitUsage(request, completion.usage, queue);

        messages.push({
          role: "assistant",
          content: completion.text || null,
          ...(completion.toolCalls.length ? { tool_calls: completion.toolCalls } : {}),
        });
        if (completion.lengthCut && !completion.text.trim() && !completion.toolCalls.length) {
          throw new ModelOutputError(MODEL_OUTPUT_CUT_ERROR);
        }
        if (completion.toolCalls.length === 0) {
          if (!completion.text.trim() && !request.allowSilentEmpty) {
            if (toolWorkPendingFinal) throw new ModelOutputError(MISSING_TOOL_FINAL_RESPONSE_ERROR);
            const fallback = request.emptyResponseText?.trim() || "No response. Try again.";
            streamed = streamed || fallback;
            queue.push({ type: "text", text: fallback });
          }
          queue.push(streamed.trim() ? { type: "done", text: streamed } : { type: "done" });
          return;
        }

        toolWorkPendingFinal = true;
        const roundImages: ToolImage[] = [];
        let stopped = false;
        let budgetExceeded = false;
        for (const call of completion.toolCalls) {
          if (signal.aborted) return;
          const exposedName = call.function.name;
          const name = exposedName;
          toolNamesById.set(call.id, name);
          const args = parseToolArguments(call.function.arguments);
          if (!args) {
            const errorText = JSON.stringify({
              error: "Tool arguments were not valid JSON. Call the tool again with valid JSON.",
            });
            messages.push(toolMessage(call.id, errorText));
            continue;
          }
          if (budget > 0 && toolCalls >= budget) {
            messages.push(
              toolMessage(call.id, JSON.stringify({ error: "Skipped: tool-call limit reached." })),
            );
            budgetExceeded = true;
            stopped = true;
            continue;
          }
          const outcome = await runToolCall(name, args, call.id, undefined);
          messages.push(toolMessage(call.id, outcome.text));
          roundImages.push(...outcome.images);
          toolCalls += 1;
          if (outcome.paused) {
            pausePending = true;
            stopped = true;
            break;
          }
          if (outcome.terminate) {
            stopped = true;
            break;
          }
        }
        if (pausePending) return;
        if (roundImages.length && acceptsImages(request)) {
          messages.push(imageUserMessage(roundImages));
        }
        if (stopped) {
          if (budgetExceeded) {
            queue.push({
              type: "text",
              text: "\n\nThe tool-call limit for this turn was reached.",
            });
          }
          queue.push(streamed.trim() ? { type: "done", text: streamed } : { type: "done" });
          return;
        }
      }
      throw new Error("Hermes Agent kept calling tools without finishing this turn.");
    } catch (error) {
      if (signal.aborted) return;
      spanFailure(queue, error);
    } finally {
      setThinking(false);
    }
  }

  /**
   * One streaming chat-completions call. Returns the accumulated text and tool calls; events for
   * text, reasoning lifecycle and usage are pushed as they arrive.
   */
  private async complete(
    request: AgentRunRequest,
    messages: OpenAiMessage[],
    tools: ReturnType<typeof namedAgentTools>,
    signal: AbortSignal,
    queue: EventQueue,
  ): Promise<{
    text: string;
    toolCalls: OpenAiToolCall[];
    usage?: AgentUsage;
    lengthCut: boolean;
  }> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    let response: Response;
    try {
      response = await this.fetchImpl(this.completionsUrl(), {
        method: "POST",
        headers: this.headers(request),
        body: JSON.stringify({
          model: this.model ?? request.model.id,
          messages,
          stream: true,
          ...(tools.length
            ? {
                tools: tools.map(({ tool, name }) => ({
                  type: "function",
                  function: {
                    name,
                    description: tool.description,
                    parameters: normalizeOpenAiToolParameters(tool.inputSchema),
                  },
                })),
                tool_choice: "auto",
              }
            : {}),
          ...(request.model.maxTokens ? { max_tokens: request.model.maxTokens } : {}),
        }),
        signal: combined,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      if (timeout.aborted) {
        throw new TransientModelError(
          `Hermes Agent did not answer within ${Math.round(this.timeoutMs / 1000)} seconds.`,
        );
      }
      throw new TransientModelError(
        sanitizeError(
          `Could not reach Hermes Agent at ${this.baseUrl.origin}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      );
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw hermesHttpError(response.status, body);
    }
    if (!response.body) throw new TransientModelError("Hermes Agent returned no response body.");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const pending = new Map<number, { id: string; name: string; arguments: string }>();
    let buffer = "";
    let text = "";
    let finish = "";
    let usage: AgentUsage | undefined;
    let reasoning = false;

    const handlePayload = (payload: string) => {
      const trimmed = payload.trim();
      if (!trimmed || trimmed === "[DONE]") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      const record = parsed as {
        error?: { message?: unknown } | string;
        usage?: Record<string, unknown>;
        choices?: Array<{
          finish_reason?: unknown;
          delta?: {
            content?: unknown;
            reasoning_content?: unknown;
            reasoning?: unknown;
            tool_calls?: Array<{
              index?: unknown;
              id?: unknown;
              function?: { name?: unknown; arguments?: unknown };
            }>;
          };
        }>;
      };
      if (record.error) {
        const message =
          typeof record.error === "string"
            ? record.error
            : String(record.error.message ?? "Hermes Agent returned an error");
        throw new TransientModelError(sanitizeError(message));
      }
      if (record.usage) usage = mergeUsage(usage, record.usage);
      const choice = record.choices?.[0];
      if (!choice) return;
      const delta = choice.delta ?? {};
      const content = contentText(delta.content);
      if (content) {
        text += content;
        queue.push({ type: "text", text: content });
      }
      const reasoningDelta = contentText(delta.reasoning_content ?? delta.reasoning);
      if (reasoningDelta && !reasoning) {
        reasoning = true;
        queue.push({ type: "thinking", active: true });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const [position, part] of delta.tool_calls.entries()) {
          const index = typeof part.index === "number" ? part.index : position;
          const current = pending.get(index) ?? { id: "", name: "", arguments: "" };
          if (typeof part.id === "string" && part.id) current.id = part.id;
          if (typeof part.function?.name === "string" && part.function.name)
            current.name = part.function.name;
          if (typeof part.function?.arguments === "string")
            current.arguments += part.function.arguments;
          pending.set(index, current);
        }
      }
      if (typeof choice.finish_reason === "string") finish = choice.finish_reason;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data:")) continue;
            handlePayload(line.slice("data:".length));
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
      if (buffer.trim()) {
        for (const line of buffer.split("\n")) {
          if (line.startsWith("data:")) handlePayload(line.slice("data:".length));
        }
      }
    } finally {
      if (reasoning) queue.push({ type: "thinking", active: false });
      reader.releaseLock?.();
    }

    const toolCalls = [...pending.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, call]) => ({
        id: call.id || `${request.runId}:tool:${index}`,
        type: "function" as const,
        function: { name: call.name, arguments: call.arguments || "{}" },
      }))
      .filter((call) => call.function.name);

    return { text, toolCalls, ...(usage ? { usage } : {}), lengthCut: finish === "length" };
  }

  private completionsUrl(): URL {
    const base = this.baseUrl.toString().replace(/\/+$/, "");
    return new URL(`${base}/chat/completions`);
  }

  private headers(request: AgentRunRequest): Record<string, string> {
    return {
      "content-type": "application/json",
      accept: "text/event-stream",
      "x-hermes-session-id": conversationSessionId(request.threadId, request.botId),
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
    };
  }
}

interface EventQueue {
  push(event: AgentRuntimeEvent): void;
  fail(error: unknown): void;
  close(): void;
  iterate(): AsyncGenerator<AgentRuntimeEvent>;
}

function createEventQueue(): EventQueue {
  const events: AgentRuntimeEvent[] = [];
  let failure: { error: unknown } | undefined;
  let closed = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };
  return {
    push(event) {
      if (closed) return;
      events.push(event);
      notify();
    },
    fail(error) {
      if (closed) return;
      failure = { error };
      notify();
    },
    close() {
      closed = true;
      notify();
    },
    async *iterate() {
      while (true) {
        if (failure) throw failure.error;
        const next = events.shift();
        if (next) {
          yield next;
          continue;
        }
        if (closed) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}

type OpenAiToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type OpenAiContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

type OpenAiMessage =
  | { role: "system" | "user"; content: string | OpenAiContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: OpenAiToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

type ToolImage = { mimeType: string; data: string };

function userMessage(
  prompt: string,
  images: AgentInputImage[] | undefined,
  acceptsImages: boolean | undefined,
): OpenAiMessage {
  const usable = acceptsImages === false ? [] : (images ?? []);
  if (usable.length === 0) return { role: "user", content: prompt };
  const parts: OpenAiContentPart[] = [{ type: "text", text: prompt }];
  for (const image of usable) {
    parts.push({
      type: "image_url",
      image_url: {
        url: `data:${image.mimeType};base64,${Buffer.from(image.data).toString("base64")}`,
      },
    });
  }
  return { role: "user", content: parts };
}

function imageUserMessage(images: ToolImage[]): OpenAiMessage {
  return {
    role: "user",
    content: [
      { type: "text", text: "Images returned by the tools above:" },
      ...images.map(
        (image) =>
          ({
            type: "image_url",
            image_url: { url: `data:${image.mimeType};base64,${image.data}` },
          }) satisfies OpenAiContentPart,
      ),
    ],
  };
}

function acceptsImages(request: AgentRunRequest): boolean {
  return request.model.acceptsImages !== false;
}

function steeringText(item: AgentSteeringMessage): string {
  return item.origin === "user" || item.origin === undefined
    ? item.text
    : `[${item.origin}] ${item.text}`;
}

function toolMessage(toolCallId: string, content: string): OpenAiMessage {
  return { role: "tool", tool_call_id: toolCallId, content };
}

function textFromToolResult(result: AgentRunRequest["resumeToolResult"]): string | undefined {
  if (!result) return undefined;
  const text = result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
    .trim();
  return text || undefined;
}

/** Convert a tool's value into the text the model sees and any images for a follow-up turn. */
function toolResultContent(
  result: unknown,
  strategy: AgentRunRequest["contextStrategy"],
  name: string,
  args: Record<string, unknown>,
): { text: string; images: ToolImage[] } {
  if (
    result &&
    typeof result === "object" &&
    (result as { kind?: unknown }).kind === "agent_tool_result" &&
    Array.isArray((result as { content?: unknown }).content)
  ) {
    const blocks = (
      result as {
        content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      }
    ).content;
    const text = blocks
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .filter(Boolean)
      .join("\n");
    const images = blocks
      .filter((block) => block.type === "image" && block.data)
      .map((block) => ({ mimeType: block.mimeType ?? "image/png", data: block.data! }));
    return { text: text || "ok", images };
  }
  return { text: serializeToolResult(result, strategy, name, args), images: [] };
}

function parseToolArguments(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text")
        return String((part as { text?: unknown }).text ?? "");
      return "";
    })
    .join("");
}

function mergeUsage(current: AgentUsage | undefined, raw: Record<string, unknown>): AgentUsage {
  const number = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  return {
    ...current,
    inputTokens: number(raw.prompt_tokens) ?? current?.inputTokens ?? null,
    outputTokens: number(raw.completion_tokens) ?? current?.outputTokens ?? null,
    totalTokens: number(raw.total_tokens) ?? current?.totalTokens ?? null,
    costUsd: current?.costUsd ?? null,
    costSource: current?.costSource ?? null,
  };
}

async function emitUsage(
  request: AgentRunRequest,
  usage: AgentUsage,
  queue: EventQueue,
): Promise<void> {
  const event = {
    type: "usage" as const,
    provider: HERMES_PROVIDER_ID,
    model: request.model.id,
    operationKind: request.usageOperationKind ?? "answer",
    ...usage,
  };
  await request.onUsage?.(event);
  queue.push({ ...event, accounted: true });
}

function hermesHttpError(status: number, body: string): Error {
  const detail = sanitizeError(body).replace(/\s+/g, " ").trim().slice(0, 500);
  const message = `Hermes Agent rejected the request (${status})${detail ? `: ${detail}` : "."}`;
  if (status === 401 || status === 403) return new ModelAccountError(message);
  if (status === 408 || status === 429 || status >= 500) return new TransientModelError(message);
  return new Error(message);
}

function spanFailure(queue: EventQueue, error: unknown): void {
  const message = sanitizeError(error instanceof Error ? error.message : String(error));
  queue.fail(
    error instanceof TransientModelError
      ? new TransientModelError(message)
      : error instanceof ModelAccountError
        ? new ModelAccountError(message)
        : error instanceof ModelOutputError
          ? new ModelOutputError(message)
          : new Error(message),
  );
}

/** The saved Pi-shaped transcript this runtime stores is rebuilt from the OpenAI messages. */
function toPiMessages(messages: OpenAiMessage[], toolNamesById: Map<string, string>): Message[] {
  const converted: Message[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      converted.push({
        role: "user",
        content: contentText(message.content),
        timestamp: Date.now(),
      } as Message);
      continue;
    }
    if (message.role === "assistant") {
      const content: Array<
        | { type: "text"; text: string }
        | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
      > = [];
      if (message.content) content.push({ type: "text", text: message.content });
      for (const call of message.tool_calls ?? []) {
        content.push({
          type: "toolCall",
          id: call.id,
          name: call.function.name,
          arguments: parseToolArguments(call.function.arguments) ?? {},
        });
      }
      converted.push({
        role: "assistant",
        content,
        stopReason: message.tool_calls?.length ? "toolUse" : "stop",
        timestamp: Date.now(),
      } as Message);
      continue;
    }
    if (message.role !== "tool") continue;
    converted.push({
      role: "toolResult",
      toolCallId: message.tool_call_id,
      toolName: toolNamesById.get(message.tool_call_id) ?? "unknown",
      content: [{ type: "text", text: message.content }],
      isError: false,
      timestamp: Date.now(),
    } as Message);
  }
  return converted;
}

function fromPiMessages(messages: Message[], systemPrompt: string): OpenAiMessage[] {
  const converted: OpenAiMessage[] = systemPrompt.trim()
    ? [{ role: "system", content: systemPrompt }]
    : [];
  for (const message of messages) {
    if (message.role === "user") {
      converted.push({ role: "user", content: contentText(message.content) });
      continue;
    }
    if (message.role === "assistant") {
      const text = message.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("");
      const calls = message.content
        .filter((part): part is ToolCall => part.type === "toolCall")
        .map((call) => ({
          id: call.id,
          type: "function" as const,
          function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
        }));
      converted.push({
        role: "assistant",
        content: text || null,
        ...(calls.length ? { tool_calls: calls } : {}),
      });
      continue;
    }
    if (message.role !== "toolResult") continue;
    converted.push({
      role: "tool",
      tool_call_id: message.toolCallId,
      content: message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
    });
  }
  return converted;
}
