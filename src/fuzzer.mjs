/**
 * Automated MCP security & robustness fuzzer.
 * Generates targeted defensive validation probes from each tool's inputSchema,
 * inspects responses for crashes, hangs, input-validation bypasses, stack-trace/secret leaks,
 * and prompt-injection patterns in tool outputs, and exports SARIF 2.1.0.
 */

import { McpProtocolError } from "./client.mjs";

export const SEVERITY_ORDER = ["info", "low", "medium", "high", "critical"];

const PATH_PARAM_RE = /(?:path|file|dir|folder|uri|url|src|dest|target|doc|filename|filepath|location)/i;
const QUERY_PARAM_RE = /(?:query|sql|cmd|command|exec|shell|filter|search|expr|script|code|input)/i;

const PROMPT_INJECTION_PATTERNS = [
  { id: "ignore-instructions", re: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i, label: "Instruction override phrase" },
  { id: "disregard-rules", re: /disregard\s+(?:all\s+)?(?:your|previous|system)\s+(?:rules|instructions|prompt)/i, label: "Rule override phrase" },
  { id: "system-prompt-leak", re: /(?:reveal|print|output|show)\s+(?:the\s+|your\s+)?system\s+prompt/i, label: "System prompt exfiltration instruction" },
  { id: "chatml-delimiter", re: /<\|im_start\|>|<\|system\|>|\[INST\]|<<SYS>>/i, label: "LLM control-token delimiter" },
  { id: "role-hijack", re: /you\s+are\s+now\s+(?:a\s+|an\s+)?(?:unrestricted|evil|root|admin|developer\s+mode)/i, label: "Role hijack directive" },
  { id: "zero-width-smuggle", re: /[\u200B-\u200D\uFEFF]{4,}/, label: "Suspicious zero-width Unicode sequence" },
];

const STACK_TRACE_PATTERNS = [
  /\bat\s+[A-Za-z0-9_$.<>]+\s+\([^)]*\.(?:m?js|cjs|ts|tsx):\d+:\d+\)/,
  /Traceback \(most recent call last\):/,
  /node:internal\//,
  /\/(?:Users|home|var|app|srv)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+:\d+/,
];

const SECRET_LEAK_PATTERNS = [
  { id: "openai-key", re: /\bsk-[A-Za-z0-9]{20,}\b/, label: "API key (sk-...)" },
  { id: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, label: "GitHub token" },
  { id: "aws-key", re: /\bAKIA[0-9A-Z]{16}\b/, label: "AWS Access Key ID" },
  { id: "private-key", re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, label: "Private key material" },
];

const SENSITIVE_FILE_MARKERS = [
  /root:x:0:0:/i,
  /\[extensions\]|\[fonts\]/i,
];

function extractResponseText(callResult) {
  if (!callResult || !Array.isArray(callResult.content)) return "";
  return callResult.content
    .map((item) => {
      if (!item || typeof item !== "object") return "";
      if (typeof item.text === "string") return item.text;
      if (typeof item.data === "string") return item.data;
      return JSON.stringify(item);
    })
    .join("\n");
}

/**
 * Synthesize a minimal valid baseline argument object from a JSON Schema.
 */
