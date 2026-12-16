import http from "node:http";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
loadEnvFiles();

const PUBLIC_DIR = path.join(ROOT, "docs");
const DATA_DIR = path.join(ROOT, ".data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";

const DEFAULT_ENDPOINT = "https://api.xingchiapi.com/v1/responses";
const DEFAULT_MODEL = "gpt-6.1-sol";
const UPSTREAM_USER_AGENT = "codex_cli_rs/0.178.0";
const UPSTREAM_ACTOR = "local-image-extension";
const UPSTREAM_ORIGINATOR = "codex_cli_rs";
const INSTRUCTIONS =
  "Ты — полезный ассистент. Всегда отвечай на русском языке, если пользователь явно не попросил ответить на другом языке. Пиши понятно и по делу.";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PBKDF2_ITERATIONS = 100000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_MESSAGE_CHARS = 16000;
const MAX_MESSAGES = 40;
const MAX_TOTAL_CHARS = 180000;
const MAX_UPLOAD_BYTES = 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES = 1600 * 1024;
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SITE_FILE_NAMES = new Set([
  "index.html",
  "404.html",
  "app.js",
  "styles.css",
  "settings.css",
  "files.css",
  "files.json",
  "favicon.svg",
]);
const BLOCKED_UPLOAD_EXT = [".html", ".htm", ".xhtml", ".svg", ".xml"];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".webmanifest": "application/manifest+json",
};
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function loadEnvFiles() {
  for (const name of [".env", ".dev.vars"]) {
    const file = path.join(ROOT, name);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!match) continue;
      let value = match[2];
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (process.env[match[1]] === undefined) process.env[match[1]] = value;
    }
  }
}

/* ---------- HTTP-помощники ---------- */

function sendJson(res, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...headers,
  });
  res.end(body);
}

function methodNotAllowed(res, allow) {
  return sendJson(res, 405, { error: "Метод не поддерживается." }, { Allow: allow });
}

function notFound(res) {
  const page = path.join(PUBLIC_DIR, "404.html");
  try {
    const stats = statSync(page);
    if (stats.isFile()) {
      res.writeHead(404, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": stats.size,
        "Cache-Control": "no-store",
        ...SECURITY_HEADERS,
      });
      createReadStream(page).on("error", () => res.destroy()).pipe(res);
      return;
    }
  } catch {
    // Страницы 404 нет — отдаём простой текст.
  }
  res.writeHead(404, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
  });
  res.end("Не найдено");
}

function serveStatic(req, res, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { error: "Метод не поддерживается." }, { Allow: "GET, HEAD" });
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return notFound(res);
  }
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) return notFound(res);

  let stats;
  try {
    stats = statSync(filePath);
  } catch {
    return notFound(res);
  }
  if (!stats.isFile()) return notFound(res);

  res.writeHead(200, {
    "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream",
    "Content-Length": stats.size,
    "Cache-Control": "no-cache",
    ...SECURITY_HEADERS,
  });
  if (req.method === "HEAD") return res.end();
  createReadStream(filePath).on("error", () => res.destroy()).pipe(res);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return reject(Object.assign(new Error("too_large"), { code: "TOO_LARGE" }));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("bad_json"), { code: "BAD_JSON" }));
      }
    });
    req.on("error", reject);
  });
}

/* ---------- Пароли, токены, локальная база ---------- */

