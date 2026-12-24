/** Placeholder Worker: every request gets 404 until the API is implemented. */
export default {
  async fetch(_request: Request): Promise<Response> {
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler;
