# mcp-sandbox-inspector

[![CI](https://github.com/AI-GrandFather/mcp-sandbox-inspector/actions/workflows/ci.yml/badge.svg)](https://github.com/AI-GrandFather/mcp-sandbox-inspector/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](./package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)](./LICENSE)

Zero-dependency **Model Context Protocol (MCP)** server debugger, context-window token profiler, golden snapshot tester, and automated security fuzzer for `stdio` and Streamable HTTP/SSE servers.

Built with Node.js 20+ standard library only—no runtime dependencies, no external CDNs, no paid APIs.

---

![Terminal demo of mcp-sandbox-inspector](docs/demo.svg)

Run it without cloning or installing (Node.js 20 or newer):

```bash
npx github:AI-GrandFather/mcp-sandbox-inspector tokens -- node mock-mcp-server.mjs
```

[What changed in the latest version](CHANGELOG.md)

## Why This Exists

Shipping an MCP server into an LLM agent loop creates three failure modes that ordinary unit tests miss:

1. **Context-window bloat:** Verbose tool descriptions, redundant parameter docs, and giant enums silently burn thousands of tokens on every turn.
2. **Protocol & input-validation gaps:** Missing `-32602` validation, unhandled boundary numbers, path-traversal inputs, leaked stack traces, or prompt-injection payloads embedded in tool outputs.
3. **Silent regressions in CI:** Tool responses drift in shape or latency without deterministic golden assertions.

`mcp-sandbox-inspector` audits all three from one CLI or a local zero-CDN web UI.

---

## Features

- **Real JSON-RPC 2.0 Transports (`stdio` + Streamable HTTP/SSE):** Spawns any `stdio` MCP server or connects to Streamable HTTP endpoints (`application/json` & `text/event-stream`), tracking `Mcp-Session-Id`, notifications, stderr, timeouts, and protocol compliance.
- **Context-Window Token Profiler:** Estimates per-tool token footprints (name + description + JSON Schema), flags bloated schemas (>400 tokens), verbose/redundant descriptions, missing parameter docs, large enums, and deep nesting, and estimates tokens saved per turn.
- **Automated Security & Robustness Fuzzer:** Generates targeted schema-aware probes (missing required fields, type confusion, boundary numbers, oversized strings, path-traversal probes, safe SQL/command canary markers) and scans every response for server crashes, hangs, stack-trace leaks, secret leaks, and prompt-injection patterns in tool outputs. Exports **SARIF 2.1.0** for GitHub Code Scanning.
- **Golden Snapshot Test Runner:** Deterministic CI test suites (`mcp-inspect test suite.json`) with JSON Schema validation, partial JSON matching, regex/substring checks, error-code assertions, and latency budgets.
- **Zero-CDN Local Web Inspector:** Run `mcp-inspect ui` to browse tools/resources/prompts, invoke tools via auto-generated forms from `inputSchema`, view an inline SVG token-footprint chart, and run the fuzzer interactively.

---

## Quick Start

Requires **Node.js 20+**.

```bash
git clone https://github.com/AI-GrandFather/mcp-sandbox-inspector.git
cd mcp-sandbox-inspector

# Run the full end-to-end test suite
npm test

# Try all commands against the bundled mock MCP server
npm run demo:audit
npm run demo:tokens
npm run demo:fuzz
npm run demo:test
npm run demo:ui
```

Or install globally / link locally:

```bash
npm link
mcp-inspect --help
```

---

## CLI Reference

Point `mcp-inspect` at any `stdio` server after `--`, or pass `--url <http-url>` for Streamable HTTP/SSE servers.

### 1. Full Audit
```bash
mcp-inspect audit -- node path/to/your-mcp-server.mjs
mcp-inspect audit --url http://localhost:8080/mcp --header "Authorization: Bearer <token>"
```

### 2. Context-Window Token Profiler
```bash
mcp-inspect tokens -- node path/to/your-mcp-server.mjs
mcp-inspect tokens --threshold 300 --json -- node path/to/your-mcp-server.mjs
```

### 3. Automated Security Fuzzer + SARIF Export
```bash
mcp-inspect fuzz --fail-on high --sarif mcp-fuzz.sarif -- node path/to/your-mcp-server.mjs
mcp-inspect fuzz --tools read_doc,fetch_notes -- node path/to/your-mcp-server.mjs
```

### 4. Interactive Tool Call
```bash
mcp-inspect call --tool calculate --args '{"op":"add","a":19,"b":23}' -- node examples/mock-mcp-server.mjs
```

### 5. Golden Snapshot Tests (CI)
```bash
mcp-inspect test examples/sample-suite.json -- node examples/mock-mcp-server.mjs
```

### 6. Local Web Inspector UI
```bash
mcp-inspect ui --port 3890 -- node examples/mock-mcp-server.mjs
# Open http://127.0.0.1:3890
```

---

## Golden Snapshot Suite Format

```json
{
  "name": "My MCP Server Golden Suite",
  "defaults": { "maxLatencyMs": 1000 },
  "cases": [
    {
      "name": "calculate returns sum",
      "tool": "calculate",
      "args": { "op": "add", "a": 19, "b": 23 },
      "expect": {
        "isError": false,
        "json": { "result": 42 },
        "schema": {
          "type": "object",
          "required": ["op", "a", "b", "result"],
          "properties": { "result": { "type": "number" } }
        }
      }
    }
  ]
}
```

---

## Programmatic API

```js
import { StdioTransport, McpClient, profileTools, fuzzServer, toSarif } from "mcp-sandbox-inspector";

const transport = new StdioTransport({ command: "node", args: ["examples/mock-mcp-server.mjs"] });
const client = new McpClient(transport);

await client.initialize();
const tools = await client.listAllTools();
const tokenReport = profileTools(tools);
const fuzzReport = await fuzzServer(client, { tools });
const sarif = toSarif(fuzzReport);

await client.close();
```

---

## Architecture

| Module | Responsibility |
| --- | --- |
| `src/transport.mjs` | `StdioTransport` (newline-delimited JSON-RPC 2.0, stderr capture, timeouts, clean shutdown) and `HttpTransport` (Streamable HTTP + SSE + `Mcp-Session-Id`) |
| `src/client.mjs` | Full MCP lifecycle (`initialize`, `ping`, `tools/*`, `resources/*`, `prompts/*`), JSON-RPC 2.0 compliance checks, latency percentiles |
| `src/token-profiler.mjs` | Deterministic BPE-like token estimator, schema bloat & description analyzer, per-turn savings estimator |
| `src/fuzzer.mjs` | Schema-driven adversarial probe generator, output prompt-injection/secret/stack-trace scanner, SARIF 2.1.0 exporter |
| `src/snapshot.mjs` | Golden snapshot runner with built-in JSON Schema validator, partial JSON diffing, regex/substring & latency assertions |
| `src/ui-server.mjs` | Zero-CDN local web inspector with auto-generated tool forms and inline SVG token bar chart |
| `bin/mcp-inspect.mjs` | CLI entrypoint (`audit`, `tokens`, `fuzz`, `call`, `test`, `ui`) |

---

## License

MIT © 2026 [Mian Muhammad Athar](https://atharbuilds.com)
