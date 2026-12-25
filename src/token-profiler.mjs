/**
 * Zero-dependency context-window token profiler for MCP tool definitions.
 * Estimates BPE-like token counts for tool names, descriptions, and JSON Schemas,
 * flags schema bloat and description issues, and estimates per-turn savings.
 */

const DEFAULT_BLOAT_THRESHOLD = 400;
const VERBOSE_DESCRIPTION_TOKENS = 120;
const LARGE_ENUM_THRESHOLD = 15;
const DEEP_NESTING_THRESHOLD = 4;

/**
 * Deterministic BPE-approximating token estimator.
 * Splits camelCase/snake_case identifiers, words, numeric runs, and JSON punctuation.
 */
export function estimateTokens(value) {
  if (value === null || value === undefined) return 0;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (!text) return 0;

  let tokens = 0;
  // Match words, numbers, whitespace runs, or individual punctuation/JSON symbols
  const parts = text.match(/[A-Za-z]+(?:'[A-Za-z]+)?|[0-9]+|\s+|[^\sA-Za-z0-9]/g);
  if (!parts) return Math.ceil(text.length / 4);

  let prevWasSpace = false;
  for (const part of parts) {
    if (/^\s+$/.test(part)) {
      // Single spaces are usually merged into the next BPE word token
      if (part.length > 1) tokens += Math.ceil((part.length - 1) / 2);
      prevWasSpace = true;
      continue;
    }
    if (/^[A-Za-z]+/.test(part)) {
      // Split camelCase segments; long words split roughly every 4-5 chars in cl100k/o200k
      const camelSegments = part.split(/(?=[A-Z][a-z])|(?<=[a-z])(?=[A-Z])/);
      for (const seg of camelSegments) {
        if (seg.length <= 5) tokens += 1;
        else tokens += Math.ceil(seg.length / 4.5);
      }
    } else if (/^[0-9]+$/.test(part)) {
      tokens += Math.ceil(part.length / 3);
    } else {
      // Punctuation / JSON structural chars
      tokens += 1;
    }
    prevWasSpace = false;
  }

  // Slight structural overhead when JSON has no spaces vs pretty-printed
  return Math.max(1, Math.round(tokens));
}

function getSchemaDepth(schema, current = 1) {
  if (!schema || typeof schema !== "object") return current;
  let maxDepth = current;
  if (schema.properties && typeof schema.properties === "object") {
    for (const prop of Object.values(schema.properties)) {
      maxDepth = Math.max(maxDepth, getSchemaDepth(prop, current + 1));
    }
  }
  if (schema.items && typeof schema.items === "object") {
    maxDepth = Math.max(maxDepth, getSchemaDepth(schema.items, current + 1));
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(schema[key])) {
      for (const branch of schema[key]) {
        maxDepth = Math.max(maxDepth, getSchemaDepth(branch, current + 1));
      }
    }
  }
  return maxDepth;
}

function normalizeWords(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);
}

function isRedundantParamDescription(paramName, paramDesc, toolDesc) {
  if (!paramDesc || typeof paramDesc !== "string") return false;
  const descWords = normalizeWords(paramDesc);
  if (descWords.length === 0) return false;

  const nameWords = normalizeWords(paramName.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " "));
  const genericFillers = new Set(["the", "for", "this", "parameter", "field", "value", "input", "argument", "specify", "specifies", "pass", "provide", "used", "string", "number", "boolean"]);
  const meaningful = descWords.filter((w) => !genericFillers.has(w) && !nameWords.includes(w));

  // Description only restates the parameter name with filler words (e.g. "The user id parameter for this field")
  if (meaningful.length === 0 && descWords.length >= 2) {
    return { reason: "restates-name", desc: paramDesc };
  }

  // Repeated sentence/prefix from tool description
  const toolWords = new Set(normalizeWords(toolDesc));
  if (toolWords.size >= 8 && descWords.length >= 8) {
    const overlap = descWords.filter((w) => toolWords.has(w)).length / descWords.length;
    if (overlap >= 0.8) {
      return { reason: "duplicates-tool-description", desc: paramDesc };
    }
  }
  return false;
}

