#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import {
  StdioTransport,
  HttpTransport,
  McpClient,
  profileTools,
  formatTokenReport,
  fuzzServer,
  shouldFail,
  toSarif,
  formatFuzzReport,
  loadSnapshotSuite,
  runSnapshotSuite,
  formatSnapshotReport,
  startUiServer,
} from "../src/index.mjs";

const VERSION = "1.1.0";

function printHelp() {
  console.log(`mcp-inspect v${VERSION} — Zero-dependency MCP server debugger, token profiler & security fuzzer

Usage:
  mcp-inspect audit [--json] (-- <cmd...> | --url <http-url>)
  mcp-inspect tokens [--json] [--threshold <n>] (-- <cmd...> | --url <http-url>)
  mcp-inspect fuzz [--fail-on critical|high|medium|low] [--sarif <path>] [--tools <a,b>] [--json] (-- <cmd...> | --url <http-url>)
  mcp-inspect call --tool <name> [--args '<json>'] [--json] (-- <cmd...> | --url <http-url>)
  mcp-inspect test <suite.json> [--json] (-- <cmd...> | --url <http-url>)
  mcp-inspect ui [--port 3890] (-- <cmd...> | --url <http-url>)

Options:
  --url <url>           Connect to a Streamable HTTP / SSE MCP server instead of spawning stdio
  --header "K: V"       Extra HTTP header for --url (repeatable)
  --timeout <ms>        Per-request timeout in ms (default: 10000)
  --json                Emit machine-readable JSON output
  -h, --help            Show help
  -v, --version         Show version
`);
}