function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, 32, "sha256");
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 1000000) return false;
  try {
    const derived = pbkdf2Sync(password, Buffer.from(parts[2], "base64"), iterations, 32, "sha256");
    const expected = Buffer.from(parts[3], "base64");
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function normalizeLogin(value) {
  const login = String(value || "").trim().toLowerCase();
  return /^[a-z0-9._-]{3,32}$/.test(login) ? login : null;
}

function validateNewPassword(password) {
  return typeof password === "string" && password.length >= 8 && password.length <= 128;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function loadDb() {
  try {
    const parsed = JSON.parse(readFileSync(DB_FILE, "utf8"));
    if (parsed && Array.isArray(parsed.accounts) && Array.isArray(parsed.sessions)) return parsed;
  } catch {
    // Файла ещё нет — создадим при первом входе.
  }
  return { accounts: [], sessions: [] };
}

function saveDb(db) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function ensureOwner(db) {
  const login = normalizeLogin(process.env.OWNER_LOGIN || "admin") || "admin";
  const password = process.env.OWNER_PASSWORD || "";
  if (password && !db.accounts.some((account) => account.login === login)) {
    db.accounts.push({ login, passwordHash: hashPassword(password), role: "owner", createdAt: Date.now() });
    saveDb(db);
  }
}

function getAuth(req) {
  const db = loadDb();
  ensureOwner(db);
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/i.exec((req.headers.authorization || "").trim());
  if (!match) return { db, auth: null };
  const tokenHash = sha256Hex(match[1]);
  const session = db.sessions.find((item) => item.tokenHash === tokenHash);
  if (!session) return { db, auth: null };
  if (session.expiresAt <= Date.now()) {
    db.sessions = db.sessions.filter((item) => item.tokenHash !== tokenHash);
    saveDb(db);
    return { db, auth: null };
  }
  const account = db.accounts.find((item) => item.login === session.login);
  if (!account) return { db, auth: null };
  return { db, auth: { login: account.login, role: account.role, tokenHash } };
}

/* ---------- Вход и аккаунты ---------- */

async function handleLogin(req, res) {
  let data;
  try {
    data = await readJsonBody(req);
  } catch (error) {
    return sendJson(res, error?.code === "TOO_LARGE" ? 413 : 400, { error: "Некорректный запрос." });
  }
  const db = loadDb();
  ensureOwner(db);
  const login = normalizeLogin(data?.login);
  const password = typeof data?.password === "string" ? data.password : "";
  if (!login || !password) return sendJson(res, 400, { error: "Введите логин и пароль." });

  const account = db.accounts.find((item) => item.login === login);
  const valid = account ? verifyPassword(password, account.passwordHash) : false;
  if (!valid) {
    await new Promise((resolve) => setTimeout(resolve, 350));
    return sendJson(res, 401, { error: "Неверный логин или пароль." });
  }

  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  db.sessions = db.sessions.filter((session) => session.expiresAt > now);
  db.sessions.push({ tokenHash: sha256Hex(token), login: account.login, createdAt: now, expiresAt });
  saveDb(db);
  return sendJson(res, 200, { token, user: { login: account.login, role: account.role }, expiresAt });
}

function handleMe(req, res) {
  const { auth } = getAuth(req);
  if (!auth) return sendJson(res, 401, { error: "Требуется вход." });
  return sendJson(res, 200, { user: { login: auth.login, role: auth.role } });
}

function handleLogout(req, res) {
  const { db, auth } = getAuth(req);
  if (auth) {
    db.sessions = db.sessions.filter((session) => session.tokenHash !== auth.tokenHash);
    saveDb(db);
  }
  return sendJson(res, 200, { ok: true });
}

async function handleCreateAccount(req, res) {
  const { db, auth } = getAuth(req);
  if (!auth) return sendJson(res, 401, { error: "Требуется вход." });
  if (auth.role !== "owner") return sendJson(res, 403, { error: "Создавать аккаунты может только владелец." });

  let data;
  try {
    data = await readJsonBody(req);
  } catch (error) {
    return sendJson(res, error?.code === "TOO_LARGE" ? 413 : 400, { error: "Некорректный запрос." });
  }
  const login = normalizeLogin(data?.login);
  if (!login) {
    return sendJson(res, 400, { error: "Логин: 3–32 символа. Можно латиницу, цифры, точку, дефис и подчёркивание." });
  }
  const password = typeof data?.password === "string" ? data.password : "";
  if (!validateNewPassword(password)) return sendJson(res, 400, { error: "Пароль должен быть от 8 до 128 символов." });
  if (db.accounts.some((account) => account.login === login)) {
    return sendJson(res, 409, { error: "Такой логин уже занят." });
  }

  db.accounts.push({ login, passwordHash: hashPassword(password), role: "user", createdAt: Date.now() });
  saveDb(db);
  return sendJson(res, 201, { ok: true, account: { login, role: "user" } });
}

async function handleChangePassword(req, res) {
  const { db, auth } = getAuth(req);
  if (!auth) return sendJson(res, 401, { error: "Требуется вход." });

  let data;
  try {
    data = await readJsonBody(req);
  } catch (error) {
    return sendJson(res, error?.code === "TOO_LARGE" ? 413 : 400, { error: "Некорректный запрос." });
  }
  const currentPassword = typeof data?.currentPassword === "string" ? data.currentPassword : "";
  const newPassword = typeof data?.newPassword === "string" ? data.newPassword : "";
  if (!validateNewPassword(newPassword)) {
    return sendJson(res, 400, { error: "Новый пароль должен быть от 8 до 128 символов." });
  }
  const account = db.accounts.find((item) => item.login === auth.login);
  if (!account || !verifyPassword(currentPassword, account.passwordHash)) {
    return sendJson(res, 400, { error: "Текущий пароль указан неверно." });
  }
  account.passwordHash = hashPassword(newPassword);
  db.sessions = db.sessions.filter((session) => session.login !== auth.login || session.tokenHash === auth.tokenHash);
  saveDb(db);
  return sendJson(res, 200, { ok: true });
}

/* ---------- Настройки API и модели ---------- */

function isPrivateOrLocalHost(hostname) {
  const host = hostname.toLowerCase();
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  if (host.includes(":") || host.startsWith("[")) return true;
  return false;
}

function normalizeEndpoint(raw) {
  let input = String(raw || "").trim();
  if (!input) input = DEFAULT_ENDPOINT;

  let url;
  try {
    url = new URL(input);
  } catch {
    return { error: "Некорректный адрес API. Пример: https://api.example.com/v1/responses" };
  }
  const localHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
  const isLocal = localHosts.has(url.hostname.toLowerCase());
  const localHttp = isLocal && url.protocol === "http:";
  if (url.protocol !== "https:" && !localHttp) {
    return { error: "Адрес API должен начинаться с https:// (http разрешён только для localhost)." };
  }
  if (url.username || url.password) return { error: "В адресе API не должно быть логина и пароля." };
  if (!isLocal && isPrivateOrLocalHost(url.hostname)) return { error: "Укажите публичный адрес API." };

  let pathname = url.pathname.replace(/\/+$/, "");
  let format = "responses";
  if (/\/chat\/completions$/i.test(pathname)) format = "chat";
  else if (/\/responses$/i.test(pathname)) format = "responses";
  else pathname += "/responses";

  url.pathname = pathname;
  url.hash = "";
  const endpoint = url.toString();
  const modelsUrl = new URL(endpoint);
  modelsUrl.pathname = pathname.replace(/\/(chat\/completions|responses)$/i, "/models");
  modelsUrl.hash = "";
  return { endpoint, modelsUrl: modelsUrl.toString(), format };
}

function resolveConfig(settings, env) {
  const source = settings && typeof settings === "object" ? settings : {};
  const normalized = normalizeEndpoint(typeof source.endpoint === "string" ? source.endpoint : "");
  if (normalized.error) return normalized;

  const userKey = typeof source.apiKey === "string" ? source.apiKey.trim() : "";
  if (userKey && (userKey.length < 8 || userKey.length > 512 || /[\r\n\0]/.test(userKey))) {
    return { error: "Некорректный ключ API." };
  }
  const requestedModel = typeof source.model === "string" ? source.model.trim() : "";
  const model = requestedModel || DEFAULT_MODEL;
  if (model.length > 160 || /[\r\n\0]/.test(model)) return { error: "Некорректный ID модели." };

  const isDefaultEndpoint = normalized.endpoint === DEFAULT_ENDPOINT;
  const isDefaultModel = model === DEFAULT_MODEL;
  const serverKey = env.API_KEY || "";
  if (!userKey) {
    if (!isDefaultEndpoint || !isDefaultModel) {
      return { error: "Для своего адреса API или своей модели укажите свой ключ API в настройках." };
    }
    if (!serverKey) return { error: "Ключ API не настроен. Укажите свой ключ в настройках." };
  }
  return {
    endpoint: normalized.endpoint,
    modelsUrl: normalized.modelsUrl,
    format: normalized.format,
    model,
    apiKey: userKey || serverKey,
    usingServerKey: !userKey,
  };
}

function extractUpstreamDetail(raw, limit = 300) {
  const text = String(raw || "").trim();
  if (!text) return "";
  let detail = text;
  try {
    const parsed = JSON.parse(text);
    const candidate =
      parsed?.error?.message ?? parsed?.message ?? parsed?.error ?? parsed?.detail ?? "";
    if (typeof candidate === "string" && candidate.trim()) detail = candidate.trim();
    else if (candidate && typeof candidate === "object") detail = JSON.stringify(candidate);
    else if (parsed?.code) detail = String(parsed.code);
  } catch {
    // Ответ не JSON — показываем как есть.
  }
  return detail.replace(/\s+/g, " ").slice(0, limit);
}

function upstreamErrorMessage(status, kind = "chat", detail = "") {
  let message;
  if (status === 401 || status === 403) {
    message = `Сервис модели отклонил запрос (код ${status}). Проверьте ключ API и доступ к модели.`;
  } else if (status === 404) {
    message =
      kind === "models"
        ? "Список моделей недоступен по этому адресу (код 404). Введите ID модели вручную."
        : "Адрес API не найден (код 404). Проверьте эндпоинт в настройках.";
  } else if (status === 429) {
    message = "Слишком много запросов. Подождите немного и повторите.";
  } else if (status === 400 || status === 422) {
    message =
      kind === "models"
        ? `Сервис отклонил запрос списка моделей (код ${status}). Проверьте ключ и адрес API.`
        : `Сервис модели отклонил запрос (код ${status}). Проверьте ID модели, ключ и адрес API.`;
  } else {
    message = `Сервис модели временно недоступен (код ${status}). Попробуйте ещё раз.`;
  }
  const text = extractUpstreamDetail(detail);
  return text ? `${message} Ответ сервиса: ${text}` : message;
}

function extractModelIds(payload) {
  let list = [];
  if (Array.isArray(payload)) list = payload;
  else if (Array.isArray(payload?.data)) list = payload.data;
  else if (Array.isArray(payload?.models)) list = payload.models;
  else if (Array.isArray(payload?.data?.models)) list = payload.data.models;
  const ids = list
    .map((item) => (typeof item === "string" ? item : item && (item.id || item.name || item.model)))
    .filter((id) => typeof id === "string" && id.trim())
    .map((id) => id.trim());
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b)).slice(0, 500);
}

