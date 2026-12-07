/** Shared GET/HEAD response policy for read-only HTTP routes. */
export function readOnlyRoute<TRequest extends Request>(
  handler: (
    request: TRequest,
    headOnly: boolean,
  ) => Response | Promise<Response>,
  reject: (request: TRequest) => Response | Promise<Response> = () =>
    Response.json(
      { error: "Method Not Allowed" },
      { status: 405, headers: { Allow: "GET, HEAD" } },
    ),
) {
  return {
    GET: (request: TRequest) => handler(request, false),
    HEAD: async (request: TRequest) => {
      const response = await handler(request, true);
      const head = new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
      await response.body?.cancel();
      return head;
    },
    POST: reject,
    PUT: reject,
    PATCH: reject,
    DELETE: reject,
    OPTIONS: reject,
  };
}
