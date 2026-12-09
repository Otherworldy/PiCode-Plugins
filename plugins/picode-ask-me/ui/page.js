import {
  connectPage,
  PLUGIN_TOOL_INTERACTION_RESPOND,
  PLUGIN_TOOL_INTERACTION_IMAGES,
} from "./vendor/picode.js";
import { appearance, message } from "./messages.js";
import { renderQuestions } from "./questions.js";

const root = document.querySelector("#questions");
appearance(document, { locale: navigator.language });
try {
  const page = await connectPage({
    onEvent(event) {
      if (event.type === "appearance") appearance(document, event);
    },
  });
  if (page.appearance) appearance(document, page.appearance);
  const capability = (id) => page.queryApi({ kind: "capability", id, versions: [1] });
  const permitted = (reply) => reply.status === "gesture_required" || reply.status === "available";
  const respond = await capability(PLUGIN_TOOL_INTERACTION_RESPOND);
  if (!permitted(respond)) {
    message(root.firstElementChild, respond.status === "not_granted" ? "denied" : "disconnected");
  } else {
    const [draft, images] = await Promise.all([
      page.interaction.read(),
      capability(PLUGIN_TOOL_INTERACTION_IMAGES),
    ]);
    if (draft.kind !== "draft") throw Error("No active draft");
    renderQuestions(root, page.interaction, draft, permitted(images) ? "enabled" : images.status);
  }
} catch {
  const error = document.createElement("p");
  error.setAttribute("role", "alert");
  root.replaceChildren(error);
  message(error, "disconnected");
} finally {
  root.setAttribute("aria-busy", "false");
}