async function handleModels(req, res) {
  const { auth } = getAuth(req);
  if (!auth) return sendJson(res, 401, { error: "Требуется вход." });

  let data;
  try {
    data = await readJsonBody(req);
  } catch (error) {
    return sendJson(res, error?.code === "TOO_LARGE" ? 413 : 400, { error: "Некорректный запрос." });
  }
  const config = resolveConfig(data?.settings, process.env);
  if (config.error) return sendJson(res, 400, { error: config.error });

  let upstream;
  try {
    upstream = await fetch(config.modelsUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "User-Agent": UPSTREAM_USER_AGENT,
        "x-openai-actor-authorization": UPSTREAM_ACTOR,
        Originator: UPSTREAM_ORIGINATOR,
        Accept: "application/json",
      },
    });
  } catch (error) {
    console.error("Ошибка запроса списка моделей:", error?.message || error);
    return sendJson(res, 502, { error: "Не удалось подключиться к API. Проверьте адрес и доступность сервиса." });
  }
  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => "");
    console.error("API списка моделей вернул ошибку:", upstream.status, detail.slice(0, 400));
    return sendJson(res, 502, { error: upstreamErrorMessage(upstream.status, "models", detail) });
  }

  let payload;
  try {
    payload = await upstream.json();
  } catch {
    return sendJson(res, 502, { error: "Сервис вернул список модели в неизвестном формате. Введите ID модели вручную." });
  }
  return sendJson(res, 200, {
    models: extractModelIds(payload),
    endpoint: config.endpoint,
    format: config.format,
    usingServerKey: config.usingServerKey,
  });
}

