import { performance } from "node:perf_hooks";

export const DEFAULT_PROTOCOL_VERSION = "2025-11-25";

export class McpProtocolError extends Error {
  constructor(message, { code = -32603, data = undefined, response = undefined } = {}) {
    super(message);
    this.name = "McpProtocolError";
    this.code = code;
    this.data = data;
    this.response = response;
  }
}

/**
 * Full MCP lifecycle client with strict JSON-RPC 2.0 compliance checking
 * and per-call latency recording.
 */
export class McpClient {
  constructor(transport, {
    clientInfo = { name: "mcp-sandbox-inspector", version: "1.1.0" },
    protocolVersion = DEFAULT_PROTOCOL_VERSION,
  } = {}) {
    if (!transport) {
      throw new Error("McpClient requires a transport instance.");
    }
    this.transport = transport;
    this.clientInfo = clientInfo;
    this.protocolVersion = protocolVersion;

    this.initialized = false;
    this.serverInfo = null;
    this.serverCapabilities = null;
    this.negotiatedProtocolVersion = null;
    this.complianceIssues = [];
    this.metrics = [];
  }

  _recordCompliance(rule, message, method) {
    this.complianceIssues.push({
      rule,
      message,
      method,
      timestamp: Date.now(),
    });
  }

  _validateJsonRpcResponse(response, method) {
    if (!response || typeof response !== "object") {
      this._recordCompliance("jsonrpc-object", "Response is not a JSON object.", method);
      return;
    }
    if (response.jsonrpc !== "2.0") {
      this._recordCompliance("jsonrpc-version", `Expected jsonrpc "2.0", received ${JSON.stringify(response.jsonrpc)}.`, method);
    }
    const hasResult = Object.prototype.hasOwnProperty.call(response, "result");
    const hasError = Object.prototype.hasOwnProperty.call(response, "error");
    if (hasResult && hasError) {
      this._recordCompliance("jsonrpc-mutually-exclusive", "Response contains both 'result' and 'error'.", method);
    }
    if (!hasResult && !hasError) {
      this._recordCompliance("jsonrpc-missing-body", "Response contains neither 'result' nor 'error'.", method);
    }
    if (hasError) {
      const err = response.error;
      if (!err || typeof err !== "object" || typeof err.code !== "number" || typeof err.message !== "string") {
        this._recordCompliance("jsonrpc-error-shape", "Error object must have numeric 'code' and string 'message'.", method);
      }
    }
  }

  async rawRequest(method, params = undefined, { timeoutMs = undefined, toolName = null } = {}) {
    const start = performance.now();
    try {
      const response = await this.transport.request(method, params, timeoutMs ? { timeoutMs } : {});
      const durationMs = Number((performance.now() - start).toFixed(2));
      this._validateJsonRpcResponse(response, method);

      const isError = Boolean(response?.error);
      this.metrics.push({
        method,
        toolName,
        durationMs,
        ok: !isError,
        errorCode: isError ? response.error?.code ?? null : null,
        timestamp: Date.now(),
      });
      return { response, durationMs };
    } catch (err) {
      const durationMs = Number((performance.now() - start).toFixed(2));
      this.metrics.push({
        method,
        toolName,
        durationMs,
        ok: false,
        errorCode: err.code || "TRANSPORT_ERROR",
        timestamp: Date.now(),
      });
      throw err;
    }
  }

  async _call(method, params = undefined, options = {}) {
    const { response, durationMs } = await this.rawRequest(method, params, options);
    if (response.error) {
      throw new McpProtocolError(response.error.message || `JSON-RPC error on ${method}`, {
        code: response.error.code,
        data: response.error.data,
        response,
      });
    }
    return { result: response.result, durationMs, response };
  }

  async initialize({ capabilities = {} } = {}) {
    await this.transport.connect();
    const { result, durationMs } = await this._call("initialize", {
      protocolVersion: this.protocolVersion,
      capabilities,
      clientInfo: this.clientInfo,
    });

    if (!result || typeof result !== "object") {
      this._recordCompliance("mcp-init-result", "initialize result must be an object.", "initialize");
    } else {
      if (typeof result.protocolVersion !== "string") {
        this._recordCompliance("mcp-init-protocol", "initialize result missing string protocolVersion.", "initialize");
      }
      if (!result.serverInfo || typeof result.serverInfo.name !== "string") {
        this._recordCompliance("mcp-init-serverinfo", "initialize result missing serverInfo.name.", "initialize");
      }
      if (!result.capabilities || typeof result.capabilities !== "object") {
        this._recordCompliance("mcp-init-capabilities", "initialize result missing capabilities object.", "initialize");
      }
    }

    this.negotiatedProtocolVersion = result?.protocolVersion ?? null;
    this.serverInfo = result?.serverInfo ?? null;
    this.serverCapabilities = result?.capabilities ?? {};
    this.initialized = true;

    await this.transport.notify("notifications/initialized", {});
    return {
      protocolVersion: this.negotiatedProtocolVersion,
      serverInfo: this.serverInfo,
      capabilities: this.serverCapabilities,
      durationMs,
    };
  }

