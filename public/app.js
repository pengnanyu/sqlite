"use strict";

import { newSalt, passwordHash } from "./user-crypto.js?v=users-cpu-20261202";

const $ = id => document.getElementById(id);
const MAX_BYTES = 1700000;
const PAGE_SIZE = 1000;
let token = "";
let database = { version: 1, tables: [] };
let selected = null;
let page = 0;
let dirty = false;
let sqlPromise;
let users = [];
let organizations = [];

// 提示以悬浮条显示，3~4 秒后自动消失，不占页面布局空间。
let messageTimer = 0;
function message(text, success = false) {
  const node = $("message");
  node.textContent = text;
  node.className = success ? "success show" : "show";
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => {
    node.classList.remove("show");
    // 淡出结束后清空，避免残留文本影响读屏。
    setTimeout(() => { if (!node.classList.contains("show")) node.textContent = ""; }, 200);
  }, 3200);
}

function hasInvalidCells() {
  if (document.querySelector("input[aria-invalid=true]")) {
    message("请先修正标红的单元格。");
    return true;
  }
  return false;
}

function canDiscard() {
  return (!dirty && !document.querySelector("input[aria-invalid=true]")) ||
    confirm("当前有未保存的修改，确定放弃吗？");
}

function normalizeTextTables(tables) {
  let changed = false;
  for (const table of tables) {
    for (const column of table.columns) {
      if (column.type !== "TEXT") { column.type = "TEXT"; changed = true; }
    }
    for (const row of table.rows) {
      row.forEach((value, index) => {
        if (typeof value === "number") { row[index] = String(value); changed = true; }
      });
    }
  }
  return changed;
}

function setBusy(busy) {
  $("workspace").inert = busy;
  $("connect").disabled = busy;
  $("disconnect").disabled = busy || !token;
}

async function api(method, body) {
  const response = await fetch("/api/database", {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body,
    cache: "no-store"
  });
  let result;
  try { result = await response.json(); } catch { throw new Error(`接口返回无效响应（${response.status}）`); }
  if (!response.ok) throw new Error(result.error || `接口错误（${response.status}）`);
  return result;
}

function render() {
  $("summary").textContent = `${database.tables.length} 张表${dirty ? " · 有未保存的修改" : ""}`;
  $("status").textContent = token ? (dirty ? "已连接 · 未保存" : "已连接") : "未连接";
  const list = $("table-list");
  list.replaceChildren();
  for (const table of database.tables) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${table.name} (${table.rows.length})`;
    button.className = table === selected ? "active" : "";
    button.onclick = () => {
      if (hasInvalidCells()) return;
      selected = table;
      page = 0;
      render();
      // 换表后必须回到第一行，否则会停在上一张表的滚动位置。
      scrollGridToTop();
    };
    list.append(button);
  }
  $("table-title").textContent = selected ? selected.name : "选择数据表";
  $("table-info").textContent = selected ? `${selected.columns.length} 列 · ${selected.rows.length} 行` : "";
  $("export-table").disabled = !selected;
  $("add-row").disabled = !selected;
  $("delete-table").disabled = !selected;
  const head = $("grid-head");
  const body = $("grid-body");
  head.replaceChildren();
  body.replaceChildren();
  if (!selected) {
    $("page-info").textContent = "";
    $("previous").disabled = $("next").disabled = true;
    return;
  }
  const tr = document.createElement("tr");
  const actionHead = document.createElement("th");
  actionHead.textContent = "操作";
  tr.append(actionHead);
  for (const column of selected.columns) {
    const th = document.createElement("th");
    th.textContent = column.name;
    const type = document.createElement("small");
    type.textContent = column.type || "未声明类型";
    th.append(type);
    tr.append(th);
  }
  head.append(tr);
  const pages = Math.max(1, Math.ceil(selected.rows.length / PAGE_SIZE));
  page = Math.min(page, pages - 1);
  selected.rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).forEach((row, index) => {
    const rowIndex = page * PAGE_SIZE + index;
    const rowElement = document.createElement("tr");
    const action = document.createElement("td");
    const remove = document.createElement("button");
    remove.className = "danger";
    remove.textContent = "删除行";
    remove.onclick = () => {
      if (hasInvalidCells() || !confirm(`确定删除第 ${rowIndex + 1} 行？`)) return;
      selected.rows.splice(rowIndex, 1);
      dirty = true;
      render();
    };
    action.append(remove);
    rowElement.append(action);
    row.forEach((value, columnIndex) => {
      const td = document.createElement("td");
      const input = document.createElement("input");
      input.value = JSON.stringify(value);
      input.setAttribute("aria-label", `第 ${rowIndex + 1} 行 ${selected.columns[columnIndex].name}`);
      input.addEventListener("change", () => {
        try {
          const parsed = JSON.parse(input.value);
          if (parsed !== null && typeof parsed !== "string" &&
              (typeof parsed !== "number" || !Number.isFinite(parsed) ||
               (Number.isInteger(parsed) && !Number.isSafeInteger(parsed)))) throw new Error();
          row[columnIndex] = typeof parsed === "number" ? String(parsed) : parsed;
          input.value = JSON.stringify(row[columnIndex]);
          input.removeAttribute("aria-invalid");
          input.style.borderColor = "";
          dirty = true;
          $("summary").textContent = `${database.tables.length} 张表 · 有未保存的修改`;
          $("status").textContent = "已连接 · 未保存";
        } catch {
          input.setAttribute("aria-invalid", "true");
          input.style.borderColor = "#c0392b";
          message("无效的单元格：请输入 JSON 字符串、数字或 null；整数必须在安全范围内。");
        }
      });
      td.append(input);
      rowElement.append(td);
    });
    body.append(rowElement);
  });
  $("page-info").textContent = `第 ${page + 1} / ${pages} 页`;
  $("previous").disabled = page === 0;
  $("next").disabled = page >= pages - 1;
}

function scrollGridToTop() {
  const wrap = document.querySelector(".grid-wrap");
  if (wrap) wrap.scrollTop = 0;
}

function quoteIdentifier(name) {
  return `"${name.replace(/"/g, '""')}"`;
}

