import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { coreOutToAgentMessages, entriesToCoreMessages } from "../src/messages.js";

const RAW_ARGUMENTS_LIMIT = 1048576;

type AgentMessage = SessionMessageEntry["message"];

function msgEntry(id: string, message: object): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-18T00:00:00.000Z",
    message: message as AgentMessage,
  };
}

function assistant(content: object[]): object {
  return {
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "azure-openai-responses",
    model: "synthetic-model",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp: 1,
  };
}

function toolCall(id: string, args: Record<string, unknown>, rawArguments?: string) {
  return {
    type: "toolCall" as const,
    id,
    name: "exec",
    arguments: args,
    ...(rawArguments === undefined ? {} : { rawArguments }),
    thoughtSignature: "synthetic-signature",
    providerMetadata: { synthetic: true },
  };
}

function toolCalls(message: AgentMessage | undefined) {
  assert.ok(message?.role === "assistant");
  return message.content.filter((block) => block.type === "toolCall");
}

function freezeDeep<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) freezeDeep(nested);
    Object.freeze(value);
  }
  return value;
}

function originals(entries: SessionMessageEntry[]): Map<string, AgentMessage> {
  return new Map(entries.map((entry) => [entry.id, entry.message]));
}

test("coreOutToAgentMessages removes oversized malformed rawArguments without changing parsed arguments or failure history", () => {
  const args = { command: "printf synthetic", timeout: 10 };
  const call = toolCall("call_failed", args, "{" + " ".repeat(RAW_ARGUMENTS_LIMIT));
  const thinking = { type: "thinking", thinking: "Synthetic reasoning", thinkingSignature: "opaque" };
  const text = { type: "text", text: "Running a synthetic command" };
  const entries = [
    msgEntry("assistant", assistant([thinking, text, call])),
    msgEntry("result", {
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: "Malformed tool arguments: synthetic execution failure" }],
      isError: true,
      details: { code: "INVALID_ARGUMENTS" },
      timestamp: 2,
    }),
  ];
  const snapshot = structuredClone(entries);
  freezeDeep(entries);
  const cores = entriesToCoreMessages(entries);
  assert.equal(cores[0]!.text, `${text.text}\n${JSON.stringify(args)}`);
  const out = coreOutToAgentMessages(cores, originals(entries));
  const cleanedCall = toolCalls(out[0])[0]!;
  assert.equal(Object.hasOwn(cleanedCall, "rawArguments"), false);
  assert.strictEqual(cleanedCall.arguments, args);
  const { rawArguments: _, ...expectedCall } = call;
  assert.deepEqual(out[0], assistant([thinking, text, expectedCall]));
  assert.ok(out[0]?.role === "assistant");
  assert.strictEqual(out[0].content[0], thinking);
  assert.strictEqual(out[0].content[1], text);
  assert.strictEqual(out[1], entries[1]!.message, "error result is not rewritten as success");
  assert.deepEqual(entries, snapshot, "stored entries remain unchanged");
  assert.deepEqual(coreOutToAgentMessages(cores, originals(entries)), out, "fresh outbound views are stable");
  const cleanedOriginals = new Map([["assistant", out[0]!], ["result", out[1]!]]);
  assert.strictEqual(coreOutToAgentMessages(cores, cleanedOriginals)[0], out[0], "cleanup is idempotent");
});

test("coreOutToAgentMessages preserves healthy rawArguments byte-for-byte at and below the limit", () => {
  const args = { command: "printf synthetic" };
  const raw = '{\n  "command" : "printf synthetic"\n}';
  for (const length of [raw.length, RAW_ARGUMENTS_LIMIT - 1, RAW_ARGUMENTS_LIMIT]) {
    const call = toolCall("call_healthy", args, raw.padEnd(length, " "));
    const entry = msgEntry("assistant", assistant([call]));
    freezeDeep(entry);
    const cores = entriesToCoreMessages([entry]);
    const out = coreOutToAgentMessages(cores, originals([entry]));
    const repeated = coreOutToAgentMessages(cores, originals([entry]));
    assert.strictEqual(out[0], entry.message, `healthy message identity retained at ${length} characters`);
    assert.strictEqual(toolCalls(out[0])[0], call);
    assert.strictEqual(repeated[0], entry.message);
    assert.equal(JSON.stringify(repeated), JSON.stringify(out), "repeated outbound bytes are unchanged");
  }
});

test("coreOutToAgentMessages removes small stale rawArguments when kernel text compacts parsed arguments", () => {
  const call = toolCall("call_compacted", { command: "printf long synthetic text" }, '{ "command": "printf long synthetic text" }');
  const entry = msgEntry("assistant", assistant([call]));
  const snapshot = structuredClone(entry);
  freezeDeep(entry);
  const compactedArgs = { command: "[compacted]" };
  const cores = entriesToCoreMessages([entry]).map((core) => ({
    ...core,
    text: `[m00001] ${JSON.stringify(compactedArgs)}`,
  }));
  const out = coreOutToAgentMessages(cores, originals([entry]));
  const cleanedCall = toolCalls(out[0])[0]!;
  assert.equal(Object.hasOwn(cleanedCall, "rawArguments"), false);
  const { rawArguments: _, ...expectedCall } = call;
  assert.deepEqual(cleanedCall, { ...expectedCall, arguments: compactedArgs });
  assert.deepEqual(entry, snapshot);
  assert.deepEqual(coreOutToAgentMessages(cores, originals([entry])), out);
});

