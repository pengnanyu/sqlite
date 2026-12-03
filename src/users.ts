const namespace = "sqlite-online-db";
const encoder = new TextEncoder();
const limit = 512000;
const sessionLifetime = 30 * 24 * 60 * 60 * 1000;
const legacySessionLifetime = 8 * 60 * 60 * 1000;
const syncWindow = 5 * 60 * 1000;
const sessionPending = Symbol("session pending");
const permissionNames = ["device_read", "parameter_write", "cloud_read", "cloud_write",
  "device_switch", "calibration", "restart", "debug_send", "clock_sync"];
const defaultPermissions = ["device_read", "cloud_read"];
const cors = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
};
const reply = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: cors });
const validName = name => typeof name === "string" && name.length > 0 &&
  new TextDecoder("utf-8").decode(encoder.encode(name)) === name;
const legacyName = name => /^[a-z0-9][a-z0-9_-]{2,31}$/.test(name);
const randomHex = length => Array.from(crypto.getRandomValues(new Uint8Array(length)), byte => byte.toString(16).padStart(2, "0")).join("");
const hex = data => Array.from(new Uint8Array(data), byte => byte.toString(16).padStart(2, "0")).join("");
const validPermissions = value => Array.isArray(value) && value.every(item => permissionNames.includes(item)) &&
  new Set(value).size === value.length;
const validOrganization = value => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

async function organizations(kv) {
  const stored = await kv.get("organizations-v1", { type: "text" });
  const list = stored == null ? [] : JSON.parse(stored);
  if (!Array.isArray(list) || list.some(item => !item || !validOrganization(item.id) ||
      typeof item.name !== "string" || !item.name.trim())) throw new Error("Stored organizations are invalid");
  return list;
}

function organizationFor(user) {
  if (user.organization === undefined || user.organization === null) return null;
  if (!validOrganization(user.organization)) throw new Error("Stored organization is invalid");
  return user.organization;
}

function permissionsFor(user) {
  if (user.permissions === undefined) return [...defaultPermissions];
  if (!validPermissions(user.permissions)) throw new Error("Stored user permissions are invalid");
  return user.permissions;
}

async function userId(name) {
  return legacyName(name) ? name : `u:${hex(await crypto.subtle.digest("SHA-256", encoder.encode(name)))}`;
}

