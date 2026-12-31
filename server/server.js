const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = parseInt(process.env.PORT || "8765", 10);
const HOST = process.env.HOST || "0.0.0.0";
const AUTH_TOKEN =
  process.env.BRIDGE_TOKEN || crypto.randomBytes(16).toString("hex");
const PREFERRED_GOOGLE_ACCOUNT =
  process.env.PREFERRED_GOOGLE_ACCOUNT || "alpanasantosh0@gmail.com";

let activeExtensionSocket = null;
let extensionInfo = null;
const pendingCommands = new Map();
const commandLog = [];
const sharedData = new Map();

function addLog(entry) {
  commandLog.unshift({
    ts: new Date().toISOString(),
    ...entry,
  });
  if (commandLog.length > 50) commandLog.pop();
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function isAuthorized(req, urlObj) {
  const authHeader = req.headers["authorization"] || "";
  const bearer = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const queryToken = urlObj.searchParams.get("token") || "";
  return bearer === AUTH_TOKEN || queryToken === AUTH_TOKEN;
}

function dispatchToExtension(action, params = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!activeExtensionSocket || activeExtensionSocket.readyState !== 1) {
      return reject(
        new Error("No your Chromium browser extension is currently connected.")
      );
    }
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      pendingCommands.delete(id);
      addLog({ id, action, status: "timeout" });
      reject(new Error(`Command '${action}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    pendingCommands.set(id, { resolve, reject, timer, action });
    activeExtensionSocket.send(JSON.stringify({ id, action, params }));
    addLog({ id, action, status: "sent", params });
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    });
    return res.end();
  }

  const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && urlObj.pathname === "/health") {
    return sendJson(res, 200, {
      ok: true,
      extensionConnected: Boolean(
        activeExtensionSocket && activeExtensionSocket.readyState === 1
      ),
      extensionInfo,
      preferredGoogleAccount: PREFERRED_GOOGLE_ACCOUNT,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  }

  if (req.method === "GET" && urlObj.pathname === "/") {
    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>AgentBridge - AI Browser Control</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 780px; margin: 24px auto; padding: 0 16px; background: #0f172a; color: #e2e8f0; }
    .card { background: #1e293b; border-radius: 10px; padding: 16px; margin-bottom: 16px; border: 1px solid #334155; }
    code, pre { background: #0b1220; padding: 2px 6px; border-radius: 4px; font-size: 13px; }
    pre { padding: 12px; overflow-x: auto; }
    .ok { color: #4ade80; font-weight: 600; }
    .bad { color: #f87171; font-weight: 600; }
  </style>
</head>
<body>
  <h2>AgentBridge - AI Browser Control</h2>
  <div class="card">
    <div>Status: <span class="${
      activeExtensionSocket && activeExtensionSocket.readyState === 1
        ? "ok"
        : "bad"
    }">${
      activeExtensionSocket && activeExtensionSocket.readyState === 1
        ? "Extension Connected"
        : "Waiting for Extension"
    }</span></div>
    <div>Preferred Google Account: <code>${PREFERRED_GOOGLE_ACCOUNT}</code></div>
    <div>WebSocket URL: <code>ws://&lt;host&gt;:${PORT}/ws?token=&lt;BRIDGE_TOKEN&gt;</code></div>
  </div>
  <div class="card">
    <h3>Recent Commands</h3>
    <pre>${JSON.stringify(commandLog.slice(0, 15), null, 2)}</pre>
  </div>
</body>
</html>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(html);
  }

  if (req.method === "POST" && urlObj.pathname === "/command") {
    if (!isAuthorized(req, urlObj)) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }
    try {
      const body = await readBody(req);
      const { action, params = {}, timeoutMs = 30000 } = body;
      if (!action) {
        return sendJson(res, 400, { ok: false, error: "Missing 'action'" });
      }
      const result = await dispatchToExtension(action, params, timeoutMs);
      return sendJson(res, 200, { ok: true, result });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  if (req.method === "GET" && urlObj.pathname === "/logs") {
    if (!isAuthorized(req, urlObj)) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }
    return sendJson(res, 200, { ok: true, logs: commandLog });
  }

  if (req.method === "POST" && urlObj.pathname === "/share") {
    if (!isAuthorized(req, urlObj)) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }
    try {
      const body = await readBody(req);
      const { key, value, source = "vm" } = body;
      if (!key) {
        return sendJson(res, 400, { ok: false, error: "Missing 'key'" });
      }
      const entry = {
        key,
        value,
        source,
        updatedAt: new Date().toISOString(),
      };
      sharedData.set(key, entry);
      addLog({ action: "share_set", key, source });
      return sendJson(res, 200, { ok: true, entry });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === "GET" && urlObj.pathname === "/share") {
    if (!isAuthorized(req, urlObj)) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }
    const key = urlObj.searchParams.get("key");
    if (key) {
      return sendJson(res, 200, {
        ok: true,
        entry: sharedData.get(key) || null,
      });
    }
    return sendJson(res, 200, {
      ok: true,
      items: Object.fromEntries(sharedData.entries()),
    });
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
});

const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const token = urlObj.searchParams.get("token") || "";
  if (token !== AUTH_TOKEN) {
    ws.close(4001, "Unauthorized");
    return;
  }

  if (activeExtensionSocket && activeExtensionSocket !== ws) {
    try {
      activeExtensionSocket.close(4000, "Replaced by new connection");
    } catch {}
  }

  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  activeExtensionSocket = ws;
  extensionInfo = {
    connectedAt: new Date().toISOString(),
    userAgent: req.headers["user-agent"] || "unknown",
  };
  addLog({ action: "extension_connected", info: extensionInfo });

  ws.on("message", (data) => {
    ws.isAlive = true;
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (msg.type === "hello") {
      extensionInfo = { ...extensionInfo, ...msg.payload };
      return;
    }
    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      return;
    }

    if (msg.id && pendingCommands.has(msg.id)) {
      const pending = pendingCommands.get(msg.id);
      clearTimeout(pending.timer);
      pendingCommands.delete(msg.id);
      addLog({
        id: msg.id,
        action: pending.action,
        status: msg.ok ? "ok" : "error",
        error: msg.error,
      });
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(msg.error || "Extension command failed"));
      }
    }
  });

  ws.on("close", () => {
    if (activeExtensionSocket === ws) {
      activeExtensionSocket = null;
      addLog({ action: "extension_disconnected" });
    }
  });
});

setInterval(() => {
  if (!activeExtensionSocket) return;
  if (activeExtensionSocket.isAlive === false) {
    try {
      activeExtensionSocket.terminate();
    } catch {}
    activeExtensionSocket = null;
    addLog({ action: "extension_heartbeat_timeout" });
    return;
  }
  activeExtensionSocket.isAlive = false;
  try {
    activeExtensionSocket.ping();
  } catch {}
}, 15000);

server.listen(PORT, HOST, () => {
  console.log(`AgentBridge - AI Browser Control listening on http://${HOST}:${PORT}`);
  console.log(`Auth token: ${AUTH_TOKEN}`);
  console.log(`Preferred Google account: ${PREFERRED_GOOGLE_ACCOUNT}`);
});