async function readSqlite(file) {
  if (!file) return null;
  if (file.size > 50 * 1024 * 1024) throw new Error("SQLite 文件超过 50 MB，无法导入。");
  if (!sqlPromise) sqlPromise = initSqlJs({ locateFile: name => `https://cdn.jsdelivr.net/npm/sql.js@1.13.0/dist/${name}` });
  const SQL = await sqlPromise;
  const db = new SQL.Database(new Uint8Array(await file.arrayBuffer()));
  try {
    const tables = [];
    const statement = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const names = [];
    try { while (statement.step()) names.push(statement.get()[0]); } finally { statement.free(); }
    for (const name of names) {
      const columnResult = db.exec(`PRAGMA table_xinfo(${quoteIdentifier(name)})`);
      const columns = (columnResult[0]?.values || []).filter(column => column[6] !== 1)
        .map(column => ({ name: column[1], type: column[2] || "" }));
      if (!columns.length) throw new Error(`表 ${name} 没有可导入的列。`);
      const rows = [];
      const rowsStatement = db.prepare(`SELECT * FROM ${quoteIdentifier(name)}`);
      try {
        while (rowsStatement.step()) {
          const row = rowsStatement.get(null, { useBigInt: true }).map(value => {
            if (value instanceof Uint8Array) throw new Error(`表 ${name} 包含 BLOB，无法无损导入。`);
            if (typeof value === "bigint") {
              if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
                throw new Error(`表 ${name} 包含超出安全范围的整数，无法无损导入。`);
              }
              return Number(value);
            }
            if (typeof value === "number" && (!Number.isFinite(value) ||
                (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
              throw new Error(`表 ${name} 包含无法安全保存的数字。`);
            }
            return value;
          });
          if (row.length !== columns.length) throw new Error(`表 ${name} 的列结构不受支持。`);
          rows.push(row);
        }
      } finally { rowsStatement.free(); }
      tables.push({ name, columns, rows });
    }
    normalizeTextTables(tables);
    return tables;
  } finally { db.close(); }
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false, closed = false, fieldStarted = false;
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (quoted) {
      if (character === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
      } else field += character;
    } else if (character === ",") {
      row.push(field);
      field = "";
      closed = fieldStarted = false;
    } else if (character === "\r" || character === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      closed = fieldStarted = false;
      if (character === "\r" && text[i + 1] === "\n") i++;
    } else if (character === '"' && !fieldStarted && !closed) {
      quoted = true;
      fieldStarted = true;
    } else {
      if (closed || character === '"') throw new Error("CSV 引号格式无效。");
      field += character;
      fieldStarted = true;
    }
  }
  if (quoted) throw new Error("CSV 包含未结束的引号字段。");
  if (row.length || fieldStarted || closed) rows.push([...row, field]);
  return rows;
}

async function readCsv(file, name) {
  if (file.size > 50 * 1024 * 1024) throw new Error("CSV 文件超过 50 MB，无法导入。");
  const bytes = await file.arrayBuffer();
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    try { text = new TextDecoder("gb18030", { fatal: true }).decode(bytes); }
    catch (decodeError) {
      if (!(decodeError instanceof TypeError)) throw decodeError;
      throw new Error("CSV 编码无效，请使用 UTF-8 或 GB18030。");
    }
  }
  const [headers, ...rows] = parseCsv(text);
  if (!headers?.length || headers.some(value => !value.trim() || value.length > 200) ||
      new Set(headers.map(value => value.toLowerCase())).size !== headers.length) {
    throw new Error("CSV 列名不能为空、过长或重复。");
  }
  for (const [index, row] of rows.entries()) {
    if (row.length !== headers.length) throw new Error(`CSV 第 ${index + 2} 行列数与表头不一致。`);
  }
  return { name, columns: headers.map(value => ({ name: value, type: "TEXT" })), rows };
}

