import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseConfiguration } from "./config.mjs";

// One user-level configuration shared by every workspace and session.
export function configurationFile() {
  return join(homedir(), ".picode", "orchestrator.json");
}

// 0.2.x stored named presets. Keep the currently effective default as the
// single shared configuration so an upgrade does not silently lose it.
function legacyDefault(data) {
  if (data?.version !== 1 || !data.presets || typeof data.presets !== "object" || Array.isArray(data.presets)) return null;
  return data.defaultName ? data.presets[data.defaultName] : null;
}

export function readConfiguration() {
  let raw;
  try { raw = readFileSync(configurationFile(), "utf8"); }
  catch { return null; }
  try {
    const data = JSON.parse(raw);
    if (data?.version !== 1) return null;
    return parseConfiguration(data.configuration ?? legacyDefault(data));
  } catch {
    return null;
  }
}

// The envelope stays version 1 so installed older builds still parse the file
// and simply ignore the inner version 2 configuration after their own check.
export function writeConfiguration(value) {
  const configuration = parseConfiguration(value);
  if (!configuration) throw Error("无效的 Orchestrator 配置。");
  const file = configurationFile();
  const data = JSON.stringify({ version: 1, configuration }, null, 2);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function clearConfiguration() {
  rmSync(configurationFile(), { force: true });
}

function main(args) {
  const [command, source] = args;
  if (command === "show" && args.length === 1) {
    const configuration = readConfiguration();
    if (!configuration) throw Error("尚未配置 Orchestrator。");
    return console.log(JSON.stringify(configuration, null, 2));
  }
  if (command === "set" && args.length === 2) {
    return writeConfiguration(JSON.parse(readFileSync(source === "-" ? 0 : source, "utf8")));
  }
  if (command === "clear" && args.length === 1) return clearConfiguration();
  throw Error("node src/store.mjs show | set FILE_OR_- | clear");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
