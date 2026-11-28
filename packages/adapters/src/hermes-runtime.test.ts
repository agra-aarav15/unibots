import type {
  AgentRunRequest,
  AgentRuntimeEvent,
  AgentToolExecutionResult,
  ConnectorTool,
} from "@unibot/adapter-kit";
import { ModelOutputError, TransientModelError } from "@unibot/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { hermesOptionsFromEnv, resolveAgentRuntimeKind } from "./agent-runtime-factory.js";
import { HERMES_RUNTIME_ID, HermesAgentRuntime } from "./hermes-runtime.js";

const readFile: ConnectorTool = {
  name: "read_file",
  description: "Read a file from the computer.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};

const shell: ConnectorTool = {
  name: "shell",
  description: "Run a command.",
  inputSchema: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
  },
};

const askUser: ConnectorTool = {
  name: "ask_user",
  description: "Ask the person a question.",
  inputSchema: {
    type: "object",
    properties: { question: { type: "string" }, options: { type: "array" } },
  },
};

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    botId: "bot-1",
    threadId: "thread-1",
    runId: "run-1",
    prompt: "What is in a.txt?",
    instructions: "You are a careful workspace bot.",
    history: [{ role: "user", content: "Earlier question" }],
    tools: [readFile],
    model: { provider: "pi", id: "test-model", acceptsImages: true },
    executeTool: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
    ...overrides,
  };
}

