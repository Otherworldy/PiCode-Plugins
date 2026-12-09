#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { createNativeRuntime } from "./native.mjs";
import { richProtocol } from "./interaction.mjs";

export function main() {
  return createNativeRuntime({ protocol: richProtocol });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
