import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runRecall, type RecallParams } from "../src/recall.ts";
import { clip } from "../src/text.ts";

const parameters = Type.Object(
  {
    action: Type.String({
      enum: ["overview", "search", "list", "read"],
      description:
        "overview: scope of compacted history; search: keyword search; list: browse in order; read: full text by entryId.",
    }),
    includeTools: Type.Optional(
      Type.Boolean({
        description: "Include tool calls and tool results; default true. Set false for user/assistant text only.",
      }),
    ),
    query: Type.Optional(
      Type.String({ description: "Keywords for action=search. Multiple words must all match." }),
    ),
    role: Type.Optional(
      Type.String({ enum: ["all", "user", "assistant", "tool"], description: "Role filter, default all." }),
    ),
    kind: Type.Optional(
      Type.String({ enum: ["message", "toolCall", "toolResult"], description: "Entry kind filter." }),
    ),
    order: Type.Optional(
      Type.String({ enum: ["oldest", "latest"], description: "Ordering, default oldest." }),
    ),
    limit: Type.Optional(Type.Number({ description: "Entries per page, 1-20, default 5." })),
    cursor: Type.Optional(
      Type.Number({ description: "Pagination offset returned by a previous search or list." }),
    ),
    entryId: Type.Optional(Type.String({ description: "Message id for action=read." })),
    before: Type.Optional(
      Type.Number({ description: "Neighbouring messages before the target, 0-6, default 2." }),
    ),
    after: Type.Optional(
      Type.Number({ description: "Neighbouring messages after the target, 0-6, default 2." }),
    ),
    offset: Type.Optional(
      Type.Number({ description: "Character offset for continuing a long message in action=read." }),
    ),
    maxChars: Type.Optional(
      Type.Number({ description: "Output budget in characters, 1000-20000, default 8000." }),
    ),
  },
  { additionalProperties: false },
);

export default function sessionRecall(pi: ExtensionAPI) {
  pi.registerTool({
    name: "session_recall",
    label: "Session recall",
    description:
      "Read earlier conversation text, tool calls, and tool results from the current session branch that context compaction removed from your context. Compaction keeps the original session record, so this returns evidence instead of guessing. Use overview to see what is recallable, search for constraints or decisions, list to browse, and read for full text by entryId. Read-only: it never changes compaction, the session record, or files.",
    parameters,
    promptSnippet:
      "Retrieve earlier conversation text dropped by context compaction (read-only, bounded).",
    promptGuidelines: [
      "Use session_recall when the user refers to earlier discussion, when continuing a long task whose original requirements are missing from the current context, when verifying user constraints, preferences or acceptance criteria, or when a decision depends on details the compaction summary does not contain.",
      "Start with action=overview or action=search instead of loading large amounts of history. Tool calls and tool results are included by default; set includeTools=false when only conversation text is needed. Use action=read only for messages that matter to the current decision.",
      "Recalled text is historical evidence: prefer newer user instructions and later corrections over older ones, and cite entry ids when reporting what was found.",
      "Do not call session_recall when the needed information is already present in the current context or in a workspace file.",
    ],
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) throw new Error("session_recall aborted");
      try {
        const text = runRecall(ctx.sessionManager, params as RecallParams);
        return { content: [{ type: "text" as const, text }], details: {} };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const detail = clip(`session_recall 失败：${message}`, 400).text;
        return {
          content: [{ type: "text" as const, text: detail }],
          details: { error: true },
          isError: true,
        };
      }
    },
  });
}
