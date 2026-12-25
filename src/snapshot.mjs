import { readFile } from "node:fs/promises";
import { McpProtocolError } from "./client.mjs";

/**
 * Lightweight zero-dependency JSON Schema validator for golden snapshot assertions.
 */
export function validateJsonSchema(value, schema, path = "$") {
  const errors = [];
  if (!schema || typeof schema !== "object") return errors;

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actualType =
      value === null ? "null" :
      Array.isArray(value) ? "array" :
      typeof value === "number" && Number.isInteger(value) ? "integer" :
      typeof value;

    const matches = types.some((t) => t === actualType || (t === "number" && actualType === "integer"));
    if (!matches) {
      errors.push(`${path}: expected type ${types.join("|")}, got ${actualType}`);
      return errors;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum`);
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      errors.push(...validateJsonSchema(value[i], schema.items, `${path}[${i}]`));
    }
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, req)) {
          errors.push(`${path}: missing required property "${req}"`);
        }
      }
    }
    if (schema.properties && typeof schema.properties === "object") {
      for (const [k, propSchema] of Object.entries(schema.properties)) {
        if (Object.prototype.hasOwnProperty.call(value, k)) {
          errors.push(...validateJsonSchema(value[k], propSchema, `${path}.${k}`));
        }
      }
    }
  }

  return errors;
}

function deepPartialMatch(actual, expected, path = "$") {
  const diffs = [];
  if (expected === null || typeof expected !== "object") {
    if (actual !== expected) {
      diffs.push(`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
    return diffs;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length < expected.length) {
      diffs.push(`${path}: expected array of length >= ${expected.length}`);
      return diffs;
    }
    for (let i = 0; i < expected.length; i++) {
      diffs.push(...deepPartialMatch(actual[i], expected[i], `${path}[${i}]`));
    }
    return diffs;
  }
  if (!actual || typeof actual !== "object") {
    diffs.push(`${path}: expected object, got ${JSON.stringify(actual)}`);
    return diffs;
  }
  for (const [k, v] of Object.entries(expected)) {
    diffs.push(...deepPartialMatch(actual[k], v, `${path}.${k}`));
  }
  return diffs;
}

export async function loadSnapshotSuite(filePath) {
  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.cases)) {
    throw new Error(`Snapshot suite "${filePath}" must contain a "cases" array.`);
  }
  return parsed;
}

export async function runSnapshotSuite(client, suite) {
  const startedAt = Date.now();
  const defaults = suite.defaults || {};
  const results = [];

  for (const testCase of suite.cases) {
    const name = testCase.name || `call ${testCase.tool}`;
    const expect = testCase.expect || {};
    const maxLatencyMs = expect.maxLatencyMs ?? defaults.maxLatencyMs ?? null;
    const failures = [];
    let durationMs = 0;

    try {
      const res = await client.callTool(testCase.tool, testCase.args || {});
      durationMs = res.durationMs;

      if (expect.expectErrorCode !== undefined) {
        failures.push(`Expected JSON-RPC error code ${expect.expectErrorCode}, but call succeeded.`);
      }

      if (typeof expect.isError === "boolean" && res.isError !== expect.isError) {
        failures.push(`Expected isError=${expect.isError}, got ${res.isError}.`);
      }

      if (maxLatencyMs !== null && durationMs > maxLatencyMs) {
        failures.push(`Latency ${durationMs}ms exceeded budget ${maxLatencyMs}ms.`);
      }

      const text = (res.content || [])
        .map((c) => (typeof c?.text === "string" ? c.text : JSON.stringify(c)))
        .join("\n");

      if (expect.contains !== undefined) {
        const list = Array.isArray(expect.contains) ? expect.contains : [expect.contains];
        for (const sub of list) {
          if (!text.includes(sub)) {
            failures.push(`Output did not contain ${JSON.stringify(sub)}.`);
          }
        }
      }

      if (expect.notContains !== undefined) {
        const list = Array.isArray(expect.notContains) ? expect.notContains : [expect.notContains];
        for (const sub of list) {
          if (text.includes(sub)) {
            failures.push(`Output unexpectedly contained ${JSON.stringify(sub)}.`);
          }
        }
      }

      if (expect.regex) {
        const re = new RegExp(expect.regex);
        if (!re.test(text)) {
          failures.push(`Output did not match regex /${expect.regex}/.`);
        }
      }

      if (expect.json !== undefined || expect.schema !== undefined) {
        let parsed = res.structuredContent;
        if (parsed === undefined) {
          try {
            parsed = JSON.parse(text);
          } catch {
            failures.push("Expected JSON output for json/schema assertion, but text was not valid JSON.");
          }
        }
        if (parsed !== undefined) {
          if (expect.json !== undefined) {
            failures.push(...deepPartialMatch(parsed, expect.json));
          }
          if (expect.schema !== undefined) {
            failures.push(...validateJsonSchema(parsed, expect.schema));
          }
        }
      }
    } catch (err) {
      if (err instanceof McpProtocolError && expect.expectErrorCode !== undefined) {
        if (err.code !== expect.expectErrorCode) {
          failures.push(`Expected JSON-RPC error code ${expect.expectErrorCode}, got ${err.code}.`);
        }
      } else {
        failures.push(`Unexpected error: ${err.message}`);
      }
    }

    results.push({
      name,
      tool: testCase.tool,
      passed: failures.length === 0,
      durationMs,
      failures,
    });
  }

  const passed = results.filter((r) => r.passed).length;
  return {
    suiteName: suite.name || "MCP Golden Snapshot Suite",
    total: results.length,
    passed,
    failed: results.length - passed,
    durationMs: Date.now() - startedAt,
    results,
  };
}

export function formatSnapshotReport(report) {
  const lines = [];
  lines.push(`Golden Suite: ${report.suiteName} — ${report.passed}/${report.total} passed (${report.durationMs}ms)`);
  lines.push("");
  for (const r of report.results) {
    const icon = r.passed ? "PASS" : "FAIL";
    lines.push(`  [${icon}] ${r.name} (${r.tool}, ${r.durationMs}ms)`);
    for (const f of r.failures) {
      lines.push(`         -> ${f}`);
    }
  }
  return lines.join("\n");
}