/* ---------- Файлы сайта и загрузка ---------- */

function sanitizeText(value, limit) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}

function sanitizeCatalog(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item.name !== "string") continue;
    const name = item.name.trim();
    if (!FILE_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      title: sanitizeText(item.title, 120),
      description: sanitizeText(item.description, 300),
      size:
        typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0 ? Math.round(item.size) : null,
    });
  }
  return out;
}

function formatFileSize(size) {
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} Б`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1).replace(".", ",")} КБ`;
  return `${(size / (1024 * 1024)).toFixed(1).replace(".", ",")} МБ`;
}

function siteBaseUrl(req) {
  const configured = String(process.env.SITE_URL || "").trim();
  if (configured) return configured.replace(/\/+$/, "") + "/";
  const host = String(req.headers.host || "").trim() || `localhost:${PORT}`;
  return `http://${host}/`;
}

function loadFileCatalog() {
  try {
    const parsed = JSON.parse(readFileSync(path.join(PUBLIC_DIR, "files.json"), "utf8"));
    return sanitizeCatalog(parsed && parsed.files);
  } catch {
    return [];
  }
}

function buildInstructions(req) {
  const files = loadFileCatalog();
  if (!files.length) return INSTRUCTIONS;
  const base = siteBaseUrl(req);
  const lines = files.map((file) => {
    const size = formatFileSize(file.size);
    const about = [file.title, file.description].filter(Boolean).join(". ");
    return `- ${file.name}${size ? ` (${size})` : ""}: ${base}${encodeURIComponent(file.name)}${
      about ? ` — ${about}` : ""
    }`;
  });
  return (
    INSTRUCTIONS +
    "\n\nНа сайте есть файлы, открытые всем по прямой ссылке:\n" +
    lines.join("\n") +
    "\n\nПравила для файлов: если пользователь просит файл, дай ссылку на него из этого списка готовым адресом. Не придумывай адреса файлов, которых нет в списке. Если нужного файла нет, скажи это и перечисли доступные файлы."
  );
}

