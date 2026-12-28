import type { Server } from "bun"
import { receivedRequest } from "./request-body"

/**
 * Bun closes a socket that stays idle for 10 seconds. A route that may stay silent longer, such as
 * a runner's model call while the model thinks, sets its own with `server.timeout(request, 0)`.
 * Two behaviors of Bun stand in its way:
 *
 * - Bun finds a request's socket only by the request it received, and ignores any other without a
 *   word. The app holds the capped copy `limitRequestBody` makes: `serverForApp` hands Bun the
 *   request it received.
 * - Bun keeps that timeout on the socket once the response ends, until the next request sets the
 *   normal one again. A kept-alive connection whose client sends nothing more could stay idle for
 *   good: `closeAfterOwnTimeout` closes the connection after the response.
 *
 * A route sets its timeout before it answers: the server decides how the connection ends when it
 * gets the response, not once its body has streamed.
 */

/** Bun's server methods that find a request's socket by the request they are given. */
const SOCKET_METHODS: ReadonlySet<PropertyKey> = new Set(["requestIP", "timeout", "upgrade"])

/** The requests Bun received whose route set their socket's idle timeout. */
const ownTimeouts = new WeakSet<Request>()

/** Bun's server as the app sees it: its socket methods take the request Bun received. */
export function serverForApp<TServer extends Server<unknown>>(bunServer: TServer): TServer {
  return new Proxy(bunServer, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target)
      if (typeof value !== "function") return value
      if (!SOCKET_METHODS.has(key)) return value.bind(target)

      return (request: Request, ...rest: unknown[]) => {
        const received = receivedRequest(request)
        if (key === "timeout") ownTimeouts.add(received)

        return value.call(target, received, ...rest)
      }
    },
  })
}

/**
 * The response to `received`, which closes its connection when its route set the socket's idle
 * timeout. Anything else, such as a WebSocket upgrade's answer, is returned as it is.
 */
export function closeAfterOwnTimeout<TResult>(
  received: Request,
  response: TResult
): TResult | Response {
  if (!(response instanceof Response) || !ownTimeouts.has(received)) return response

  const headers = new Headers(response.headers)
  headers.set("connection", "close")

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
