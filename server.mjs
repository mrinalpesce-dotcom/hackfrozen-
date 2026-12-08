import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { searchGovernmentServices, searchOfficialSources } from "./backend/search-service.mjs";
import { proxyTargetUrl } from "./backend/proxy-service.mjs";
import { generateCopilotResponse } from "./backend/ai-service.mjs";
import { OFFICIAL_KNOWLEDGE, detectPortalFromUrl, findRelevantKnowledge } from "./backend/knowledge-base.mjs";
import {
  checkRateLimit,
  getPublicProviderStatus,
  getServerConfig,
  initProviderConfig,
} from "./backend/provider-config.mjs";
import {
  dispatchDashboardCommand,
  getExtensionStatus,
  handleDashboardStream,
  handleExtensionStream,
  recordExtensionContext,
  recordExtensionHeartbeat,
} from "./backend/extension-relay.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = fs.existsSync(path.join(process.cwd(), "MorphAI-main", "Morph"))
  ? path.join(process.cwd(), "MorphAI-main", "Morph")
  : path.join(__dirname, "MorphAI-main", "Morph");
const BRIDGE_PATH = path.join(PUBLIC_DIR, "morph-bridge.js");
const DOC_WORK_DIR = fs.existsSync(path.join(process.cwd(), "document-work"))
  ? path.join(process.cwd(), "document-work")
  : path.join(__dirname, "document-work");
const DOC_WORK_PORT = Number(getServerConfig("DOC_WORK_PORT", "8001")) || 8001;

initProviderConfig(__dirname);

const PORT = Number(getServerConfig("PORT", "5173")) || 5173;
const MAX_CHAT_BYTES = 512 * 1024;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(payload));
}

function sendError(res, statusCode, message, extra = {}) {
  sendJson(res, statusCode, { error: message, ...extra });
}

async function readRawBody(req, maxBytes) {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) return req.body;
    if (typeof req.body === "string") return Buffer.from(req.body, "utf8");
    return Buffer.from(JSON.stringify(req.body), "utf8");
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req, maxBytes) {
  if (req.body !== undefined && req.body !== null && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  const raw = await readRawBody(req, maxBytes);
  try {
    const text = raw.toString("utf8");
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error("Invalid JSON payload.");
  }
}

function serveFromRoot(baseDir, cleanPath, res) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedPath = path.resolve(resolvedBase, "." + cleanPath);
  if (!resolvedPath.startsWith(resolvedBase + path.sep) && resolvedPath !== resolvedBase) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  fs.stat(resolvedPath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": contentType });
    fs.createReadStream(resolvedPath).pipe(res);
  });
}

function serveStaticFile(reqPath, res) {
  let cleanPath = decodeURIComponent(reqPath.split("?")[0]);
  if (cleanPath === "/") cleanPath = "/index.html";
  if (cleanPath === "/morphweb") cleanPath = "/morphweb.html";
  return serveFromRoot(PUBLIC_DIR, cleanPath, res);
}

const DOC_WORK_BLOCKED_PREFIXES = ["/backend", "/.venv", "/.git", "/tests", "/.env", "/requirements.txt"];

function serveDocWorkStatic(cleanPath, res) {
  let targetPath = cleanPath;
  if (targetPath === "/" || targetPath === "") targetPath = "/index.html";
  if (targetPath === "/MorphDocs" || targetPath === "/MorphDocs/") targetPath = "/MorphDocs/index.html";

  const normalized = targetPath.toLowerCase();
  if (DOC_WORK_BLOCKED_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }
  return serveFromRoot(DOC_WORK_DIR, targetPath, res);
}

