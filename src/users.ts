const namespace = "sqlite-online-db";
const encoder = new TextEncoder();
const limit = 512000;
// ESA 边缘函数每个请求最多 8 次 KV 子请求。按“账户 × 型号”分片读取时，
// 数量随账户和型号增长，很容易越过上限（现场报错 limit: 8, attempt: 9）。
// 因此配置改为单一聚合键：一次读取即可拿到全部配置。
const CONFIGS_KEY = "configs-all-v1";
const sessionLifetime = 30 * 24 * 60 * 60 * 1000;
const legacySessionLifetime = 8 * 60 * 60 * 1000;
const syncWindow = 5 * 60 * 1000;
const sessionPending = Symbol("session pending");
const permissionNames = ["device_read", "parameter_write", "cloud_read", "cloud_write",
  "device_switch", "calibration", "restart", "debug_send", "clock_sync"];
const defaultPermissions = ["device_read", "cloud_read"];
// 允许的方法必须覆盖实际用到的动词：DELETE 会先发 OPTIONS 预检，
// 这里漏写 DELETE 时浏览器直接拒绝真正请求，前端只看到 Failed to fetch。
const cors = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Max-Age": "86400"
};
const reply = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: cors });
const validName = name => typeof name === "string" && name.length > 0 &&
  new TextDecoder("utf-8").decode(encoder.encode(name)) === name;
// 账户名比较一律大小写不敏感：用户输入 "Nanyu" 也应能登进 "nanyu"。
// 但存储键仍按注册时的原始大小写，所以只在"查找"时折叠，不改写已有账户。
const normalizeName = name => typeof name === "string" ? name.toLowerCase() : name;
const legacyName = name => /^[a-z0-9][a-z0-9_-]{2,31}$/.test(name);
const randomHex = length => Array.from(crypto.getRandomValues(new Uint8Array(length)), byte => byte.toString(16).padStart(2, "0")).join("");
const hex = data => Array.from(new Uint8Array(data), byte => byte.toString(16).padStart(2, "0")).join("");
const validPermissions = value => Array.isArray(value) && value.every(item => permissionNames.includes(item)) &&
  new Set(value).size === value.length;
const validOrganization = value => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

// 组织名分中英两份：管理界面填中文，BMS 端英文语言下显示英文名。
// 英文名可空，此时两端都回退到中文名，不会出现空白。
const validOrgText = value => typeof value === "string" && value.trim().length > 0 && value.trim().length <= 100;

// 配置文档是单一聚合键 { "<account>|<model>": [...] }。
// 删除账户/组织时要按 owner 清理，单独抽出来复用。
async function readAllConfigsForCleanup(kv) {
  const stored = await kv.get(CONFIGS_KEY, { type: "text" });
  if (stored == null) return {};
  try {
    const parsed = JSON.parse(stored);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    console.warn("Stored configuration document is unreadable");
    return {};
  }
}

