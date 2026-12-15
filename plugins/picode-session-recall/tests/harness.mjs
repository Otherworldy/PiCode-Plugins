import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";

export function newSession() {
  return SessionManager.inMemory();
}

export function user(session, text) {
  return session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

export function assistant(session, text) {
  return session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "messages",
    provider: "anthropic",
    model: "test-model",
    usage: {},
    stopReason: "stop",
    timestamp: Date.now(),
  });
}

export function toolResult(session, toolName, text) {
  return session.appendMessage({
    role: "toolResult",
    toolCallId: `call-${Math.random().toString(16).slice(2)}`,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.now(),
  });
}

export function compact(session, summary, firstKeptEntryId, tokensBefore = 1000) {
  return session.appendCompaction(summary, firstKeptEntryId, tokensBefore);
}

let cached;

export async function loadTool() {
  if (cached) return cached;
  const mod = await import("../extensions/recall.ts");
  let tool;
  mod.default({ registerTool(definition) { tool = definition; } });
  assert.ok(tool, "extension must register a tool");
  cached = tool;
  return tool;
}

export async function call(tool, session, params) {
  const result = await tool.execute("call-1", params, undefined, undefined, {
    sessionManager: session,
  });
  return {
    text: result.content.map(block => block.text ?? "").join("\n"),
    result,
  };
}

export async function run(session, params) {
  return call(await loadTool(), session, params);
}

export function idsIn(text) {
  return [...text.matchAll(/\[([0-9a-zA-Z]{4,})\]/g)].map(match => match[1]);
}