function proxyToDocWork(req, res, targetPath, search = "") {
  const headers = { ...req.headers, host: `127.0.0.1:${DOC_WORK_PORT}` };
  delete headers.connection;

  const upstreamReq = http.request(
    {
      hostname: "127.0.0.1",
      port: DOC_WORK_PORT,
      path: `${targetPath}${search}`,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );

  upstreamReq.on("error", () => {
    if (!res.headersSent) {
      sendError(res, 503, "Document Intelligence backend is starting or unavailable.", {
        detail: "Document Intelligence backend is starting or unavailable.",
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  if (req.method === "GET" || req.method === "HEAD") {
    upstreamReq.end();
  } else if (req.body !== undefined && req.body !== null) {
    const buf = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body), "utf8");
    upstreamReq.end(buf);
  } else {
    req.pipe(upstreamReq);
  }
}

let docWorkProcess = null;

function resolveDocWorkPython() {
  const winVenv = path.join(DOC_WORK_DIR, ".venv", "Scripts", "python.exe");
  if (fs.existsSync(winVenv)) return { command: winVenv, argsPrefix: [] };
  const unixVenv = path.join(DOC_WORK_DIR, ".venv", "bin", "python");
  if (fs.existsSync(unixVenv)) return { command: unixVenv, argsPrefix: [] };
  return { command: process.platform === "win32" ? "py" : "python3", argsPrefix: process.platform === "win32" ? ["-3.12"] : [] };
}

function startDocWorkBackend() {
  if (!fs.existsSync(path.join(DOC_WORK_DIR, "backend", "main.py"))) {
    console.warn("document-work backend not found; MorphDocs FastAPI proxy disabled.");
    return;
  }
  const py = resolveDocWorkPython();
  const childEnv = {
    ...process.env,
    GEMINI_API_KEY: getServerConfig("GEMINI_API_KEY") || process.env.GEMINI_API_KEY || "",
    GEMINI_MODEL: getServerConfig("GEMINI_MODEL", "gemini-3.5-flash-lite"),
    AI_TIMEOUT_SECONDS: getServerConfig("AI_TIMEOUT_SECONDS", "30"),
    PYTHONUNBUFFERED: "1",
  };
  docWorkProcess = spawn(
    py.command,
    [...py.argsPrefix, "-m", "uvicorn", "backend.main:app", "--host", "127.0.0.1", "--port", String(DOC_WORK_PORT)],
    {
      cwd: DOC_WORK_DIR,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  docWorkProcess.stdout?.on("data", (chunk) => {
    const line = chunk.toString("utf8").trim();
    if (line) console.log(`[MorphDocs] ${line}`);
  });
  docWorkProcess.stderr?.on("data", (chunk) => {
    const line = chunk.toString("utf8").trim();
    if (line) console.log(`[MorphDocs] ${line}`);
  });
  docWorkProcess.on("exit", (code) => {
    docWorkProcess = null;
    if (code && code !== 0) {
      console.warn(`[MorphDocs] FastAPI process exited with code ${code}`);
    }
  });
}

function stopDocWorkBackend() {
  if (docWorkProcess && !docWorkProcess.killed) {
    try {
      docWorkProcess.kill();
    } catch {
      // ignore shutdown race
    }
    docWorkProcess = null;
  }
}

export async function handleRequest(req, res) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim() || "http";
  const host = req.headers.host || `localhost:${PORT}`;
  const reqUrl = new URL(req.url || "/", `${proto}://${host}`);

  if (reqUrl.pathname === "/MorphDocs" || reqUrl.pathname === "/document-work") {
    res.writeHead(302, { Location: `${reqUrl.pathname}/${reqUrl.search}` });
    res.end();
    return;
  }

  if (reqUrl.pathname.startsWith("/document-work/api/")) {
    const mappedPath = reqUrl.pathname.replace(/^\/document-work/, "");
    return proxyToDocWork(req, res, mappedPath, reqUrl.search);
  }

  if (
    reqUrl.pathname === "/api/status" ||
    reqUrl.pathname === "/api/analyze" ||
    reqUrl.pathname === "/api/ask" ||
    reqUrl.pathname === "/api/chat/upload" ||
    reqUrl.pathname === "/api/chat/stream"
  ) {
    return proxyToDocWork(req, res, reqUrl.pathname, reqUrl.search);
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/health") {
    return sendJson(res, 200, { status: "ok", port: PORT, provider: getPublicProviderStatus() });
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/config") {
    return sendJson(res, 200, getPublicProviderStatus());
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/portal-detect") {
    const url = reqUrl.searchParams.get("url") || "";
    const title = reqUrl.searchParams.get("title") || "";
    const detected = detectPortalFromUrl(url, title);
    return sendJson(res, 200, {
      portalId: detected.portal?.portalId || null,
      portalName: detected.portal?.portalName || "Unlisted Website",
      isOfficialDomain: detected.isOfficialDomain,
      matchReason: detected.matchReason,
    });
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/knowledge") {
    const q = reqUrl.searchParams.get("q") || "";
    const url = reqUrl.searchParams.get("url") || "";
    const title = reqUrl.searchParams.get("title") || "";
    const matches = q || url || title ? findRelevantKnowledge(q, url, title) : OFFICIAL_KNOWLEDGE;
    return sendJson(res, 200, { entries: matches });
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/official-search") {
    const query = reqUrl.searchParams.get("q") || "";
    const portalId = reqUrl.searchParams.get("portalId") || "";
    const result = await searchOfficialSources({
      query,
      portalId,
      googleKey: getServerConfig("GOOGLE_CSE_API_KEY"),
      googleCx: getServerConfig("GOOGLE_CSE_CX"),
    });
    return sendJson(res, 200, result);
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/search") {
    const query = reqUrl.searchParams.get("q") || "";
    const result = await searchGovernmentServices({
      query,
      googleKey: getServerConfig("GOOGLE_CSE_API_KEY"),
      googleCx: getServerConfig("GOOGLE_CSE_CX"),
    });
    return sendJson(res, 200, result);
  }

  if ((req.method === "GET" || req.method === "POST") && reqUrl.pathname === "/api/proxy") {
    const targetUrl = reqUrl.searchParams.get("url");
    if (!targetUrl) return sendError(res, 400, "Missing url query parameter.");
    let bodyBuffer = null;
    if (req.method === "POST") {
      try {
        bodyBuffer = await readRawBody(req, MAX_CHAT_BYTES);
      } catch (err) {
        return sendError(res, 400, err.message);
      }
    }
    const proxyOrigin = `${proto}://${host}`;
    return proxyTargetUrl({
      targetUrl,
      bridgePath: BRIDGE_PATH,
      res,
      method: req.method,
      bodyBuffer,
      contentTypeHeader: req.headers["content-type"] || "",
      acceptHeader: req.headers.accept || "",
      pageOrigin: reqUrl.searchParams.get("origin") || "",
      proxyOrigin,
    });
  }

  if (req.method === "POST" && reqUrl.pathname === "/api/chat") {
    const clientIp = req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "local";
    const limit = checkRateLimit(clientIp);
    if (!limit.allowed) {
      return sendError(res, 429, `Rate limit exceeded. Retry in ${limit.retryAfterSec}s.`, {
        code: "RATE_LIMIT_EXCEEDED",
        retryAfterSec: limit.retryAfterSec,
      });
    }

    let body;
    try {
      body = await readJsonBody(req, MAX_CHAT_BYTES);
    } catch (err) {
      return sendError(res, 400, err.message);
    }

    try {
      const responsePayload = await generateCopilotResponse({ body });
      return sendJson(res, 200, responsePayload);
    } catch (err) {
      return sendError(res, err.statusCode || 502, err.message, {
        code: err.code || "GEMINI_PROVIDER_ERROR",
        providerStatus: getPublicProviderStatus(),
      });
    }
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/extension/status") {
    return sendJson(res, 200, getExtensionStatus());
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/extension/dashboard-stream") {
    return handleDashboardStream(req, res);
  }

  if (req.method === "GET" && reqUrl.pathname === "/api/extension/command-stream") {
    return handleExtensionStream(req, res);
  }

  if (req.method === "POST" && reqUrl.pathname === "/api/extension/heartbeat") {
    try {
      await readJsonBody(req, 32 * 1024);
    } catch {
      // ignore empty body
    }
    return sendJson(res, 200, recordExtensionHeartbeat());
  }

  if (req.method === "POST" && reqUrl.pathname === "/api/extension/context") {
    let body;
    try {
      body = await readJsonBody(req, MAX_CHAT_BYTES);
    } catch (err) {
      return sendError(res, 400, err.message);
    }
    return sendJson(res, 200, recordExtensionContext(body));
  }

  if (req.method === "POST" && reqUrl.pathname === "/api/extension/command") {
    let body;
    try {
      body = await readJsonBody(req, 128 * 1024);
    } catch (err) {
      return sendError(res, 400, err.message);
    }
    return sendJson(res, 200, dispatchDashboardCommand(body));
  }

  if (req.method === "GET" && reqUrl.pathname.startsWith("/MorphDocs/")) {
    return serveDocWorkStatic(decodeURIComponent(reqUrl.pathname), res);
  }

  if (req.method === "GET" && reqUrl.pathname.startsWith("/document-work/")) {
    const subPath = decodeURIComponent(reqUrl.pathname.replace(/^\/document-work/, ""));
    return serveDocWorkStatic(subPath, res);
  }

  if (req.method === "GET") {
    return serveStaticFile(reqUrl.pathname, res);
  }

  sendError(res, 405, "Method not allowed.");
}

if (!process.env.VERCEL && !process.env.NETLIFY && !process.env.AWS_LAMBDA_FUNCTION_NAME) {
  startDocWorkBackend();
  process.once("SIGINT", () => {
    stopDocWorkBackend();
    process.exit(0);
  });
  process.once("SIGTERM", () => {
    stopDocWorkBackend();
    process.exit(0);
  });
  process.once("exit", stopDocWorkBackend);

  const server = http.createServer(handleRequest);
  server.listen(PORT, () => {
    console.log(`Morph AI server running at http://localhost:${PORT}`);
  });
}
