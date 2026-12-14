import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { once } from "node:events";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { WebSocket, WebSocketServer } from "ws";
import { buildDeepSeekBody, compactImagesToBudget, createProxyServer } from "../src/proxy.mjs";
import { requestModel, routingHintModel, safeCloseCode, websocketTarget } from "../src/websocket-proxy.mjs";

const ROUTER_TOKEN = "A".repeat(43);

function route(proxyUrl, path = "/v1/responses") {
  return `${proxyUrl}/${ROUTER_TOKEN}${path}`;
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

async function close(server) {
  server.closeAllConnections?.();
  server.close();
  await once(server, "close");
}

async function bodyOf(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

test("routes Flash and legacy task aliases to the current Flash model", async (t) => {
  const observed = [];
  const upstream = http.createServer(async (request, response) => {
    observed.push({
      path: request.url,
      authorization: request.headers.authorization,
      body: JSON.parse(await bodyOf(request)),
    });
    const stream = "event: response.output_text.delta\ndata: {\"delta\":\"ok\"}\n\n"
      + "event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n";
    const compressed = gzipSync(stream);
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "content-encoding": "gzip",
      "content-length": compressed.length,
    });
    response.end(compressed);
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    chatGptBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  for (const [pickerModel, wireModel] of [
    ["deepseek/deepseek-flash", "deepseek-flash"],
    ["deepseek-flash", "deepseek-flash"],
    ["deepseek/deepseek-v4-flash", "deepseek-flash"],
    ["deepseek/deepseek-v4-pro", "deepseek-flash"],
    ["deepseek-v4-pro", "deepseek-flash"],
  ]) {
    const codexBody = zstdCompressSync(JSON.stringify({
      model: pickerModel,
      stream: true,
      metadata: { unsupported: true },
      previous_response_id: "unsupported",
      input: [
        { id: "msg_1", type: "agent_message", content: "prior answer" },
        { id: "call_1", type: "function_call_output", call_id: "call_7", output: "done" },
      ],
    }));
    const response = await fetch(route(proxyUrl), {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "zstd", authorization: "Bearer client-token" },
      body: codexBody,
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-encoding"), null);
    assert.match(await response.text(), /response\.completed/);
    const request = observed.at(-1);
    assert.equal(request.path, "/responses");
    assert.equal(request.authorization, "Bearer test-key");
    assert.equal(request.body.model, wireModel);
    assert.deepEqual(request.body.reasoning, { effort: "max" });
    assert.equal(request.body.store, false);
    assert.equal("previous_response_id" in request.body, false);
    assert.equal("metadata" in request.body, false);
    assert.deepEqual(request.body.input[0], { type: "message", role: "user", content: "prior answer" });
    assert.deepEqual(request.body.input[1], { type: "function_call_output", call_id: "call_7", output: "done" });
  }
});

test("forwards an inter-agent task message as text instead of an encrypted_content block", async (t) => {
  const observed = [];
  const upstream = http.createServer(async (request, response) => {
    observed.push(JSON.parse(await bodyOf(request)));
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    chatGptBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  // Codex ships a task handed to another agent as a message whose payload block is
  // typed `encrypted_content` even though the text is plain. DeepSeek's content enum
  // only knows input_text/output_text/input_image/input_file, so forwarding the block
  // unchanged fails the whole request with a 422 and the child agent never starts.
  const taskText = "Message Type: NEW_TASK\nTask name: /root/child\nSender: /root\nPayload:\n";
  const payload = "reply with banana";
  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek/deepseek-flash",
      stream: true,
      input: [{
        id: "amsg_1",
        type: "agent_message",
        author: "/root",
        recipient: "/root/child",
        content: [
          { type: "input_text", text: taskText },
          { type: "encrypted_content", encrypted_content: payload },
        ],
        internal_chat_message_metadata_passthrough: { turn_id: "turn_1" },
      }],
    }),
  });

  assert.equal(response.status, 200);
  await response.text();
  const forwarded = observed.at(-1).input[0];
  assert.equal(forwarded.type, "message");
  // `user`, not `assistant`: DeepSeek rejects a replayed assistant turn without
  // reasoning_text once the request carries tools, which killed every child agent.
  assert.equal(forwarded.role, "user");
  assert.deepEqual(forwarded.content, [
    { type: "input_text", text: taskText },
    { type: "input_text", text: payload },
  ]);
  assert.equal("internal_chat_message_metadata_passthrough" in forwarded, false);
});

test("never forwards a content block DeepSeek cannot deserialize", async (t) => {
  const observed = [];
  const upstream = http.createServer(async (request, response) => {
    observed.push(JSON.parse(await bodyOf(request)));
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    chatGptBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  // DeepSeek deserializes an input message's content into a closed enum: input_text,
  // output_text, input_image, input_file. Anything else fails the entire request with a
  // 422 — one unknown block type is enough to take a whole agent turn offline — so the
  // router has to guarantee the enum on the way out instead of waiting to be taught each
  // new block type one at a time. Known blocks must survive byte for byte.
  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek/deepseek-flash",
      stream: true,
      input: [
        { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "I cannot help with that." }] },
        { type: "message", role: "assistant", content: [{ type: "encrypted_content", encrypted_content: null }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "go on" }] },
      ],
    }),
  });

  assert.equal(response.status, 200);
  await response.text();
  const input = observed.at(-1).input;
  assert.deepEqual(input[0].content, [{ type: "input_text", text: "I cannot help with that." }]);
  // A block that carries no recoverable text is dropped rather than guessed at.
  assert.deepEqual(input[1].content, []);
  assert.deepEqual(input[2].content, [{ type: "input_text", text: "go on" }]);
});

