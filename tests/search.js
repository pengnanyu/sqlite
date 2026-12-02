const source = await globalThis.fetch("../src/index.ts");
if (!source.ok) throw new Error(`Failed to load edge function: ${source.status}`);
const usersSource = await globalThis.fetch("../src/users.ts");
if (!usersSource.ok) throw new Error(`Failed to load user API: ${usersSource.status}`);
const usersUrl = URL.createObjectURL(new Blob([await usersSource.text()], { type: "text/javascript" }));
globalThis.__testUsersApi = (await import(usersUrl)).usersApi;
URL.revokeObjectURL(usersUrl);
const workerSource = (await source.text()).replace(
  'import { usersApi } from "./users";', "const usersApi = globalThis.__testUsersApi;");
const moduleUrl = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
const { default: handler } = await import(moduleUrl);
URL.revokeObjectURL(moduleUrl);

const result = document.getElementById("result");
const values = new Map();
let writes = 0;
globalThis.EdgeKV = class {
  constructor(options) {
    if (options.namespace !== "sqlite-online-db") throw new Error("Wrong namespace");
  }
  async get(key) { return values.get(key); }
  async put(key, value) { values.set(key, value); writes++; }
};

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const fetch = (path, method = "GET", env = {}) =>
  handler.fetch(new Request(`https://example.test${path}`, { method }), {}, env);
const table = (name, value) => ({ name, columns: [{ name: "value", type: "TEXT" }], rows: [[value]] });

try {
  const snapshot = { version: 1, tables: [
    table("DC24S_7030", "a"), table("DC16S_7030_rev", "b"),
    table("DC24S_70301", "c"), table("private", "secret")
  ] };
  values.set("database-snapshot", JSON.stringify(snapshot));
  for (const path of ["/?search=7030", "/api/protocol?search=7030"]) {
    const response = await fetch(path);
    const data = await response.json();
    assert(response.status === 200 && data.search === "7030", "公开查询失败");
    assert(JSON.stringify(data.tables) === JSON.stringify(snapshot.tables.slice(0, 2)), "版本匹配或返回内容错误");
    assert(response.headers.get("access-control-allow-origin") === "*", "跨域查询未启用");
    assert(response.headers.get("cache-control") === "no-store", "查询结果不应缓存");
  }
  assert((await fetch("/api/protocol?all=1")).status === 401, "全量下载必须验证登录");
  assert((await fetch("/?search=703")).status === 404, "版本不能部分匹配");
  assert((await fetch("/?search=7030&search=70301")).status === 400, "重复参数应拒绝");
  assert((await fetch("/?search=")).status === 400, "空版本应拒绝");
  assert((await fetch("/api/protocol?search=%5F")).status === 400, "无效版本应拒绝");
  assert((await fetch("/?search=7030", "PUT")).status === 405, "公开查询不可写入");
  assert((await fetch("/api/protocol?search=7030", "OPTIONS")).status === 204, "跨域预检失败");
  assert((await fetch("/api/database", "GET", { ADMIN_TOKEN: "test" })).status === 401, "管理接口必须保持认证");
  assert((await fetch("/api/database", "PUT", { ADMIN_TOKEN: "test" })).status === 401, "管理写入必须保持认证");
  assert(writes === 0, "公开查询不应写入");
  const adminHeaders = { Authorization: "Bearer test" };
  const adminGet = await handler.fetch(new Request("https://example.test/api/database", { headers: adminHeaders }), {}, { ADMIN_TOKEN: "test" });
  assert(JSON.stringify(await adminGet.json()) === JSON.stringify(snapshot), "管理员读取失败");
  const adminPut = await handler.fetch(new Request("https://example.test/api/database", {
    method: "PUT", headers: adminHeaders, body: JSON.stringify(snapshot)
  }), {}, { ADMIN_TOKEN: "test" });
  assert(adminPut.status === 200 && writes === 1, "管理员保存失败");
  const home = await handler.fetch(new Request("https://example.test/?other=1"), {}, {});
  assert(home.status === 302 && home.headers.get("location") === "/manage", "首页应跳转到管理页面");
  values.delete("database-snapshot");
  assert((await fetch("/?search=7030")).status === 404, "空数据库应返回 404");
  values.set("database-snapshot", "null");
  assert((await fetch("/?search=7030")).status === 500, "无效数据库应返回 500");
  result.textContent = "PASS: 协议查询及管理认证";
  result.dataset.status = "pass";
} catch (error) {
  result.textContent = `FAIL: ${error.stack}`;
  result.dataset.status = "fail";
  console.error(error);
}
