/**
 * The dev server's same-origin path to the operator API on this PC (127.0.0.1:5174).
 *
 * A browser on another device (a phone on the tailnet, through `tailscale serve`) cannot reach
 * 127.0.0.1:5174, so the dev server forwards `/operator-api/...` there, HTTP and the live channel's
 * WebSocket alike. Two rules keep this from opening the operator API wider than before:
 *
 * - Only connections from this PC's loopback are forwarded. `tailscale serve` connects from there;
 *   the dev server also listens on the LAN (`server.host`), and LAN clients get a 404.
 * - The operator API's origin guard refuses writes and WebSockets from origins it does not list.
 *   A request from the console's own page (its Origin is the page's origin) loses its Origin header,
 *   which the guard lets through like any program's request; every other Origin is passed on as it
 *   came, so a foreign page is still refused.
 */

export const OPERATOR_PROXY_PATH = "/operator-api";
export const OPERATOR_PROXY_TARGET = "http://127.0.0.1:5174";

/** True for an IPv4 or IPv6 loopback address as Node reports a socket's remote address. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) {
    return false;
  }
  const plain = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  return plain === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(plain);
}

type HeaderValue = string | string[] | undefined;

function firstHeader(value: HeaderValue): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return first?.split(",")[0]?.trim() || undefined;
}

/** True when the Origin header names the host the browser asked for (X-Forwarded-Host, else Host). */
export function isSameOrigin(headers: Record<string, HeaderValue>): boolean {
  const origin = firstHeader(headers.origin);
  const host = firstHeader(headers["x-forwarded-host"]) ?? firstHeader(headers.host);
  if (!origin || !host) {
    return false;
  }
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

/** The request path the operator API sees: the proxy path taken off, "/" at least. */
export function operatorPath(url: string): string {
  const rest = url.slice(OPERATOR_PROXY_PATH.length);
  return rest.startsWith("/") ? rest : `/${rest}`;
}

interface IncomingRequest {
  headers: Record<string, HeaderValue>;
  socket: { remoteAddress?: string };
}

interface OutgoingRequest {
  removeHeader(name: string): void;
}

interface ProxyEvents {
  on(event: "proxyReq" | "proxyReqWs", listener: (proxyReq: OutgoingRequest, req: IncomingRequest) => void): unknown;
}

function dropOwnOrigin(proxyReq: OutgoingRequest, req: IncomingRequest): void {
  if (isSameOrigin(req.headers)) {
    proxyReq.removeHeader("origin");
  }
}

/** The `server.proxy` entry of vite.config.ts. */
export function operatorProxy() {
  return {
    [OPERATOR_PROXY_PATH]: {
      target: OPERATOR_PROXY_TARGET,
      ws: true,
      rewrite: operatorPath,
      bypass: (req: IncomingRequest) => (isLoopbackAddress(req.socket.remoteAddress) ? undefined : false),
      configure: (proxy: ProxyEvents) => {
        proxy.on("proxyReq", dropOwnOrigin);
        proxy.on("proxyReqWs", dropOwnOrigin);
      },
    },
  };
}
