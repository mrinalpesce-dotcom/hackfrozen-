import { handleRequest } from "../../server.mjs";

export default async function handler(webReq) {
  const urlObj = new URL(webReq.url);
  const pathAndQuery = urlObj.pathname + urlObj.search;
  const headers = {};
  webReq.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  if (!headers["x-forwarded-proto"] && urlObj.protocol) {
    headers["x-forwarded-proto"] = urlObj.protocol.replace(":", "");
  }
  if (!headers.host && urlObj.host) {
    headers.host = urlObj.host;
  }

  let bodyBuf = null;
  if (webReq.method !== "GET" && webReq.method !== "HEAD") {
    const ab = await webReq.arrayBuffer();
    bodyBuf = Buffer.from(ab);
  }

  const nodeReq = {
    method: webReq.method,
    url: pathAndQuery,
    headers,
    body: bodyBuf,
    socket: { remoteAddress: headers["x-nf-client-connection-ip"] || headers["x-forwarded-for"] || "netlify" },
  };

  return new Promise((resolve) => {
    let statusCode = 200;
    const resHeaders = {};
    const chunks = [];
    let resolved = false;

    const finish = () => {
      if (resolved) return;
      resolved = true;
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      resolve(new Response(statusCode === 204 ? null : body, { status: statusCode, headers: resHeaders }));
    };

    const nodeRes = {
      writeHead(code, hdrs = {}) {
        statusCode = code;
        for (const [k, v] of Object.entries(hdrs)) {
          if (v !== undefined) resHeaders[k] = String(v);
        }
      },
      write(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        finish();
      },
    };

    Promise.resolve(handleRequest(nodeReq, nodeRes)).catch((err) => {
      statusCode = 500;
      resHeaders["Content-Type"] = "application/json; charset=utf-8";
      chunks.push(Buffer.from(JSON.stringify({ error: err.message })));
      finish();
    });
  });
}
