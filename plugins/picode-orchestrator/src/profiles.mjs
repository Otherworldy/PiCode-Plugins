import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseConfiguration } from "./config.mjs";

const file = join(homedir(), ".picode", "orchestrator.json");

function checkName(name) {
  if (typeof name !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(name) || name !== name.trim()) {
    throw Error("预设名称须以字母或数字开头，最多 64 个字符，可含空格、点、下划线和短横线。");
  }
}

function validate(value) {
  const config = parseConfiguration(value);
  if (!config) throw Error("无效的 Orchestrator v1 配置。");
  return config;
}

function readProfiles() {
  const presets = new Map();
  let raw;
  try { raw = readFileSync(file, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return { presets };
    throw error;
  }
  const data = JSON.parse(raw);
  if (data?.version !== 1 || !data.presets || typeof data.presets !== "object" || Array.isArray(data.presets)) {
    throw Error("无效的预设文件。");
  }
  for (const [name, value] of Object.entries(data.presets)) {
    checkName(name);
    presets.set(name, validate(value));
  }
  if (data.defaultName !== undefined && !presets.has(data.defaultName)) throw Error("默认预设不存在。");
  return { presets, defaultName: data.defaultName };
}

// A missing or damaged user file must not prevent manual configuration.
export function loadProfiles() {
  try { return readProfiles(); }
  catch { return { presets: new Map() }; }
}

export function loadDefaultConfiguration() {
  const { presets, defaultName } = loadProfiles();
  return presets.get(defaultName) ?? null;
}

function saveProfiles(presets, defaultName) {
  const data = JSON.stringify({ version: 1, presets: Object.fromEntries(presets), defaultName }, null, 2);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function main(args) {
  const [command, name, source] = args;
  const { presets, defaultName } = readProfiles();
  if (command === "list" && args.length === 1) {
    for (const key of presets.keys()) console.log(key === defaultName ? "*" : "-", key);
    return;
  }
  if (command === "clear-default" && args.length === 1) return saveProfiles(presets);
  if (command === "save" && args.length === 3) {
    checkName(name);
    presets.set(name, validate(JSON.parse(readFileSync(source === "-" ? 0 : source, "utf8"))));
    return saveProfiles(presets, defaultName);
  }
  if (["show", "default", "delete"].includes(command) && args.length === 2) {
    if (!presets.has(name)) throw Error("预设不存在。");
    if (command === "show") return console.log(JSON.stringify(presets.get(name), null, 2));
    if (command === "default") return saveProfiles(presets, name);
    presets.delete(name);
    return saveProfiles(presets, name === defaultName ? undefined : defaultName);
  }
  throw Error("node src/profiles.mjs list | save NAME FILE_OR_- | show NAME | default NAME | clear-default | delete NAME");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