function sse(chunks: unknown[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function textChunk(text: string, finish?: string) {
  return {
    choices: [{ delta: { content: text }, ...(finish ? { finish_reason: finish } : {}) }],
  };
}

function toolChunk(
  calls: Array<{ index?: number; id?: string; name?: string; arguments?: string }>,
  finish = "tool_calls",
) {
  return {
    choices: [
      {
        delta: {
          tool_calls: calls.map((call) => ({
            index: call.index ?? 0,
            ...(call.id ? { id: call.id } : {}),
            ...(call.name || call.arguments
              ? {
                  function: {
                    ...(call.name ? { name: call.name } : {}),
                    ...(call.arguments ? { arguments: call.arguments } : {}),
                  },
                }
              : {}),
          })),
        },
        finish_reason: finish,
      },
    ],
  };
}

/** A fetch that records every request and answers from a queue of responses. */
function scriptedFetch(...responses: Array<Response | (() => Response)>) {
  const calls: Array<{
    url: string;
    body: Record<string, unknown>;
    headers: Record<string, string>;
  }> = [];
  let index = 0;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const next = responses[index++];
    if (!next) throw new Error("unexpected fetch");
    return typeof next === "function" ? next() : next;
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

function runtime(fetch: typeof globalThis.fetch) {
  return new HermesAgentRuntime({
    baseUrl: "http://127.0.0.1:8642/v1",
    apiKey: "gateway-key",
    model: "hermes-model",
    fetch,
  });
}

async function collect(
  instance: HermesAgentRuntime,
  input: AgentRunRequest,
): Promise<AgentRuntimeEvent[]> {
  const events: AgentRuntimeEvent[] = [];
  for await (const event of instance.run(input, { userId: "user-1" })) events.push(event);
  return events;
}

describe("Hermes Agent runtime", () => {
  it("streams text, reports usage, and sends the UniBot tools and system prompt", async () => {
    const { fetch, calls } = scriptedFetch(
      sse([
        textChunk("Hello"),
        textChunk(" world", "stop"),
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 } },
      ]),
    );
    const events = await collect(runtime(fetch), request());

    expect(events.filter((event) => event.type === "text").map((event) => event.text)).toEqual([
      "Hello",
      " world",
    ]);
    expect(events.at(-1)).toEqual({ type: "done", text: "Hello world" });
    const usage = events.find((event) => event.type === "usage");
    expect(usage).toMatchObject({
      type: "usage",
      provider: HERMES_RUNTIME_ID,
      inputTokens: 12,
      outputTokens: 2,
      accounted: true,
    });

    expect(calls[0]?.url).toBe("http://127.0.0.1:8642/v1/chat/completions");
    expect(calls[0]?.headers.authorization).toBe("Bearer gateway-key");
    expect(calls[0]?.body.model).toBe("hermes-model");
    const messages = calls[0]?.body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]).toEqual({ role: "system", content: "You are a careful workspace bot." });
    expect(messages.at(-1)).toEqual({ role: "user", content: "What is in a.txt?" });
    const tools = calls[0]?.body.tools as Array<{ function: { name: string } }>;
    expect(tools.map((tool) => tool.function.name)).toEqual(["read_file"]);
  });

  it("executes a tool call and continues the turn with its result", async () => {
    const { fetch, calls } = scriptedFetch(
      sse([toolChunk([{ id: "call_1", name: "read_file", arguments: '{"path":"a.txt"}' }])]),
      sse([textChunk("The file says hi.", "stop")]),
    );
    const executeTool = vi.fn(async (..._args: unknown[]) => ({
      kind: "agent_tool_result",
      content: [{ type: "text", text: "hi" }],
      details: {},
    }));
    const onToolCompleted = vi.fn();
    const events = await collect(
      runtime(fetch),
      request({
        executeTool: executeTool as unknown as AgentRunRequest["executeTool"],
        onToolCompleted,
      }),
    );

    expect(executeTool).toHaveBeenCalledTimes(1);
    const [name, args, executionId] = executeTool.mock.calls[0]!;
    expect(name).toBe("read_file");
    expect(args).toEqual({ path: "a.txt" });
    expect(executionId).toBe(JSON.stringify(["hermes-tool", "main", "call_1"]));
    expect(events).toContainEqual({
      type: "tool",
      name: "read_file",
      args: { path: "a.txt" },
      executionId,
    });
    expect(onToolCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ name: "read_file", executionId }),
    );
    expect(onToolCompleted.mock.calls[0]![0].paused).toBeUndefined();

    const secondMessages = calls[1]?.body.messages as Array<Record<string, unknown>>;
    expect(secondMessages.at(-1)).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "hi",
    });
    expect(events.at(-1)).toEqual({ type: "done", text: "The file says hi." });
  });

  it("pauses on an approval result and resumes the same call from the saved turn", async () => {
    const paused = {
      kind: "agent_tool_result",
      content: [],
      details: { approval: "paused" },
      terminate: true,
    } satisfies AgentToolExecutionResult & { terminate: true };
    const firstExecute = vi.fn(async (..._args: unknown[]) => paused);
    let checkpoint: string | undefined;
    const first = scriptedFetch(
      sse([toolChunk([{ id: "call_9", name: "shell", arguments: '{"command":"ls"}' }])]),
    );
    const events = await collect(
      runtime(first.fetch),
      request({
        tools: [shell],
        executeTool: firstExecute as unknown as AgentRunRequest["executeTool"],
        onCheckpoint: (capture) => {
          checkpoint = capture();
          return Promise.resolve();
        },
      }),
    );

    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(firstExecute).toHaveBeenCalledTimes(1);
    expect(checkpoint).toBeDefined();
    const saved = JSON.parse(checkpoint!) as {
      pendingToolCallId: string;
      provider: string;
      messages: Array<{ role: string }>;
    };
    expect(saved.provider).toBe(HERMES_RUNTIME_ID);
    expect(saved.pendingToolCallId).toBe("call_9");
    expect(saved.messages.some((message) => message.role === "assistant")).toBe(true);

    const resumedExecute = vi.fn(async (..._args: unknown[]) => ({ ok: true }));
    const second = scriptedFetch(sse([textChunk("Listed the files.", "stop")]));
    const resumed = await collect(
      runtime(second.fetch),
      request({
        tools: [shell],
        executeTool: resumedExecute as unknown as AgentRunRequest["executeTool"],
        turnCheckpoint: checkpoint,
      }),
    );

    expect(resumedExecute).toHaveBeenCalledTimes(1);
    expect(resumedExecute.mock.calls[0]![2]).toBe(
      JSON.stringify(["hermes-tool", "main", "call_9"]),
    );
    expect(second.calls).toHaveLength(1);
    const resumedMessages = second.calls[0]?.body.messages as Array<Record<string, unknown>>;
    expect(resumedMessages.at(-1)).toEqual({
      role: "tool",
      tool_call_id: "call_9",
      content: JSON.stringify({ ok: true }),
    });
    expect(resumed.at(-1)).toEqual({ type: "done", text: "Listed the files." });
  });

  it("raises ask_user as a question instead of executing it", async () => {
    const { fetch } = scriptedFetch(
      sse([
        toolChunk([
          {
            id: "call_q",
            name: "ask_user",
            arguments: '{"question":"Which one?","options":["A","B"]}',
          },
        ]),
      ]),
    );
    const executeTool = vi.fn();
    const events = await collect(
      runtime(fetch),
      request({
        tools: [askUser],
        executeTool: executeTool as unknown as AgentRunRequest["executeTool"],
      }),
    );

    expect(executeTool).not.toHaveBeenCalled();
    expect(events).toContainEqual({
      type: "ask",
      text: "Which one?",
      actions: [
        { id: "choice-1", label: "A" },
        { id: "choice-2", label: "B" },
      ],
    });
  });

  it("classifies a rate-limit response as transient", async () => {
    const fetch = vi.fn(async () => new Response("slow down", { status: 429 }));
    await expect(
      collect(runtime(fetch as unknown as typeof globalThis.fetch), request()),
    ).rejects.toBeInstanceOf(TransientModelError);
  });

  it("refuses a length-truncated empty answer", async () => {
    const { fetch } = scriptedFetch(sse([{ choices: [{ delta: {}, finish_reason: "length" }] }]));
    await expect(collect(runtime(fetch), request())).rejects.toBeInstanceOf(ModelOutputError);
  });
});

describe("agent runtime selection", () => {
  it("defaults to Pi and accepts hermes or scripted", () => {
    expect(resolveAgentRuntimeKind({})).toBe("pi");
    expect(resolveAgentRuntimeKind({ AGENT_RUNTIME: " Pi " })).toBe("pi");
    expect(resolveAgentRuntimeKind({ AGENT_RUNTIME: "hermes" })).toBe("hermes");
    expect(resolveAgentRuntimeKind({ AGENT_RUNTIME: "scripted" })).toBe("scripted");
    expect(() => resolveAgentRuntimeKind({ AGENT_RUNTIME: "gpt" })).toThrow("AGENT_RUNTIME");
  });

  it("reads the Hermes gateway settings and requires the URL", () => {
    expect(
      hermesOptionsFromEnv({
        HERMES_API_URL: "http://127.0.0.1:8642/v1",
        HERMES_API_KEY: " key ",
        HERMES_MODEL: " hermes-3 ",
        HERMES_TIMEOUT_MS: "5000",
      }),
    ).toEqual({
      baseUrl: "http://127.0.0.1:8642/v1",
      apiKey: "key",
      model: "hermes-3",
      timeoutMs: 5000,
    });
    expect(() => hermesOptionsFromEnv({})).toThrow("HERMES_API_URL");
  });
});