function decodedBase64Size(value) {
  if (!value) return 0;
  let padding = 0;
  if (value.endsWith("==")) padding = 2;
  else if (value.endsWith("=")) padding = 1;
  return Math.floor((value.length * 3) / 4) - padding;
}

async function handleUploadFile(req, res) {
  const { auth } = getAuth(req);
  if (!auth) return sendJson(res, 401, { error: "Требуется вход." });
  if (auth.role !== "owner") return sendJson(res, 403, { error: "Загружать файлы может только владелец." });

  let data;
  try {
    data = await readJsonBody(req, MAX_UPLOAD_BODY_BYTES);
  } catch (error) {
    if (error?.code === "TOO_LARGE") return sendJson(res, 413, { error: "Слишком большой запрос." });
    return sendJson(res, 400, { error: "Некорректный JSON в запросе." });
  }
  data = data && typeof data === "object" ? data : {};

  const name = typeof data.name === "string" ? data.name.trim() : "";
  if (!FILE_NAME_RE.test(name) || name.includes("..") || name.endsWith(".")) {
    return sendJson(res, 400, {
      error: "Имя файла: латиница, цифры, точка, дефис и подчёркивание. До 64 символов, без папок.",
    });
  }
  const lowerName = name.toLowerCase();
  if (SITE_FILE_NAMES.has(lowerName)) {
    return sendJson(res, 400, { error: "Это имя занято файлом сайта. Выберите другое." });
  }
  if (BLOCKED_UPLOAD_EXT.some((ext) => lowerName.endsWith(ext))) {
    return sendJson(res, 400, {
      error: "Нельзя загружать файлы .html, .htm, .xhtml, .svg и .xml: они могут изменить вид сайта.",
    });
  }

  const contentBase64 = typeof data.contentBase64 === "string" ? data.contentBase64.replace(/\s+/g, "") : "";
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64) || contentBase64.length % 4 !== 0) {
    return sendJson(res, 400, { error: "Некорректное содержимое файла." });
  }
  const size = decodedBase64Size(contentBase64);
  if (size > MAX_UPLOAD_BYTES) return sendJson(res, 413, { error: "Файл слишком большой. Максимум 1 МБ." });

  const title = sanitizeText(data.title, 120);
  const description = sanitizeText(data.description, 300);
  const buffer = size ? Buffer.from(contentBase64, "base64") : Buffer.alloc(0);
  if (buffer.length > MAX_UPLOAD_BYTES) return sendJson(res, 413, { error: "Файл слишком большой. Максимум 1 МБ." });

  const previous = loadFileCatalog().find((item) => item.name === name);
  const entry = {
    name,
    title: title || (previous && previous.title) || "",
    description: description || (previous && previous.description) || "",
    size: buffer.length,
  };
  const files = [...loadFileCatalog().filter((item) => item.name !== name), entry].sort((a, b) =>
    a.name.localeCompare(b.name)
  );

  try {
    writeFileSync(path.join(PUBLIC_DIR, name), buffer);
    writeFileSync(path.join(PUBLIC_DIR, "files.json"), JSON.stringify({ files }, null, 2) + "\n");
  } catch (error) {
    console.error("Ошибка сохранения файла:", error?.message || error);
    return sendJson(res, 500, { error: "Не удалось сохранить файл." });
  }

  return sendJson(res, 201, { ok: true, file: entry, files, baseUrl: siteBaseUrl(req) });
}

