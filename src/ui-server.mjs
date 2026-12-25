import http from "node:http";
import { profileTools } from "./token-profiler.mjs";
import { fuzzServer } from "./fuzzer.mjs";

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export function buildClientScript() {
  return String.raw`
const state = { overview: null, fuzz: null, selectedTool: null };

function esc(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

function switchTab(id) {
  document.querySelectorAll(".tab-btn").forEach(function (b) {
    b.classList.toggle("active", b.dataset.tab === id);
  });
  document.querySelectorAll(".tab-panel").forEach(function (p) {
    p.classList.toggle("active", p.id === "panel-" + id);
  });
}

function renderHeader(ov) {
  const name = (ov.serverInfo && ov.serverInfo.name) ? ov.serverInfo.name : "Unknown MCP Server";
  const ver = (ov.serverInfo && ov.serverInfo.version) ? ("v" + ov.serverInfo.version) : "";
  document.getElementById("server-title").textContent = name + (ver ? " " + ver : "");
  document.getElementById("server-meta").textContent =
    "Protocol " + (ov.protocolVersion || "n/a") +
    " · Transport: " + ov.transportType +
    " · " + ov.tools.length + " tools · " + ov.tokenReport.totalTokens + " tokens/turn";
}

function renderToolList(tools) {
  const list = document.getElementById("tool-list");
  list.innerHTML = "";
  tools.forEach(function (tool, idx) {
    const btn = document.createElement("button");
    btn.className = "tool-item" + (state.selectedTool && state.selectedTool.name === tool.name ? " active" : "");
    btn.innerHTML = '<div class="tool-name">' + esc(tool.name) + '</div>' +
      '<div class="tool-desc">' + esc((tool.description || "No description").slice(0, 88)) + '</div>';
    btn.addEventListener("click", function () {
      state.selectedTool = tool;
      renderToolList(tools);
      renderToolForm(tool);
    });
    list.appendChild(btn);
    if (idx === 0 && !state.selectedTool) {
      state.selectedTool = tool;
    }
  });
  if (state.selectedTool) {
    renderToolForm(state.selectedTool);
  }
}

function renderToolForm(tool) {
  const container = document.getElementById("tool-playground");
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const keys = Object.keys(props);

  let fieldsHtml = "";
  if (keys.length === 0) {
    fieldsHtml = '<p class="muted">This tool takes no parameters.</p>';
  } else {
    keys.forEach(function (key) {
      const prop = props[key] || {};
      const reqBadge = required.has(key) ? '<span class="badge req">required</span>' : "";
      const typeLabel = Array.isArray(prop.type) ? prop.type.join("|") : (prop.type || "any");
      let inputHtml = "";
      if (Array.isArray(prop.enum) && prop.enum.length > 0) {
        const opts = prop.enum.map(function (v) {
          return '<option value="' + esc(v) + '">' + esc(v) + "</option>";
        }).join("");
        inputHtml = '<select data-key="' + esc(key) + '" data-type="' + esc(typeLabel) + '">' + opts + "</select>";
      } else if (typeLabel === "boolean") {
        inputHtml = '<select data-key="' + esc(key) + '" data-type="boolean"><option value="true">true</option><option value="false">false</option></select>';
      } else if (typeLabel === "object" || typeLabel === "array") {
        const placeholder = typeLabel === "array" ? "[]" : "{}";
        inputHtml = '<textarea rows="2" data-key="' + esc(key) + '" data-type="json" placeholder="' + placeholder + '">' + placeholder + "</textarea>";
      } else {
        const inputType = (typeLabel === "number" || typeLabel === "integer") ? "number" : "text";
        const defVal = prop.default != null ? String(prop.default) : "";
        inputHtml = '<input type="' + inputType + '" data-key="' + esc(key) + '" data-type="' + esc(typeLabel) + '" value="' + esc(defVal) + '" placeholder="' + esc(typeLabel) + '" />';
      }
      fieldsHtml += '<div class="field">' +
        '<label>' + esc(key) + ' <span class="type-tag">' + esc(typeLabel) + '</span> ' + reqBadge + '</label>' +
        (prop.description ? '<div class="field-desc">' + esc(prop.description) + '</div>' : "") +
        inputHtml +
        "</div>";
    });
  }

  container.innerHTML =
    "<h3>" + esc(tool.name) + "</h3>" +
    '<p class="muted">' + esc(tool.description || "No description") + "</p>" +
    '<form id="invoke-form">' + fieldsHtml +
    '<div class="actions"><button type="submit" class="btn primary">Invoke Tool</button></div>' +
    "</form>" +
    '<div class="output-box"><div class="output-hdr">Response <span id="call-latency" class="muted"></span></div>' +
    '<pre id="call-output">Click Invoke Tool to send tools/call</pre></div>';

  document.getElementById("invoke-form").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    const args = {};
    const inputs = ev.target.querySelectorAll("[data-key]");
    for (let i = 0; i < inputs.length; i++) {
      const el = inputs[i];
      const k = el.dataset.key;
      const t = el.dataset.type;
      const v = el.value;
      if (v === "" && !required.has(k)) continue;
      if (t === "number" || t === "integer") {
        args[k] = v === "" ? 0 : Number(v);
      } else if (t === "boolean") {
        args[k] = v === "true";
      } else if (t === "json") {
        try { args[k] = JSON.parse(v); } catch (e) { args[k] = v; }
      } else {
        args[k] = v;
      }
    }
    const outEl = document.getElementById("call-output");
    const latEl = document.getElementById("call-latency");
    outEl.textContent = "Calling " + tool.name + "...";
    try {
      const res = await api("/api/tools/call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: tool.name, args: args }),
      });
      latEl.textContent = "(" + res.durationMs + "ms)";
      outEl.textContent = JSON.stringify(res, null, 2);
    } catch (err) {
      latEl.textContent = "(error)";
      outEl.textContent = "Error: " + err.message;
    }
  });
}

function renderTokenProfiler(report) {
  const el = document.getElementById("token-content");
  const maxTok = Math.max(1, report.tools.reduce(function (m, t) { return Math.max(m, t.totalTokens); }, 1));
  const rowH = 34;
  const svgH = Math.max(60, report.tools.length * rowH + 24);
  const bars = report.tools.map(function (t, i) {
    const y = 12 + i * rowH;
    const w = Math.max(4, Math.round((t.totalTokens / maxTok) * 380));
    const fill = t.totalTokens > report.bloatThreshold ? "#ef4444" : "#38bdf8";
    return '<text x="0" y="' + (y + 16) + '" fill="#e2e8f0" font-size="12" font-family="monospace">' + esc(t.name.slice(0, 26)) + "</text>" +
      '<rect x="210" y="' + (y + 3) + '" width="' + w + '" height="18" rx="4" fill="' + fill + '" />' +
      '<text x="' + (218 + w) + '" y="' + (y + 16) + '" fill="#94a3b8" font-size="12" font-family="monospace">' + t.totalTokens + " tok</text>";
  }).join("");

  const recs = (report.recommendations || []).map(function (r) {
    return "<li>" + esc(r) + "</li>";
  }).join("");

  el.innerHTML =
    '<div class="stat-grid">' +
    '<div class="stat"><div class="stat-v">' + report.totalTokens + '</div><div class="stat-k">Total Tokens / Turn</div></div>' +
    '<div class="stat"><div class="stat-v">' + report.estimatedSavingsPerTurn + '</div><div class="stat-k">Est. Saveable / Turn</div></div>' +
    '<div class="stat"><div class="stat-v">' + report.bloatedCount + '</div><div class="stat-k">Bloated Tools (&gt;' + report.bloatThreshold + ')</div></div>' +
    '<div class="stat"><div class="stat-v">' + report.contextSharePct["128k"] + '%</div><div class="stat-k">Share of 128k Window</div></div>' +
    "</div>" +
    '<div class="card"><h3>Token Footprint by Tool</h3>' +
    '<svg width="100%" viewBox="0 0 680 ' + svgH + '" role="img" aria-label="Token footprint bar chart">' + bars + "</svg></div>" +
    (recs ? '<div class="card"><h3>Optimization Recommendations</h3><ul>' + recs + "</ul></div>" : "");
}

function renderFuzzReport(report) {
  const el = document.getElementById("fuzz-content");
  if (!report) {
    el.innerHTML = '<p class="muted">Click Run Security Fuzzer to probe all discovered tools.</p>';
    return;
  }
  const rows = report.findings.map(function (f) {
    return "<tr>" +
      '<td><span class="sev sev-' + esc(f.severity) + '">' + esc(f.severity) + "</span></td>" +
      "<td><code>" + esc(f.ruleId) + "</code></td>" +
      "<td><code>" + esc(f.tool) + "</code></td>" +
      "<td>" + esc(f.message) + "</td>" +
      "</tr>";
  }).join("");

  el.innerHTML =
    '<div class="stat-grid">' +
    '<div class="stat"><div class="stat-v">' + report.totalCases + '</div><div class="stat-k">Fuzz Cases Run</div></div>' +
    '<div class="stat"><div class="stat-v">' + report.counts.critical + '</div><div class="stat-k">Critical</div></div>' +
    '<div class="stat"><div class="stat-v">' + report.counts.high + '</div><div class="stat-k">High</div></div>' +
    '<div class="stat"><div class="stat-v">' + report.counts.medium + '</div><div class="stat-k">Medium</div></div>' +
    "</div>" +
    (rows
      ? '<table class="tbl"><thead><tr><th>Severity</th><th>Rule</th><th>Tool</th><th>Detail</th></tr></thead><tbody>' + rows + "</tbody></table>"
      : '<p class="ok-msg">No security or robustness findings detected.</p>');
}

function renderResourcesAndPrompts(ov) {
  const rEl = document.getElementById("resources-list");
  const pEl = document.getElementById("prompts-list");
  rEl.innerHTML = ov.resources.length === 0
    ? '<p class="muted">No resources advertised.</p>'
    : ov.resources.map(function (r) {
        return '<div class="rp-item"><strong>' + esc(r.name || r.uri) + "</strong> <code>" + esc(r.uri) + '</code><div class="muted">' + esc(r.description || "") + "</div></div>";
      }).join("");
  pEl.innerHTML = ov.prompts.length === 0
    ? '<p class="muted">No prompts advertised.</p>'
    : ov.prompts.map(function (p) {
        return '<div class="rp-item"><strong>' + esc(p.name) + '</strong><div class="muted">' + esc(p.description || "") + "</div></div>";
      }).join("");
}

function renderProtocol(ov) {
  const el = document.getElementById("protocol-content");
  const lat = ov.latency || {};
  const issues = ov.complianceIssues || [];
  el.innerHTML =
    '<div class="stat-grid">' +
    '<div class="stat"><div class="stat-v">' + (lat.count || 0) + '</div><div class="stat-k">RPC Calls</div></div>' +
    '<div class="stat"><div class="stat-v">' + (lat.avgMs || 0) + 'ms</div><div class="stat-k">Avg Latency</div></div>' +
    '<div class="stat"><div class="stat-v">' + (lat.p95Ms || 0) + 'ms</div><div class="stat-k">P95 Latency</div></div>' +
    '<div class="stat"><div class="stat-v">' + issues.length + '</div><div class="stat-k">Compliance Issues</div></div>' +
    "</div>" +
    '<div class="card"><h3>Server Capabilities</h3><pre>' + esc(JSON.stringify(ov.capabilities || {}, null, 2)) + "</pre></div>";
}

async function loadOverview() {
  const ov = await api("/api/overview");
  state.overview = ov;
  renderHeader(ov);
  renderToolList(ov.tools);
  renderTokenProfiler(ov.tokenReport);
  renderResourcesAndPrompts(ov);
  renderProtocol(ov);
  renderFuzzReport(state.fuzz);
}

document.querySelectorAll(".tab-btn").forEach(function (btn) {
  btn.addEventListener("click", function () { switchTab(btn.dataset.tab); });
});

document.getElementById("run-fuzz-btn").addEventListener("click", async function () {
  const btn = document.getElementById("run-fuzz-btn");
  btn.disabled = true;
  btn.textContent = "Running Fuzzer...";
  try {
    const report = await api("/api/fuzz", { method: "POST" });
    state.fuzz = report;
    renderFuzzReport(report);
  } catch (err) {
    document.getElementById("fuzz-content").innerHTML = '<p class="muted">Fuzz failed: ' + esc(err.message) + "</p>";
  } finally {
    btn.disabled = false;
    btn.textContent = "Run Security Fuzzer";
  }
});

loadOverview().catch(function (err) {
  document.getElementById("server-meta").textContent = "Failed to load overview: " + err.message;
});
`;
}

