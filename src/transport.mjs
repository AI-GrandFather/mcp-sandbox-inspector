import { spawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_STDERR_LINES = 200;

export class TransportError extends Error {
  constructor(message, { code = "TRANSPORT_ERROR", cause = undefined, details = undefined } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "TransportError";
    this.code = code;
    this.details = details;
  }
}

/**
 * StdioTransport spawns an MCP server subprocess and communicates via
 * newline-delimited JSON-RPC 2.0 over stdin/stdout.
 */
export class StdioTransport {
  constructor({ command, args = [], env = undefined, cwd = undefined, timeoutMs = DEFAULT_TIMEOUT_MS, onNotification = null } = {}) {
    if (!command || typeof command !== "string") {
      throw new TransportError("StdioTransport requires a command string.", { code: "INVALID_CONFIG" });
    }
    this.type = "stdio";
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this.onNotification = onNotification;

    this.process = null;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.stderrLines = [];
    this.protocolViolations = [];
    this._stdoutBuffer = "";
    this._stderrBuffer = "";
    this._closed = false;
    this._exited = false;
    this.exitInfo = null;
  }

  async connect() {
    if (this.process) return;
    this._closed = false;
    this._exited = false;

    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env ? { ...process.env, ...this.env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.process = child;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk) => this._onStdoutData(chunk));
    child.stderr.on("data", (chunk) => this._onStderrData(chunk));

    const spawnPromise = new Promise((resolve, reject) => {
      const onSpawn = () => {
        child.off("error", onError);
        resolve();
      };
      const onError = (err) => {
        child.off("spawn", onSpawn);
        this._exited = true;
        reject(new TransportError(`Failed to spawn MCP server "${this.command}": ${err.message}`, {
          code: "SPAWN_ERROR",
          cause: err,
        }));
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });

    child.on("exit", (code, signal) => {
      this._exited = true;
      this.exitInfo = { code, signal };
      const err = new TransportError(
        `MCP server exited unexpectedly (code=${code}, signal=${signal})`,
        { code: "SERVER_EXITED", details: { code, signal, stderr: this.getStderr() } }
      );
      this._rejectAllPending(err);
    });

    await spawnPromise;
  }

  isAlive() {
    return Boolean(this.process && !this._exited && !this._closed);
  }

  getStderr() {
    return this.stderrLines.join("\n");
  }

  _onStderrData(chunk) {
    this._stderrBuffer += chunk;
    const lines = this._stderrBuffer.split(/\r?\n/);
    this._stderrBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.length === 0) continue;
      this.stderrLines.push(line);
      if (this.stderrLines.length > MAX_STDERR_LINES) {
        this.stderrLines.shift();
      }
    }
  }

  _onStdoutData(chunk) {
    this._stdoutBuffer += chunk;
    const lines = this._stdoutBuffer.split("\n");
    this._stdoutBuffer = lines.pop() ?? "";

    for (const rawLine of lines) {
      const line = rawLine.replace(/\r$/, "").trim();
      if (!line) continue;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.protocolViolations.push({
          type: "non-json-stdout",
          message: `Non-JSON output written to stdout: ${line.slice(0, 140)}`,
          timestamp: Date.now(),
        });
        continue;
      }

      this._handleIncomingMessage(msg);
    }
  }

  _handleIncomingMessage(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      this.protocolViolations.push({
        type: "invalid-message-shape",
        message: "Received non-object JSON-RPC message on stdout.",
        timestamp: Date.now(),
      });
      return;
    }

    if (msg.jsonrpc !== "2.0") {
      this.protocolViolations.push({
        type: "invalid-jsonrpc-version",
        message: `Expected jsonrpc "2.0", got ${JSON.stringify(msg.jsonrpc)}`,
        timestamp: Date.now(),
      });
    }

    // Response to a pending request
    if (Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== null && msg.id !== undefined && !msg.method) {
      const pending = this.pending.get(msg.id);
      if (!pending) {
        this.protocolViolations.push({
          type: "unmatched-response-id",
          message: `Received response for unknown request id: ${JSON.stringify(msg.id)}`,
          timestamp: Date.now(),
        });
        return;
      }
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      pending.resolve(msg);
      return;
    }

    // Server notification
    if (typeof msg.method === "string" && !Object.prototype.hasOwnProperty.call(msg, "id")) {
      this.notifications.push({ ...msg, receivedAt: Date.now() });
      if (typeof this.onNotification === "function") {
        try {
          this.onNotification(msg);
        } catch {
          // Ignore callback errors
        }
      }
      return;
    }

    // Server-initiated request (e.g. ping from server)
    if (typeof msg.method === "string" && Object.prototype.hasOwnProperty.call(msg, "id")) {
      this.notifications.push({ ...msg, receivedAt: Date.now() });
      if (msg.method === "ping") {
        this._writeLine({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    }
  }

  _writeLine(payload) {
    if (!this.process || this._exited || this._closed || !this.process.stdin.writable) {
      throw new TransportError("Cannot write to closed or exited MCP stdio process.", {
        code: "TRANSPORT_CLOSED",
      });
    }
    this.process.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async request(method, params = undefined, { timeoutMs = this.timeoutMs } = {}) {
    if (!this.process) {
      await this.connect();
    }
    if (this._exited || this._closed) {
      throw new TransportError("MCP stdio server is not running.", { code: "SERVER_EXITED" });
    }

    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new TransportError(`Request "${method}" (id=${id}) timed out after ${timeoutMs}ms`, {
          code: "TIMEOUT",
          details: { method, id, timeoutMs },
        }));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._writeLine(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async notify(method, params = undefined) {
    if (!this.process) {
      await this.connect();
    }
    const payload = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    this._writeLine(payload);
  }

  _rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  async close() {
    if (this._closed) return;
    this._closed = true;

    const closeErr = new TransportError("Transport closed.", { code: "TRANSPORT_CLOSED" });
    this._rejectAllPending(closeErr);

    const child = this.process;
    if (!child || this._exited) {
      this.process = null;
      return;
    }

    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // Ignore stdin close errors
    }

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(termTimer);
        clearTimeout(killTimer);
        resolve();
      };

      child.once("exit", done);

      const termTimer = setTimeout(() => {
        if (!this._exited) {
          try { child.kill("SIGTERM"); } catch { /* ignore */ }
        }
      }, 150);
      if (typeof termTimer.unref === "function") termTimer.unref();

      const killTimer = setTimeout(() => {
        if (!this._exited) {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }
        done();
      }, 1000);
      if (typeof killTimer.unref === "function") killTimer.unref();
    });

    this.process = null;
  }
}

