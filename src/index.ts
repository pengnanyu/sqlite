import { usersApi } from "./users";

const NAMESPACE = "sqlite-online-db";
const KEY = "database-snapshot";
const MAX_BYTES = 1700000;
const headers = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff"
};

function reply(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers });
}

function searchReply(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...headers, "Access-Control-Allow-Origin": "*" }
  });
}

async function searchProtocols(request, url) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Cache-Control": "no-store" }
    });
  }
  if (request.method !== "GET") return searchReply({ error: "Method not allowed" }, 405);
  const searches = url.searchParams.getAll("search");
  const all = url.searchParams.getAll("all");
  if (!(all.length === 1 && all[0] === "1" && searches.length === 0) &&
      !(all.length === 0 && searches.length === 1 && /^[A-Za-z0-9-]{1,100}$/.test(searches[0]))) {
    return searchReply({ error: "Invalid protocol version" }, 400);
  }
  try {
    const kv = new EdgeKV({ namespace: NAMESPACE });
    const value = await kv.get(KEY, { type: "text" });
    if (value === undefined || value === null) return searchReply({ error: "Protocol version not found", search: searches[0] }, 404);
    const database = JSON.parse(value);
    if (!validate(database)) throw new Error("Stored snapshot is invalid");
    const tables = database.tables.filter(table => {
      const parts = table.name.split("_");
      return parts.length >= 2 && parts[0].length > 0 &&
        (all.length ? /^[0-9A-F]{4}$/.test(parts[1]) : parts[1] === searches[0]);
    });
    if (!tables.length) return searchReply({ error: "Protocol version not found", search: searches[0] }, 404);
    return searchReply(all.length ? { version: 1, tables } : { version: 1, search: searches[0], tables });
  } catch (error) {
    console.error("Protocol search KV operation failed", error);
    return searchReply({ error: "Database storage operation failed" }, 500);
  }
}

async function authorized(request, secret) {
  if (typeof secret !== "string" || secret.length === 0) return false;
  const token = request.headers.get("Authorization");
  if (!token || !token.startsWith("Bearer ")) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(token.slice(7))),
    crypto.subtle.digest("SHA-256", encoder.encode(secret))
  ]);
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

function validate(database) {
  if (!database || database.version !== 1 || !Array.isArray(database.tables)) return false;
  const names = new Set();
  for (const table of database.tables) {
    if (!table || typeof table.name !== "string" || !table.name.trim() || table.name.length > 200 ||
        names.has(table.name.toLowerCase()) || !Array.isArray(table.columns) ||
        table.columns.length === 0 || !Array.isArray(table.rows)) return false;
    names.add(table.name.toLowerCase());
    const columns = new Set();
    for (const column of table.columns) {
      if (!column || typeof column.name !== "string" || !column.name.trim() || column.name.length > 200 ||
          columns.has(column.name.toLowerCase()) || typeof column.type !== "string" || column.type.length > 200) return false;
      columns.add(column.name.toLowerCase());
    }
    for (const row of table.rows) {
      if (!Array.isArray(row) || row.length !== table.columns.length ||
          row.some(value => value !== null && typeof value !== "string" &&
            (typeof value !== "number" || !Number.isFinite(value) ||
             (Number.isInteger(value) && !Number.isSafeInteger(value))))) return false;
    }
  }
  return true;
}

export default {
  async fetch(request, context, env) {
    const url = new URL(request.url);
    if (["/api/users", "/api/organizations", "/api/login", "/api/session", "/api/configurations", "/api/admin-configurations", "/api/change-password"].includes(url.pathname)) {
      return usersApi(request, url, env, authorized);
    }
    if (url.pathname === "/api/protocol" || (url.pathname === "/" && url.searchParams.has("search"))) {
      if (url.searchParams.has("all")) {
        const sessionUrl = new URL(url);
        sessionUrl.pathname = "/api/session";
        const auth = await usersApi(request, sessionUrl, env, authorized, true);
        if (request.method === "OPTIONS" || !auth.ok) return auth;
      }
      return searchProtocols(request, url);
    }
    if (url.pathname === "/") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      return new Response(null, { status: 302, headers: { Location: "/manage", "Cache-Control": "no-store" } });
    }
    if (url.pathname !== "/api/database") return reply({ error: "Not found" }, 404);
    if (request.method !== "GET" && request.method !== "PUT") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405, headers: { ...headers, Allow: "GET, PUT" }
      });
    }
    if (!env || typeof env.ADMIN_TOKEN !== "string" || env.ADMIN_TOKEN.length === 0) {
      return reply({ error: "ADMIN_TOKEN is not configured" }, 503);
    }
    if (!(await authorized(request, env.ADMIN_TOKEN))) return reply({ error: "Unauthorized" }, 401);
    try {
      const kv = new EdgeKV({ namespace: NAMESPACE });
      if (request.method === "GET") {
        const value = await kv.get(KEY, { type: "text" });
        if (value === undefined || value === null) return reply({ version: 1, tables: [] });
        const database = JSON.parse(value);
        if (!validate(database)) throw new Error("Stored snapshot is invalid");
        return reply(database);
      }
      const declaredLength = Number(request.headers.get("Content-Length"));
      if (declaredLength > MAX_BYTES) return reply({ error: "Snapshot exceeds 1.7 MB" }, 413);
      const text = await request.text();
      if (new TextEncoder().encode(text).length > MAX_BYTES) return reply({ error: "Snapshot exceeds 1.7 MB" }, 413);
      let database;
      try {
        database = JSON.parse(text);
      } catch {
        return reply({ error: "Invalid JSON" }, 400);
      }
      if (!validate(database)) return reply({ error: "Invalid database snapshot" }, 400);
      await kv.put(KEY, text);
      return reply({ ok: true });
    } catch (error) {
      console.error("Database KV operation failed", error);
      return reply({ error: "Database storage operation failed" }, 500);
    }
  }
};