export function renderHtmlPage() {
  const script = buildClientScript();
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>MCP Sandbox Inspector</title>
  <style>
    :root { --bg:#0b1120; --panel:#111827; --border:#1f2937; --text:#e2e8f0; --muted:#94a3b8; --accent:#38bdf8; --danger:#ef4444; --warn:#f59e0b; --ok:#22c55e; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--text); }
    header { padding:16px 24px; border-bottom:1px solid var(--border); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; }
    header h1 { margin:0; font-size:18px; }
    .meta { color:var(--muted); font-size:13px; margin-top:4px; }
    nav { display:flex; gap:8px; padding:12px 24px; border-bottom:1px solid var(--border); background:#0f172a; flex-wrap:wrap; }
    .tab-btn { background:transparent; color:var(--muted); border:1px solid var(--border); padding:7px 14px; border-radius:6px; cursor:pointer; font-size:13px; }
    .tab-btn.active { background:var(--accent); color:#0b1120; border-color:var(--accent); font-weight:600; }
    main { padding:20px 24px; max-width:1200px; margin:0 auto; }
    .tab-panel { display:none; }
    .tab-panel.active { display:block; }
    .split { display:grid; grid-template-columns:280px 1fr; gap:16px; }
    @media (max-width: 760px) { .split { grid-template-columns:1fr; } }
    .sidebar { border:1px solid var(--border); border-radius:8px; background:var(--panel); overflow:hidden; }
    .tool-item { width:100%; text-align:left; background:transparent; border:0; border-bottom:1px solid var(--border); color:var(--text); padding:10px 12px; cursor:pointer; }
    .tool-item:hover { background:#1e293b; }
    .tool-item.active { background:#1e293b; border-left:3px solid var(--accent); }
    .tool-name { font-family:monospace; font-size:13px; font-weight:600; }
    .tool-desc { color:var(--muted); font-size:12px; margin-top:3px; }
    .card { border:1px solid var(--border); border-radius:8px; background:var(--panel); padding:16px; margin-bottom:16px; }
    .field { margin-bottom:12px; }
    .field label { display:block; font-size:13px; font-weight:600; margin-bottom:4px; font-family:monospace; }
    .field-desc { color:var(--muted); font-size:12px; margin-bottom:4px; }
    input, select, textarea { width:100%; padding:8px 10px; border-radius:6px; border:1px solid var(--border); background:#0b1120; color:var(--text); font-family:monospace; font-size:13px; }
    .type-tag { color:var(--accent); font-weight:400; font-size:12px; }
    .badge.req { background:#7c2d12; color:#fdba74; font-size:10px; padding:2px 6px; border-radius:4px; margin-left:4px; }
    .btn { padding:8px 14px; border-radius:6px; border:1px solid var(--border); background:#1e293b; color:var(--text); cursor:pointer; font-size:13px; }
    .btn.primary { background:var(--accent); color:#0b1120; border-color:var(--accent); font-weight:600; }
    .btn:disabled { opacity:0.6; cursor:not-allowed; }
    .output-box { margin-top:16px; border:1px solid var(--border); border-radius:6px; background:#020617; }
    .output-hdr { padding:8px 12px; border-bottom:1px solid var(--border); font-size:12px; font-weight:600; }
    pre { margin:0; padding:12px; overflow:auto; font-size:12px; line-height:1.45; }
    .stat-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(160px, 1fr)); gap:12px; margin-bottom:16px; }
    .stat { border:1px solid var(--border); border-radius:8px; background:var(--panel); padding:14px; }
    .stat-v { font-size:24px; font-weight:700; color:var(--accent); }
    .stat-k { font-size:12px; color:var(--muted); margin-top:4px; }
    .tbl { width:100%; border-collapse:collapse; font-size:13px; background:var(--panel); border:1px solid var(--border); }
    .tbl th, .tbl td { text-align:left; padding:10px; border-bottom:1px solid var(--border); }
    .sev { padding:2px 8px; border-radius:4px; font-size:11px; font-weight:700; text-transform:uppercase; }
    .sev-critical { background:#7f1d1d; color:#fecaca; }
    .sev-high { background:#7c2d12; color:#fed7aa; }
    .sev-medium { background:#78350f; color:#fde68a; }
    .sev-low { background:#1e3a8a; color:#bfdbfe; }
    .rp-item { padding:10px 0; border-bottom:1px solid var(--border); }
    .muted { color:var(--muted); font-size:13px; }
    .ok-msg { color:var(--ok); font-weight:600; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1 id="server-title">MCP Sandbox Inspector</h1>
      <div id="server-meta" class="meta">Connecting...</div>
    </div>
  </header>
  <nav>
    <button class="tab-btn active" data-tab="tools">Tools &amp; Playground</button>
    <button class="tab-btn" data-tab="tokens">Token Profiler</button>
    <button class="tab-btn" data-tab="fuzz">Security Fuzzer</button>
    <button class="tab-btn" data-tab="rp">Resources &amp; Prompts</button>
    <button class="tab-btn" data-tab="protocol">Protocol &amp; Metrics</button>
  </nav>
  <main>
    <section id="panel-tools" class="tab-panel active">
      <div class="split">
        <div id="tool-list" class="sidebar"></div>
        <div id="tool-playground" class="card">Select a tool to inspect and invoke it.</div>
      </div>
    </section>
    <section id="panel-tokens" class="tab-panel">
      <div id="token-content">Loading token profile...</div>
    </section>
    <section id="panel-fuzz" class="tab-panel">
      <div style="margin-bottom:12px;">
        <button id="run-fuzz-btn" class="btn primary">Run Security Fuzzer</button>
      </div>
      <div id="fuzz-content"></div>
    </section>
    <section id="panel-rp" class="tab-panel">
      <div class="card"><h3>Resources</h3><div id="resources-list"></div></div>
      <div class="card"><h3>Prompts</h3><div id="prompts-list"></div></div>
    </section>
    <section id="panel-protocol" class="tab-panel">
      <div id="protocol-content"></div>
    </section>
  </main>
  <script>
${script}
  </script>
</body>
</html>`;
}

export async function startUiServer({ client, port = 3890, host = "127.0.0.1" }) {
  const html = renderHtmlPage();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${host}`);

      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html),
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/overview") {
        const tools = await client.listAllTools();
        let resources = [];
        let prompts = [];
        try { resources = (await client.listResources()).resources; } catch { /* optional capability */ }
        try { prompts = (await client.listPrompts()).prompts; } catch { /* optional capability */ }

        const tokenReport = profileTools(tools);
        sendJson(res, 200, {
          transportType: client.transport.type,
          protocolVersion: client.negotiatedProtocolVersion,
          serverInfo: client.serverInfo,
          capabilities: client.serverCapabilities,
          tools,
          resources,
          prompts,
          tokenReport,
          latency: client.getLatencySummary(),
          complianceIssues: client.getAllComplianceIssues(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/tools/call") {
        const body = await readJsonBody(req);
        if (!body.name) {
          sendJson(res, 400, { error: "Missing tool name." });
          return;
        }
        const result = await client.callTool(body.name, body.args || {});
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/resources/read") {
        const body = await readJsonBody(req);
        if (!body.uri) {
          sendJson(res, 400, { error: "Missing resource uri." });
          return;
        }
        const result = await client.readResource(body.uri);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/prompts/get") {
        const body = await readJsonBody(req);
        if (!body.name) {
          sendJson(res, 400, { error: "Missing prompt name." });
          return;
        }
        const result = await client.getPrompt(body.name, body.args || {});
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/fuzz") {
        const report = await fuzzServer(client);
        sendJson(res, 200, report);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err?.message || "Internal server error" });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const baseUrl = `http://${host}:${actualPort}`;

  return {
    server,
    port: actualPort,
    url: baseUrl,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
