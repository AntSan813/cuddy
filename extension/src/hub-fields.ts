/**
 * The Side Panel's hub fields (host, port) as the saved settings fill them. Every state push redraws the
 * panel; a redraw moves a field to the settings only while it still shows what it last showed from them,
 * so his unsaved typing stays, focused or not, until Save or a hub switch says the fields are the settings
 * again. Pure over the inputs it's given, so it's testable without a browser.
 */
export interface HubFieldInput {
  value: string;
  defaultValue: string;
}

export function createHubFields<I extends HubFieldInput>(focused: () => unknown) {
  const shown = new WeakMap<I, string>();
  return {
    /** A redraw: the field follows the settings unless he is in it or has typed into it since. */
    show(input: I, value: string): void {
      if (focused() === input || input.value !== (shown.get(input) ?? input.defaultValue)) return;
      input.value = value;
      shown.set(input, value);
    },
    /** Save or a hub switch put these values in the fields: from now on they follow the settings again. */
    saved(fields: readonly (readonly [I, string])[]): void {
      for (const [input, value] of fields) {
        input.value = value;
        shown.set(input, value);
      }
    },
  };
}