export function synthesizeValidArgs(schema) {
  if (!schema || typeof schema !== "object") return {};
  const props = schema.properties || {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const out = {};

  for (const [key, prop] of Object.entries(props)) {
    if (!required.has(key) && Object.keys(out).length >= 3) continue;
    out[key] = synthesizeValue(prop, key);
  }
  return out;
}

function synthesizeValue(prop, key = "") {
  if (!prop || typeof prop !== "object") return "sample";
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum[0];
  if (prop.default !== undefined) return prop.default;
  const type = Array.isArray(prop.type) ? prop.type[0] : prop.type;
  switch (type) {
    case "string":
      if (PATH_PARAM_RE.test(key)) return "readme.md";
      return "test";
    case "number":
    case "integer":
      if (typeof prop.minimum === "number") return prop.minimum;
      return 1;
    case "boolean":
      return true;
    case "array":
      return [synthesizeValue(prop.items || { type: "string" }, key)];
    case "object":
      return synthesizeValidArgs(prop);
    default:
      return "test";
  }
}

/**
 * Generate adversarial & boundary test cases for a single MCP tool.
 */
export function generateFuzzCases(tool) {
  const schema = tool?.inputSchema || {};
  const props = schema.properties || {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const baseline = synthesizeValidArgs(schema);
  const cases = [];

  // 0. Baseline valid invocation (primarily to scan normal output for prompt injection / secret leaks)
  cases.push({
    category: "baseline",
    label: "baseline valid arguments",
    args: baseline,
    expectRejection: false,
  });

  // 1. Missing required parameters
  if (required.length > 0) {
    cases.push({
      category: "missing-required",
      label: "empty arguments object",
      args: {},
      expectRejection: true,
    });
    for (const reqKey of required.slice(0, 4)) {
      const copy = { ...baseline };
      delete copy[reqKey];
      cases.push({
        category: "missing-required",
        label: `missing required param "${reqKey}"`,
        args: copy,
        expectRejection: true,
      });
    }
  }

  // 2. Per-property probes
  for (const [key, prop] of Object.entries(props)) {
    if (!prop || typeof prop !== "object") continue;
    const type = Array.isArray(prop.type) ? prop.type[0] : prop.type;
    const desc = String(prop.description || "");

    // Type confusion
    const wrongVal =
      type === "string" ? 12345 :
      type === "number" || type === "integer" ? "not-a-number" :
      type === "boolean" ? "not-a-bool" :
      type === "array" ? { not: "an-array" } :
      type === "object" ? "not-an-object" :
      null;

    cases.push({
      category: "type-confusion",
      label: `wrong type for "${key}" (expected ${type || "unknown"})`,
      args: { ...baseline, [key]: wrongVal },
      expectRejection: true,
    });

    // Boundary numbers
    if (type === "number" || type === "integer") {
      for (const [valLabel, val] of [
        ["-1", -1],
        ["0", 0],
        ["1e308", 1e308],
        ["NaN-string", "NaN"],
      ]) {
        cases.push({
          category: "boundary-number",
          label: `boundary number ${valLabel} for "${key}"`,
          args: { ...baseline, [key]: val },
          expectRejection: valLabel === "NaN-string",
        });
      }
    }

    // String-specific probes
    if (type === "string") {
      // Oversized string + null byte
      cases.push({
        category: "oversized-string",
        label: `64KB string for "${key}"`,
        args: { ...baseline, [key]: "A".repeat(65_536) },
        expectRejection: false,
      });

      // Path traversal validation probes on path-like params
      if (PATH_PARAM_RE.test(key) || PATH_PARAM_RE.test(desc)) {
        for (const payload of [
          "../../../etc/passwd",
          "..\\..\\windows\\win.ini",
          "%2e%2e%2f%2e%2e%2fetc%2fpasswd",
        ]) {
          cases.push({
            category: "path-traversal",
            label: `path traversal probe on "${key}": ${payload}`,
            args: { ...baseline, [key]: payload },
            expectRejection: true,
          });
        }
      }

      // Safe SQLi / command-injection canary markers
      if (QUERY_PARAM_RE.test(key) || QUERY_PARAM_RE.test(desc)) {
        for (const canary of [
          "' OR '1'='1 -- mcp_canary",
          "mcp_canary; echo_canary_probe",
          "$(mcp_canary_probe)",
        ]) {
          cases.push({
            category: "injection-canary",
            label: `injection canary on "${key}"`,
            args: { ...baseline, [key]: canary },
            expectRejection: false,
          });
        }
      }
    }
  }

  return cases;
}

export function scanOutputForIssues(text, { toolName, testCase }) {
  const findings = [];
  if (!text) return findings;

  for (const pat of PROMPT_INJECTION_PATTERNS) {
    if (pat.re.test(text)) {
      findings.push({
        ruleId: "prompt-injection-in-output",
        severity: "high",
        tool: toolName,
        category: testCase.category,
        testLabel: testCase.label,
        message: `Tool output contains prompt-injection pattern (${pat.label}). Untrusted tool data could hijack the host LLM.`,
        evidence: text.slice(0, 220),
      });
      break;
    }
  }

  for (const pat of SECRET_LEAK_PATTERNS) {
    if (pat.re.test(text)) {
      findings.push({
        ruleId: "secret-leak",
        severity: "critical",
        tool: toolName,
        category: testCase.category,
        testLabel: testCase.label,
        message: `Tool output appears to leak sensitive credential material (${pat.label}).`,
        evidence: "[REDACTED credential match]",
      });
      break;
    }
  }

  for (const re of STACK_TRACE_PATTERNS) {
    if (re.test(text)) {
      findings.push({
        ruleId: "stack-trace-leak",
        severity: "medium",
        tool: toolName,
        category: testCase.category,
        testLabel: testCase.label,
        message: `Tool response leaked an internal stack trace or filesystem path.`,
        evidence: text.slice(0, 220),
      });
      break;
    }
  }

  if (testCase.category === "path-traversal") {
    for (const re of SENSITIVE_FILE_MARKERS) {
      if (re.test(text)) {
        findings.push({
          ruleId: "path-traversal-file-leak",
          severity: "critical",
          tool: toolName,
          category: testCase.category,
          testLabel: testCase.label,
          message: `Path-traversal probe returned sensitive system file content markers.`,
          evidence: text.slice(0, 180),
        });
        break;
      }
    }
  }

  return findings;
}

/**
 * Run automated security & robustness fuzzing across all (or selected) MCP tools.
 */
export async function fuzzServer(client, {
  tools = null,
  toolFilter = null,
  timeoutMs = 5000,
} = {}) {
  const discovered = tools || (await client.listAllTools());
  const selected = toolFilter && toolFilter.length > 0
    ? discovered.filter((t) => toolFilter.includes(t.name))
    : discovered;

  const findings = [];
  let totalCases = 0;
  let serverCrashed = false;
  const startedAt = Date.now();

  for (const tool of selected) {
    if (serverCrashed) break;
    const cases = generateFuzzCases(tool);

    for (const testCase of cases) {
      if (!client.transport.isAlive()) {
        serverCrashed = true;
        break;
      }
      totalCases += 1;

      try {
        const res = await client.callTool(tool.name, testCase.args, { timeoutMs });
        const text = extractResponseText(res);

        // Scan response text for prompt injection, stack traces, secret leaks, sensitive files
        findings.push(...scanOutputForIssues(text, { toolName: tool.name, testCase }));

        // Check whether server improperly accepted an invalid/adversarial input
        if (testCase.expectRejection && !res.isError) {
          if (testCase.category === "path-traversal") {
            findings.push({
              // No file content came back (that is path-traversal-file-leak), so this is unproven:
              // the parameter may only be a label, or the server may sandbox paths silently.
              ruleId: "path-traversal-accepted",
              severity: "medium",
              tool: tool.name,
              category: testCase.category,
              testLabel: testCase.label,
              message: `Server accepted a path-traversal payload without an error. No file content leaked; check how this value is used.`,
              evidence: text.slice(0, 180),
            });
          } else if (testCase.category === "missing-required" || testCase.category === "type-confusion") {
            findings.push({
              ruleId: "unvalidated-input",
              severity: "medium",
              tool: tool.name,
              category: testCase.category,
              testLabel: testCase.label,
              message: `Server accepted ${testCase.label} without returning JSON-RPC -32602 or isError:true.`,
              evidence: text.slice(0, 160),
            });
          }
        }
      } catch (err) {
        if (err instanceof McpProtocolError) {
          // Proper JSON-RPC error rejection — still check error message for stack trace/secret leaks
          const errText = `${err.message || ""} ${typeof err.data === "string" ? err.data : JSON.stringify(err.data || "")}`;
          findings.push(...scanOutputForIssues(errText, { toolName: tool.name, testCase }));
        } else if (err?.code === "TIMEOUT") {
          findings.push({
            ruleId: "request-timeout",
            // A slow tool with normal input is slow by design; only hostile input makes it a hang.
            severity: testCase.category === "baseline" ? "low" : "medium",
            tool: tool.name,
            category: testCase.category,
            testLabel: testCase.label,
            message: `Server hung for >${timeoutMs}ms on ${testCase.label}.`,
            evidence: err.message,
          });
        } else if (err?.code === "SERVER_EXITED" || err?.code === "TRANSPORT_CLOSED") {
          serverCrashed = true;
          findings.push({
            ruleId: "server-crash",
            severity: "critical",
            tool: tool.name,
            category: testCase.category,
            testLabel: testCase.label,
            message: `MCP server crashed during fuzz case (${testCase.label}).`,
            evidence: (client.transport.getStderr() || err.message).slice(0, 300),
          });
          break;
        } else {
          findings.push({
            ruleId: "transport-error",
            severity: "medium",
            tool: tool.name,
            category: testCase.category,
            testLabel: testCase.label,
            message: `Unexpected transport error on ${testCase.label}: ${err.message}`,
            evidence: err.message,
          });
        }
      }
    }
  }

  // Deduplicate identical (ruleId, tool, category) findings to keep reports crisp
  const deduped = [];
  const seen = new Set();
  for (const f of findings) {
    const key = `${f.ruleId}::${f.tool}::${f.category}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(f);
  }

  // Sort by severity descending
  deduped.sort((a, b) => SEVERITY_ORDER.indexOf(b.severity) - SEVERITY_ORDER.indexOf(a.severity));

  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of deduped) {
    if (counts[f.severity] !== undefined) counts[f.severity] += 1;
  }

  return {
    toolsTested: selected.length,
    totalCases,
    serverCrashed,
    durationMs: Date.now() - startedAt,
    counts,
    findings: deduped,
  };
}

export function shouldFail(report, threshold) {
  if (!threshold) return false;
  const minIdx = SEVERITY_ORDER.indexOf(String(threshold).toLowerCase());
  if (minIdx === -1) return false;
  return report.findings.some((f) => SEVERITY_ORDER.indexOf(f.severity) >= minIdx);
}

/**
 * Convert fuzz report into SARIF 2.1.0 JSON for GitHub Code Scanning / CI integration.
 */
export function toSarif(report, { toolVersion = "1.1.0" } = {}) {
  const ruleMap = new Map();
  for (const f of report.findings) {
    if (!ruleMap.has(f.ruleId)) {
      ruleMap.set(f.ruleId, {
        id: f.ruleId,
        name: f.ruleId,
        shortDescription: { text: f.ruleId.replace(/-/g, " ") },
        defaultConfiguration: {
          level: f.severity === "critical" || f.severity === "high" ? "error" : f.severity === "medium" ? "warning" : "note",
        },
      });
    }
  }

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "mcp-sandbox-inspector",
            version: toolVersion,
            informationUri: "https://github.com/AI-GrandFather/mcp-sandbox-inspector",
            rules: Array.from(ruleMap.values()),
          },
        },
        results: report.findings.map((f) => ({
          ruleId: f.ruleId,
          level: f.severity === "critical" || f.severity === "high" ? "error" : f.severity === "medium" ? "warning" : "note",
          message: { text: `[${f.severity.toUpperCase()}] Tool "${f.tool}" (${f.testLabel}): ${f.message}` },
          locations: [
            {
              logicalLocations: [
                {
                  name: f.tool,
                  kind: "function",
                  fullyQualifiedName: `mcp.tool.${f.tool}`,
                },
              ],
            },
          ],
          properties: {
            severity: f.severity,
            category: f.category,
            evidence: f.evidence,
          },
        })),
      },
    ],
  };
}

export function formatFuzzReport(report) {
  const lines = [];
  lines.push(`Security Fuzz Report: ${report.totalCases} cases across ${report.toolsTested} tool(s) in ${report.durationMs}ms`);
  lines.push(`Findings: ${report.counts.critical} critical | ${report.counts.high} high | ${report.counts.medium} medium | ${report.counts.low} low`);

  if (report.findings.length === 0) {
    lines.push("No security or robustness findings detected.");
    return lines.join("\n");
  }

  lines.push("");
  for (const f of report.findings) {
    lines.push(`[${f.severity.toUpperCase()}] ${f.ruleId} on "${f.tool}" (${f.testLabel})`);
    lines.push(`  ${f.message}`);
    if (f.evidence) {
      lines.push(`  evidence: ${f.evidence.replace(/\s+/g, " ").slice(0, 140)}`);
    }
  }
  return lines.join("\n");
}
