import { el } from "./dom.ts";
import type { Screen } from "./screens.ts";

/** Render a terminal screen (error or ended state) into `root`. */
export function renderScreen(
  root: HTMLElement,
  screen: Screen,
  opts?: { testHook?: string },
): void {
  root.innerHTML = "";
  const card = el("div", "card stack screen");
  if (opts?.testHook) card.dataset.e2e = opts.testHook;
  const title = el("h1");
  title.textContent = screen.title;
  const body = el("p", "muted");
  body.textContent = screen.body;
  card.append(title, body);
  if (screen.startNew || screen.reload) {
    const actions = el("div", "actions");
    if (screen.reload) {
      const button = el("button", "btn btn-primary");
      button.type = "button";
      button.textContent = "Reload";
      button.addEventListener("click", () => location.reload());
      actions.append(button);
    }
    if (screen.startNew) {
      const link = el("a", "start-new");
      link.href = "/";
      link.textContent = "Start a new chat";
      actions.append(link);
    }
    card.append(actions);
  }
  root.append(card);
}
