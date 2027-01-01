import { describe, expect, test } from "bun:test";
import { createHubFields, type HubFieldInput } from "../extension/src/hub-fields";

const field = (): HubFieldInput => ({ value: "", defaultValue: "" });

describe("the Side Panel's hub fields under state pushes", () => {
  test("a push after he typed a port and moved on to the token keeps his port (the e2e 'panel to connect' collapse)", () => {
    let focus: unknown = null;
    const hub = createHubFields<HubFieldInput>(() => focus);
    const host = field();
    const port = field();
    hub.show(host, "127.0.0.1");
    hub.show(port, "8558");
    focus = port;
    port.value = "30123";
    focus = { token: true };
    hub.show(port, "8558");
    expect(port.value).toBe("30123");
    hub.saved([[host, "127.0.0.1"], [port, "30123"]]);
    hub.show(port, "30123");
    expect(port.value).toBe("30123");
  });

  test("untouched fields follow the settings on every push; a focused one is left alone", () => {
    let focus: unknown = null;
    const hub = createHubFields<HubFieldInput>(() => focus);
    const host = field();
    hub.show(host, "127.0.0.1");
    expect(host.value).toBe("127.0.0.1");
    hub.show(host, "192.168.0.10");
    expect(host.value).toBe("192.168.0.10");
    focus = host;
    hub.show(host, "10.0.0.2");
    expect(host.value).toBe("192.168.0.10");
  });

  test("text typed before the first push is kept", () => {
    const hub = createHubFields<HubFieldInput>(() => null);
    const port = field();
    port.value = "30123";
    hub.show(port, "8558");
    expect(port.value).toBe("30123");
  });

  test("a hub switch puts its values in and the fields follow the settings again", () => {
    const hub = createHubFields<HubFieldInput>(() => null);
    const port = field();
    hub.show(port, "8558");
    port.value = "999";
    hub.saved([[port, "30000"]]);
    hub.show(port, "30001");
    expect(port.value).toBe("30001");
  });
});
