import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getPluginGui } from "@picode/plugin-sdk";
import { registerAcceptance } from "../src/session.ts";

export default function acceptance(pi: ExtensionAPI) {
  const gui = getPluginGui(pi);
  if (gui) registerAcceptance(pi, gui);
}