async function organizations(kv) {
  const stored = await kv.get("organizations-v1", { type: "text" });
  const list = stored == null ? [] : JSON.parse(stored);
  if (!Array.isArray(list) || list.some(item => !item || !validOrganization(item.id) ||
      !validOrgText(item.name) || (item.nameEn != null && !validOrgText(item.nameEn))))
    throw new Error("Stored organizations are invalid");
  // 老数据没有 nameEn，这里统一补成 null，调用方不必判 undefined。
  return list.map(item => ({ id: item.id, name: item.name, nameEn: item.nameEn ?? null }));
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

async function accountIndex(kv) {
  const stored = await kv.get("account-index-v1", { type: "text" });
  if (stored == null) return [];
  const names = JSON.parse(stored);
  if (!Array.isArray(names) || names.some(name => !validName(name))) throw new Error("Stored account index is invalid");
  return names;
}

async function readAccount(kv, name) {
  const value = await kv.get(`account-v1:${await userId(name)}`, { type: "text" });
  return value == null ? null : JSON.parse(value);
}

// 用户名查找统一走这里：先按原样精确查（快，且保留原始大小写），
// 查不到再按大小写不敏感匹配索引。用户在登录框里把 "Nanyu" 敲成
// 任意大小写都应能进同一个账户。
async function account(kv, name) {
  if (!validName(name)) return null;
  const exact = await readAccount(kv, name);
  if (exact) return exact;
  const wanted = normalizeName(name);
  for (const candidate of await accountIndex(kv)) {
    if (normalizeName(candidate) === wanted) return readAccount(kv, candidate);
  }
  return null;
}

// 返回账户的规范名称（注册时的原始大小写），用于会话与令牌。
async function canonicalName(kv, name) {
  if (!validName(name)) return null;
  if (await readAccount(kv, name)) return name;
  const wanted = normalizeName(name);
  return (await accountIndex(kv)).find(candidate => normalizeName(candidate) === wanted) ?? null;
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

      // 校验并规整组织名，返回 { name, nameEn } 或错误信息。
      const readOrgInput = input => {
        if (!input || !validOrgText(input.name) ||
            (input.nameEn != null && input.nameEn !== "" && !validOrgText(input.nameEn))) return null;
        const name = input.name.trim();
        const nameEn = typeof input.nameEn === "string" && input.nameEn.trim() ? input.nameEn.trim() : null;
        return { name, nameEn };
      };
      // 名称唯一性：中英文名都查重，但排除组织自身（编辑时不该和自己冲突）。
      const nameTaken = (candidate, selfId) => list.some(item => item.id !== selfId &&
        (item.name.toLowerCase() === candidate.name.toLowerCase() ||
         (candidate.nameEn && item.nameEn && item.nameEn.toLowerCase() === candidate.nameEn.toLowerCase())));

      if (request.method === "POST") {
        const input = readOrgInput(await body(request, 4096));
        if (!input) return reply({ error: "Invalid organization name" }, 400);
        if (nameTaken(input, null)) return reply({ error: "Organization already exists" }, 409);
        const organization = { id: randomHex(16), name: input.name, nameEn: input.nameEn };
        list.push(organization);
        await kv.put("organizations-v1", JSON.stringify(list));
        return reply({ organization });
      }

      if (request.method === "PUT") {
        const id = url.searchParams.get("id");
        if (url.searchParams.getAll("id").length !== 1 || !validOrganization(id))
          return reply({ error: "Invalid organization" }, 400);
        const index = list.findIndex(item => item.id === id);
        if (index < 0) return reply({ error: "Organization not found" }, 404);
        const input = readOrgInput(await body(request, 4096));
        if (!input) return reply({ error: "Invalid organization name" }, 400);
        if (nameTaken(input, id)) return reply({ error: "Organization already exists" }, 409);
        const organization = { id, name: input.name, nameEn: input.nameEn };
        list[index] = organization;
        await kv.put("organizations-v1", JSON.stringify(list));
        return reply({ organization });
      }

      if (request.method === "DELETE") {
        const id = url.searchParams.get("id");
        if (url.searchParams.getAll("id").length !== 1 || !validOrganization(id))
          return reply({ error: "Invalid organization" }, 400);
        if (!list.some(item => item.id === id)) return reply({ error: "Organization not found" }, 404);

        // 先找出该组织下的账户。默认拒绝：组织下还有人就不能删，
        // 避免误操作把一批账户一并清掉。
        const names = await accountIndex(kv);
        const members = [];
        for (const accountName of names) {
          const user = await account(kv, accountName);
          if (!user) continue;
          let organization = null;
          try { organization = organizationFor(user); }
          catch { organization = null; }
          if (organization === id) members.push(accountName);
        }
        const force = url.searchParams.get("force") === "1";
        if (members.length && !force) return reply({ error: "Organization has members", members: members.length }, 409);

        // 强行删除：连同账户与它们的云端配置一起清掉，
        // 否则配置会留在 KV 里，按 owner 反查组织时指向一个已删除的组织。
        if (members.length) {
          const store = await readAllConfigsForCleanup(kv);
          for (const member of members) {
            for (const slot of Object.keys(store)) {
              if (slot.slice(0, slot.lastIndexOf("|")) === member) delete store[slot];
            }
            await kv.delete(`session-v1:${await userId(member)}`);
            await kv.delete(`account-v1:${await userId(member)}`);
          }
          await kv.put(CONFIGS_KEY, JSON.stringify(store));
          const remaining = (await accountIndex(kv)).filter(name => !members.includes(name));
          await kv.put("account-index-v1", JSON.stringify(remaining));
        }
        await kv.put("organizations-v1", JSON.stringify(list.filter(item => item.id !== id)));
        return reply({ ok: true, removed: members.length });
      }

      return reply({ error: "Method not allowed" }, 405);
    }
    if (url.pathname === "/api/admin-configurations") {
      if (!await adminAuthorized(request, env?.ADMIN_TOKEN)) return reply({ error: "Unauthorized" }, 401);
      if (!["GET", "PUT", "DELETE"].includes(request.method)) return reply({ error: "Method not allowed" }, 405);

      // 配置聚合在一份文档里：{ "<account>|<model>": [record, ...] }
      // 旧的分片键按“账户 × 型号”存放，读取要发起几十次 KV 子请求，
      // 越过平台 8 次上限后整个接口 500。聚合后列表查询只需 1 次读取。
      const readAllConfigs = async () => {
        const stored = await kv.get(CONFIGS_KEY, { type: "text" });
        if (stored == null) return {};
        try {
          const parsed = JSON.parse(stored);
          return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
        } catch {
          console.warn("Stored configuration document is unreadable");
          return {};
        }
      };

      if (request.method === "GET") {
        const store = await readAllConfigs();
        const requestedUser = url.searchParams.get("user");
        const requestedOrg = url.searchParams.get("organization");
        const rows = [];
        for (const [slot, list] of Object.entries(store)) {
          if (!Array.isArray(list)) continue;
          const sep = slot.lastIndexOf("|");
          if (sep <= 0) continue;
          const owner = slot.slice(0, sep);
          const model = slot.slice(sep + 1);
          for (const record of list) {
            if (!record || typeof record.id !== "string") continue;
            rows.push({
              id: `${owner}:${record.id}`, rawId: record.id, name: record.name, savedAt: record.savedAt,
              model, owner,
              groups: record.data && Array.isArray(record.data.groups) ? record.data.groups : []
            });
          }
        }
        if (requestedUser != null) {
          if (url.searchParams.getAll("user").length !== 1 || !validName(requestedUser))
            return reply({ error: "Invalid user" }, 400);
          return reply({ records: rows.filter(row => row.owner === requestedUser) });
        }
        if (requestedOrg != null) {
          // 组织过滤需要账户归属；只在明确要求时才读账户索引与账户记录。
          const names = await accountIndex(kv);
          const allowed = new Set();
          for (const accountName of names) {
            if (!validName(accountName)) continue;
            const user = await account(kv, accountName);
            if (!user) continue;
            let organization = null;
            try {
              organization = organizationFor(user);
            } catch {
              organization = null;
            }
            if (requestedOrg === "" ? !organization : organization === requestedOrg) allowed.add(accountName);
          }
          return reply({ records: rows.filter(row => allowed.has(row.owner)) });
        }
        return reply({ records: rows });
      }

      const name = url.searchParams.get("user");
      if (url.searchParams.getAll("user").length !== 1 || !name || !validName(name))
        return reply({ error: "Invalid user" }, 400);
      const model = url.searchParams.get("model");
      if (url.searchParams.getAll("model").length !== 1 || !model || model.length > 200 ||
          !/^[A-Za-z0-9_-]+$/.test(model)) return reply({ error: "Invalid model" }, 400);
      const configId = url.searchParams.get("id");
      if (url.searchParams.getAll("id").length !== 1 || !configId || configId.length > 96)
        return reply({ error: "Invalid configuration id" }, 400);

      const store = await readAllConfigs();
      const slotKey = `${name}|${model}`;
      const records = Array.isArray(store[slotKey]) ? store[slotKey] : [];
      // 前端拿到的 id 带 owner 前缀，这里兼容两种写法。
      const bareId = configId.includes(":") ? configId.slice(configId.lastIndexOf(":") + 1) : configId;
      const index = records.findIndex(record => record && record.id === bareId);
      if (index < 0) return reply({ error: "Configuration not found" }, 404);

      if (request.method === "DELETE") {
        records.splice(index, 1);
        if (records.length) store[slotKey] = records;
        else delete store[slotKey];
        await kv.put(CONFIGS_KEY, JSON.stringify(store));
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
      const value = JSON.stringify(store);
      if (encoder.encode(value).length > limit) return reply({ error: "Configuration storage limit exceeded" }, 413);
      await kv.put(CONFIGS_KEY, value);
      return reply({ ok: true });
    }
    if (url.pathname === "/api/users") {
      if (!await adminAuthorized(request, env?.ADMIN_TOKEN)) return reply({ error: "Unauthorized" }, 401);
      if (request.method === "GET") {
        const names = await accountIndex(kv);
        const users = await Promise.all(names.map(async name => {
          const user = await account(kv, name);
          return user ? { name, enabled: user.enabled, permissions: permissionsFor(user), organization: organizationFor(user) } : null;
        }));
        return reply({ users: users.filter(Boolean) });
      }
      if (request.method === "DELETE") {
        const requested = url.searchParams.get("name");
        if (url.searchParams.getAll("name").length !== 1 || !requested || !validName(requested))
          return reply({ error: "Invalid user" }, 400);
        // 大小写不敏感定位账户，删除时用规范名，避免只删掉同名不同大小写中的一个。
        const name = await canonicalName(kv, requested);
        if (!name) return reply({ error: "User not found" }, 404);
        // 会话、账户记录与云端配置一并清理：只删账户会留下能继续解析的会话，
        // 配置也会挂在已不存在的 owner 上。
        const store = await readAllConfigsForCleanup(kv);
        let removedConfigs = 0;
        for (const slot of Object.keys(store)) {
          if (slot.slice(0, slot.lastIndexOf("|")) === name) { delete store[slot]; removedConfigs++; }
        }
        if (removedConfigs) await kv.put(CONFIGS_KEY, JSON.stringify(store));
        await kv.delete(`session-v1:${await userId(name)}`);
        await kv.delete(`account-v1:${await userId(name)}`);
        const remaining = (await accountIndex(kv)).filter(item => item !== name);
        await kv.put("account-index-v1", JSON.stringify(remaining));
        return reply({ ok: true, name, removedConfigs });
      }
      if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405);
      const input = await body(request, 4096);
      if (!input || !validName(input.name) || typeof input.enabled !== "boolean" ||
          (input.permissions !== undefined && !validPermissions(input.permissions)))
        return reply({ error: "Invalid user or password" }, 400);
      // 同名不同大小写视为同一个账户：沿用已存在的规范名称，
      // 避免库里出现 Nanyu / nanyu 两个指向不同密码的账户。
      const canonical = await canonicalName(kv, input.name);
      const accountName = canonical ?? input.name;
      const previous = await account(kv, accountName);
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
      const names = await accountIndex(kv);
      if (!names.includes(accountName)) names.push(accountName);
      await kv.put(`account-v1:${await userId(accountName)}`, JSON.stringify(user));
      await kv.put("account-index-v1", JSON.stringify(names));
      return reply({ ok: true, name: accountName });
    }
    // 用户自助改密：必须带有效会话，并证明知道自己当前的密码。
    // 走和登录一样的 challenge 握手，不额外发明一套校验。
    if (url.pathname === "/api/change-password") {
      if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405);
      const auth = await authenticated(request, kv);
      if (auth === sessionPending) return reply({ error: "Session synchronization in progress" }, 409);
      if (!auth) return reply({ error: "Unauthorized" }, 401);
      const input = await body(request, 4096);
      if (!input || typeof input.salt !== "string" || !/^[0-9a-f]{32}$/.test(input.salt) ||
          typeof input.hash !== "string" || !/^[0-9a-f]{64}$/.test(input.hash) ||
          typeof input.challenge !== "string")
        return reply({ error: "Invalid password" }, 400);

      const user = await account(kv, auth.name);
      if (!user || !user.enabled) return reply({ error: "Unauthorized" }, 401);
      // 挑战必须是本次会话用户自己的，并且未过期
      const match = /^([0-9a-f]{64})\.(\d+)\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(input.challenge);
      if (!match || Number(match[2]) <= Date.now() || Number(match[2]) > Date.now() + 120000 ||
          !equal(match[1], hex(await crypto.subtle.digest("SHA-256", encoder.encode(auth.name)))) ||
          !equal(match[4], await signature(`challenge:${match[1]}.${match[2]}.${match[3]}`, user.revision)) ||
          !equal(input.proof, await signature(`proof:${input.challenge}`, user.hash)))
        return reply({ error: "Invalid current password" }, 401);

      const next = {
        ...user,
        salt: input.salt,
        hash: input.hash,
        // 换密码要换 revision，让已发出的会话立即失效
        revision: randomHex(16)
      };
      await kv.put(`account-v1:${await userId(auth.name)}`, JSON.stringify(next));
      // 旧会话随 revision 变更失效，客户端需要重新登录
      await kv.delete(`session-v1:${await userId(auth.name)}`);
      return reply({ ok: true });
    }
    if (url.pathname === "/api/login") {
      if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405);
      const input = await body(request, 4096);
      if (!validName(input.name)) return reply({ error: "Login failed" }, 401);
      // 登录允许大小写不一致：先把用户输入解析成账户的规范名称，
      // 之后的挑战摘要、令牌和会话键都用规范名，避免同一账户派生两份。
      // 账户不存在时沿用输入值，挑战依然会生成（防止探测账户是否存在）。
      const name = (await canonicalName(kv, input.name)) ?? input.name;
      const user = await account(kv, name);
      if (input.action === "challenge") {
        const secret = user ? user.revision :
          await kv.get("account-fake-salt-secret-v1", { type: "text" }) || randomHex(32);
        const salt = user ? user.salt : (await signature(`salt:${name}`, secret)).slice(0, 32);
        const nameHash = hex(await crypto.subtle.digest("SHA-256", encoder.encode(name)));
        const payload = `${nameHash}.${Date.now() + 120000}.${randomHex(16)}`;
        return reply({ salt, challenge: `${payload}.${await signature(`challenge:${payload}`, secret)}` });
      }
      const match = typeof input.challenge === "string" &&
        /^([0-9a-f]{64})\.(\d+)\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(input.challenge);
      if (input.action !== "login" || !user || !user.enabled || !match ||
          Number(match[2]) <= Date.now() || Number(match[2]) > Date.now() + 120000 ||
          !equal(match[1], hex(await crypto.subtle.digest("SHA-256", encoder.encode(name)))) ||
          !equal(match[4], await signature(`challenge:${match[1]}.${match[2]}.${match[3]}`, user.revision)) ||
          !equal(input.proof, await signature(`proof:${input.challenge}`, user.hash)))
        return reply({ error: "Login failed" }, 401);
      const session = randomHex(16);
      const expires = Date.now() + sessionLifetime;
      const payload = `${encodeName(name)}.${expires}.${user.revision}.${session}`;
      const token = `${payload}.${await signature(payload, user.hash)}`;
      await kv.put(`session-v1:${await userId(name)}`, `${session}.${expires}`);
      // 登录时一并回组织名（中英文都带），BMS 端切语言无需再请求一次。
      const list = await organizations(kv);
      const organization = organizationFor(user);
      const found = organization ? list.find(item => item.id === organization) : null;
      return reply({ token, permissions: permissionsFor(user), name,
        organization: organization ?? null,
        organizationName: found ? found.name : null,
        organizationNameEn: found ? found.nameEn : null });
    }
    if (url.pathname === "/api/session") {
      if (request.method !== "GET") return reply({ error: "Method not allowed" }, 405);
      const auth = await authenticated(request, kv);
      if (auth === sessionPending) return allowPendingProtocol
        ? reply({ protocolSyncPending: true })
        : reply({ error: "Session synchronization in progress" }, 409);
      if (!auth) return reply({ error: "Unauthorized" }, 401);
      // 带上组织名称：客户端只有 id 时无法显示可读的组织，
      // 而组织列表接口只对管理员开放，普通用户查不到。
      const list = await organizations(kv);
      const found = auth.organization ? list.find(item => item.id === auth.organization) : null;
      return reply({ ...auth, name: auth.name,
        organizationName: found ? found.name : null,
        organizationNameEn: found ? found.nameEn : null });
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

    // 全部配置在一份文档里，一次读取就能覆盖组织内共享与本人所有配置，
    // 不再按账户逐个发起 KV 子请求（那会越过平台 8 次上限）。
    const readAll = async () => {
      const stored = await kv.get(CONFIGS_KEY, { type: "text" });
      if (stored == null) return {};
      try {
        const parsed = JSON.parse(stored);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        console.warn("Stored configuration document is unreadable");
        return {};
      }
    };
    const ownSlot = `${auth.name}|${model}`;
    const store = await readAll();
    const ownRecords = Array.isArray(store[ownSlot]) ? store[ownSlot] : [];

    if (request.method === "GET") {
      const myId = await userId(auth.name);
      const mine = ownRecords.map(record => ({ ...record, id: `${myId}:${record.id}`, owner: auth.name }));
      if (!auth.organization) return reply({ model, records: ownRecords });
      // 同组织成员共享同型号配置；账户归属仍需读索引，但只读一轮。
      const names = await accountIndex(kv);
      const shared = [];
      for (const name of names) {
        if (name === auth.name || !validName(name)) continue;
        const user = await account(kv, name);
        if (!user) continue;
        let organization = null;
        try {
          organization = organizationFor(user);
        } catch {
          organization = null;
        }
        if (organization !== auth.organization) continue;
        const list = store[`${name}|${model}`];
        if (!Array.isArray(list)) continue;
        const ownerId = await userId(name);
        for (const record of list) {
          if (!record || typeof record.id !== "string" || typeof record.name !== "string") continue;
          shared.push({ ...record, id: `${ownerId}:${record.id}`, owner: name });
        }
      }
      return reply({ model, records: [...mine.map(r => ({ ...r })), ...shared] });
    }
    if (request.method === "DELETE") {
      const id = url.searchParams.get("id");
      if (url.searchParams.getAll("id").length !== 1 || !id || id.length > 96)
        return reply({ error: "Invalid configuration id" }, 400);
      // 只允许删除本人的配置：同组织共享的条目只读。
      const bareId = id.includes(":") ? id.slice(id.lastIndexOf(":") + 1) : id;
      const index = ownRecords.findIndex(record => record && record.id === bareId);
      if (index < 0) return reply({ error: "Configuration not found" }, 404);
      ownRecords.splice(index, 1);
      if (ownRecords.length) store[ownSlot] = ownRecords;
      else delete store[ownSlot];
      const value = JSON.stringify(store);
      if (encoder.encode(value).length > limit) return reply({ error: "Configuration storage limit exceeded" }, 413);
      await kv.put(CONFIGS_KEY, value);
      return reply({ ok: true });
    }
    const input = await body(request, limit);
    if (!input || typeof input.name !== "string" || !input.name.trim() || input.name.length > 100 ||
        !input.data || input.data.format !== "BMS Studio parameters" || input.data.version !== 1 ||
        input.data.protocol !== model || !Array.isArray(input.data.groups) || !input.data.groups.length)
      return reply({ error: "Invalid configuration" }, 400);
    ownRecords.push({ id: randomHex(16), name: input.name.trim(), savedAt: new Date().toISOString(), data: input.data });
    store[ownSlot] = ownRecords;
    const value = JSON.stringify(store);
    if (encoder.encode(value).length > limit) return reply({ error: "Configuration storage limit exceeded" }, 413);
    await kv.put(CONFIGS_KEY, value);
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