function parseArgs(argv) {
  const dashIdx = argv.indexOf("--");
  const flagPart = dashIdx === -1 ? argv : argv.slice(0, dashIdx);
  const cmdPart = dashIdx === -1 ? [] : argv.slice(dashIdx + 1);

  const command = flagPart[0] && !flagPart[0].startsWith("-") ? flagPart[0] : null;
  const positional = [];
  const flags = { headers: {} };

  for (let i = command ? 1 : 0; i < flagPart.length; i++) {
    const arg = flagPart[i];
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
    } else if (arg === "-v" || arg === "--version") {
      flags.version = true;
    } else if (arg === "--json") {
      flags.json = true;
    } else if (arg === "--url") {
      flags.url = flagPart[++i];
    } else if (arg === "--header") {
      const h = flagPart[++i] || "";
      const sep = h.indexOf(":");
      if (sep !== -1) {
        flags.headers[h.slice(0, sep).trim()] = h.slice(sep + 1).trim();
      }
    } else if (arg === "--timeout") {
      flags.timeout = Number(flagPart[++i]);
    } else if (arg === "--threshold") {
      flags.threshold = Number(flagPart[++i]);
    } else if (arg === "--fail-on") {
      flags.failOn = flagPart[++i];
    } else if (arg === "--sarif") {
      flags.sarif = flagPart[++i];
    } else if (arg === "--tools") {
      flags.tools = (flagPart[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--tool") {
      flags.tool = flagPart[++i];
    } else if (arg === "--args") {
      flags.args = flagPart[++i];
    } else if (arg === "--port") {
      flags.port = Number(flagPart[++i]);
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return { command, positional, flags, cmdPart };
}

function createTransport(flags, cmdPart) {
  const timeoutMs = Number.isFinite(flags.timeout) && flags.timeout > 0 ? flags.timeout : 10_000;
  if (flags.url) {
    return new HttpTransport({ url: flags.url, headers: flags.headers, timeoutMs });
  }
  if (cmdPart.length === 0) {
    throw new Error("Provide a server command after '--' (e.g. -- node server.mjs) or pass --url <http-url>.");
  }
  return new StdioTransport({ command: cmdPart[0], args: cmdPart.slice(1), timeoutMs });
}

async function main() {
  const { command, positional, flags, cmdPart } = parseArgs(process.argv.slice(2));

  if (flags.version) {
    console.log(VERSION);
    return;
  }
  if (flags.help || !command) {
    printHelp();
    return;
  }

  const transport = createTransport(flags, cmdPart);
  const client = new McpClient(transport);

  try {
    const init = await client.initialize();

    if (command === "audit") {
      const tools = await client.listAllTools();
      let resources = [];
      let prompts = [];
      try { resources = (await client.listResources()).resources; } catch { /* optional */ }
      try { prompts = (await client.listPrompts()).prompts; } catch { /* optional */ }

      const tokenReport = profileTools(tools, flags.threshold ? { bloatThreshold: flags.threshold } : {});
      const fuzzReport = await fuzzServer(client, { tools });
      const compliance = client.getAllComplianceIssues();
      const latency = client.getLatencySummary();

      const payload = {
        serverInfo: init.serverInfo,
        protocolVersion: init.protocolVersion,
        capabilities: init.capabilities,
        counts: { tools: tools.length, resources: resources.length, prompts: prompts.length },
        complianceIssues: compliance,
        latency,
        tokenReport,
        fuzzReport,
      };

      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(`MCP Audit: ${init.serverInfo?.name || "unknown"} ${init.serverInfo?.version || ""} (protocol ${init.protocolVersion})`);
        console.log(`Discovered: ${tools.length} tool(s), ${resources.length} resource(s), ${prompts.length} prompt(s)`);
        console.log(`Compliance issues: ${compliance.length} | Avg latency: ${latency.avgMs}ms (p95: ${latency.p95Ms}ms)`);
        console.log("");
        console.log(formatTokenReport(tokenReport));
        console.log("");
        console.log(formatFuzzReport(fuzzReport));
      }
      return;
    }

    if (command === "tokens") {
      const tools = await client.listAllTools();
      const report = profileTools(tools, flags.threshold ? { bloatThreshold: flags.threshold } : {});
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatTokenReport(report));
      }
      return;
    }

    if (command === "fuzz") {
      const report = await fuzzServer(client, { toolFilter: flags.tools || null });
      if (flags.sarif) {
        const sarif = toSarif(report, { toolVersion: VERSION });
        await writeFile(flags.sarif, JSON.stringify(sarif, null, 2) + "\n", "utf8");
      }
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatFuzzReport(report));
        if (flags.sarif) {
          console.log(`\nSARIF 2.1.0 report written to ${flags.sarif}`);
        }
      }
      if (flags.failOn && shouldFail(report, flags.failOn)) {
        process.exitCode = 1;
      }
      return;
    }

    if (command === "call") {
      if (!flags.tool) {
        throw new Error("call requires --tool <name>.");
      }
      let parsedArgs = {};
      if (flags.args) {
        parsedArgs = JSON.parse(flags.args);
      }
      const res = await client.callTool(flags.tool, parsedArgs);
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`Tool "${flags.tool}" (${res.durationMs}ms, isError=${res.isError}):`);
        for (const item of res.content) {
          console.log(typeof item?.text === "string" ? item.text : JSON.stringify(item, null, 2));
        }
      }
      if (res.isError) process.exitCode = 1;
      return;
    }

    if (command === "test") {
      const suitePath = positional[0];
      if (!suitePath) {
        throw new Error("test requires a path to a golden suite JSON file (e.g. mcp-inspect test suite.json -- ...).");
      }
      const suite = await loadSnapshotSuite(suitePath);
      const report = await runSnapshotSuite(client, suite);
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatSnapshotReport(report));
      }
      if (report.failed > 0) {
        process.exitCode = 1;
      }
      return;
    }

    if (command === "ui") {
      const port = Number.isFinite(flags.port) ? flags.port : 3890;
      const ui = await startUiServer({ client, port });
      console.log(`MCP Sandbox Inspector UI running at ${ui.url}`);
      console.log("Press Ctrl+C to stop.");
      await new Promise((resolve) => {
        const shutdown = async () => {
          await ui.close();
          resolve();
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      });
      return;
    }

    throw new Error(`Unknown command: ${command}`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