function inspectSchemaProperties(schema, toolDescription, prefix = "", stats = null) {
  const out = stats || {
    propertyCount: 0,
    missingDescriptions: [],
    redundantDescriptions: [],
    largeEnums: [],
    verboseParamDescriptions: [],
  };

  if (!schema || typeof schema !== "object") return out;

  if (schema.properties && typeof schema.properties === "object") {
    for (const [key, prop] of Object.entries(schema.properties)) {
      if (!prop || typeof prop !== "object") continue;
      const fullPath = prefix ? `${prefix}.${key}` : key;
      out.propertyCount += 1;

      if (!prop.description || !String(prop.description).trim()) {
        out.missingDescriptions.push(fullPath);
      } else {
        const descTokens = estimateTokens(prop.description);
        if (descTokens > 45) {
          out.verboseParamDescriptions.push({ path: fullPath, tokens: descTokens });
        }
        const redundant = isRedundantParamDescription(key, prop.description, toolDescription);
        if (redundant) {
          out.redundantDescriptions.push({ path: fullPath, reason: redundant.reason, tokens: descTokens });
        }
      }

      if (Array.isArray(prop.enum) && prop.enum.length > LARGE_ENUM_THRESHOLD) {
        out.largeEnums.push({
          path: fullPath,
          count: prop.enum.length,
          tokens: estimateTokens(prop.enum),
        });
      }

      if (prop.properties || prop.items || prop.anyOf || prop.oneOf || prop.allOf) {
        inspectSchemaProperties(prop, toolDescription, fullPath, out);
      }
    }
  }

  if (schema.items && typeof schema.items === "object") {
    inspectSchemaProperties(schema.items, toolDescription, `${prefix}[]`, out);
  }

  return out;
}

export function profileTool(tool, { bloatThreshold = DEFAULT_BLOAT_THRESHOLD } = {}) {
  const name = tool?.name ?? "<unnamed>";
  const description = tool?.description ?? "";
  const inputSchema = tool?.inputSchema ?? {};

  const nameTokens = estimateTokens(name);
  const descriptionTokens = estimateTokens(description);
  const schemaTokens = estimateTokens(inputSchema);
  // Wrapper overhead for the tool definition JSON object in LLM tool-calling payloads
  const wrapperTokens = 10;
  const totalTokens = nameTokens + descriptionTokens + schemaTokens + wrapperTokens;

  const depth = getSchemaDepth(inputSchema);
  const propStats = inspectSchemaProperties(inputSchema, description);

  const issues = [];
  let estimatedSavings = 0;

  if (totalTokens > bloatThreshold) {
    issues.push({
      code: "bloated-schema",
      severity: "high",
      message: `Tool footprint is ${totalTokens} tokens (threshold: ${bloatThreshold}). Consider splitting or trimming descriptions/enums.`,
    });
  }

  if (!description.trim()) {
    issues.push({
      code: "missing-tool-description",
      severity: "medium",
      message: "Tool has no top-level description; models may misuse it or hallucinate arguments.",
    });
  } else if (descriptionTokens > VERBOSE_DESCRIPTION_TOKENS) {
    const save = Math.round(descriptionTokens * 0.55);
    estimatedSavings += save;
    issues.push({
      code: "verbose-description",
      severity: "medium",
      message: `Tool description uses ${descriptionTokens} tokens; tightening to 1-2 sentences saves ~${save} tokens/turn.`,
    });
  }

  if (propStats.redundantDescriptions.length > 0) {
    const save = propStats.redundantDescriptions.reduce((acc, r) => acc + Math.max(4, Math.round(r.tokens * 0.7)), 0);
    estimatedSavings += save;
    issues.push({
      code: "redundant-descriptions",
      severity: "low",
      message: `${propStats.redundantDescriptions.length} parameter description(s) repeat names or boilerplate (${propStats.redundantDescriptions.map((r) => r.path).slice(0, 4).join(", ")}).`,
    });
  }

  if (propStats.verboseParamDescriptions.length > 0) {
    const save = propStats.verboseParamDescriptions.reduce((acc, v) => acc + Math.round(v.tokens * 0.5), 0);
    estimatedSavings += save;
    issues.push({
      code: "verbose-param-descriptions",
      severity: "low",
      message: `${propStats.verboseParamDescriptions.length} parameter description(s) exceed 45 tokens (${propStats.verboseParamDescriptions.map((v) => v.path).slice(0, 4).join(", ")}).`,
    });
  }

  if (propStats.missingDescriptions.length > 0) {
    issues.push({
      code: "missing-param-descriptions",
      severity: "medium",
      message: `${propStats.missingDescriptions.length} parameter(s) lack descriptions: ${propStats.missingDescriptions.slice(0, 5).join(", ")}${propStats.missingDescriptions.length > 5 ? "..." : ""}.`,
    });
  }

  if (propStats.largeEnums.length > 0) {
    const save = propStats.largeEnums.reduce((acc, e) => acc + Math.round(e.tokens * 0.6), 0);
    estimatedSavings += save;
    issues.push({
      code: "large-enum",
      severity: "medium",
      message: `Large enum(s) detected: ${propStats.largeEnums.map((e) => `${e.path} (${e.count} values)`).join(", ")}.`,
    });
  }

  if (depth >= DEEP_NESTING_THRESHOLD) {
    issues.push({
      code: "deep-nesting",
      severity: "low",
      message: `Input schema nesting depth is ${depth} (recommended <= 3 for reliable LLM tool calling).`,
    });
  }

  // Cap estimated savings so it never exceeds 75% of tool total
  estimatedSavings = Math.min(estimatedSavings, Math.round(totalTokens * 0.75));

  return {
    name,
    nameTokens,
    descriptionTokens,
    schemaTokens,
    totalTokens,
    propertyCount: propStats.propertyCount,
    schemaDepth: depth,
    missingDescriptions: propStats.missingDescriptions,
    redundantDescriptions: propStats.redundantDescriptions,
    largeEnums: propStats.largeEnums,
    issues,
    estimatedSavingsPerTurn: estimatedSavings,
  };
}

