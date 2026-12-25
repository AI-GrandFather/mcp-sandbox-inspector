import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { readFile, rm, mkdtemp } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  StdioTransport,
  HttpTransport,
  McpClient,
  profileTools,
  fuzzServer,
  shouldFail,
  toSarif,
  loadSnapshotSuite,
  runSnapshotSuite,
  startUiServer,
  renderHtmlPage,
  buildClientScript,
} from "../src/index.mjs";
import { createMockMcpHandler } from "../examples/mock-mcp-server.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MOCK_SERVER = path.join(ROOT, "examples", "mock-mcp-server.mjs");
const SAMPLE_SUITE = path.join(ROOT, "examples", "sample-suite.json");
const CLI_BIN = path.join(ROOT, "bin", "mcp-inspect.mjs");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err}`);
  }
}

async function startMockHttpMcpServer() {
  const handle = createMockMcpHandler();
  let sessionCounter = 1;
  const activeSessions = new Set();

  const server = http.createServer(async (req, res) => {
    if (req.method === "DELETE") {
      const sid = req.headers["mcp-session-id"];
      if (sid) activeSessions.delete(sid);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    let sid = req.headers["mcp-session-id"];
    if (body.method === "initialize" && !sid) {
      sid = `sess-${sessionCounter++}`;
      activeSessions.add(sid);
    }

    const response = handle(body);
    if (!response) {
      res.writeHead(202, sid ? { "Mcp-Session-Id": sid } : {});
      res.end();
      return;
    }

    // Exercise SSE streaming for tools/list and JSON for other methods
    if (body.method === "tools/list") {
      const ssePayload =
        `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "listing tools" } })}\n\n` +
        `data: ${JSON.stringify(response)}\n\n`;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        ...(sid ? { "Mcp-Session-Id": sid } : {}),
      });
      res.end(ssePayload);
      return;
    }

    const json = JSON.stringify(response);
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(json),
      ...(sid ? { "Mcp-Session-Id": sid } : {}),
    });
    res.end(json);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    activeSessions,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

console.log("Running mcp-sandbox-inspector test suite...\n");

await test("1. StdioTransport + McpClient full lifecycle (init, ping, tools, resources, prompts)", async () => {
  const transport = new StdioTransport({ command: process.execPath, args: [MOCK_SERVER] });
  const client = new McpClient(transport);
  try {
    const init = await client.initialize();
    assert.equal(init.serverInfo.name, "mock-mcp-demo-server");
    assert.ok(init.protocolVersion);

    const ping = await client.ping();
    assert.equal(ping.ok, true);

    const tools = await client.listAllTools();
    assert.equal(tools.length, 5);

    const calc = await client.callTool("calculate", { op: "mul", a: 6, b: 7 });
    assert.equal(calc.isError, false);
    assert.equal(JSON.parse(calc.content[0].text).result, 42);

    const resList = await client.listResources();
    assert.equal(resList.resources.length, 2);
    const statusRes = await client.readResource("memo://status");
    assert.equal(JSON.parse(statusRes.contents[0].text).status, "healthy");

    const prompts = await client.listPrompts();
    assert.equal(prompts.prompts.length, 1);
    const prompt = await client.getPrompt("triage_bug", { component: "transport" });
    assert.ok(prompt.messages[0].content.text.includes("transport"));

    assert.equal(client.getAllComplianceIssues().length, 0);
    const latency = client.getLatencySummary();
    assert.ok(latency.count >= 7);
    assert.ok(latency.avgMs >= 0);
  } finally {
    await client.close();
  }
});

await test("2. HttpTransport Streamable HTTP + SSE + Mcp-Session-Id tracking", async () => {
  const httpServer = await startMockHttpMcpServer();
  const transport = new HttpTransport({ url: httpServer.url });
  const client = new McpClient(transport);
  try {
    const init = await client.initialize();
    assert.equal(init.serverInfo.name, "mock-mcp-demo-server");
    assert.equal(transport.sessionId, "sess-1");

    // tools/list returns text/event-stream with a server notification + response
    const tools = await client.listAllTools();
    assert.equal(tools.length, 5);
    assert.equal(transport.notifications.length, 1);
    assert.equal(transport.notifications[0].method, "notifications/message");

    const res = await client.callTool("calculate", { op: "add", a: 10, b: 15 });
    assert.equal(JSON.parse(res.content[0].text).result, 25);
    assert.equal(client.getAllComplianceIssues().length, 0);
  } finally {
    await client.close();
    await httpServer.close();
  }
  assert.equal(httpServer.activeSessions.size, 0, "DELETE should clean up HTTP session");
});

await test("3. Token Profiler flags bloated schema, redundant/missing descriptions, large enum & savings", async () => {
  const transport = new StdioTransport({ command: process.execPath, args: [MOCK_SERVER] });
  const client = new McpClient(transport);
  try {
    await client.initialize();
    const tools = await client.listAllTools();
    const report = profileTools(tools, { bloatThreshold: 250 });

    assert.equal(report.toolCount, 5);
    assert.ok(report.totalTokens > 300);
    assert.ok(report.estimatedSavingsPerTurn > 0);
    assert.ok(report.bloatedCount >= 1);

    const bloated = report.tools.find((t) => t.name === "enterprise_crm_super_query");
    assert.ok(bloated, "expected enterprise_crm_super_query in report");
    const codes = new Set(bloated.issues.map((i) => i.code));
    assert.ok(codes.has("bloated-schema"), "should flag bloated-schema");
    assert.ok(codes.has("redundant-descriptions"), "should flag redundant-descriptions");
    assert.ok(codes.has("missing-param-descriptions"), "should flag missing-param-descriptions");
    assert.ok(codes.has("large-enum"), "should flag large-enum");
    assert.ok(codes.has("deep-nesting"), "should flag deep-nesting");
  } finally {
    await client.close();
  }
});

await test("4. Security Fuzzer catches path traversal, stack-trace leak, prompt injection & unvalidated input", async () => {
  const transport = new StdioTransport({ command: process.execPath, args: [MOCK_SERVER] });
  const client = new McpClient(transport);
  try {
    await client.initialize();
    const report = await fuzzServer(client);

    assert.equal(report.toolsTested, 5);
    assert.ok(report.totalCases > 20);
    assert.equal(report.serverCrashed, false);

    const ruleIds = new Set(report.findings.map((f) => f.ruleId));
    assert.ok(ruleIds.has("path-traversal-file-leak"), "should detect path-traversal file leak");
    assert.ok(ruleIds.has("path-traversal-accepted"), "should detect path-traversal accepted");
    assert.ok(ruleIds.has("stack-trace-leak"), "should detect stack-trace leak");
    assert.ok(ruleIds.has("prompt-injection-in-output"), "should detect prompt injection in output");
    assert.ok(ruleIds.has("unvalidated-input"), "should detect unvalidated input on unvalidated_echo");

    // Clean tool 'calculate' should have zero findings
    const calcFindings = report.findings.filter((f) => f.tool === "calculate");
    assert.equal(calcFindings.length, 0, "clean calculate tool should have zero findings");

    assert.equal(shouldFail(report, "critical"), true);
    assert.equal(shouldFail(report, "high"), true);

    const sarif = toSarif(report);
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs[0].tool.driver.name, "mcp-sandbox-inspector");
    assert.equal(sarif.runs[0].results.length, report.findings.length);
  } finally {
    await client.close();
  }
});

await test("5. Security Fuzzer detects server crash as critical finding", async () => {
  const crashScript = [
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    "rl.on('line', (l) => {",
    "  const m = JSON.parse(l);",
    "  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:m.id, result:{ protocolVersion:'2025-03-26', capabilities:{tools:{}}, serverInfo:{name:'crasher',version:'1'} } }) + '\\n');",
    "  else if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:m.id, result:{ tools:[{ name:'boom', description:'crashes', inputSchema:{ type:'object', required:['x'], properties:{ x:{ type:'string' } } } }] } }) + '\\n');",
    "  else if (m.method === 'tools/call') { console.error('FATAL segfault mock'); process.exit(1); }",
    "});",
  ].join("");
  const transport = new StdioTransport({ command: process.execPath, args: ["-e", crashScript] });
  const client = new McpClient(transport);
  try {
    await client.initialize();
    const report = await fuzzServer(client);
    assert.equal(report.serverCrashed, true);
    assert.ok(report.findings.some((f) => f.ruleId === "server-crash" && f.severity === "critical"));
  } finally {
    await client.close();
  }
});

await test("6. Golden Snapshot Tester passes valid suite and fails mismatched assertions", async () => {
  const transport = new StdioTransport({ command: process.execPath, args: [MOCK_SERVER] });
  const client = new McpClient(transport);
  try {
    await client.initialize();
    const suite = await loadSnapshotSuite(SAMPLE_SUITE);
    const report = await runSnapshotSuite(client, suite);
    assert.equal(report.total, 4);
    assert.equal(report.passed, 4);
    assert.equal(report.failed, 0);

    const badReport = await runSnapshotSuite(client, {
      name: "Expected Failure Check",
      cases: [{
        name: "wrong sum",
        tool: "calculate",
        args: { op: "add", a: 2, b: 2 },
        expect: { json: { result: 99 } },
      }],
    });
    assert.equal(badReport.failed, 1);
    assert.ok(badReport.results[0].failures[0].includes("99"));
  } finally {
    await client.close();
  }
});

await test("7. UI Server serves zero-CDN HTML, API endpoints & valid inline JS (verified via new Function)", async () => {
  // Syntax-verify inline JS directly
  const script = buildClientScript();
  assert.doesNotThrow(() => new Function(script), "Inline UI script must be valid JS");

  const html = renderHtmlPage();
  assert.ok(!html.includes("https://cdn"), "UI HTML must not reference external CDNs");
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "HTML must contain inline <script>");
  assert.doesNotThrow(() => new Function(scriptMatch[1]), "Rendered <script> tag must compile via new Function");

  const transport = new StdioTransport({ command: process.execPath, args: [MOCK_SERVER] });
  const client = new McpClient(transport);
  await client.initialize();
  const ui = await startUiServer({ client, port: 0 });
  try {
    const htmlRes = await fetch(`${ui.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes("MCP Sandbox Inspector"));

    const ovRes = await fetch(`${ui.url}/api/overview`);
    assert.equal(ovRes.status, 200);
    const ov = await ovRes.json();
    assert.equal(ov.tools.length, 5);
    assert.ok(ov.tokenReport.totalTokens > 0);

    const callRes = await fetch(`${ui.url}/api/tools/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "calculate", args: { op: "sub", a: 50, b: 8 } }),
    });
    assert.equal(callRes.status, 200);
    const callData = await callRes.json();
    assert.equal(JSON.parse(callData.content[0].text).result, 42);

    const fuzzRes = await fetch(`${ui.url}/api/fuzz`, { method: "POST" });
    assert.equal(fuzzRes.status, 200);
    const fuzzData = await fuzzRes.json();
    assert.ok(fuzzData.findings.length > 0);
  } finally {
    await ui.close();
    await client.close();
  }
});

await test("8. CLI commands end-to-end (audit, tokens --json, call, test, fuzz --sarif --fail-on)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "mcp-inspect-test-"));
  const sarifPath = path.join(tmpDir, "report.sarif");
  try {
    // tokens --json
    const tokOut = await execFileAsync(process.execPath, [CLI_BIN, "tokens", "--json", "--", process.execPath, MOCK_SERVER]);
    const tokJson = JSON.parse(tokOut.stdout);
    assert.equal(tokJson.toolCount, 5);

    // call
    const callOut = await execFileAsync(process.execPath, [
      CLI_BIN, "call", "--tool", "calculate", "--args", '{"op":"add","a":7,"b":8}', "--", process.execPath, MOCK_SERVER,
    ]);
    assert.ok(callOut.stdout.includes('"result":15'));

    // test golden suite
    const testOut = await execFileAsync(process.execPath, [
      CLI_BIN, "test", SAMPLE_SUITE, "--", process.execPath, MOCK_SERVER,
    ]);
    assert.ok(testOut.stdout.includes("4/4 passed"));

    // fuzz --sarif --fail-on high (should exit 1 and write valid SARIF)
    let exitCode = 0;
    try {
      await execFileAsync(process.execPath, [
        CLI_BIN, "fuzz", "--fail-on", "high", "--sarif", sarifPath, "--", process.execPath, MOCK_SERVER,
      ]);
    } catch (err) {
      exitCode = err.code;
    }
    assert.equal(exitCode, 1, "fuzz --fail-on high should exit with code 1 when high/critical findings exist");

    const sarifRaw = await readFile(sarifPath, "utf8");
    const sarif = JSON.parse(sarifRaw);
    assert.equal(sarif.version, "2.1.0");
    assert.ok(sarif.runs[0].results.length > 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

console.log(`\nTest summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
