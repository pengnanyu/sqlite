const encoder = new TextEncoder();
const hex = data => Array.from(new Uint8Array(data), byte => byte.toString(16).padStart(2, "0")).join("");

export function newSalt() {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}

export async function passwordHash(password, salt) {
  if (typeof password !== "string" || !password || !/^[0-9a-f]{32}$/.test(salt))
    throw new Error("Invalid password or salt");
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bytes = Uint8Array.from(salt.match(/../g), part => parseInt(part, 16));
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: bytes, iterations: 600000 }, key, 256));
}

export async function loginProof(password, salt, challenge) {
  if (typeof challenge !== "string" || !challenge) throw new Error("Invalid login challenge");
  const hash = await passwordHash(password, salt);
  const key = await crypto.subtle.importKey("raw", encoder.encode(hash), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(`proof:${challenge}`)));
}
