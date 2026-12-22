import { appendFileSync } from "node:fs";

const mode = process.env.CLI_MOCK_TELEGRAM_MODE ?? "ok";
const callLog = process.env.CLI_MOCK_CALL_LOG;
const realFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith("https://api.telegram.org/")) {
    return realFetch(input, init);
  }
  const method = new URL(url).pathname.split("/").at(-1) ?? "unknown";
  if (callLog) appendFileSync(callLog, `${method}\n`);
  if (method === "getMe") {
    return new Response(
      JSON.stringify({
        ok: true,
        result: {
          id: 74002,
          is_bot: true,
          username: "hilbert_cli_bot",
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (method === "getWebhookInfo") {
    return new Response(
      JSON.stringify({
        ok: true,
        result: {
          url: mode === "webhook" ? "https://hidden-webhook.example/secret" : "",
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  return new Response(JSON.stringify({ ok: true, result: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};