test("coreOutToAgentMessages cleans surviving parallel calls while preserving healthy calls and pruning removed calls", () => {
  const oversized = toolCall("call_oversized", { command: "one" }, " ".repeat(RAW_ARGUMENTS_LIMIT + 1));
  const stale = toolCall("call_stale", { command: "two" }, '{ "command": "two" }');
  const healthy = toolCall("call_healthy", { command: "three" }, '{ "command": "three" }');
  const pruned = toolCall("call_pruned", { command: "four" }, " ".repeat(RAW_ARGUMENTS_LIMIT + 1));
  const thinking = { type: "thinking", thinking: "Synthetic parallel reasoning", thinkingSignature: "opaque" };
  const text = { type: "text", text: "Running synthetic calls" };
  const entries = [
    msgEntry("assistant", assistant([thinking, text, oversized, stale, healthy, pruned])),
    ...[oversized, stale, healthy, pruned].map((call) => msgEntry(`result_${call.id}`, {
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: "text", text: `Synthetic failure for ${call.id}` }],
      isError: true,
      timestamp: 2,
    })),
  ];
  const snapshot = structuredClone(entries);
  freezeDeep(entries);
  const compactedArgs = { command: "[compacted]" };
  const cores = entriesToCoreMessages(entries)
    .filter((core) => core.toolCallId !== pruned.id)
    .map((core) => core.contentType === "tool-call" && core.toolCallId === stale.id
      ? { ...core, text: JSON.stringify(compactedArgs) }
      : core);
  const out = coreOutToAgentMessages(cores, originals(entries));
  const calls = toolCalls(out[0]);
  assert.deepEqual(calls.map((call) => call.id), [oversized.id, stale.id, healthy.id]);
  assert.equal(Object.hasOwn(calls[0]!, "rawArguments"), false);
  assert.equal(Object.hasOwn(calls[1]!, "rawArguments"), false);
  const { rawArguments: _oversizedRaw, ...expectedOversized } = oversized;
  const { rawArguments: _staleRaw, ...expectedStale } = stale;
  assert.deepEqual(out[0], assistant([thinking, text, expectedOversized, { ...expectedStale, arguments: compactedArgs }, healthy]));
  assert.strictEqual(calls[0]!.arguments, oversized.arguments);
  assert.strictEqual(calls[2], healthy);
  assert.ok(out[0]?.role === "assistant");
  assert.strictEqual(out[0].content[0], thinking);
  assert.equal(out.length, 4);
  for (let i = 1; i < out.length; i++) assert.strictEqual(out[i], entries[i]!.message);
  const repeated = coreOutToAgentMessages(cores, originals(entries));
  assert.deepEqual(repeated, out);
  assert.strictEqual(toolCalls(repeated[0])[2], healthy);
  assert.deepEqual(entries, snapshot);
});

test("coreOutToAgentMessages leaves unchanged calls without rawArguments alone", () => {
  const call = toolCall("call_no_raw", { command: "printf synthetic" });
  const entry = msgEntry("assistant", assistant([call]));
  freezeDeep(entry);
  const cores = entriesToCoreMessages([entry]);
  const out = coreOutToAgentMessages(cores, originals([entry]));
  assert.strictEqual(out[0], entry.message);
  assert.strictEqual(toolCalls(out[0])[0], call);
  assert.strictEqual(coreOutToAgentMessages(cores, originals([entry]))[0], entry.message);
});

test("coreOutToAgentMessages does not truncate oversized parsed arguments to meet the raw limit", () => {
  const args = { command: "x".repeat(RAW_ARGUMENTS_LIMIT + 1) };
  for (const raw of [undefined, JSON.stringify(args)]) {
    const call = toolCall("call_large_parsed", args, raw);
    const entry = msgEntry("assistant", assistant([call]));
    const snapshot = structuredClone(entry);
    freezeDeep(entry);
    const cores = entriesToCoreMessages([entry]);
    const out = coreOutToAgentMessages(cores, originals([entry]));
    const cleanedCall = toolCalls(out[0])[0]!;
    assert.strictEqual(cleanedCall.arguments, args);
    assert.ok(JSON.stringify(cleanedCall.arguments).length > RAW_ARGUMENTS_LIMIT, "oversized parsed arguments remain outside this fix");
    assert.equal(Object.hasOwn(cleanedCall, "rawArguments"), false);
    if (raw === undefined) assert.strictEqual(out[0], entry.message);
    assert.deepEqual(entry, snapshot);
  }
});