$("connect").onclick = async () => {
  if (token && !canDiscard()) return;
  if (!window.isSecureContext) return message("请通过 HTTPS 或 localhost 打开管理站点。");
  const candidate = $("token").value;
  if (!candidate) return message("请输入管理员令牌。");
  $("connect").disabled = true;
  token = candidate;
  try {
    const loaded = await api("GET");
    if (loaded.version !== 1 || !Array.isArray(loaded.tables)) throw new Error("接口返回的数据库格式无效。");
    database = loaded;
    selected = null;
    dirty = normalizeTextTables(database.tables);
    $("token").value = "";
    $("workspace").hidden = false;
    $("disconnect").disabled = false;
    render();
    message(dirty ? "连接成功，已有数据已统一为 TEXT；请检查后保存到 KV。" : "连接成功。", true);
    await refreshOrganizations();
    await refreshUsers();
    // 配置页默认展示全部账户，连接后立即加载，无需先选账户。
    await loadConfigurations();
  } catch (error) {
    token = "";
    database = { version: 1, tables: [] };
    selected = null;
    dirty = false;
    $("workspace").hidden = true;
    $("disconnect").disabled = true;
    render();
    message(`连接失败：${error.message}`);
  } finally {
    $("connect").disabled = false;
  }
};

$("disconnect").onclick = () => {
  if (!canDiscard()) return;
  token = "";
  database = { version: 1, tables: [] };
  selected = null;
  dirty = false;
  $("workspace").hidden = true;
  $("user-password").value = "";
  users = [];
  organizations = [];
  renderOrganizations();
  renderUserList("");
  editUser("");
  $("disconnect").disabled = true;
  render();
  message("已断开连接。", true);
};