function encodeName(name) {
  return btoa(Array.from(encoder.encode(name), byte => String.fromCharCode(byte)).join(""))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeName(encoded) {
  try {
    const raw = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(raw, char => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

function equal(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let different = 0;
  for (let i = 0; i < left.length; i++) different |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return different === 0;
}

async function signature(payload, secret) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
}

async function body(request, max) {
  const text = await request.text();
  if (encoder.encode(text).length > max) throw new RangeError("Request too large");
  return JSON.parse(text);
}

async function account(kv, name) {
  const value = await kv.get(`account-v1:${await userId(name)}`, { type: "text" });
  return value == null ? null : JSON.parse(value);
}

async function authenticated(request, kv) {
  const bearer = request.headers.get("Authorization");
  const match = bearer && /^Bearer ([A-Za-z0-9_-]+)\.(\d+)\.([0-9a-f]{32})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(bearer);
  if (!match) return null;
  const name = decodeName(match[1]);
  if (!validName(name) || Number(match[2]) <= Date.now()) return null;
  const payload = `${match[1]}.${match[2]}.${match[3]}.${match[4]}`;
  const user = await account(kv, name);
  if (!user || user.enabled !== true || !/^[0-9a-f]{64}$/.test(user.hash) || !equal(user.revision, match[3]) ||
      !equal(await signature(payload, user.hash), match[5])) return null;
  const active = await kv.get(`session-v1:${await userId(name)}`, { type: "text" });
  if (equal(active, `${match[4]}.${match[2]}`)) return { name, permissions: permissionsFor(user), organization: organizationFor(user) };
  const ages = [sessionLifetime, legacySessionLifetime].map(lifetime => Date.now() - (Number(match[2]) - lifetime));
  return ages.some(age => age >= 0 && age < syncWindow) ? sessionPending : null;
}

export async function usersApi(request, url, env, adminAuthorized, allowPendingProtocol = false) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const kv = new EdgeKV({ namespace });
  try {
    if (url.pathname === "/api/organizations") {
      if (!await adminAuthorized(request, env?.ADMIN_TOKEN)) return reply({ error: "Unauthorized" }, 401);
      const list = await organizations(kv);
      if (request.method === "GET") return reply({ organizations: list });
      if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405);
      const input = await body(request, 4096);
      if (!input || typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 100)
        return reply({ error: "Invalid organization name" }, 400);
      const name = input.name.trim();
      if (list.some(item => item.name.toLowerCase() === name.toLowerCase()))
        return reply({ error: "Organization already exists" }, 409);
      const organization = { id: randomHex(16), name };
      list.push(organization);
      await kv.put("organizations-v1", JSON.stringify(list));
      return reply({ organization });
    }
    if (url.pathname === "/api/admin-configurations") {
      if (!await adminAuthorized(request, env?.ADMIN_TOKEN)) return reply({ error: "Unauthorized" }, 401);
      if (!["GET", "PUT", "DELETE"].includes(request.method)) return reply({ error: "Method not allowed" }, 405);
      // 型号清单来自协议快照，遍历它能覆盖所有账户保存过的配置。
      // KV 没有列键操作，只能按已知型号逐个探测。
      const knownModels = async () => {
        const snapshot = await kv.get("database-snapshot", { type: "text" });
        if (snapshot == null) return [];
        const parsed = JSON.parse(snapshot);
        if (!parsed || !Array.isArray(parsed.tables)) return [];
        return [...new Set(parsed.tables.map(table => table && table.name).filter(value =>
          typeof value === "string" && value.length <= 200 && /^[A-Za-z0-9_-]+$/.test(value)))];
      };

      // 读取单个账户在全部型号下的配置。
      const configurationsOf = async (accountName, models) => {
        const accountId = await userId(accountName);
        const rows = await Promise.all(models.map(async model => {
          const modelHash = hex(await crypto.subtle.digest("SHA-256", encoder.encode(model)));
          const stored = await kv.get(`configs-v1:${accountId}:${modelHash}`, { type: "text" });
          if (stored == null) return [];
          // 某个型号的键损坏时只丢这一格，不连累整个账户和其他型号。
          let list;
          try {
            list = JSON.parse(stored);
          } catch {
            console.warn("Skipping unreadable configurations", accountName, model);
            return [];
          }
          if (!Array.isArray(list)) {
            console.warn("Skipping invalid configurations", accountName, model);
            return [];
          }
          return list.filter(record => record && typeof record.id === "string").map(record => ({
            id: record.id, name: record.name, savedAt: record.savedAt, model, owner: accountName,
            groups: record.data && Array.isArray(record.data.groups) ? record.data.groups : []
          }));
        }));
        return rows.flat();
      };

      if (request.method === "GET") {
        const models = await knownModels();
        const requestedUser = url.searchParams.get("user");
        const requestedOrg = url.searchParams.get("organization");
        if (requestedUser != null) {
          if (url.searchParams.getAll("user").length !== 1 || !validName(requestedUser))
            return reply({ error: "Invalid user" }, 400);
          const accountRecord = await account(kv, requestedUser);
          if (!accountRecord) return reply({ error: "User not found" }, 404);
          return reply({ records: await configurationsOf(requestedUser, models) });
        }
        // 未指定账户时返回全部账户；可按组织收窄。
        const index = await kv.get("account-index-v1", { type: "text" });
        const names = index == null ? [] : JSON.parse(index);
        if (!Array.isArray(names) || names.some(item => !validName(item)))
          throw new Error("Stored account index is invalid");
        const accounts = (await Promise.all(names.map(async accountName => {
          const user = await account(kv, accountName);
          if (!user) return null;
          // organization 格式异常时按“未分配”处理，而不是让整个列表 500。
          // 这类脏值通常来自引入组织功能之前写入的记录；直接跳过账户会让
          // 它名下的配置也一起消失，所以只降级组织归属。
          let organization = null;
          try {
            organization = organizationFor(user);
          } catch {
            console.warn("Account has invalid organization, treated as unassigned", accountName);
          }
          return { name: accountName, organization };
        }))).filter(Boolean);
        const scope = requestedOrg == null ? accounts : accounts.filter(item =>
          requestedOrg === "" ? !item.organization : item.organization === requestedOrg);
        const lists = await Promise.all(scope.map(item => configurationsOf(item.name, models)));
        return reply({ records: lists.flat() });
      }

      const name = url.searchParams.get("user");
      if (url.searchParams.getAll("user").length !== 1 || !name || !validName(name))
        return reply({ error: "Invalid user" }, 400);
      const accountRecord = await account(kv, name);
      if (!accountRecord) return reply({ error: "User not found" }, 404);
      const id = await userId(name);
      const model = url.searchParams.get("model");
      if (url.searchParams.getAll("model").length !== 1 || !model || model.length > 200 ||
          !/^[A-Za-z0-9_-]+$/.test(model)) return reply({ error: "Invalid model" }, 400);
      const configId = url.searchParams.get("id");
      if (url.searchParams.getAll("id").length !== 1 || !configId || configId.length > 64)
        return reply({ error: "Invalid configuration id" }, 400);
      const modelHash = hex(await crypto.subtle.digest("SHA-256", encoder.encode(model)));
      const key = `configs-v1:${id}:${modelHash}`;
      const stored = await kv.get(key, { type: "text" });
      const records = stored == null ? [] : JSON.parse(stored);
      if (!Array.isArray(records)) throw new Error("Stored configurations are invalid");
      const index = records.findIndex(record => record && record.id === configId);
      if (index < 0) return reply({ error: "Configuration not found" }, 404);

      if (request.method === "DELETE") {
        records.splice(index, 1);
        await kv.put(key, JSON.stringify(records));
        return reply({ ok: true });
      }

      // PUT：只替换参数值，保留协议的字段结构，避免破坏读取时的类型与偏移。
      const input = await body(request, limit);
      if (!input || !Array.isArray(input.groups)) return reply({ error: "Invalid configuration" }, 400);
      const target = records[index];
      const groups = target.data && Array.isArray(target.data.groups) ? target.data.groups : [];
      for (const patch of input.groups) {
        if (!patch || typeof patch.id !== "string" || !Array.isArray(patch.fields))
          return reply({ error: "Invalid configuration" }, 400);
        const group = groups.find(item => item && item.id === patch.id);
        if (!group || !Array.isArray(group.fields)) continue;
        for (const field of patch.fields) {
          if (!field || typeof field.id !== "string") continue;
          const slot = group.fields.find(item => item && item.id === field.id);
          if (!slot) continue;
          if (field.value === null || typeof field.value === "string" ||
              (typeof field.value === "number" && Number.isFinite(field.value))) slot.value = field.value;
        }
      }
      const value = JSON.stringify(records);
      if (encoder.encode(value).length > limit) return reply({ error: "Configuration storage limit exceeded" }, 413);
      await kv.put(key, value);
      return reply({ ok: true });
    }
    if (url.pathname === "/api/users") {
      if (!await adminAuthorized(request, env?.ADMIN_TOKEN)) return reply({ error: "Unauthorized" }, 401);
      if (request.method === "GET") {
        const index = await kv.get("account-index-v1", { type: "text" });
        const names = index == null ? [] : JSON.parse(index);
        const users = await Promise.all(names.map(async name => {
          const user = await account(kv, name);
          return user ? { name, enabled: user.enabled, permissions: permissionsFor(user), organization: organizationFor(user) } : null;
        }));
        return reply({ users: users.filter(Boolean) });
      }
      if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405);
      const input = await body(request, 4096);
      if (!input || !validName(input.name) || typeof input.enabled !== "boolean" ||
          (input.permissions !== undefined && !validPermissions(input.permissions)))
        return reply({ error: "Invalid user or password" }, 400);
      const previous = await account(kv, input.name);
      const organization = input.organization === undefined ? (previous ? organizationFor(previous) : null) : input.organization;
      if (organization !== null && (!validOrganization(organization) ||
          !(await organizations(kv)).some(item => item.id === organization)))
        return reply({ error: "Invalid organization" }, 400);
      const passwordChanged = input.salt !== undefined || input.hash !== undefined;
      if ((!previous && !passwordChanged) || (passwordChanged &&
          (typeof input.salt !== "string" || !/^[0-9a-f]{32}$/.test(input.salt) ||
           typeof input.hash !== "string" || !/^[0-9a-f]{64}$/.test(input.hash))))
        return reply({ error: "Invalid user or password" }, 400);
      const user = {
        salt: passwordChanged ? input.salt : previous.salt,
        hash: passwordChanged ? input.hash : previous.hash,
        revision: passwordChanged || !previous || previous.enabled !== input.enabled ? randomHex(16) : previous.revision,
        enabled: input.enabled,
        organization,
        permissions: input.permissions === undefined ? (previous ? permissionsFor(previous) : [...defaultPermissions]) : input.permissions
      };
      if (await kv.get("account-fake-salt-secret-v1", { type: "text" }) == null)
        await kv.put("account-fake-salt-secret-v1", randomHex(32));
      const index = await kv.get("account-index-v1", { type: "text" });
      const names = index == null ? [] : JSON.parse(index);
      if (!names.includes(input.name)) names.push(input.name);
      await kv.put(`account-v1:${await userId(input.name)}`, JSON.stringify(user));
      await kv.put("account-index-v1", JSON.stringify(names));
      return reply({ ok: true });
    }
    if (url.pathname === "/api/login") {
      if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405);
      const input = await body(request, 4096);
      if (!validName(input.name)) return reply({ error: "Login failed" }, 401);
      const user = await account(kv, input.name);
      if (input.action === "challenge") {
        const secret = user ? user.revision :
          await kv.get("account-fake-salt-secret-v1", { type: "text" }) || randomHex(32);
        const salt = user ? user.salt : (await signature(`salt:${input.name}`, secret)).slice(0, 32);
        const nameHash = hex(await crypto.subtle.digest("SHA-256", encoder.encode(input.name)));
        const payload = `${nameHash}.${Date.now() + 120000}.${randomHex(16)}`;
        return reply({ salt, challenge: `${payload}.${await signature(`challenge:${payload}`, secret)}` });
      }
      const match = typeof input.challenge === "string" &&
        /^([0-9a-f]{64})\.(\d+)\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(input.challenge);
      if (input.action !== "login" || !user || !user.enabled || !match ||
          Number(match[2]) <= Date.now() || Number(match[2]) > Date.now() + 120000 ||
          !equal(match[1], hex(await crypto.subtle.digest("SHA-256", encoder.encode(input.name)))) ||
          !equal(match[4], await signature(`challenge:${match[1]}.${match[2]}.${match[3]}`, user.revision)) ||
          !equal(input.proof, await signature(`proof:${input.challenge}`, user.hash)))
        return reply({ error: "Login failed" }, 401);
      const session = randomHex(16);
      const expires = Date.now() + sessionLifetime;
      const payload = `${encodeName(input.name)}.${expires}.${user.revision}.${session}`;
      const token = `${payload}.${await signature(payload, user.hash)}`;
      await kv.put(`session-v1:${await userId(input.name)}`, `${session}.${expires}`);
      return reply({ token, permissions: permissionsFor(user), name: input.name, organization: organizationFor(user) });
    }
    if (url.pathname === "/api/session") {
      if (request.method !== "GET") return reply({ error: "Method not allowed" }, 405);
      const auth = await authenticated(request, kv);
      if (auth === sessionPending) return allowPendingProtocol
        ? reply({ protocolSyncPending: true })
        : reply({ error: "Session synchronization in progress" }, 409);
      return auth ? reply(auth) : reply({ error: "Unauthorized" }, 401);
    }
    if (url.pathname !== "/api/configurations") return reply({ error: "Not found" }, 404);
    if (request.method !== "GET" && request.method !== "POST" && request.method !== "DELETE") return reply({ error: "Method not allowed" }, 405);
    const auth = await authenticated(request, kv);
    if (auth === sessionPending) return reply({ error: "Session synchronization in progress" }, 409);
    if (!auth) return reply({ error: "Unauthorized" }, 401);
    if (!auth.permissions.includes(request.method === "GET" ? "cloud_read" : "cloud_write"))
      return reply({ error: "Forbidden" }, 403);
    const model = url.searchParams.get("model");
    if (url.searchParams.getAll("model").length !== 1 || !model || model.length > 200 ||
        !/^[A-Za-z0-9_-]+$/.test(model)) return reply({ error: "Invalid model" }, 400);
    const modelHash = hex(await crypto.subtle.digest("SHA-256", encoder.encode(model)));
    const key = `configs-v1:${await userId(auth.name)}:${modelHash}`;
    const stored = await kv.get(key, { type: "text" });
    const records = stored == null ? [] : JSON.parse(stored);
    if (!Array.isArray(records)) throw new Error("Stored configurations are invalid");
    if (request.method === "GET") {
      if (!auth.organization) return reply({ model, records });
      const index = await kv.get("account-index-v1", { type: "text" });
      const names = index == null ? [] : JSON.parse(index);
      if (!Array.isArray(names) || names.some(name => !validName(name))) throw new Error("Stored account index is invalid");
      const all = await Promise.all([...new Set([...names, auth.name])].map(async name => {
        const user = await account(kv, name);
        if (!user || organizationFor(user) !== auth.organization) return [];
        const id = await userId(name);
        const stored = name === auth.name ? null : await kv.get(`configs-v1:${id}:${modelHash}`, { type: "text" });
        const value = name === auth.name ? records : stored == null ? [] : JSON.parse(stored);
        if (!Array.isArray(value)) throw new Error("Stored configurations are invalid");
        return value.map(record => {
          if (!record || typeof record.id !== "string" || typeof record.name !== "string")
            throw new Error("Stored configuration is invalid");
          return { ...record, id: `${id}:${record.id}`, owner: name };
        });
      }));
      return reply({ model, records: all.flat() });
    }
    if (request.method === "DELETE") {
      const id = url.searchParams.get("id");
      if (url.searchParams.getAll("id").length !== 1 || !id || id.length > 64)
        return reply({ error: "Invalid configuration id" }, 400);
      // Only the caller store key is loaded above, so an id belonging to
      // another member never matches here: organisation-wide ids stay read-only.
      const index = records.findIndex(record => record && record.id === id);
      if (index < 0) return reply({ error: "Configuration not found" }, 404);
      records.splice(index, 1);
      await kv.put(key, JSON.stringify(records));
      return reply({ ok: true });
    }
    const input = await body(request, limit);
    if (!input || typeof input.name !== "string" || !input.name.trim() || input.name.length > 100 ||
        !input.data || input.data.format !== "BMS Studio parameters" || input.data.version !== 1 ||
        input.data.protocol !== model || !Array.isArray(input.data.groups) || !input.data.groups.length)
      return reply({ error: "Invalid configuration" }, 400);
    records.push({ id: randomHex(16), name: input.name.trim(), savedAt: new Date().toISOString(), data: input.data });
    const value = JSON.stringify(records);
    if (encoder.encode(value).length > limit) return reply({ error: "Configuration storage limit exceeded" }, 413);
    await kv.put(key, value);
    return reply({ ok: true });
  } catch (error) {
    if (error instanceof SyntaxError) return reply({ error: "Invalid JSON" }, 400);
    if (error instanceof RangeError) return reply({ error: "Request too large" }, 413);
    console.error("User KV operation failed", error);
    // 把具体原因带回前端：只回一句 “storage operation failed” 时，
    // 现场既看不到是键读不到、数据格式不对还是配额超限，无从下手。
    const reason = error instanceof Error ? error.message : String(error);
    return reply({ error: `User storage operation failed: ${reason}` }, 500);
  }
}