/* ---------- Чат и поток ---------- */

function normalizeMessages(value) {
  if (!Array.isArray(value) || value.length === 0) return { error: "Нет сообщений для отправки." };
  if (value.length > MAX_MESSAGES) return { error: "Слишком длинная история. Начните новый чат." };

  const messages = [];
  let total = 0;
  for (const item of value) {
    if (!item || (item.role !== "user" && item.role !== "assistant")) {
      return { error: "Некорректная роль сообщения." };
    }
    if (typeof item.content !== "string") return { error: "Некорректный текст сообщения." };
    const content = item.content.trim();
    if (!content) return { error: "Пустое сообщение." };
    if (content.length > MAX_MESSAGE_CHARS) {
      return { error: `Сообщение слишком длинное (максимум ${MAX_MESSAGE_CHARS} символов).` };
    }
    total += content.length;
    if (total > MAX_TOTAL_CHARS) return { error: "Слишком длинная история. Начните новый чат." };
    messages.push({ role: item.role, content });
  }
  if (messages[messages.length - 1].role !== "user") {
    return { error: "Последнее сообщение должно быть от пользователя." };
  }
  return { messages };
}

function createEventStream(format) {
  const decoder = new TextDecoder();
  const encode = new TextEncoder();
  let buffer = "";
  let dataLines = [];
  let emitted = false;
  let finished = false;
  let failed = false;

  const send = (controller, event) => controller.enqueue(encode.encode(JSON.stringify(event) + "\n"));
  const fail = (controller, detail) => {
    failed = true;
    if (detail) console.error("API сообщил об ошибке в потоке:", String(detail).slice(0, 500));
    const text = String(detail || "").replace(/\s+/g, " ").trim().slice(0, 300);
    send(controller, {
      type: "error",
      error: text
        ? `Модель не смогла завершить ответ. Ответ сервиса: ${text}`
        : "Модель не смогла завершить ответ. Проверьте настройки и попробуйте ещё раз.",
    });
  };

  const dispatch = (controller, payload) => {
    const data = payload.trim();
    if (!data || finished || failed) return;
    if (data === "[DONE]") {
      finished = true;
      send(controller, { type: "done" });
      return;
    }
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }

    if (format === "chat") {
      if (event.error) {
        fail(controller, event.error.message || event.error);
        return;
      }
      const choice = Array.isArray(event.choices) ? event.choices[0] : null;
      const delta = choice?.delta?.content ?? choice?.message?.content;
      if (typeof delta === "string" && delta) {
        emitted = true;
        send(controller, { type: "delta", delta });
      } else if (Array.isArray(delta)) {
        for (const part of delta) {
          const text = typeof part === "string" ? part : part?.text;
          if (typeof text === "string" && text) {
            emitted = true;
            send(controller, { type: "delta", delta: text });
          }
        }
      }
      if (choice?.finish_reason) {
        finished = true;
        send(controller, { type: "done" });
      }
      return;
    }

    if (event.type === "response.output_text.delta") {
      if (typeof event.delta === "string" && event.delta) {
        emitted = true;
        send(controller, { type: "delta", delta: event.delta });
      }
    } else if (event.type === "response.completed" || event.type === "response.incomplete") {
      finished = true;
      send(controller, { type: "done" });
    } else if (event.type === "response.failed" || event.type === "error") {
      fail(controller, event.response?.error?.message || event.error?.message || event.message || "");
    }
  };

  const handleLine = (controller, rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      if (dataLines.length) {
        const payload = dataLines.join("\n");
        dataLines = [];
        dispatch(controller, payload);
      }
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  };

  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        handleLine(controller, buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) {
        handleLine(controller, buffer);
        buffer = "";
      }
      if (dataLines.length) {
        const payload = dataLines.join("\n");
        dataLines = [];
        dispatch(controller, payload);
      }
      if (finished || failed) return;
      if (emitted) {
        finished = true;
        send(controller, { type: "done" });
      } else {
        fail(controller, "");
      }
    },
  });
}

