import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ASK_INPUT_SCHEMA, ASK_TOOL_DESCRIPTION, ASK_TOOL_NAME, RICH_TOOL_NAME } from "../src/questions.mjs";
import { RICH_DESCRIPTION, RICH_SCHEMA } from "../src/interaction.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, ".picode-plugin/plugin.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const entries = manifest.contributions.entries;
const entry = entries.find(item => item.kind === "ask");
const rich = entries.find(item => item.kind === "toolInteraction");
const page = entries.find(item => item.kind === "ui");

describe("manifest", () => {
  it("keeps an independently granted, distinctly named text-only ask v2 fallback", () => {
    assert.equal(manifest.name, pkg.name);
    assert.equal(manifest.version, pkg.version);
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.equal(manifest.contributions.schemaVersion, 1);
    assert.equal(entries.length, 3);
    assert.notEqual(rich.tool.name, entry.tool.name);
    assert.equal(entry.id, "ask");
    assert.equal(entry.kind, "ask");
    assert.equal(entry.version, 2);
    assert.equal(entry.entry, "src/native.mjs");
    assert.equal(entry.server, undefined);
  });

  it("binds the default tool to exactly one same-package session answer page", () => {
    assert.equal(rich.version, 1);
    assert.equal(rich.tool.name, RICH_TOOL_NAME);
    assert.equal(rich.tool.name, "ask_user_question");
    assert.equal(rich.tool.description, RICH_DESCRIPTION);
    assert.deepEqual(rich.tool.inputSchema, RICH_SCHEMA);
    assert.equal(rich.surfaceId, page.id);
    assert.equal(rich.registeredTool, undefined);
    assert.equal(page.scope, "session");
    assert.equal(page.slot, "session.interaction");
    assert.equal(page.renderer, "page");
    assert.deepEqual(page.capabilities, ["session.toolInteraction.respond", "session.toolInteraction.images"]);
    assert.ok(existsSync(join(ROOT, rich.entry)));
    assert.ok(existsSync(join(ROOT, page.page.entry)));
  });

  it("declares the localized metadata the settings list reads", () => {
    // pi-host reads displayName / displayNameI18n / descriptionI18n off the manifest.
    assert.equal(typeof manifest.displayName, "string");
    assert.ok(manifest.displayName.trim().length > 0);
    for (const key of ["displayNameI18n", "descriptionI18n"]) {
      const map = manifest[key];
      assert.deepEqual(Object.keys(map).sort(), ["en-US", "zh-CN"]);
      for (const value of Object.values(map)) {
        assert.equal(typeof value, "string");
        assert.ok(value.trim().length > 0);
      }
    }
    assert.equal(manifest.descriptionI18n["en-US"], manifest.description);
  });

  it("does not ship an MCP server", () => {
    // ask v2 永不走 MCP 兼容链路：清单里不该再有 server 声明。
    assert.equal(manifest.mcpServers, undefined);
    assert.equal(JSON.stringify(manifest).includes("mcpServers"), false);
  });

  it("keeps the entry inside the packaged plugin root", () => {
    assert.match(entry.entry, /^src\/[A-Za-z0-9_.-]+\.mjs$/);
    assert.ok(existsSync(join(ROOT, entry.entry)));
  });

  it("advertises the same tool name, description and schema the runtime uses", () => {
    assert.equal(entry.tool.name, ASK_TOOL_NAME);
    assert.equal(entry.tool.description, ASK_TOOL_DESCRIPTION);
    assert.deepEqual(entry.tool.inputSchema, ASK_INPUT_SCHEMA);
  });
});