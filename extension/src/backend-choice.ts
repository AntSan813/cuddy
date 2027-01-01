/**
 * His choice of the terminal backend new runs start in (backend.select,
 * config.yaml's terminal_backend), drawn alike in the Side Panel's Settings
 * and the full tab's: a segmented switch while the hub offers more than one,
 * and an honest line while tmux is the one chosen. Runs already started keep
 * theirs, and nothing is typed anywhere. Markup is pure and escaped.
 */
import type { ChromeSelectableBackend, ChromeTerminalBackendInfo } from "../../src/core/chrome-protocol";
import { cls, html, type Html } from "../../src/web/html";
import type { PanelHubRequest, PanelHubResultFor } from "./messages";
import { LOST_WORKER, requestId } from "./panel-port";

export const BACKEND_NAMES: Readonly<Record<ChromeSelectableBackend, string>> = { hc: "Herdr Core", tmux: "tmux" };

/** What he may choose between: nothing to choose (an older hub's info, or one choice) draws no switch. */
export const backendChoices = (tb: ChromeTerminalBackendInfo | null): readonly ChromeSelectableBackend[] =>
  tb?.availableBackends && tb.availableBackends.length > 1 ? tb.availableBackends : [];

/** What tmux can't do that Herdr Core can, said while it is chosen; null while it isn't. */
export const backendNote = (tb: ChromeTerminalBackendInfo | null): string | null =>
  tb?.id === "tmux" ? "New runs start in tmux; live terminal attach in the browser and remote machines need Herdr Core." : null;

/** The switch, or null with nothing to choose. `saving`: the choice on its way, every option held until it lands. Pure. */
export function backendSwitchHtml(tb: ChromeTerminalBackendInfo | null, saving: ChromeSelectableBackend | null, connected: boolean): Html | null {
  const choices = backendChoices(tb);
  if (!tb || choices.length === 0) return null;
  return html`<div class="backend-switch" role="group" aria-label="Terminal backend for new runs"${saving ? html` aria-busy="true"` : null}>${choices.map(
    (b) =>
      html`<button type="button" class="${cls("backend-seg", saving === b && "is-saving")}" data-backend-select="${b}" aria-pressed="${String(tb.id === b)}"${saving !== null || !connected ? html` disabled` : null}>${BACKEND_NAMES[b] ?? b}</button>`,
  )}</div>`;
}

/** The backend a press on the switch asks for, or null when it asks nothing (the one chosen already, or no switch button). */
export function pressedBackend(el: Element | null, tb: ChromeTerminalBackendInfo | null): ChromeSelectableBackend | null {
  const btn = el?.closest<HTMLButtonElement>("[data-backend-select]");
  const backend = btn?.dataset.backendSelect as ChromeSelectableBackend | undefined;
  return btn && !btn.disabled && backend && backendChoices(tb).includes(backend) && backend !== tb?.id ? backend : null;
}

type Ask = <R extends PanelHubRequest>(req: R) => Promise<PanelHubResultFor<R> | null>;

/** His choice sent to the hub (backend.select), and what to tell him of it. */
export async function chooseBackend(ask: Ask, backend: ChromeSelectableBackend): Promise<{ tone: "info" | "error"; text: string }> {
  const res = await ask({ type: "BACKEND_SELECT", requestId: requestId("backend"), backend });
  if (res?.ok) return { tone: "info", text: `New runs start in ${BACKEND_NAMES[backend]}.` };
  return { tone: "error", text: `Couldn't switch the terminal backend: ${res ? res.error : LOST_WORKER}` };
}