test("adapts Codex remote compaction v2 to a DeepSeek summary and restores it on replay", async (t) => {
  const observed = [];
  const summary = "The user approved the router fix; tests and a restart are still pending.";
  const upstream = http.createServer(async (request, response) => {
    observed.push(JSON.parse(await bodyOf(request)));
    if (observed.length === 1) {
      const item = {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: summary }],
      };
      const stream = [
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_upstream",
            output: [item],
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          },
        })}\n\n`,
      ].join("");
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(stream);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    chatGptBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const compactResponse = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek/deepseek-v4-pro",
      stream: true,
      tools: [{ type: "function", name: "shell" }],
      parallel_tool_calls: true,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "Fix it" }] },
        { type: "compaction_trigger" },
      ],
    }),
  });
  assert.equal(compactResponse.status, 200);
  const compactStream = await compactResponse.text();
  const events = compactStream
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()));
  const compactItem = events.find((event) => event.type === "response.output_item.done")?.item;
  const completed = events.find((event) => event.type === "response.completed")?.response;
  assert.equal(compactItem?.type, "compaction");
  assert.equal(completed?.model, "deepseek-flash");
  assert.match(compactItem.encrypted_content, /^dscodex-compaction-v1:/);
  assert.equal(compactItem.encrypted_content.includes(summary), false);
  assert.equal(observed[0].input.some((item) => item.type === "compaction_trigger"), false);
  assert.equal("tools" in observed[0], false);
  assert.equal("parallel_tool_calls" in observed[0], false);
  assert.equal(observed[0].model, "deepseek-flash");
  assert.match(observed[0].input.at(-1).content[0].text, /compact handoff summary/i);

  // Automatic compaction resumes the same turn. There is no new user message
  // after the compaction item, and the continuation still has tools enabled.
  const replayResponse = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek/deepseek-v4-pro",
      tools: [{ type: "function", name: "shell" }],
      parallel_tool_calls: false,
      input: [compactItem],
    }),
  });
  assert.equal(replayResponse.status, 200);
  await replayResponse.text();
  assert.equal(observed[1].input.some((item) => item.type === "compaction"), false);
  const restored = observed[1].input.find((item) => item.role === "user");
  assert.match(restored.content[0].text, /Compacted prior context/);
  assert.match(restored.content[0].text, /tests and a restart are still pending/);
  const gptReplay = await fetch(route(proxyUrl), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.6-sol", input: [compactItem] }),
  });
  assert.equal(gptReplay.status, 200);
  await gptReplay.text();
  assert.deepEqual(observed[2].input, [{
    type: "message", role: "assistant",
    content: [{ type: "output_text", text: `[Compacted prior context]\n${summary}` }],
  }]);

});

test("drops compaction items that cannot be decrypted instead of forwarding them", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = JSON.parse(await bodyOf(request));
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek/deepseek-v4-flash",
      input: [
        { type: "compaction", id: "cmp_gpt", encrypted_content: "gpt-sealed-blob" },
        { type: "compaction", id: "cmp_tampered", encrypted_content: "dscodex-compaction-v1:not-valid" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
      ],
    }),
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(observed.input.some((item) => item.type === "compaction"), false);
  assert.deepEqual(observed.input, [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
  ]);
});

test("preserves explicit High reasoning", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = JSON.parse(await bodyOf(request));
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client-token" },
    body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", reasoning: { effort: "high", summary: "auto" } }),
  });
  assert.deepEqual(observed.reasoning, { effort: "high" });
});

test("maps stale lower Codex efforts onto DeepSeek High", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = JSON.parse(await bodyOf(request));
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client-token" },
    body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", reasoning: { effort: "medium" } }),
  });
  assert.deepEqual(observed.reasoning, { effort: "high" });
});

test("forwards native GPT models to ChatGPT Codex with OAuth headers", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = {
      path: request.url,
      authorization: request.headers.authorization,
      account: request.headers["chatgpt-account-id"],
      fedramp: request.headers["x-openai-fedramp"],
      memgen: request.headers["x-openai-memgen-request"],
      residency: request.headers["x-openai-internal-codex-residency"],
      responsesLite: request.headers["x-openai-internal-codex-responses-lite"],
      version: request.headers.version,
      body: JSON.parse(await bodyOf(request)),
    };
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"ok":true}');
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    chatGptBaseUrl: `${upstreamUrl}/backend-api/codex`,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const original = { model: "gpt-5.6-sol", reasoning: { effort: "high" }, input: "hello" };
  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer oauth-token",
      "chatgpt-account-id": "acct-test",
      "x-openai-fedramp": "true",
      "x-openai-memgen-request": "true",
      "x-openai-internal-codex-residency": "us",
      "x-openai-internal-codex-responses-lite": "true",
      version: "0.test",
    },
    body: JSON.stringify(original),
  });
  assert.equal(response.status, 200);
  assert.equal(observed.path, "/backend-api/codex/responses");
  assert.equal(observed.authorization, "Bearer oauth-token");
  assert.equal(observed.account, "acct-test");
  assert.equal(observed.fedramp, "true");
  assert.equal(observed.memgen, "true");
  assert.equal(observed.residency, "us");
  assert.equal(observed.responsesLite, "true");
  assert.equal(observed.version, "0.test");
  assert.deepEqual(observed.body, original);
});

test("forwards Responses Lite to the remote compaction endpoint", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = {
      path: request.url,
      responsesLite: request.headers["x-openai-internal-codex-responses-lite"],
      body: JSON.parse(await bodyOf(request)),
    };
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"output":[{"type":"compaction_summary","encrypted_content":"opaque"}]}');
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    chatGptBaseUrl: `${upstreamUrl}/backend-api/codex`,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const original = { model: "gpt-5.6-sol", input: [{ role: "user", content: "compact me" }] };
  const response = await fetch(route(proxyUrl, "/v1/responses/compact"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openai-internal-codex-responses-lite": "true",
    },
    body: JSON.stringify(original),
  });

  assert.equal(response.status, 200);
  assert.equal(observed.path, "/backend-api/codex/responses/compact");
  assert.equal(observed.responsesLite, "true");
  assert.deepEqual(observed.body, original);
  assert.deepEqual(await response.json(), {
    output: [{ type: "compaction_summary", encrypted_content: "opaque" }],
  });
});

test("does not forward ChatGPT authentication metadata to DeepSeek", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = { ...request.headers };
    await bodyOf(request);
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "deepseek-test-key",
    deepSeekBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const response = await fetch(route(proxyUrl), {
    method: "POST",
    headers: {
      authorization: "Bearer oauth-token",
      "chatgpt-account-id": "acct-test",
      session_id: "session-underscore-test",
      "session-id": "session-test",
      "thread-id": "thread-test",
      "user-agent": "codex-test",
      "x-oai-attestation": "attestation-test",
      "x-codex-turn-metadata": "metadata-test",
    },
    body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", input: "hello" }),
  });

  assert.equal(response.status, 200);
  assert.equal(observed.authorization, "Bearer deepseek-test-key");
  assert.equal(observed["user-agent"], "codex-test");
  assert.equal(observed["chatgpt-account-id"], undefined);
  assert.equal(observed.session_id, undefined);
  assert.equal(observed["session-id"], undefined);
  assert.equal(observed["thread-id"], undefined);
  assert.equal(observed["x-oai-attestation"], undefined);
  assert.equal(observed["x-codex-turn-metadata"], undefined);
});

test("keeps pooled loopback connections alive past the Codex client idle timeout", async (t) => {
  const proxy = createProxyServer({ logger: { info() {}, error() {} }, routerToken: ROUTER_TOKEN });
  await listen(proxy);
  t.after(async () => { await close(proxy); });
  // The Codex HTTP client pools connections with a ~90s idle timeout; a shorter
  // server timeout makes the client reuse connections the server just closed.
  assert.ok(proxy.keepAliveTimeout > 90_000);
  assert.ok(proxy.headersTimeout > proxy.keepAliveTimeout);
});

test("requires a router token and rejects oversized compressed bodies", async (t) => {
  assert.throws(() => createProxyServer({ logger: { info() {}, error() {} } }), /routerToken is required/);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    routerToken: ROUTER_TOKEN,
    maxRequestBytes: 256,
    maxDecodedBytes: 32,
    logger: { info() {}, error() {} },
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });

  const tooLarge = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.6-sol", input: "x".repeat(1_000) }),
  });
  assert.equal(tooLarge.status, 413);

  const compressed = gzipSync(JSON.stringify({ model: "gpt-5.6-sol", input: "x".repeat(1_000) }));
  const decompressionBomb = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
    body: compressed,
  });
  assert.equal(decompressionBomb.status, 413);
});

test("shutdown requires the per-instance token", async (t) => {
  const shutdownToken = "B".repeat(43);
  let shutdownCalls = 0;
  const proxy = createProxyServer({
    routerToken: ROUTER_TOKEN,
    shutdownToken,
    onShutdown: () => { shutdownCalls += 1; },
    logger: { info() {}, error() {} },
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });

  const rejected = await fetch(route(proxyUrl, "/_dscodex/shutdown"), {
    method: "POST",
    headers: { "x-dscodex-shutdown-token": "C".repeat(43) },
  });
  assert.equal(rejected.status, 401);
  const accepted = await fetch(route(proxyUrl, "/_dscodex/shutdown"), {
    method: "POST",
    headers: { "x-dscodex-shutdown-token": shutdownToken },
  });
  assert.equal(accepted.status, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdownCalls, 1);
});

test("returns an explicit error when a DeepSeek model is selected without a key", async (t) => {
  const proxy = createProxyServer({ deepSeekKey: "", logger: { info() {}, error() {} }, routerToken: ROUTER_TOKEN });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });
  for (const model of ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"]) {
    const response = await fetch(route(proxyUrl), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer client-token" },
      body: JSON.stringify({ model }),
    });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error.message, /DEEPSEEK_API_KEY/);
  }
});

async function closedPortUrl() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return `http://127.0.0.1:${port}`;
}