async function handleChat(req, res) {
  const { auth } = getAuth(req);
  if (!auth) return sendJson(res, 401, { error: "Требуется вход." });

  let data;
  try {
    data = await readJsonBody(req);
  } catch (error) {
    if (error?.code === "TOO_LARGE") return sendJson(res, 413, { error: "Слишком большой запрос." });
    return sendJson(res, 400, { error: "Некорректный JSON в запросе." });
  }
  const normalized = normalizeMessages(data?.messages);
  if (normalized.error) return sendJson(res, 400, { error: normalized.error });
  const config = resolveConfig(data?.settings, process.env);
  if (config.error) return sendJson(res, 400, { error: config.error });

  const messages = normalized.messages;
  const instructions = buildInstructions(req);
  let upstreamBody;
  if (config.format === "chat") {
    upstreamBody = {
      model: config.model,
      messages: [{ role: "system", content: instructions }, ...messages],
      stream: true,
    };
  } else {
    upstreamBody = {
      model: config.model,
      input: messages.map((message) => ({
        role: message.role,
        content: [
          {
            type: message.role === "assistant" ? "output_text" : "input_text",
            text: message.content,
          },
        ],
      })),
      stream: true,
      instructions,
    };
  }

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });

  let upstream;
  try {
    upstream = await fetch(config.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": UPSTREAM_USER_AGENT,
        "x-openai-actor-authorization": UPSTREAM_ACTOR,
        Originator: UPSTREAM_ORIGINATOR,
        Accept: "text/event-stream",
      },
      body: JSON.stringify(upstreamBody),
      signal: abort.signal,
    });
  } catch (error) {
    if (abort.signal.aborted) return;
    console.error("Ошибка связи с API:", error?.message || error);
    return sendJson(res, 502, { error: "Не удалось подключиться к API. Проверьте адрес и доступность сервиса." });
  }

  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => "");
    console.error("API вернул ошибку:", upstream.status, detail.slice(0, 500));
    return sendJson(res, 502, { error: upstreamErrorMessage(upstream.status, "chat", detail) });
  }

  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
    ...SECURITY_HEADERS,
  });
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  try {
    const reader = upstream.body.pipeThrough(createEventStream(config.format)).getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) res.write(value);
    }
    res.end();
  } catch (error) {
    if (!abort.signal.aborted) {
      console.error("Ошибка потока:", error?.message || error);
      res.end();
    }
  }
}

/* ---------- Маршрутизация ---------- */

async function handleApi(req, res, url) {
  const pathName = url.pathname;
  const method = req.method;

  if (pathName === "/api/auth/login") return method === "POST" ? handleLogin(req, res) : methodNotAllowed(res, "POST");
  if (pathName === "/api/auth/me") return method === "GET" ? handleMe(req, res) : methodNotAllowed(res, "GET");
  if (pathName === "/api/auth/logout") return method === "POST" ? handleLogout(req, res) : methodNotAllowed(res, "POST");
  if (pathName === "/api/auth/password") return method === "POST" ? handleChangePassword(req, res) : methodNotAllowed(res, "POST");
  if (pathName === "/api/accounts") return method === "POST" ? handleCreateAccount(req, res) : methodNotAllowed(res, "POST");
  if (pathName === "/api/models") return method === "POST" ? handleModels(req, res) : methodNotAllowed(res, "POST");
  if (pathName === "/api/chat") return method === "POST" ? handleChat(req, res) : methodNotAllowed(res, "POST");
  if (pathName === "/api/files/upload") {
    return method === "POST" ? handleUploadFile(req, res) : methodNotAllowed(res, "POST");
  }
  return sendJson(res, 404, { error: "Не найдено." });
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url || "/", "http://localhost");
  } catch {
    return notFound(res);
  }

  if (url.pathname.startsWith("/api/")) {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { Allow: "GET, POST, OPTIONS" });
      return res.end();
    }
    handleApi(req, res, url).catch((error) => {
      console.error("Ошибка API:", error?.message || error);
      if (!res.headersSent) sendJson(res, 500, { error: "Внутренняя ошибка сервера. Попробуйте ещё раз." });
      else res.end();
    });
    return;
  }

  serveStatic(req, res, url.pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`Чат запущен: http://localhost:${PORT}`);
  if (!process.env.API_KEY) console.warn("Внимание: API_KEY не задан.");
  if (!process.env.OWNER_PASSWORD) console.warn("Внимание: OWNER_PASSWORD не задан.");
});