export function profileTools(tools, { bloatThreshold = DEFAULT_BLOAT_THRESHOLD } = {}) {
  const profiled = (tools || []).map((t) => profileTool(t, { bloatThreshold }));
  profiled.sort((a, b) => b.totalTokens - a.totalTokens);

  const totalTokens = profiled.reduce((sum, t) => sum + t.totalTokens, 0);
  const totalSavings = profiled.reduce((sum, t) => sum + t.estimatedSavingsPerTurn, 0);
  const bloatedTools = profiled.filter((t) => t.totalTokens > bloatThreshold);
  const issueCount = profiled.reduce((sum, t) => sum + t.issues.length, 0);

  return {
    toolCount: profiled.length,
    bloatThreshold,
    totalTokens,
    estimatedSavingsPerTurn: totalSavings,
    bloatedCount: bloatedTools.length,
    issueCount,
    contextSharePct: {
      "32k": Number(((totalTokens / 32_000) * 100).toFixed(2)),
      "128k": Number(((totalTokens / 128_000) * 100).toFixed(2)),
      "200k": Number(((totalTokens / 200_000) * 100).toFixed(2)),
    },
    recommendations: buildRecommendations(profiled, totalSavings, bloatThreshold),
    tools: profiled,
  };
}

function buildRecommendations(profiled, totalSavings, bloatThreshold) {
  const recs = [];
  if (totalSavings > 0) {
    recs.push(`Save ~${totalSavings} tokens per turn (~${(totalSavings * 20).toLocaleString()} tokens over a 20-turn session) by trimming verbose/redundant descriptions and large enums.`);
  }
  const bloated = profiled.filter((t) => t.totalTokens > bloatThreshold);
  if (bloated.length > 0) {
    recs.push(`Refactor ${bloated.length} bloated tool(s) exceeding ${bloatThreshold} tokens: ${bloated.map((t) => `${t.name} (${t.totalTokens})`).join(", ")}.`);
  }
  const missing = profiled.filter((t) => t.missingDescriptions.length > 0);
  if (missing.length > 0) {
    recs.push(`Add concise parameter descriptions on ${missing.length} tool(s) to reduce LLM argument-hallucination retries.`);
  }
  return recs;
}

export function formatTokenReport(report) {
  const lines = [];
  lines.push(`Context-Window Token Footprint: ${report.totalTokens} tokens across ${report.toolCount} tool(s)`);
  lines.push(`Share of context window: ${report.contextSharePct["32k"]}% (32k) | ${report.contextSharePct["128k"]}% (128k) | ${report.contextSharePct["200k"]}% (200k)`);
  if (report.estimatedSavingsPerTurn > 0) {
    lines.push(`Optimization potential: save ~${report.estimatedSavingsPerTurn} tokens per turn`);
  }
  lines.push("");

  const header = "TOOL".padEnd(30) + "TOTAL".padStart(8) + "DESC".padStart(8) + "SCHEMA".padStart(8) + "  ISSUES";
  lines.push(header);
  lines.push("-".repeat(78));

  for (const t of report.tools) {
    const flag = t.totalTokens > report.bloatThreshold ? " [BLOAT]" : "";
    const issueSummary = t.issues.length > 0 ? t.issues.map((i) => i.code).join(", ") : "ok";
    lines.push(
      (t.name.slice(0, 29)).padEnd(30) +
      String(t.totalTokens).padStart(8) +
      String(t.descriptionTokens).padStart(8) +
      String(t.schemaTokens).padStart(8) +
      `  ${issueSummary}${flag}`
    );
  }

  if (report.recommendations.length > 0) {
    lines.push("");
    lines.push("Recommendations:");
    for (const r of report.recommendations) {
      lines.push(`  - ${r}`);
    }
  }
  return lines.join("\n");
}