/**
 * Parse a Server-Sent Events (text/event-stream) body into JSON-RPC messages.
 */
export function parseSseEvents(text) {
  const messages = [];
  const rawEvents = text.split(/\r?\n\r?\n/);

  for (const rawEvent of rawEvents) {
    const dataLines = [];
    for (const line of rawEvent.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join("\n").trim();
    if (!joined || joined === "[DONE]") continue;
    try {
      messages.push(JSON.parse(joined));
    } catch {
      messages.push({ __parseError: true, raw: joined });
    }
  }
  return messages;
}

/**
 * HttpTransport connects to Streamable HTTP / SSE MCP servers using built-in fetch.
 */
export class HttpTransport {
  constructor({ url, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS, onNotification = null } = {}) {
    if (!url || typeof url !== "string") {
      throw new TransportError("HttpTransport requires a url string.", { code: "INVALID_CONFIG" });
    }
    this.type = "http";
    this.url = url;
    this.headers = { ...headers };
    this.timeoutMs = timeoutMs;
    this.onNotification = onNotification;

    this.nextId = 1;
    this.sessionId = null;
    this.notifications = [];
    this.protocolViolations = [];
    this._closed = false;
  }

  async connect() {
    this._closed = false;
  }

  isAlive() {
    return !this._closed;
  }

  getStderr() {
    return "";
  }

  _buildHeaders() {
    const out = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.headers,
    };
    if (this.sessionId) {
      out["Mcp-Session-Id"] = this.sessionId;
    }
    return out;
  }

  async _post(payload, { timeoutMs = this.timeoutMs, expectResponse = true } = {}) {
    if (this._closed) {
      throw new TransportError("HttpTransport is closed.", { code: "TRANSPORT_CLOSED" });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    let res;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: this._buildHeaders(),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err?.name === "AbortError") {
        throw new TransportError(`HTTP request "${payload.method}" timed out after ${timeoutMs}ms`, {
          code: "TIMEOUT",
          details: { method: payload.method, timeoutMs },
        });
      }
      throw new TransportError(`HTTP transport error: ${err.message}`, {
        code: "HTTP_ERROR",
        cause: err,
      });
    }

    const returnedSession = res.headers.get("mcp-session-id");
    if (returnedSession) {
      this.sessionId = returnedSession;
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();

    if (!expectResponse && (res.status === 202 || res.status === 204)) {
      clearTimeout(timer);
      await res.arrayBuffer().catch(() => {});
      return null;
    }

    const bodyText = await res.text();
    clearTimeout(timer);

    if (!res.ok) {
      // Some MCP HTTP servers return JSON-RPC error payloads with 4xx/5xx status
      if (contentType.includes("application/json")) {
        try {
          const parsed = JSON.parse(bodyText);
          if (parsed && parsed.jsonrpc === "2.0" && parsed.error) {
            return parsed;
          }
        } catch {
          // Fall through to HTTP error
        }
      }
      throw new TransportError(`HTTP ${res.status} from MCP server: ${bodyText.slice(0, 200)}`, {
        code: "HTTP_STATUS_ERROR",
        details: { status: res.status, body: bodyText.slice(0, 500) },
      });
    }

    if (!expectResponse) {
      return null;
    }

    if (contentType.includes("text/event-stream")) {
      const events = parseSseEvents(bodyText);
      let matchedResponse = null;
      for (const msg of events) {
        if (msg.__parseError) {
          this.protocolViolations.push({
            type: "invalid-sse-json",
            message: `Invalid JSON in SSE event: ${msg.raw.slice(0, 120)}`,
            timestamp: Date.now(),
          });
          continue;
        }
        if (msg.jsonrpc !== "2.0") {
          this.protocolViolations.push({
            type: "invalid-jsonrpc-version",
            message: `Expected jsonrpc "2.0" in SSE event, got ${JSON.stringify(msg.jsonrpc)}`,
            timestamp: Date.now(),
          });
        }
        if (msg.method && !Object.prototype.hasOwnProperty.call(msg, "id")) {
          this.notifications.push({ ...msg, receivedAt: Date.now() });
          if (typeof this.onNotification === "function") {
            try { this.onNotification(msg); } catch { /* ignore */ }
          }
        } else if (msg.id === payload.id) {
          matchedResponse = msg;
        }
      }
      if (!matchedResponse) {
        throw new TransportError(`SSE stream ended without a matching response for id=${payload.id}`, {
          code: "MISSING_SSE_RESPONSE",
        });
      }
      return matchedResponse;
    }

    if (!bodyText.trim()) {
      throw new TransportError("Empty response body from MCP HTTP server.", { code: "EMPTY_RESPONSE" });
    }

    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch (err) {
      this.protocolViolations.push({
        type: "invalid-json-response",
        message: `Server returned invalid JSON: ${bodyText.slice(0, 140)}`,
        timestamp: Date.now(),
      });
      throw new TransportError(`Invalid JSON response from MCP HTTP server: ${err.message}`, {
        code: "INVALID_JSON",
        cause: err,
      });
    }

    if (Array.isArray(parsed)) {
      const match = parsed.find((m) => m && m.id === payload.id);
      if (!match) {
        throw new TransportError(`Batch response did not contain id=${payload.id}`, {
          code: "MISSING_BATCH_RESPONSE",
        });
      }
      return match;
    }
    return parsed;
  }

  async request(method, params = undefined, { timeoutMs = this.timeoutMs } = {}) {
    const id = this.nextId++;
    const payload = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    return this._post(payload, { timeoutMs, expectResponse: true });
  }

  async notify(method, params = undefined, { timeoutMs = this.timeoutMs } = {}) {
    const payload = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    await this._post(payload, { timeoutMs, expectResponse: false });
  }

  async close() {
    if (this._closed) return;
    if (this.sessionId) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1000);
        if (typeof timer.unref === "function") timer.unref();
        await fetch(this.url, {
          method: "DELETE",
          headers: this._buildHeaders(),
          signal: controller.signal,
        }).catch(() => {});
        clearTimeout(timer);
      } catch {
        // Best-effort session teardown
      }
    }
    this._closed = true;
  }
}