  async ping() {
    const { result, durationMs } = await this._call("ping", {});
    return { ok: true, result, durationMs };
  }

  async listTools({ cursor = undefined } = {}) {
    const params = cursor ? { cursor } : {};
    const { result, durationMs } = await this._call("tools/list", params);
    if (!result || !Array.isArray(result.tools)) {
      this._recordCompliance("mcp-tools-list-shape", "tools/list result must contain a 'tools' array.", "tools/list");
      return { tools: [], nextCursor: null, durationMs };
    }
    for (const tool of result.tools) {
      if (!tool || typeof tool.name !== "string" || !tool.name.trim()) {
        this._recordCompliance("mcp-tool-name", "Every tool must have a non-empty string 'name'.", "tools/list");
      }
      if (!tool?.inputSchema || typeof tool.inputSchema !== "object") {
        this._recordCompliance("mcp-tool-schema", `Tool "${tool?.name}" is missing an inputSchema object.`, "tools/list");
      } else if (tool.inputSchema.type !== "object") {
        this._recordCompliance("mcp-tool-schema-type", `Tool "${tool?.name}" inputSchema.type should be "object".`, "tools/list");
      }
    }
    return {
      tools: result.tools,
      nextCursor: result.nextCursor ?? null,
      durationMs,
    };
  }

  async listAllTools() {
    const all = [];
    let cursor = undefined;
    const seenCursors = new Set();
    do {
      const page = await this.listTools(cursor ? { cursor } : {});
      all.push(...page.tools);
      if (page.nextCursor && !seenCursors.has(page.nextCursor)) {
        seenCursors.add(page.nextCursor);
        cursor = page.nextCursor;
      } else {
        cursor = undefined;
      }
    } while (cursor);
    return all;
  }

  async callTool(name, args = {}, { timeoutMs = undefined } = {}) {
    const { result, durationMs } = await this._call(
      "tools/call",
      { name, arguments: args },
      { timeoutMs, toolName: name }
    );
    if (!result || !Array.isArray(result.content)) {
      this._recordCompliance("mcp-tool-call-content", `tools/call for "${name}" should return a 'content' array.`, "tools/call");
    }
    return {
      content: Array.isArray(result?.content) ? result.content : [],
      isError: Boolean(result?.isError),
      structuredContent: result?.structuredContent,
      raw: result,
      durationMs,
    };
  }

  async listResources({ cursor = undefined } = {}) {
    const params = cursor ? { cursor } : {};
    const { result, durationMs } = await this._call("resources/list", params);
    if (!result || !Array.isArray(result.resources)) {
      this._recordCompliance("mcp-resources-list-shape", "resources/list result must contain a 'resources' array.", "resources/list");
      return { resources: [], nextCursor: null, durationMs };
    }
    return {
      resources: result.resources,
      nextCursor: result.nextCursor ?? null,
      durationMs,
    };
  }

  async readResource(uri) {
    const { result, durationMs } = await this._call("resources/read", { uri });
    if (!result || !Array.isArray(result.contents)) {
      this._recordCompliance("mcp-resources-read-shape", "resources/read result must contain a 'contents' array.", "resources/read");
    }
    return {
      contents: Array.isArray(result?.contents) ? result.contents : [],
      durationMs,
    };
  }

  async listPrompts({ cursor = undefined } = {}) {
    const params = cursor ? { cursor } : {};
    const { result, durationMs } = await this._call("prompts/list", params);
    if (!result || !Array.isArray(result.prompts)) {
      this._recordCompliance("mcp-prompts-list-shape", "prompts/list result must contain a 'prompts' array.", "prompts/list");
      return { prompts: [], nextCursor: null, durationMs };
    }
    return {
      prompts: result.prompts,
      nextCursor: result.nextCursor ?? null,
      durationMs,
    };
  }

  async getPrompt(name, args = {}) {
    const { result, durationMs } = await this._call("prompts/get", { name, arguments: args });
    if (!result || !Array.isArray(result.messages)) {
      this._recordCompliance("mcp-prompts-get-shape", "prompts/get result must contain a 'messages' array.", "prompts/get");
    }
    return {
      description: result?.description ?? "",
      messages: Array.isArray(result?.messages) ? result.messages : [],
      durationMs,
    };
  }

  getAllComplianceIssues() {
    const transportIssues = (this.transport.protocolViolations || []).map((v) => ({
      rule: v.type,
      message: v.message,
      method: "transport",
      timestamp: v.timestamp,
    }));
    return [...transportIssues, ...this.complianceIssues];
  }

  getLatencySummary() {
    if (this.metrics.length === 0) {
      return { count: 0, okCount: 0, errorCount: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
    }
    const sorted = this.metrics.map((m) => m.durationMs).sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    const okCount = this.metrics.filter((m) => m.ok).length;
    const pct = (p) => {
      const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
      return Number(sorted[idx].toFixed(2));
    };
    return {
      count: this.metrics.length,
      okCount,
      errorCount: this.metrics.length - okCount,
      avgMs: Number((sum / sorted.length).toFixed(2)),
      p50Ms: pct(50),
      p95Ms: pct(95),
      maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
    };
  }

  async close() {
    await this.transport.close();
  }
}