async function adminApi(path, method, body) {
  const response = await fetch(`/api/${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body, cache: "no-store"
  });
  let result;
  try { result = await response.json(); } catch { throw new Error(`接口返回无效响应（${response.status}）`); }
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

// 组织下拉里同时露出中英文名，便于确认 BMS 端英文界面会显示什么。
function organizationLabel(organization) {
  if (!organization) return "";
  return organization.nameEn && organization.nameEn !== organization.name
    ? `${organization.name} / ${organization.nameEn}` : organization.name;
}

function renderOrganizations(selected = "") {
  const options = [new Option("未分配组织", "")];
  for (const organization of organizations)
    options.push(new Option(organizationLabel(organization), organization.id));
  $("user-organization").replaceChildren(...options);
  $("user-organization").value = selected;
}

// 组织列表（左栏）：一项一行，名称 + 成员数，选中即进入编辑。
let editingOrgId = null;

function organizationMembers(id) {
  return users.filter(user => user.organization === id).length;
}

function renderOrganizationList() {
  const list = $("org-list");
  $("org-count").textContent = organizations.length ? `${organizations.length} 个` : "";
  if (!organizations.length) {
    const empty = document.createElement("p");
    empty.className = "list-empty";
    empty.textContent = "还没有组织，在右侧创建。";
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(...organizations.map(organization => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "org-item" + (organization.id === editingOrgId ? " active" : "");
    button.setAttribute("role", "option");
    button.setAttribute("aria-selected", organization.id === editingOrgId ? "true" : "false");
    const title = document.createElement("span");
    title.className = "org-item-name";
    title.textContent = organization.name;
    title.title = organizationLabel(organization);
    const meta = document.createElement("span");
    meta.className = "org-item-meta";
    const count = organizationMembers(organization.id);
    meta.textContent = organization.nameEn
      ? `${organization.nameEn} · ${count} 人`
      : count ? `${count} 人` : "无成员";
    button.append(title, meta);
    button.onclick = () => editOrganization(organization.id);
    return button;
  }));
}

function editOrganization(id) {
  const organization = organizations.find(item => item.id === id);
  editingOrgId = organization ? id : null;
  $("organization-name").value = organization ? organization.name : "";
  $("organization-name-en").value = organization?.nameEn || "";
  $("org-form-title").textContent = organization ? "编辑组织" : "新建组织";
  $("organization-submit").textContent = organization ? "保存修改" : "创建组织";
  $("organization-cancel").hidden = !organization;
  $("organization-delete").hidden = !organization;
  renderOrganizationList();
  if (organization) $("organization-name").focus();
}

$("organization-cancel").onclick = () => editOrganization(null);

$("organization-delete").onclick = async () => {
  const organization = organizations.find(item => item.id === editingOrgId);
  if (!organization) return;
  const members = organizationMembers(organization.id);
  // 组织下还有人时不直接删：先告知数量，让管理员明确选择是"去清人"还是"一并删"。
  const prompt = members
    ? `组织「${organization.name}」下有 ${members} 个账户。\n\n一并删除会同时移除这些账户及其云端配置，且无法恢复。\n\n确定要连同账户一起删除吗？`
    : `确定删除组织「${organization.name}」吗？`;
  if (!confirm(prompt)) return;
  setBusy(true);
  try {
    const query = `organizations?id=${encodeURIComponent(organization.id)}${members ? "&force=1" : ""}`;
    const result = await adminApi(query, "DELETE");
    editOrganization(null);
    // 连同账户删除时，本地 users 也一并剔除，避免列表里留下已不存在的账户。
    if (members) users = users.filter(user => user.organization !== organization.id);
    await refreshOrganizations();
    renderOrganizationList();
    renderAccountTable(selectedUser);
    renderConfigOrgs();
    await loadConfigurations();
    message(`组织已删除${result.removed ? `，同时移除 ${result.removed} 个账户` : ""}。`, true);
  } catch (error) { message(`删除组织失败：${error.message}`); }
  finally { setBusy(false); }
};

async function refreshOrganizations() {
  const result = await adminApi("organizations", "GET");
  if (!Array.isArray(result.organizations) || result.organizations.some(item =>
    !item || typeof item.id !== "string" || typeof item.name !== "string" ||
    (item.nameEn != null && typeof item.nameEn !== "string")))
    throw new Error("组织列表格式无效。");
  const selected = $("user-organization").value;
  organizations = result.organizations;
  renderOrganizations(selected);
  renderOrganizationList();
  if (selected && $("user-organization").value !== selected) throw new Error("所选组织未出现在最新列表中；同步可能尚未完成。");
  // 配置的组织名来自账户资料，组织刷新后同步列表与详情表头。
  renderConfigList(filterConfigurations());
  updateConfigDetailMeta();
}

$("organizations-refresh").onclick = async () => {
  try { await refreshOrganizations(); message("组织列表已刷新。", true); }
  catch (error) { message(`读取组织失败：${error.message}`); }
};

$("organization-form").onsubmit = async event => {
  event.preventDefault();
  const name = $("organization-name").value.trim();
  const nameEn = $("organization-name-en").value.trim();
  if (!name) return message("请输入组织名称。");
  const editing = organizations.find(item => item.id === editingOrgId);
  setBusy(true);
  try {
    if (editing) {
      const result = await adminApi(`organizations?id=${encodeURIComponent(editing.id)}`, "PUT",
        JSON.stringify({ name, nameEn: nameEn || null }));
      if (!result.organization || result.organization.id !== editing.id)
        throw new Error("组织更新响应无效。");
      await refreshOrganizations();
      renderAccountTable(selectedUser);
      message("组织已更新。", true);
    } else {
      const result = await adminApi("organizations", "POST", JSON.stringify({ name, nameEn: nameEn || null }));
      if (!result.organization || typeof result.organization.id !== "string" || result.organization.name !== name)
        throw new Error("组织创建响应无效。");
      organizations.push(result.organization);
      editOrganization(result.organization.id);
      await refreshOrganizations();
      renderAccountTable(selectedUser);
      message("组织已创建；其他节点可能暂时仍显示旧数据。", true);
    }
  } catch (error) { message(`${editing ? "更新" : "创建"}组织失败：${error.message}`); }
  finally { setBusy(false); }
};

// 账户表格：默认列出全部账户，点击行载入表单。
const permissionLabels = {
  device_read: "设备读取", parameter_write: "参数写入", cloud_read: "云配置读取",
  cloud_write: "云配置保存", device_switch: "充放电开关", calibration: "校准",
  restart: "重启", debug_send: "调试发送", clock_sync: "自动校时"
};

let selectedUser = "";

function organizationName(account) {
  if (!account || !account.organization) return "未分配";
  const found = organizations.find(item => item.id === account.organization);
  return found ? organizationLabel(found) : "（未同步）";
}

function renderAccountTable(selected) {
  selectedUser = selected || "";
  const body = $("account-rows");
  $("account-count").textContent = users.length ? `${users.length} 个` : "";
  if (!users.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "account-empty";
    td.textContent = "还没有账户，点击右上角「新建账户」。";
    tr.append(td);
    body.replaceChildren(tr);
    return;
  }
  body.replaceChildren(...users.map(user => {
    const tr = document.createElement("tr");
    tr.className = user.name === selected ? "active" : "";
    tr.tabIndex = 0;
    tr.onclick = () => editUser(user.name);
    tr.onkeydown = event => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); tr.click(); }
    };

    const nameCell = document.createElement("td");
    nameCell.textContent = user.name;
    nameCell.className = "account-name";

    const orgCell = document.createElement("td");
    orgCell.textContent = organizationName(user);

    const stateCell = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = "state-badge " + (user.enabled ? "on" : "off");
    badge.textContent = user.enabled ? "启用" : "停用";
    stateCell.append(badge);

    const permCell = document.createElement("td");
    permCell.className = "account-perms";
    permCell.textContent = (user.permissions || []).map(key => permissionLabels[key] || key).join("、");

    // 操作列放删除按钮：点行是编辑，点按钮是删除，两者不冲突。
    const actionCell = document.createElement("td");
    actionCell.className = "col-actions";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "row-action danger-text";
    remove.textContent = "删除";
    remove.title = `删除账户 ${user.name}`;
    remove.onclick = event => {
      event.stopPropagation();
      void deleteUser(user);
    };
    actionCell.append(remove);

    tr.append(nameCell, orgCell, stateCell, permCell, actionCell);
    return tr;
  }));
}

async function deleteUser(user) {
  if (!confirm(`确定删除账户「${user.name}」吗？\n\n该账户的登录会话与已保存的云端配置会一并删除，无法恢复。`)) return;
  setBusy(true);
  try {
    await adminApi(`users?name=${encodeURIComponent(user.name)}`, "DELETE");
    users = users.filter(item => item.name !== user.name);
    if (selectedUser === user.name) editUser("");
    renderAccountTable(selectedUser);
    renderOrganizationList();
    renderConfigOrgs();
    await loadConfigurations();
    message(`账户 ${user.name} 已删除。`, true);
  } catch (error) { message(`删除账户失败：${error.message}`); }
  finally { setBusy(false); }
}
$("user-delete").onclick = () => {
  const user = users.find(item => item.name === selectedUser);
  if (user) void deleteUser(user);
};

function editUser(name) {
  const user = users.find(item => item.name === name);
  selectedUser = user ? name : "";
  $("user-name").value = user ? user.name : "";
  $("user-name").readOnly = Boolean(user);
  $("user-password").value = "";
  $("user-show-password").checked = false;
  $("user-password").type = "password";
  $("user-password").required = !user;
  $("user-password").placeholder = user ? "留空保持原密码" : "请输入新密码";
  $("user-enabled").checked = user ? user.enabled : true;
  renderOrganizations(user?.organization || "");
  $("user-organization").required = !user || Boolean(user.organization);
  $("user-form-title").textContent = user ? `编辑账户 · ${user.name}` : "新建账户";
  $("user-submit").textContent = user ? "保存修改" : "创建账户";
  $("user-cancel").hidden = !user;
  $("user-delete").hidden = !user;
  if (user?.organization && $("user-organization").value !== user.organization)
    message("该账户的组织尚未同步，请刷新组织列表后再保存。");
  const permissions = user ? user.permissions : ["device_read", "cloud_read"];
  document.querySelectorAll('input[name="permission"]').forEach(input => { input.checked = permissions.includes(input.value); });
  renderAccountTable(selectedUser);
}

$("user-cancel").onclick = () => editUser("");
$("user-new").onclick = () => editUser("");

async function refreshUsers() {
  try {
    const result = await adminApi("users", "GET");
    if (!Array.isArray(result.users) || result.users.some(user => !user || typeof user.name !== "string" ||
        typeof user.enabled !== "boolean" || !Array.isArray(user.permissions) ||
        (user.organization != null && !/^[0-9a-f]{32}$/.test(user.organization)))) throw new Error("用户列表格式无效。");
    const selected = selectedUser;
    users = result.users;
    renderAccountTable(selected);
    renderOrganizationList();
    renderConfigOrgs();
    // 用户名与组织名都要跟着账户列表刷新，配置列表和详情表头同步更新。
    renderConfigList(filterConfigurations());
    updateConfigDetailMeta();
    if (selected && !users.some(user => user.name === selected)) {
      editUser("");
      message("所选账户未出现在最新列表中；同步可能尚未完成。");
    }
  } catch (error) { message(`读取用户失败：${error.message}`); }
}
$("users-refresh").onclick = () => { void refreshUsers(); };

/* ---------------- 页卡切换 ---------------- */
function showPage(name) {
  const tabs = [...document.querySelectorAll(".page-tab")];
  if (!tabs.some(tab => tab.dataset.page === name)) return;
  for (const tab of tabs) {
    const on = tab.dataset.page === name;
    tab.classList.toggle("active", on);
    tab.setAttribute("aria-selected", on ? "true" : "false");
    const panel = document.getElementById(`page-${tab.dataset.page}`);
    if (panel) panel.hidden = !on;
  }
  try { localStorage.setItem("admin-page", name); } catch { }
}

for (const tab of document.querySelectorAll(".page-tab")) {
  tab.onclick = () => showPage(tab.dataset.page);
}

// 保持上次打开的页卡；默认落在账户页
try {
  const saved = localStorage.getItem("admin-page");
  if (saved) showPage(saved);
} catch { }


/* ---------------- 云端配置管理 ---------------- */

// 组织下拉：用于把配置列表收窄到某个组织。
function renderConfigOrgs() {
  const select = $("config-org");
  const current = select.value;
  const options = [new Option("全部组织", ""), new Option("未分配组织", "\u0000none")];
  for (const organization of organizations) options.push(new Option(organizationLabel(organization), organization.id));
  select.replaceChildren(...options);
  select.value = [...select.options].some(item => item.value === current) ? current : "";
}

// 参数值在配置里是 JSON 值，编辑框统一显示 JSON 文本。
function formatFieldValue(value) {
  return value === undefined ? "null" : JSON.stringify(value);
}

function parseFieldValue(text) {
  const parsed = JSON.parse(text);
  if (parsed === null || typeof parsed === "string") return parsed;
  if (typeof parsed === "number" && Number.isFinite(parsed)) return parsed;
  throw new Error("参数值只能是 JSON 字符串、数字或 null。");
}

// 左栏：配置项列表。点一项在右栏展开参数，不再就地展开。
// 就地展开会把整张卡片撑高，参数区长到超出视口，表头被顶住、
// 内容又滚不到底，所以改成左右两栏各自滚动。
let configSelectedId = null;

function renderConfigList(records) {
  const list = $("config-list");
  if (!records.length) {
    list.replaceChildren(Object.assign(document.createElement("p"), {
      className: "config-empty", textContent: "没有已保存的云端配置。"
    }));
    renderConfigDetailPane(null);
    return;
  }
  // 选中的那条如果被过滤掉了，右栏跟着清空，避免显示已经不在列表里的配置。
  if (!records.some(record => configId(record) === configSelectedId)) {
    configSelectedId = null;
    renderConfigDetailPane(null);
  }
  list.replaceChildren(...records.map(record => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "config-card";
    card.setAttribute("role", "option");
    const id = configId(record);
    card.dataset.id = id;
    card.setAttribute("aria-selected", id === configSelectedId ? "true" : "false");

    const head = document.createElement("div");
    head.className = "config-head";
    const name = document.createElement("strong");
    name.textContent = record.name;
    const model = document.createElement("code");
    model.textContent = record.model || "";
    const count = document.createElement("small");
    const total = (record.groups || []).reduce((sum, g) => sum + (g.fields || []).length, 0);
    count.textContent = `${total} 项`;
    head.append(name, model, count);

    // 归属单独一行：组织来自账户资料，用户名取配置 owner。
    const meta = document.createElement("div");
    meta.className = "config-card-meta";
    const org = document.createElement("span");
    org.textContent = `组织：${configOrgName(record)}`;
    org.title = org.textContent;
    const owner = document.createElement("span");
    owner.textContent = `用户：${record.owner || "未知"}`;
    owner.title = owner.textContent;
    meta.append(org, owner);

    const time = document.createElement("time");
    const saved = record.savedAt ? new Date(record.savedAt) : null;
    time.textContent = saved && !Number.isNaN(saved.getTime())
      ? saved.toLocaleString() : (record.owner || "");

    card.append(head, meta, time);
    card.onclick = () => {
      configSelectedId = id;
      for (const node of list.querySelectorAll(".config-card"))
        node.setAttribute("aria-selected", node === card ? "true" : "false");
      renderConfigDetailPane(record);
    };
    return card;
  }));
}

// 单条配置的唯一标识：同一账户同一个 id 才能区分同名配置。
function configId(record) {
  return `${record.owner ?? ""}\u0000${record.model ?? ""}\u0000${record.id ?? ""}`;
}

// 配置记录本身只带 owner（用户名），组织需要从账户列表里反查。
function configOrgName(record) {
  if (!record || !record.owner) return "未分配";
  const account = users.find(user => user.name === record.owner);
  return account ? organizationName(account) : "（未同步）";
}

function configMetaText(record) {
  if (!record) return "";
  const parts = [`组织：${configOrgName(record)}`, `用户：${record.owner || "未知"}`];
  if (record.model) parts.push(`型号：${record.model}`);
  return parts.join(" · ");
}

// 账户/组织列表刷新后，只更新右侧表头文字，避免重建参数区丢掉未保存的输入。
function updateConfigDetailMeta() {
  if (!configSelectedId) return;
  const record = configCache.find(item => configId(item) === configSelectedId);
  const meta = $("config-detail")?.querySelector(".config-detail-meta");
  if (!record || !meta) return;
  meta.textContent = configMetaText(record);
  meta.title = meta.textContent;
}

// 右栏：选中配置的参数。多列铺开，字段多时纵向滚动。
function renderConfigDetailPane(record) {
  const pane = $("config-detail");
  if (!pane) return;
  if (!record) {
    pane.replaceChildren(Object.assign(document.createElement("p"), {
      className: "config-empty", textContent: "选择左侧的配置以查看参数。"
    }));
    return;
  }

  const toolbar = document.createElement("div");
  toolbar.className = "config-detail-head";
  const title = document.createElement("strong");
  title.textContent = record.name;
  const meta = document.createElement("span");
  meta.className = "config-detail-meta";
  meta.textContent = configMetaText(record);
  meta.title = meta.textContent;
  const save = document.createElement("button");
  save.type = "button";
  save.className = "secondary";
  save.textContent = "保存";
  save.disabled = !record.dirty;
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "danger";
  remove.textContent = "删除";
  const spacer = document.createElement("span");
  spacer.style.flex = "1";
  toolbar.append(title, meta, spacer, save, remove);

  const body = document.createElement("div");
  body.className = "config-detail";

  for (const group of record.groups || []) {
    const fields = (group.fields || []).filter(field => field && typeof field.id === "string");
    if (!fields.length) continue;
    const section = document.createElement("section");
    section.className = "config-group";
    const heading = document.createElement("h4");
    heading.textContent = group.id || "未命名分组";
    const grid = document.createElement("div");
    grid.className = "config-grid";
    for (const field of fields) {
      const row = document.createElement("label");
      row.className = "config-field";
      const caption = document.createElement("span");
      caption.textContent = field.id;
      caption.title = `${field.dataType || ""} ${field.unit || ""}`.trim();
      const input = document.createElement("input");
      input.value = formatFieldValue(field.value);
      input.dataset.group = group.id;
      input.dataset.field = field.id;
      input.setAttribute("aria-label", `${group.id} ${field.id}`);
      input.addEventListener("change", () => {
        try {
          field.value = parseFieldValue(input.value);
          input.value = formatFieldValue(field.value);
          input.removeAttribute("aria-invalid");
          record.dirty = true;
          save.disabled = false;
        } catch (error) {
          input.setAttribute("aria-invalid", "true");
          message(error.message);
        }
      });
      row.append(caption, input);
      grid.append(row);
    }
    section.append(heading, grid);
    body.append(section);
  }

  if (!body.children.length) {
    body.append(Object.assign(document.createElement("p"), {
      className: "config-empty", textContent: "该配置没有可编辑的参数项。"
    }));
  }

  save.onclick = async () => {
    const user = record.owner;
    if (!user) return;
    save.disabled = true;
    try {
      const groups = (record.groups || []).map(group => ({
        id: group.id,
        fields: (group.fields || []).map(field => ({ id: field.id, value: field.value }))
      }));
      await adminApi(`admin-configurations?user=${encodeURIComponent(user)}&model=${encodeURIComponent(record.model)}&id=${encodeURIComponent(record.id)}`,
        "PUT", JSON.stringify({ groups }));
      record.dirty = false;
      save.disabled = true;
      message(`已保存配置“${record.name}”，其他节点可能暂时仍显示旧数据。`, true);
    } catch (error) {
      message(`保存配置失败：${error.message}`);
      save.disabled = false;
    }
  };

  remove.onclick = async () => {
    const user = record.owner;
    if (!user) return;
    if (!confirm(`删除配置“${record.name}”？此操作不可撤销。`)) return;
    remove.disabled = true;
    try {
      await adminApi(`admin-configurations?user=${encodeURIComponent(user)}&model=${encodeURIComponent(record.model)}&id=${encodeURIComponent(record.id)}`,
        "DELETE");
      message(`已删除配置“${record.name}”，其他节点可能暂时仍显示旧数据。`, true);
      configSelectedId = null;
      await loadConfigurations();
    } catch (error) {
      message(`删除配置失败：${error.message}`);
      remove.disabled = false;
    }
  };

  pane.replaceChildren(toolbar, body);
}

let configCache = [];

async function loadConfigurations() {
  const org = $("config-org").value;
  const query = org ? `organization=${encodeURIComponent(org)}` : "";
  try {
    const result = await adminApi(`admin-configurations${query ? "?" + query : ""}`, "GET");
    if (!Array.isArray(result.records)) throw new Error("配置列表格式无效。");
    if (result.records.some(record => !record || typeof record.id !== "string" ||
        typeof record.name !== "string" || typeof record.model !== "string"))
      throw new Error("配置列表格式无效。");
    configCache = result.records;
    renderConfigList(filterConfigurations());
  } catch (error) { message(`读取配置失败：${error.message}`); }
}

// 模糊匹配：账户、配置名、型号任一命中即可，不做精确条件。
function filterConfigurations() {
  const keyword = $("config-search").value.trim().toLowerCase();
  if (!keyword) return configCache;
  return configCache.filter(record =>
    [record.name, record.owner, record.model, configOrgName(record)]
      .some(value => typeof value === "string" && value.toLowerCase().includes(keyword)));
}

$("config-search").addEventListener("input", () => {
  renderConfigList(filterConfigurations());
});

$("config-org").onchange = () => { void loadConfigurations(); };
$("config-reload").onclick = () => { void loadConfigurations(); };
$("user-select").onchange = () => editUser($("user-select").value);
$("user-show-password").onchange = () => { $("user-password").type = $("user-show-password").checked ? "text" : "password"; };
$("user-form").onsubmit = async event => {
  event.preventDefault();
  const name = $("user-name").value;
  const password = $("user-password").value;
  if (!confirm(password ? `保存账户 ${name}？重设密码会使原登录失效。` : `保存账户 ${name} 的状态和权限？`)) return;
  setBusy(true);
  try {
    const enabled = $("user-enabled").checked;
    const permissions = [...document.querySelectorAll('input[name="permission"]:checked')].map(input => input.value);
    const organization = $("user-organization").value || null;
    const previous = users.find(user => user.name === name);
    if (previous?.organization && !organization) throw new Error("请选择有效组织，避免意外移除组织。");
    const input = { name, enabled, permissions, organization };
    if (password) {
      input.salt = newSalt();
      input.hash = await passwordHash(password, input.salt);
    }
    await adminApi("users", "POST", JSON.stringify(input));
    users = [...users.filter(user => user.name !== name), { name, enabled, permissions, organization }];
    renderUserList(name);
    editUser(name);
    message("用户已保存；其他节点可能暂时仍显示旧数据。", true);
  } catch (error) { message(`保存用户失败：${error.message}`); }
  finally { setBusy(false); }
};

$("database-file").onchange = async event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file || hasInvalidCells() || !confirm("导入会替换当前所有表。原数据库文件不会被修改；保存到 KV 后不可自动撤销。继续吗？")) return;
  setBusy(true);
  try {
    const tables = await readSqlite(file);
    database = { version: 1, tables };
    selected = tables[0] || null;
    page = 0;
    dirty = true;
    render();
    message(`已从 ${file.name} 导入 ${tables.length} 张表，请保存到 KV。`, true);
  } catch (error) { message(`导入失败：${error.message}`); }
  finally { setBusy(false); }
};

$("table-file").onchange = async event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file || hasInvalidCells()) return;
  setBusy(true);
  try {
    let table;
    if (/\.csv$/i.test(file.name)) {
      const name = prompt("请输入导入表名称：", file.name.replace(/\.csv$/i, ""));
      if (name === null) return;
      if (!name.trim() || name.length > 200) throw new Error("表名为空或过长。");
      table = await readCsv(file, name);
    } else {
      const tables = await readSqlite(file);
      if (!tables.length) throw new Error("文件中没有数据表。");
      const name = prompt(`请输入要导入的表名：\n${tables.map(item => item.name).join("\n")}`);
      if (name === null) return;
      table = tables.find(item => item.name === name);
      if (!table) throw new Error("未找到指定的表名。");
    }
    const name = table.name;
    if (database.tables.some(item => item.name.toLowerCase() === name.toLowerCase())) throw new Error("表名已存在，请先删除或选择其他表。");
    database.tables.push(table);
    selected = table;
    page = 0;
    dirty = true;
    render();
    message(`已导入表 ${name}，请保存到 KV。`, true);
  } catch (error) { message(`导入失败：${error.message}`); }
  finally { setBusy(false); }
};

$("new-table").onclick = () => {
  if (hasInvalidCells()) return;
  const name = prompt("请输入新表名称：");
  if (name === null) return;
  if (!name.trim() || name.length > 200 || database.tables.some(table => table.name.toLowerCase() === name.toLowerCase())) return message("表名为空、过长或已存在。");
  const input = prompt("请输入列名，用英文逗号分隔：");
  if (input === null) return;
  const names = input.split(",").map(value => value.trim());
  if (names.some(value => !value || value.length > 200) || new Set(names.map(value => value.toLowerCase())).size !== names.length) return message("列名不能为空、过长或重复。");
  selected = { name, columns: names.map(value => ({ name: value, type: "TEXT" })), rows: [] };
  database.tables.push(selected);
  page = 0;
  dirty = true;
  render();
};

$("delete-table").onclick = () => {
  if (!selected || hasInvalidCells() || !confirm(`确定删除表 ${selected.name} 及其所有行？保存后不可自动撤销。`)) return;
  database.tables.splice(database.tables.indexOf(selected), 1);
  selected = null;
  dirty = true;
  render();
};
$("export-table").onclick = () => {
  if (!selected || hasInvalidCells()) return;
  try {
    const csvRow = values => values.map(value => `"${String(value ?? "").replace(/"/g, '""')}"`).join(",");
    const csv = [selected.columns.map(column => column.name), ...selected.rows].map(csvRow).join("\r\n") + "\r\n";
    let filename = selected.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "");
    if (!filename || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(filename)) filename = `_${filename}`;
    const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
    try {
      const link = document.createElement("a");
      link.href = url;
      link.download = `${filename}.csv`;
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    message("已生成 CSV，请检查浏览器下载。", true);
  } catch (error) {
    message(`导出失败：${error.message}`);
  }
};
$("add-row").onclick = () => {
  if (!selected || hasInvalidCells()) return;
  selected.rows.push(selected.columns.map(() => null));
  page = Math.floor((selected.rows.length - 1) / PAGE_SIZE);
  dirty = true;
  render();
};
$("previous").onclick = () => {
  if (hasInvalidCells() || page <= 0) return;
  page--;
  render();
  scrollGridToTop();
};
$("next").onclick = () => {
  if (hasInvalidCells()) return;
  page++;
  render();
  scrollGridToTop();
};
$("save").onclick = async () => {
  if (hasInvalidCells()) return;
  const payload = JSON.stringify(database);
  const size = new TextEncoder().encode(payload).length;
  if (size > MAX_BYTES) return message(`数据大小为 ${size} 字节，超过 1,700,000 字节限制；未保存。`);
  setBusy(true);
  try {
    await api("PUT", payload);
    dirty = false;
    render();
    message(`保存成功（${size} 字节）。其他边缘节点可能暂时仍显示旧数据。`, true);
  } catch (error) { message(`保存失败：${error.message}`); }
  finally { setBusy(false); }
};
window.addEventListener("beforeunload", event => {
  if (dirty || document.querySelector("input[aria-invalid=true]")) {
    event.preventDefault();
    event.returnValue = "";
  }
});
