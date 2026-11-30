import { describe, expect, it, vi } from "vitest";
import { isLoopbackAddress, isSameOrigin, operatorPath, operatorProxy, OPERATOR_PROXY_PATH } from "./operatorProxy";

describe("isLoopbackAddress", () => {
  it("accepts IPv4, IPv6 and mapped loopback addresses", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("127.1.2.3")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
  });

  it("refuses LAN, tailnet and missing addresses", () => {
    expect(isLoopbackAddress("192.168.1.20")).toBe(false);
    expect(isLoopbackAddress("100.89.168.116")).toBe(false);
    expect(isLoopbackAddress("::ffff:10.0.0.5")).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
    expect(isLoopbackAddress("")).toBe(false);
  });
});

describe("isSameOrigin", () => {
  it("matches the Origin against the forwarded host first", () => {
    const headers = { origin: "https://pc.tail1.ts.net", host: "127.0.0.1:5173", "x-forwarded-host": "pc.tail1.ts.net" };
    expect(isSameOrigin(headers)).toBe(true);
  });

  it("matches the Origin against the Host without a forwarded host", () => {
    expect(isSameOrigin({ origin: "http://localhost:5173", host: "localhost:5173" })).toBe(true);
    expect(isSameOrigin({ origin: "https://PC.tail1.ts.net", host: "pc.tail1.ts.net" })).toBe(true);
  });

  it("refuses another origin, a missing Origin and a malformed one", () => {
    expect(isSameOrigin({ origin: "https://evil.example", host: "pc.tail1.ts.net" })).toBe(false);
    expect(isSameOrigin({ origin: "https://pc.tail1.ts.net:8443", host: "pc.tail1.ts.net" })).toBe(false);
    expect(isSameOrigin({ host: "pc.tail1.ts.net" })).toBe(false);
    expect(isSameOrigin({ origin: "null", host: "pc.tail1.ts.net" })).toBe(false);
  });
});

describe("operatorPath", () => {
  it("takes the proxy path off", () => {
    expect(operatorPath(`${OPERATOR_PROXY_PATH}/cluster/live`)).toBe("/cluster/live");
    expect(operatorPath(`${OPERATOR_PROXY_PATH}/campaigns?limit=5`)).toBe("/campaigns?limit=5");
    expect(operatorPath(OPERATOR_PROXY_PATH)).toBe("/");
    expect(operatorPath(`${OPERATOR_PROXY_PATH}?x=1`)).toBe("/?x=1");
  });
});

describe("operatorProxy", () => {
  const entry = operatorProxy()[OPERATOR_PROXY_PATH];

  it("forwards loopback connections and gives others a 404", () => {
    expect(entry.bypass({ headers: {}, socket: { remoteAddress: "127.0.0.1" } })).toBeUndefined();
    expect(entry.bypass({ headers: {}, socket: { remoteAddress: "192.168.1.20" } })).toBe(false);
  });

  it("drops the console's own Origin and keeps a foreign one, for HTTP and WebSocket", () => {
    const listeners: Record<string, (proxyReq: { removeHeader(name: string): void }, req: never) => void> = {};
    entry.configure({ on: (event, listener) => (listeners[event] = listener as never) });
    for (const event of ["proxyReq", "proxyReqWs"]) {
      const own = { removeHeader: vi.fn() };
      listeners[event](own, { headers: { origin: "https://pc.tail1.ts.net", host: "pc.tail1.ts.net" }, socket: {} } as never);
      expect(own.removeHeader).toHaveBeenCalledWith("origin");
      const foreign = { removeHeader: vi.fn() };
      listeners[event](foreign, { headers: { origin: "https://evil.example", host: "pc.tail1.ts.net" }, socket: {} } as never);
      expect(foreign.removeHeader).not.toHaveBeenCalled();
    }
  });
});