test("an unreachable upstream is reported with its host and cause, not a bare 502 (#31)", async (t) => {
  const deadUrl = await closedPortUrl();
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: deadUrl,
    chatGptBaseUrl: deadUrl.replace("http://", "http://user:secret@"),
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(() => close(proxy));
  const send = (model) => fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, input: [] }),
  });

  const deepSeek = await send("deepseek/deepseek-flash");
  assert.equal(deepSeek.status, 502);
  const deepSeekMessage = (await deepSeek.json()).error.message;
  assert.match(deepSeekMessage, new RegExp(`could not reach ${new URL(deadUrl).host.replace(".", "\\.")}`));
  assert.match(deepSeekMessage, /ECONNREFUSED/);
  assert.match(deepSeekMessage, /dialed directly/);

  const gpt = await send("gpt-5.5");
  assert.equal(gpt.status, 502);
  const gptMessage = (await gpt.json()).error.message;
  assert.match(gptMessage, /proxy status/);
  assert.doesNotMatch(gptMessage, /secret/);
});

test("a client hanging up after response.completed is not logged as an upstream failure", async (t) => {
  let upstreamResponse;
  const upstream = http.createServer((request, response) => {
    request.resume();
    upstreamResponse = response;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n");
  });
  const errors = [];
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: await listen(upstream),
    logger: { info() {}, error(message) { errors.push(message); } },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const hangUp = new AbortController();
  const response = await fetch(route(proxyUrl), {
    method: "POST",
    body: JSON.stringify({ model: "deepseek/deepseek-flash", input: [] }),
    signal: hangUp.signal,
  });
  const reader = response.body.getReader();
  await reader.read();
  hangUp.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(errors, []);

  const broken = await fetch(route(proxyUrl), {
    method: "POST",
    body: JSON.stringify({ model: "deepseek/deepseek-flash", input: [] }),
  });
  const brokenReader = broken.body.getReader();
  await brokenReader.read();
  upstreamResponse.socket.destroy();
  await brokenReader.read().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(errors.filter((message) => /ended early/.test(message)).length, 1);
});

test("a request body that is not JSON is a 400, not an upstream failure", async (t) => {
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: await closedPortUrl(),
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(() => close(proxy));
  const notJson = await fetch(route(proxyUrl), { method: "POST", body: "{not json" });
  assert.equal(notJson.status, 400);
  assert.match((await notJson.json()).error.message, /not .*JSON|as JSON/);
  const badEncoding = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-encoding": "gzip" },
    body: "plain bytes",
  });
  assert.equal(badEncoding.status, 400);
  assert.match((await badEncoding.json()).error.message, /could not decode/);
});

