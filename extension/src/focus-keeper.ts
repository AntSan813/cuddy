/**
 * His keyboard focus on a control that a redraw replaces: noted before the
 * redraw, put back on the new control after it. A control disabled for a
 * move in flight can't hold focus (Chromium hands it to the page), so while
 * the move is in flight the control he was on is remembered, and focused
 * again on the first redraw that finds it enabled. A move can also aim focus
 * at another control (a picker it opened, the button its Cancel returns to).
 */

/** The controls kept, each by the data attribute that names it in its view (`data-draft-promote`). */
export interface FocusKeeper {
  /** Before a redraw of `container`: the kept control he is on, if any. Focus elsewhere forgets the last; focus lost to the page keeps it. */
  note(container: ParentNode & Pick<Node, "contains">): void;
  /** Focus this control once it is drawn and enabled, over the one he was on. */
  aim(selector: string | null): void;
  /** The control focus is meant to go back to, if any. */
  intent(): string | null;
  /** After a redraw of `container`: focus back on the control meant, when it is there and enabled; `holding` keeps it meant while a move is in flight. */
  restore(container: ParentNode, holding: boolean): void;
}

/** Escape a value for use inside a double-quoted CSS attribute selector `[attr="..."]`. */
export const escapeCssAttr = (value: string): string =>
  value.replace(/["\\]/g, "\\$&").replace(/[\0\n\r\f]/g, (ch) => `\\${ch.codePointAt(0)!.toString(16)} `);

export function createFocusKeeper(controls: readonly string[]): FocusKeeper {
  let meant: string | null = null;
  /** Set by aim: the control a move asked for wins over the one he is still on until it is drawn. */
  let aimed = false;
  /** Where his caret was in the text field he was typing in, to put it back there. */
  let caret: [number, number] | null = null;
  /** Where his textarea was scrolled, so live redraws never jump a YAML editor. */
  let scrollTop: number | null = null;
  const forget = () => {
    meant = null;
    aimed = false;
    caret = null;
    scrollTop = null;
  };
  const isTextArea = (el: Element): el is HTMLTextAreaElement =>
    typeof HTMLTextAreaElement !== "undefined" && el instanceof HTMLTextAreaElement;
  const isTextField = (el: Element): el is HTMLInputElement | HTMLTextAreaElement =>
    ((typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement) || isTextArea(el)) &&
    typeof el.selectionStart === "number";
  return {
    note(container) {
      const active = document.activeElement;
      if (aimed || !active || active === document.body) return;
      const attr = container.contains(active) ? controls.find((c) => active.hasAttribute(c)) : undefined;
      if (attr) {
        const val = active.getAttribute(attr);
        meant = val ? `[${attr}="${escapeCssAttr(val)}"]` : `[${attr}]`;
      } else {
        meant = null;
      }
      caret = attr && isTextField(active) ? [active.selectionStart ?? 0, active.selectionEnd ?? 0] : null;
      scrollTop = attr && isTextArea(active) ? active.scrollTop : null;
    },
    aim(selector) {
      meant = selector;
      aimed = selector !== null;
      caret = null;
      scrollTop = null;
    },
    intent: () => meant,
    restore(container, holding) {
      if (!meant) return;
      let target: HTMLElement | null = null;
      try {
        target = container.querySelector<HTMLElement>(meant);
      } catch {
        forget();
        return;
      }
      if (target && !target.matches(":disabled")) {
        target.focus({ preventScroll: true });
        if (isTextField(target) && typeof target.setSelectionRange === "function") {
          const end = target.value.length;
          // Aiming a textarea starts cleanly at line 1 instead of jumping to the end of a long file.
          const start = caret ? Math.min(caret[0], end) : isTextArea(target) ? 0 : end;
          const finish = caret ? Math.min(caret[1], end) : isTextArea(target) ? 0 : end;
          try {
            target.setSelectionRange(start, finish);
          } catch {
            // Input types without selectable text ranges ignore selection restoration.
          }
        }
        if (isTextArea(target)) {
          target.scrollTop = scrollTop ?? 0;
        }
        if (document.activeElement === target) forget();
      } else if (!holding) {
        forget();
      }
    },
  };
}
