import http from "node:http";

// Marks a request made on behalf of an assistant connection. A symbol cannot arrive over
// the network, so only this module's dispatcher can set it.
export const MCP_AUTH = Symbol("bugreporter.mcp");

// Runs a request through the application's own routes in-process. Assistant tools use the
// same handlers, validation, and permission checks as the inbox, so an assistant connection
// can never do more than the person who linked it.
export function createDispatcher(app) {
  return function dispatch({ method = "GET", path, query, body, auth, remoteAddress = "127.0.0.1" }) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query || {}))
      for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) search.append(key, String(item));
    const url = path + (search.size ? "?" + search : "");
    return new Promise((resolve, reject) => {
      const socket = { remoteAddress, encrypted: false, writable: true, readable: false, destroy() {}, on() {}, once() {}, removeListener() {}, setTimeout() {} };
      const req = new http.IncomingMessage(socket);
      Object.assign(req, { method, url, httpVersion: "1.1", httpVersionMajor: 1, httpVersionMinor: 1, complete: true });
      req.headers = { accept: "application/json" };
      req.push(null);
      // A preset body and no Content-Length header make the JSON parser leave it as is.
      if (body !== undefined) req.body = body;
      req[MCP_AUTH] = auth;
      const res = new http.ServerResponse(req), chunks = [];
      res.write = (chunk) => {
        if (chunk) chunks.push(Buffer.from(chunk));
        return true;
      };
      res.end = (chunk) => {
        if (chunk && typeof chunk !== "function") chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks), type = String(res.getHeader("content-type") || "");
        let data = bytes;
        if (type.includes("json")) {
          try {
            data = JSON.parse(bytes.toString("utf8"));
          } catch {
            data = null;
          }
        }
        resolve({ status: res.statusCode, type, data });
        return res;
      };
      app(req, res, (error) => reject(error || new Error("Route not handled.")));
    });
  };
}
