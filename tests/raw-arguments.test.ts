import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { coreOutToAgentMessages, entriesToCoreMessages } from "../src/messages.js";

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

test("coreOutToAgentMessages preserves unchanged rawArguments regardless of size, validity, or absence", () => {
  const args = { command: "printf synthetic" };
  const rawValues = [undefined, '{\n  "command" : "printf synthetic"\n}', '{not json', '{' + " ".repeat(2_000_000)];
  for (const raw of rawValues) {
    const call = toolCall("call_unchanged", args, raw);
    const entry = msgEntry("assistant", assistant([call]));
    const snapshot = structuredClone(entry);
    freezeDeep(entry);
    const cores = entriesToCoreMessages([entry]);
    assert.equal(cores[0]!.text, JSON.stringify(args));
    const out = coreOutToAgentMessages(cores, originals([entry]));
    const repeated = coreOutToAgentMessages(cores, originals([entry]));
    assert.ok(out[0] === entry.message, "unchanged message retains identity even with large or malformed raw bytes");
    assert.strictEqual(toolCalls(out[0])[0], call);
    assert.strictEqual(repeated[0], entry.message);
    assert.equal(JSON.stringify(out), JSON.stringify([snapshot.message]), "raw bytes remain unchanged");
    assert.equal(JSON.stringify(repeated), JSON.stringify(out), "repeated outbound bytes are stable");
    assert.deepEqual(entry, snapshot);
  }
});

test("coreOutToAgentMessages removes stale rawArguments only when kernel text compacts parsed arguments", () => {
  const args = { command: "printf long synthetic text" };
  for (const raw of [undefined, '{ "command": "printf long synthetic text" }']) {
    const call = toolCall("call_compacted", args, raw);
    const thinking = { type: "thinking", thinking: "Synthetic reasoning", thinkingSignature: "opaque" };
    const text = { type: "text", text: "Running a synthetic command" };
    const entries = [
      msgEntry("assistant", assistant([thinking, text, call])),
      msgEntry("result", {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: "Synthetic execution failure" }],
        isError: true,
        details: { code: "INVALID_ARGUMENTS" },
        timestamp: 2,
      }),
    ];
    const snapshot = structuredClone(entries);
    freezeDeep(entries);
    const compactedArgs = { command: "[compacted]" };
    const cores = entriesToCoreMessages(entries).map((core) => core.contentType === "tool-call"
      ? { ...core, text: `[m00001] ${JSON.stringify(compactedArgs)}` }
      : core);
    const out = coreOutToAgentMessages(cores, originals(entries));
    const cleanedCall = toolCalls(out[0])[0]!;
    assert.equal(Object.hasOwn(cleanedCall, "rawArguments"), false);
    const { rawArguments: _, ...expectedCall } = call;
    assert.deepEqual(out[0], assistant([thinking, text, { ...expectedCall, arguments: compactedArgs }]));
    assert.ok(out[0]?.role === "assistant");
    assert.strictEqual(out[0].content[0], thinking);
    assert.strictEqual(out[0].content[1], text);
    assert.strictEqual(out[1], entries[1]!.message, "error result is not rewritten as success");
    assert.deepEqual(entries, snapshot, "stored entries remain unchanged");
    const repeated = coreOutToAgentMessages(cores, originals(entries));
    assert.deepEqual(repeated, out);
    assert.equal(JSON.stringify(repeated), JSON.stringify(out), "repeated outbound bytes are stable");
    const cleanedOriginals = new Map([["assistant", out[0]!], ["result", out[1]!]]);
    assert.strictEqual(coreOutToAgentMessages(cores, cleanedOriginals)[0], out[0], "cleanup is idempotent");
  }
});

test("coreOutToAgentMessages removes stale rawArguments only from compacted surviving parallel calls", () => {
  const stale = toolCall("call_stale", { command: "one" }, '{ "command": "one" }');
  const unchanged = toolCall("call_unchanged", { command: "two" }, "{" + " ".repeat(2_000_000));
  const pruned = toolCall("call_pruned", { command: "three" }, '{ "command": "three" }');
  const thinking = { type: "thinking", thinking: "Synthetic parallel reasoning", thinkingSignature: "opaque" };
  const text = { type: "text", text: "Running synthetic calls" };
  const entries = [
    msgEntry("assistant", assistant([thinking, text, stale, unchanged, pruned])),
    ...[stale, unchanged, pruned].map((call) => msgEntry(`result_${call.id}`, {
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
  assert.deepEqual(calls.map((call) => call.id), [stale.id, unchanged.id]);
  assert.equal(Object.hasOwn(calls[0]!, "rawArguments"), false);
  assert.ok(calls[1] === unchanged, "uncompacted parallel call retains all raw bytes and identity");
  const { rawArguments: _, ...expectedStale } = stale;
  assert.deepEqual(out[0], assistant([thinking, text, { ...expectedStale, arguments: compactedArgs }, unchanged]));
  assert.ok(out[0]?.role === "assistant");
  assert.strictEqual(out[0].content[0], thinking);
  assert.equal(out.length, 3);
  for (let i = 1; i < out.length; i++) assert.strictEqual(out[i], entries[i]!.message);
  const repeated = coreOutToAgentMessages(cores, originals(entries));
  assert.deepEqual(repeated, out);
  assert.equal(JSON.stringify(repeated), JSON.stringify(out), "repeated outbound bytes are stable");
  assert.strictEqual(toolCalls(repeated[0])[1], unchanged);
  assert.deepEqual(entries, snapshot);
});

test("coreOutToAgentMessages preserves original calls when kernel text cannot provide compacted arguments", () => {
  const call = toolCall("call_unparseable", { command: "printf synthetic" }, '{ "command": "printf synthetic" }');
  const entry = msgEntry("assistant", assistant([call]));
  const snapshot = structuredClone(entry);
  freezeDeep(entry);
  for (const text of [undefined, "", "[m00001] not JSON", '[m00001] {"command":']) {
    const cores = entriesToCoreMessages([entry]).map((core) => ({ ...core, text }));
    const out = coreOutToAgentMessages(cores, originals([entry]));
    assert.strictEqual(out[0], entry.message);
    assert.strictEqual(toolCalls(out[0])[0], call);
    assert.strictEqual(coreOutToAgentMessages(cores, originals([entry]))[0], entry.message);
    assert.equal(JSON.stringify(out), JSON.stringify([snapshot.message]));
    assert.deepEqual(entry, snapshot);
  }
});