test("rejects requests without the router token, while OAuth remains optional", async (t) => {
  let upstreamHits = 0;
  const upstream = http.createServer(async (request, response) => {
    upstreamHits += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  const upstreamUrl = await listen(upstream);
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    deepSeekBaseUrl: upstreamUrl,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const response = await fetch(`${proxyUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", input: "hello" }),
  });
  assert.equal(response.status, 404);
  assert.equal(upstreamHits, 0);
  assert.match((await response.json()).error.message, /not found/i);

  const authorized = await fetch(route(proxyUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", input: "hello" }),
  });
  assert.equal(authorized.status, 200);
  assert.equal(upstreamHits, 1);
});

const shape = (items) =>
  items.map((item) =>
    item.type === "message" ? `${item.role}:${item.content[0].text}`
      : item.type === "reasoning" ? `reasoning:${item.content[0].text}`
        : `${item.type}:${item.call_id}`);

const say = (role, text) => ({ type: "message", role, content: [{ type: "input_text", text }] });
const think = (text) => ({ type: "reasoning", content: [{ type: "reasoning_text", text }] });

test("re-pairs a tool output with its call when hook context is interleaved", () => {
  const body = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      think("r1"),
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      say("developer", "GitNexus index is stale"),
      { type: "function_call_output", call_id: "c1", output: "ok" },
      { type: "custom_tool_call", call_id: "p1", name: "apply_patch", input: "*** Begin Patch" },
      say("developer", "hook again"),
      { type: "custom_tool_call_output", call_id: "p1", output: "done" },
    ],
  });

  assert.deepEqual(shape(body.input), [
    "user:u1",
    "reasoning:r1",
    "function_call:c1",
    "function_call_output:c1",
    "developer:GitNexus index is stale",
    "custom_tool_call:p1",
    "custom_tool_call_output:p1",
    "developer:hook again",
  ]);
});

test("leaves conversation order alone when a tool call has no output", () => {
  const input = [
    say("user", "u1"),
    think("r1"),
    { type: "function_call", call_id: "orphan", name: "shell", arguments: "{}" },
    say("user", "never mind, do this instead"),
    think("r2"),
    { type: "function_call", call_id: "c2", name: "shell", arguments: "{}" },
    { type: "function_call_output", call_id: "c2", output: "ok" },
    say("user", "u3"),
  ];

  const body = buildDeepSeekBody({ model: "deepseek/deepseek-v4-flash", input });
  assert.deepEqual(shape(body.input), shape(input));
});

test("gives each parallel tool call its own reasoning without leaking it into later turns", () => {
  const parallel = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      think("r1"),
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      { type: "function_call", call_id: "c2", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "a" },
      { type: "function_call_output", call_id: "c2", output: "b" },
    ],
  });
  assert.deepEqual(shape(parallel.input), [
    "user:u1",
    "reasoning:r1",
    "function_call:c1",
    "function_call_output:c1",
    "reasoning:r1",
    "function_call:c2",
    "function_call_output:c2",
  ]);
  assert.notEqual(parallel.input[1], parallel.input[4]);

  // Codex emits an assistant preamble between the reasoning and the calls; that
  // message is part of the same turn, so the extra call still needs a copy.
  const withPreamble = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      think("r1"),
      say("assistant", "Checking two things"),
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      { type: "function_call", call_id: "c2", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "a" },
      { type: "function_call_output", call_id: "c2", output: "b" },
    ],
  });
  assert.deepEqual(shape(withPreamble.input), [
    "user:u1",
    "reasoning:r1",
    "assistant:Checking two things",
    "function_call:c1",
    "function_call_output:c1",
    "reasoning:r1",
    "function_call:c2",
    "function_call_output:c2",
  ]);

  // A second turn that carries no reasoning of its own must not inherit the first turn's.
  const sequential = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      think("r1"),
      { type: "function_call", call_id: "c1", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "a" },
      { type: "function_call", call_id: "c2", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "c2", output: "b" },
    ],
  });
  assert.equal(sequential.input.filter((item) => item.type === "reasoning").length, 1);
});

test("repairs mixed function and tool-search calls from one reasoning turn", () => {
  const body = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    input: [
      say("user", "u1"),
      think("r1"),
      { type: "function_call", call_id: "c1", name: "write_stdin", arguments: "{}" },
      {
        type: "tool_search_call",
        call_id: "c2",
        execution: "client",
        arguments: { query: "spreadsheet tool" },
      },
      { type: "function_call_output", call_id: "c1", output: "still running" },
      {
        type: "tool_search_output",
        call_id: "c2",
        status: "completed",
        execution: "client",
        tools: [],
      },
    ],
  });

  assert.deepEqual(shape(body.input), [
    "user:u1",
    "reasoning:r1",
    "function_call:c1",
    "function_call_output:c1",
    "reasoning:r1",
    "tool_search_call:c2",
    "tool_search_output:c2",
  ]);

  assert.notEqual(body.input[1], body.input[4]);
});
test("never asks DeepSeek for parallel tool calls", () => {
  const body = buildDeepSeekBody({
    model: "deepseek/deepseek-v4-flash",
    parallel_tool_calls: true,
    input: [say("user", "u1")],
  });
  assert.equal(body.parallel_tool_calls, false);
});

// Regression: the `upgrade` handler used to leave its detached socket without an
// error listener, so a client reset raised an unhandled 'error' event and took
// the whole router down — Codex then sat in "reconnecting" until a manual start.
test("survives a client reset on an upgrade attempt", async (t) => {
  const proxy = createProxyServer({
    deepSeekKey: "test-key",
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });
  const { port } = proxy.address();

  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(
    "GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\n"
    + "Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  socket.resetAndDestroy();
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Still serving: an unhandled 'error' event would have killed this process.
  const response = await fetch(route(proxyUrl, "/health"));
  assert.equal(response.status, 200);
});

for (const compressed of [false, true]) {
  test(`GPT replay strips only foreign reasoning and resets encoding: ${compressed}`, async (t) => {
    let observed;
    const upstream = http.createServer(async (request, response) => {
      observed = { headers: request.headers, body: JSON.parse(await bodyOf(request)) };
      response.end('{}');
    });
    const proxy = createProxyServer({ chatGptBaseUrl: await listen(upstream), routerToken: ROUTER_TOKEN, logger: { info() {}, error() {} } });
    const url = await listen(proxy);
    t.after(async () => { await close(proxy); await close(upstream); });
    const retained = [
      { type: "reasoning", summary: [], content: [], encrypted_content: "gAAAAABmSealedByChatGptForReplay0000000000000000" },
      { type: "reasoning", summary: [{ type: "summary_text", text: "keep" }] },
      { type: "message", role: "user", content: "reasoning_text is literal user text" },
      { type: "compaction", encrypted_content: "gAAAAABmSealedByChatGptForReplay0000000000000001" },
      { type: "function_call", call_id: "call_1", name: "shell", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: "done" },
    ];
    const body = JSON.stringify({ model: "gpt-5.6-sol", input: [
      ...retained.slice(0, 3),
      { type: "reasoning", encrypted_content: null, content: [{ type: "reasoning_text", text: "foreign" }] },
      { type: "reasoning", content: [{ type: "reasoning_text", text: "foreign without encryption field" }] },
      { type: "compaction", encrypted_content: "dscodex-compaction-v1:rotated-or-invalid" },
      ...retained.slice(3),
    ] });
    const response = await fetch(route(url), { method: "POST", headers: {
      "content-type": "application/json", ...(compressed ? { "content-encoding": "gzip" } : {}),
    }, body: compressed ? gzipSync(body) : body });
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(observed.body.input, retained);
    assert.equal(observed.headers['content-encoding'], undefined);
  });
}

test("GPT replay drops encrypted payloads that another provider issued", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    observed = JSON.parse(await bodyOf(request));
    response.end('{}');
  });
  const proxy = createProxyServer({ chatGptBaseUrl: await listen(upstream), routerToken: ROUTER_TOKEN, logger: { info() {}, error() {} } });
  const url = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  // ChatGPT verifies every encrypted payload it is handed. A reasoning item that came back
  // from a different provider — a DeepSeek token, a DSCodex-sealed blob — cannot be verified,
  // and Codex then fails the turn with "the encrypted content could not be verified /
  // decrypted". That is what breaks a GPT sub-agent spawned from a DeepSeek session: the
  // child's request replays the DeepSeek-flavoured history. Only ChatGPT-issued ciphertext
  // (base64 "gAAAAA…") may be replayed; everything else is dropped.
  const body = JSON.stringify({
    model: "gpt-5.6-sol",
    input: [
      {
        type: "reasoning",
        summary: [],
        content: [{ type: "reasoning_text", text: "deepseek thinking" }],
        encrypted_content: "9591cfc5-c41a-4b44-9f51-a82a2f61d6ff-0",
      },
      { type: "reasoning", summary: [], content: [], encrypted_content: "gAAAAABmSealedByChatGptForReplay0000000000000002" },
      { type: "compaction", encrypted_content: "ZGVlcHNlZWstc2VhbGVkLWJsb2I=" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "go on" }] },
    ],
  });
  const response = await fetch(route(url), { method: "POST", headers: { "content-type": "application/json" }, body });

  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(observed.input.map((item) => item.type), ["reasoning", "message"]);
  assert.equal(observed.input[0].encrypted_content, "gAAAAABmSealedByChatGptForReplay0000000000000002");
});

test("ordinary compressed GPT traffic preserves exact bytes", async (t) => {
  let observed;
  const upstream = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    observed = { headers: request.headers, raw: Buffer.concat(chunks) };
    response.end('{}');
  });
  const proxy = createProxyServer({ chatGptBaseUrl: await listen(upstream), routerToken: ROUTER_TOKEN, logger: { info() {}, error() {} } });
  const url = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });
  const body = gzipSync('{ "model": "gpt-5.6-sol", "input": "hello" }');
  const response = await fetch(route(url), { method: "POST", headers: { "content-encoding": "gzip" }, body });
  await response.text();
  assert.equal(response.status, 200);
  assert.deepEqual(observed.raw, body);
  assert.equal(observed.headers['content-encoding'], 'gzip');
});

function wsRoute(proxyUrl, path = "/v1/responses") {
  return route(proxyUrl, path).replace(/^http/, "ws");
}

async function listenWsUpstream() {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const state = { urls: [], headers: [], messages: [], sockets: [] };
  server.on("upgrade", (request, socket, head) => {
    state.urls.push(request.url);
    state.headers.push(request.headers);
    wss.handleUpgrade(request, socket, head, (ws) => {
      state.sockets.push(ws);
      ws.on("message", (data) => state.messages.push(data.toString()));
    });
  });
  const url = await listen(server);
  return { server, wss, state, url };
}

function waitUntil(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error("timed out"));
      }
    }, 10);
  });
}

function openClient(url, headers) {
  const client = new WebSocket(url, headers ? { headers } : undefined);
  const opened = Promise.race([
    once(client, "open"),
    once(client, "error").then(([error]) => { throw error; }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("websocket open timed out")), 2000)),
  ]).then(() => client);
  return { client, opened };
}

test("websocketTarget rewrites the Codex responses path onto chatgpt.com", () => {
  assert.equal(
    websocketTarget("https://chatgpt.com/backend-api/codex", "/v1/responses"),
    "wss://chatgpt.com/backend-api/codex/responses",
  );
  assert.equal(
    websocketTarget("http://127.0.0.1:9", "/v1/responses", "?session_id=abc"),
    "ws://127.0.0.1:9/responses?session_id=abc",
  );
});

test("requestModel reads nested Codex websocket envelopes", () => {
  assert.equal(requestModel({ model: "gpt-6-astra" }), "gpt-6-astra");
  assert.equal(requestModel({ payload: { model: "deepseek/deepseek-flash" } }), "deepseek/deepseek-flash");
  assert.equal(requestModel({ response: { model: "gpt-5.6-sol" } }), "gpt-5.6-sol");
  assert.equal(requestModel(null), undefined);
});

test("safeCloseCode never emits RFC-forbidden 1005/1006/1015", () => {
  assert.equal(safeCloseCode(1000), 1000);
  assert.equal(safeCloseCode(1008), 1008);
  assert.equal(safeCloseCode(1011), 1011);
  assert.equal(safeCloseCode(1005), 1000);
  assert.equal(safeCloseCode(1006), 1000);
  assert.equal(safeCloseCode(1015), 1000);
  assert.equal(safeCloseCode(undefined), 1000);
});

test("unauthorized websocket probes still get 426", async (t) => {
  const proxy = createProxyServer({
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  await listen(proxy);
  t.after(async () => { await close(proxy); });
  const { port } = proxy.address();
  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(
    "GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1\r\n"
    + "Connection: Upgrade\r\nUpgrade: websocket\r\n"
    + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  );
  const [chunk] = await once(socket, "data");
  assert.match(chunk.toString(), /^HTTP\/1\.1 426 /);
  socket.destroy();
});

test("GPT websocket upgrades are proxied to chatgpt.com", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => {
    for (const socket of upstream.state.sockets) socket.terminate();
    await close(proxy);
    await close(upstream.server);
  });

  const { client, opened } = openClient(wsRoute(proxyUrl), {
    authorization: "Bearer sk-test",
    originator: "codex-test",
  });
  t.after(() => client.terminate());
  await opened;
  await waitUntil(() => upstream.state.sockets.length >= 1);

  client.send(JSON.stringify({
    type: "response.create",
    model: "gpt-5.6-sol",
    input: [{ type: "message", role: "user", content: "hi" }],
  }));
  await waitUntil(() => upstream.state.messages.length >= 1);
  assert.equal(upstream.state.urls[0], "/responses");
  assert.equal(upstream.state.headers[0].authorization, "Bearer sk-test");
  assert.equal(upstream.state.headers[0].originator, "codex-test");
  assert.equal(JSON.parse(upstream.state.messages[0]).model, "gpt-5.6-sol");

  const replied = once(client, "message");
  upstream.state.sockets[0].send(JSON.stringify({ type: "response.created", id: "resp_1" }));
  const [reply] = await replied;
  assert.equal(JSON.parse(reply.toString()).id, "resp_1");
  client.terminate();
});

test("DeepSeek websocket attempts are closed so the client falls back to HTTP", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => {
    await close(proxy);
    await close(upstream.server);
  });

  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => client.terminate());
  await opened;
  client.send(JSON.stringify({
    type: "response.create",
    model: "deepseek/deepseek-flash",
    input: [],
  }));
  const [code] = await once(client, "close");
  assert.equal(code, 1008);
  assert.equal(upstream.state.messages.length, 0);
});

test("GPT websocket rewrite strips foreign DeepSeek reasoning_text", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => {
    for (const socket of upstream.state.sockets) socket.terminate();
    await close(proxy);
    await close(upstream.server);
  });

  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => client.terminate());
  await opened;
  client.send(JSON.stringify({
    type: "response.create",
    model: "gpt-6-astra",
    input: [
      { type: "reasoning", summary: [], encrypted_content: "gAAAAABmSealedByChatGptForReplay0000000000000003" },
      { type: "reasoning", encrypted_content: null, content: [{ type: "reasoning_text", text: "foreign" }] },
      { type: "reasoning", encrypted_content: "9591cfc5-c41a-4b44-9f51-a82a2f61d6ff-0", content: [{ type: "reasoning_text", text: "deepseek placeholder" }] },
      { type: "message", role: "user", content: "hi" },
    ],
  }));
  await waitUntil(() => upstream.state.messages.length >= 1);
  assert.deepEqual(JSON.parse(upstream.state.messages[0]).input, [
    { type: "reasoning", summary: [], encrypted_content: "gAAAAABmSealedByChatGptForReplay0000000000000003" },
    { type: "message", role: "user", content: "hi" },
  ]);
});

test("malformed upgrade request lines do not kill the router", async (t) => {
  const proxy = createProxyServer({
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });
  const { port } = proxy.address();
  const socket = net.connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(
    "GET //[/x HTTP/1.1\r\nHost: 127.0.0.1\r\n"
    + "Connection: Upgrade\r\nUpgrade: websocket\r\n"
    + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
  );
  const [chunk] = await once(socket, "data");
  assert.match(chunk.toString(), /^HTTP\/1\.1 400 /);
  socket.destroy();
  const health = await fetch(`${proxyUrl}/${ROUTER_TOKEN}/health`);
  assert.equal(health.status, 200);
});

test("server.close finishes while an idle proxied websocket is open", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(upstream.server); });
  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => { try { client.terminate(); } catch { /* closed with the server */ } });
  await opened;
  await waitUntil(() => upstream.state.sockets.length >= 1);
  const finished = Promise.race([
    close(proxy),
    new Promise((_, reject) => setTimeout(() => reject(new Error("server.close hung")), 1500)),
  ]);
  await finished;
});

test("upstream close 1005 still closes the Codex client", async (t) => {
  const fake = {
    binaryType: "arraybuffer",
    send() {},
    close() {},
    terminate() {},
    addEventListener(type, fn) {
      this.listeners ??= {};
      (this.listeners[type] ??= []).push(fn);
    },
    emit(type, event) {
      for (const fn of this.listeners?.[type] ?? []) fn(event);
    },
  };
  const proxy = createProxyServer({
    chatGptBaseUrl: "http://127.0.0.1:9",
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
    openWebSocket() {
      queueMicrotask(() => fake.emit("open", {}));
      return fake;
    },
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });
  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => client.terminate());
  await opened;
  const closed = once(client, "close");
  fake.emit("close", { code: 1005, reason: "" });
  const [code] = await Promise.race([
    closed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("client did not close")), 1000)),
  ]);
  assert.equal(code, 1000);
});

test("second websocket turn still strips foreign reasoning and rejects DeepSeek", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => {
    for (const socket of upstream.state.sockets) socket.terminate();
    await close(proxy);
    await close(upstream.server);
  });
  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => client.terminate());
  await opened;
  client.send(JSON.stringify({
    type: "response.create",
    model: "gpt-6-astra",
    input: [{ type: "message", role: "user", content: "one" }],
  }));
  await waitUntil(() => upstream.state.messages.length >= 1);
  client.send(JSON.stringify({
    type: "response.create",
    model: "gpt-6-astra",
    input: [
      { type: "reasoning", encrypted_content: null, content: [{ type: "reasoning_text", text: "foreign" }] },
      { type: "message", role: "user", content: "two" },
    ],
  }));
  await waitUntil(() => upstream.state.messages.length >= 2);
  assert.deepEqual(JSON.parse(upstream.state.messages[1]).input, [
    { type: "message", role: "user", content: "two" },
  ]);
  client.send(JSON.stringify({
    type: "response.create",
    model: "deepseek/deepseek-flash",
    input: [{ type: "message", role: "user", content: "three" }],
  }));
  const [code] = await once(client, "close");
  assert.equal(code, 1008);
  assert.equal(upstream.state.messages.length, 2);
});

test("upstream connect refusal closes the Codex websocket with 1011", async (t) => {
  const proxy = createProxyServer({
    chatGptBaseUrl: "http://127.0.0.1:1",
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); });
  const { client, opened } = openClient(wsRoute(proxyUrl));
  t.after(() => client.terminate());
  await opened;
  const [code] = await Promise.race([
    once(client, "close"),
    new Promise((_, reject) => setTimeout(() => reject(new Error("client did not close after refused upstream")), 2000)),
  ]);
  assert.equal(code, 1011);
});

test("routingHintModel reads the model from the Codex routing hint header", () => {
  assert.equal(
    routingHintModel({ headers: { "x-codex-routing-hint": "model=deepseek/deepseek-flash;tier=priority" } }),
    "deepseek/deepseek-flash",
  );
  assert.equal(
    routingHintModel({ headers: { "x-codex-routing-hint": "model=gpt-5.6-sol" } }),
    "gpt-5.6-sol",
  );
  assert.equal(routingHintModel({ headers: {} }), "");
  assert.equal(routingHintModel({ headers: { "x-codex-routing-hint": "tier=priority" } }), "");
  assert.equal(routingHintModel({ headers: { "x-codex-routing-hint": 42 } }), "");
  assert.equal(routingHintModel(undefined), "");
});

test("DeepSeek-hinted upgrade is rejected with 426 before any upstream dial", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream.server); });
  const { port } = new URL(proxyUrl);
  const socket = net.connect(Number(port), "127.0.0.1");
  await once(socket, "connect");
  socket.write(
    `GET /${ROUTER_TOKEN}/v1/responses HTTP/1.1\r\nHost: 127.0.0.1\r\n`
    + "Connection: Upgrade\r\nUpgrade: websocket\r\n"
    + "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n"
    + "x-codex-routing-hint: model=deepseek/deepseek-flash;tier=priority\r\n\r\n",
  );
  const [chunk] = await once(socket, "data");
  assert.match(chunk.toString(), /^HTTP\/1\.1 426 /);
  assert.equal(upstream.state.sockets.length, 0);
  socket.destroy();
  const health = await fetch(`${proxyUrl}/${ROUTER_TOKEN}/health`);
  assert.equal(health.status, 200);
});

test("GPT-hinted upgrade still proxies to chatgpt.com", async (t) => {
  const upstream = await listenWsUpstream();
  const proxy = createProxyServer({
    chatGptBaseUrl: upstream.url,
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
  });
  const proxyUrl = await listen(proxy);
  t.after(async () => {
    for (const socket of upstream.state.sockets) socket.terminate();
    await close(proxy);
    await close(upstream.server);
  });
  const { client, opened } = openClient(wsRoute(proxyUrl), { "x-codex-routing-hint": "model=gpt-5.6-sol" });
  t.after(() => { try { client.terminate(); } catch { /* already closed */ } });
  await opened;
  await waitUntil(() => upstream.state.sockets.length >= 1);
  assert.equal(upstream.state.sockets.length, 1);
});

const NATIVE_MODEL = {
  slug: "gpt-6-luna",
  display_name: "GPT-6-Luna",
  visibility: "list",
  supported_in_api: true,
  priority: 1,
  base_instructions: "You are Codex, based on GPT-5.",
};

async function modelsUpstream(t, handler) {
  const seen = [];
  const upstream = http.createServer((request, response) => {
    seen.push({ url: request.url, headers: request.headers });
    handler(request, response);
  });
  const upstreamUrl = await listen(upstream);
  t.after(() => close(upstream));
  return { seen, upstreamUrl: `${upstreamUrl}/backend-api/codex` };
}

async function modelsProxy(t, options) {
  const proxy = createProxyServer({
    logger: { info() {}, error() {} },
    routerToken: ROUTER_TOKEN,
    ...options,
  });
  const proxyUrl = await listen(proxy);
  t.after(() => close(proxy));
  return proxyUrl;
}

test("serves the live ChatGPT model list with Flash merged in", async (t) => {
  const { seen, upstreamUrl } = await modelsUpstream(t, (request, response) => {
    response.writeHead(200, { "content-type": "application/json", etag: 'W/"live"' });
    response.end(JSON.stringify({ models: [NATIVE_MODEL, { ...NATIVE_MODEL, slug: "gpt-5.5" }] }));
  });
  const refreshed = [];
  const proxyUrl = await modelsProxy(t, {
    chatGptBaseUrl: upstreamUrl,
    // Stale snapshot: gpt-6-astra has been retired upstream and must not survive.
    models: [{ ...NATIVE_MODEL, slug: "gpt-6-astra" }],
    onModelsRefreshed: (catalog) => refreshed.push(catalog),
  });

  const response = await fetch(route(proxyUrl, "/v1/models?client_version=0.155.0"), {
    headers: { authorization: "Bearer chatgpt-oauth", "chatgpt-account-id": "acct", originator: "codex_cli_rs" },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("etag"), 'W/"live"');
  const { models } = await response.json();
  assert.deepEqual(models.map((model) => model.slug), ["deepseek/deepseek-flash", "gpt-6-luna", "gpt-5.5"]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "/backend-api/codex/models?client_version=0.155.0");
  assert.equal(seen[0].headers.authorization, "Bearer chatgpt-oauth");
  assert.equal(seen[0].headers["chatgpt-account-id"], "acct");
  assert.ok(!seen[0].url.includes(ROUTER_TOKEN));
  assert.deepEqual(refreshed.map((catalog) => catalog.models.length), [3]);
});

test("passes ChatGPT auth failures on /models through so Codex can refresh its login", async (t) => {
  const { upstreamUrl } = await modelsUpstream(t, (request, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end('{"detail":"token expired"}');
  });
  const proxyUrl = await modelsProxy(t, { chatGptBaseUrl: upstreamUrl, models: [NATIVE_MODEL] });
  const response = await fetch(route(proxyUrl, "/v1/models?client_version=0.155.0"));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { detail: "token expired" });
});

test("falls back to the last good model list when ChatGPT is unreachable or failing", async (t) => {
  const { upstreamUrl } = await modelsUpstream(t, (request, response) => {
    response.writeHead(503);
    response.end("down");
  });
  const fallback = [{ ...NATIVE_MODEL, slug: "deepseek/deepseek-flash" }, NATIVE_MODEL];
  for (const chatGptBaseUrl of [upstreamUrl, "http://127.0.0.1:9/backend-api/codex"]) {
    const proxyUrl = await modelsProxy(t, { chatGptBaseUrl, models: fallback });
    const response = await fetch(route(proxyUrl, "/v1/models?client_version=0.155.0"));
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).models.map((model) => model.slug), ["deepseek/deepseek-flash", "gpt-6-luna"]);
  }
  const bare = await modelsProxy(t, { chatGptBaseUrl: upstreamUrl });
  assert.equal((await fetch(route(bare, "/v1/models"))).status, 502);
});

function imageBody(imageCount, bytesPerImage) {
  const filler = "A".repeat(bytesPerImage);
  return {
    model: "deepseek/deepseek-flash",
    input: Array.from({ length: imageCount }, (_, index) => ({
      type: "function_call_output",
      call_id: `call-${index}`,
      output: [{
        type: "input_image",
        image_url: `data:image/png;base64,${index}${filler}`,
        // Real Codex image blocks carry `detail`; a marker must not inherit it.
        detail: "high",
      }],
    })),
  };
}

function sizeOf(body) {
  return Buffer.byteLength(JSON.stringify(body), "utf8");
}

test("image compaction leaves a body that already fits the budget untouched", () => {
  const body = imageBody(3, 1024);
  const before = JSON.stringify(body);
  const result = compactImagesToBudget(body, 8 * 1024 * 1024);
  assert.deepEqual(result, { before: sizeOf(body), after: sizeOf(body), dropped: 0, images: 0 });
  assert.equal(JSON.stringify(body), before);
});

test("image compaction drops the oldest images until the body fits", () => {
  const body = imageBody(12, 512 * 1024);
  const budget = 2 * 1024 * 1024;
  const result = compactImagesToBudget(body, budget, { keepRecent: 3 });
  assert.ok(result.before > budget, `expected the fixture to start oversized, got ${result.before}`);
  assert.ok(result.after <= budget, `expected compaction to fit the budget, got ${result.after}`);
  assert.equal(result.images, 12);
  assert.ok(result.dropped >= 9, `expected at least the 9 oldest images dropped, got ${result.dropped}`);

  const parts = body.input.flatMap((item) => item.output);
  const kept = parts.filter((part) => part.type === "input_image");
  assert.equal(kept.length, 12 - result.dropped);
  // The newest turn must survive: the tail of the history is what is being answered.
  assert.equal(parts[parts.length - 1].type, "input_image");
  for (const part of parts.slice(0, result.dropped)) {
    assert.equal(part.type, "input_text");
    assert.equal(part.image_url, undefined);
    assert.match(part.text, /image omitted by DSCodex/);
  }
});

// The direction only shows when the budget is met before the whole droppable
// range is consumed: dropping all of it looks identical either way. A previous
// loop walked the range backwards and kept the oldest picture while discarding
// the ones closest to the live window.
test("a partial compaction keeps the newest images, not the oldest", () => {
  const imageCount = 12;
  const keepRecent = 4;
  const droppable = imageCount - keepRecent;
  const body = imageBody(imageCount, 512 * 1024);
  const perImage = sizeOf(body) / imageCount;
  // Enough for 7 survivors, so 5 of the 8 droppable images have to go.
  const budget = Math.floor(perImage * 7.5);

  const result = compactImagesToBudget(body, budget, { keepRecent });
  assert.ok(result.after <= budget, `expected compaction to fit the budget, got ${result.after}`);
  assert.ok(
    result.dropped > 0 && result.dropped < droppable,
    `expected a partial drop of 1..${droppable - 1} images to make the direction observable, got ${result.dropped}`,
  );

  const parts = body.input.flatMap((item) => item.output);
  const survivors = parts
    .map((part, index) => (part.type === "input_image" ? index : -1))
    .filter((index) => index >= 0);
  assert.deepEqual(
    survivors,
    Array.from({ length: imageCount - result.dropped }, (_, index) => index + result.dropped),
    "the surviving images must be the newest tail of the history",
  );
  assert.equal(parts[0].type, "input_text", "the oldest image must be the first to go");
  assert.equal(parts[parts.length - 1].type, "input_image");
});

test("a replaced image leaves a clean self-describing record in its own slot", () => {
  const body = imageBody(6, 512 * 1024);
  const perImage = sizeOf(body) / 6;
  const result = compactImagesToBudget(body, Math.floor(perImage * 4.5), { keepRecent: 4 });
  assert.equal(result.dropped, 2);

  const replaced = body.input[0].output[0];
  assert.deepEqual(Object.keys(replaced).sort(), ["text", "type"]);
  assert.equal(replaced.type, "input_text");
  assert.match(replaced.text, /image omitted by DSCodex/);
  assert.match(replaced.text, /transcript image 1 of 6/);
  assert.match(replaced.text, /image\/png/);

  // The item keeps its identity and its output array, so the tool-call replay
  // pairing that DeepSeek requires is untouched.
  assert.equal(body.input[0].type, "function_call_output");
  assert.equal(body.input[0].call_id, "call-0");
  assert.ok(Array.isArray(body.input[0].output));
  assert.equal(body.input[1].output[0].type, "input_text");
  assert.match(body.input[1].output[0].text, /transcript image 2 of 6/);
  assert.equal(body.input[2].output[0].type, "input_image");
});
