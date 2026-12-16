// Cloudflare Worker: статическая страница, вход по логину и паролю (D1),
// прокси к Responses API / Chat Completions API с ключом и адресом из настроек.

const DEFAULT_ENDPOINT = "https://api.xingchiapi.com/v1/responses";
const DEFAULT_MODEL = "gpt-6.1-sol";
const UPSTREAM_USER_AGENT = "codex_cli_rs/0.178.0";
const UPSTREAM_ACTOR = "local-image-extension";
const UPSTREAM_ORIGINATOR = "codex_cli_rs";
const INSTRUCTIONS =
  "Ты — полезный ассистент. Всегда отвечай на русском языке, если пользователь явно не попросил ответить на другом языке. Пиши понятно и по делу.";
const DEFAULT_SITE_URL = "https://drenergo.github.io/gpt-sol-chat/";
const DEFAULT_GITHUB_REPO = "Drenergo/gpt-sol-chat";
const DEFAULT_GITHUB_BRANCH = "main";

const ALLOWED_ORIGINS = new Set(["https://drenergo.github.io"]);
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

const encoder = new TextEncoder();
let schemaPromise = null;

/* ---------- Ответы и CORS ---------- */

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return {};
  let ownOrigin = "";
  try {
    ownOrigin = new URL(request.url).origin;
  } catch {
    ownOrigin = "";
  }
  if (origin !== ownOrigin && !ALLOWED_ORIGINS.has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

function methodNotAllowed(allow) {
  return json({ error: "Метод не поддерживается." }, 405, { Allow: allow });
}

async function readJson(request, maxBytes = MAX_BODY_BYTES) {
  try {
    const raw = await request.text();
    if (raw.length > maxBytes) return { error: "Слишком большой запрос.", status: 413 };
    return { data: JSON.parse(raw) };
  } catch {
    return { error: "Некорректный JSON в запросе.", status: 400 };
  }
}

/* ---------- Пароли, токены, база ---------- */

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256
  );
  return new Uint8Array(bits);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(hash)}`;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 1000000) return false;
  try {
    const salt = base64ToBytes(parts[2]);
    const expected = base64ToBytes(parts[3]);
    const actual = await pbkdf2(password, salt, iterations);
    if (actual.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < actual.length; i += 1) diff |= actual[i] ^ expected[i];
    return diff === 0;
  } catch {
    return false;
  }
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeLogin(value) {
  const login = String(value || "").trim().toLowerCase();
  return /^[a-z0-9._-]{3,32}$/.test(login) ? login : null;
}

function validateNewPassword(password) {
  return typeof password === "string" && password.length >= 8 && password.length <= 128;
}

async function ensureSchema(env) {
  if (!env.DB) throw new Error("DB_MISSING");
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await env.DB.batch([
        env.DB.prepare(
          "CREATE TABLE IF NOT EXISTS accounts (login TEXT PRIMARY KEY, password_hash TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL)"
        ),
        env.DB.prepare(
          "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, login TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)"
        ),
        env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_sessions_login ON sessions(login)"),
      ]);

      const ownerLogin = normalizeLogin(env.OWNER_LOGIN || "admin") || "admin";
      const ownerPassword = env.OWNER_PASSWORD || "";
      if (ownerPassword) {
        const existing = await env.DB.prepare("SELECT login FROM accounts WHERE login = ?").bind(ownerLogin).first();
        if (!existing) {
          const hash = await hashPassword(ownerPassword);
          await env.DB.prepare(
            "INSERT OR IGNORE INTO accounts (login, password_hash, role, created_at) VALUES (?, ?, 'owner', ?)"
          )
            .bind(ownerLogin, hash, Date.now())
            .run();
        }
      }
    })().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

async function authenticate(request, env) {
  if (!env.DB) return null;
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/i.exec((request.headers.get("Authorization") || "").trim());
  if (!match) return null;
  const tokenHash = await sha256Hex(match[1]);
  await ensureSchema(env);
  const row = await env.DB.prepare(
    "SELECT a.login AS login, a.role AS role, s.expires_at AS expires_at FROM sessions s JOIN accounts a ON a.login = s.login WHERE s.token_hash = ?"
  )
    .bind(tokenHash)
    .first();
  if (!row) return null;
  if (Number(row.expires_at) <= Date.now()) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
    return null;
  }
  return { login: row.login, role: row.role, tokenHash };
}

/* ---------- Вход и аккаунты ---------- */

async function handleLogin(request, env) {
  if (!env.DB) return json({ error: "База данных ещё не подключена. Повторите позже." }, 503);
  await ensureSchema(env);
  const parsed = await readJson(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status);
  const login = normalizeLogin(parsed.data?.login);
  const password = typeof parsed.data?.password === "string" ? parsed.data.password : "";
  if (!login || !password) return json({ error: "Введите логин и пароль." }, 400);

  const account = await env.DB.prepare("SELECT login, password_hash, role FROM accounts WHERE login = ?")
    .bind(login)
    .first();
  const valid = account ? await verifyPassword(password, account.password_hash) : false;
  if (!valid) {
    await new Promise((resolve) => setTimeout(resolve, 350));
    return json({ error: "Неверный логин или пароль." }, 401);
  }

  const token = randomToken();
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now).run();
  await env.DB.prepare("INSERT INTO sessions (token_hash, login, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), account.login, now, expiresAt)
    .run();
  return json({ token, user: { login: account.login, role: account.role }, expiresAt });
}

async function handleMe(request, env) {
  const auth = await authenticate(request, env);
  if (!auth) return json({ error: "Требуется вход." }, 401);
  return json({ user: { login: auth.login, role: auth.role } });
}

async function handleLogout(request, env) {
  if (env.DB) {
    const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/i.exec((request.headers.get("Authorization") || "").trim());
    if (match) {
      await ensureSchema(env);
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(match[1])).run();
    }
  }
  return json({ ok: true });
}

async function handleCreateAccount(request, env) {
  const auth = await authenticate(request, env);
  if (!auth) return json({ error: "Требуется вход." }, 401);
  if (auth.role !== "owner") return json({ error: "Создавать аккаунты может только владелец." }, 403);

  const parsed = await readJson(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status);
  const login = normalizeLogin(parsed.data?.login);
  if (!login) {
    return json({ error: "Логин: 3–32 символа. Можно латиницу, цифры, точку, дефис и подчёркивание." }, 400);
  }
  const password = typeof parsed.data?.password === "string" ? parsed.data.password : "";
  if (!validateNewPassword(password)) {
    return json({ error: "Пароль должен быть от 8 до 128 символов." }, 400);
  }

  const existing = await env.DB.prepare("SELECT login FROM accounts WHERE login = ?").bind(login).first();
  if (existing) return json({ error: "Такой логин уже занят." }, 409);

  const hash = await hashPassword(password);
  await env.DB.prepare("INSERT INTO accounts (login, password_hash, role, created_at) VALUES (?, ?, 'user', ?)")
    .bind(login, hash, Date.now())
    .run();
  return json({ ok: true, account: { login, role: "user" } }, 201);
}

async function handleChangePassword(request, env) {
  const auth = await authenticate(request, env);
  if (!auth) return json({ error: "Требуется вход." }, 401);

  const parsed = await readJson(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status);
  const currentPassword = typeof parsed.data?.currentPassword === "string" ? parsed.data.currentPassword : "";
  const newPassword = typeof parsed.data?.newPassword === "string" ? parsed.data.newPassword : "";
  if (!validateNewPassword(newPassword)) {
    return json({ error: "Новый пароль должен быть от 8 до 128 символов." }, 400);
  }

  const account = await env.DB.prepare("SELECT password_hash FROM accounts WHERE login = ?").bind(auth.login).first();
  if (!account || !(await verifyPassword(currentPassword, account.password_hash))) {
    return json({ error: "Текущий пароль указан неверно." }, 400);
  }

  await env.DB.prepare("UPDATE accounts SET password_hash = ? WHERE login = ?")
    .bind(await hashPassword(newPassword), auth.login)
    .run();
  await env.DB.prepare("DELETE FROM sessions WHERE login = ? AND token_hash <> ?")
    .bind(auth.login, auth.tokenHash)
    .run();
  return json({ ok: true });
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
  if (url.protocol !== "https:") return { error: "Адрес API должен начинаться с https://." };
  if (url.username || url.password) return { error: "В адресе API не должно быть логина и пароля." };
  if (isPrivateOrLocalHost(url.hostname)) return { error: "Укажите публичный адрес API." };

  let pathname = url.pathname.replace(/\/+$/, "");
  let format = "responses";
  if (/\/chat\/completions$/i.test(pathname)) {
    format = "chat";
  } else if (/\/responses$/i.test(pathname)) {
    format = "responses";
  } else {
    pathname += "/responses";
  }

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

async function handleModels(request, env) {
  const auth = await authenticate(request, env);
  if (!auth) return json({ error: "Требуется вход." }, 401);

  const parsed = await readJson(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status);
  const config = resolveConfig(parsed.data?.settings, env);
  if (config.error) return json({ error: config.error }, 400);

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
    return json({ error: "Не удалось подключиться к API. Проверьте адрес и доступность сервиса." }, 502);
  }

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => "");
    console.error("API списка моделей вернул ошибку:", upstream.status, detail.slice(0, 400));
    return json({ error: upstreamErrorMessage(upstream.status, "models", detail) }, 502);
  }

  let payload;
  try {
    payload = await upstream.json();
  } catch {
    return json({ error: "Сервис вернул список моделей в неизвестном формате. Введите ID модели вручную." }, 502);
  }

  return json({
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

function siteBaseUrl(request, env) {
  const configured = String(env.SITE_URL || "").trim();
  if (configured) return configured.replace(/\/+$/, "") + "/";
  return DEFAULT_SITE_URL;
}

async function loadFileCatalog(request, env) {
  const base = siteBaseUrl(request, env);
  try {
    const response = await fetch(base + "files.json?t=" + Date.now());
    if (response.ok) {
      const data = await response.json();
      if (data && Array.isArray(data.files)) return sanitizeCatalog(data.files);
    }
  } catch {
    // Пробуем запасной источник ниже.
  }
  try {
    if (env.ASSETS) {
      const response = await env.ASSETS.fetch(new URL("/files.json", request.url).toString());
      if (response.ok) {
        const data = await response.json();
        if (data && Array.isArray(data.files)) return sanitizeCatalog(data.files);
      }
    }
  } catch {
    // Список файлов недоступен — бот ответит без него.
  }
  return [];
}

async function buildInstructions(request, env) {
  const files = await loadFileCatalog(request, env);
  if (!files.length) return INSTRUCTIONS;
  const base = siteBaseUrl(request, env);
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

function githubContentsRequest(env, method, repo, filePath, { body, ref } = {}) {
  const token = String(env.GITHUB_TOKEN || "").trim();
  const suffix = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  return fetch(`https://api.github.com/repos/${repo}/contents/${filePath}${suffix}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "gpt-sol-chat-worker",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function decodeGithubText(content) {
  const clean = String(content || "").replace(/\s+/g, "");
  return new TextDecoder().decode(base64ToBytes(clean));
}

async function handleUploadFile(request, env) {
  const auth = await authenticate(request, env);
  if (!auth) return json({ error: "Требуется вход." }, 401);
  if (auth.role !== "owner") return json({ error: "Загружать файлы может только владелец." }, 403);

  const parsed = await readJson(request, MAX_UPLOAD_BODY_BYTES);
  if (parsed.error) return json({ error: parsed.error }, parsed.status);
  const data = parsed.data && typeof parsed.data === "object" ? parsed.data : {};

  const name = typeof data.name === "string" ? data.name.trim() : "";
  if (!FILE_NAME_RE.test(name) || name.includes("..") || name.endsWith(".")) {
    return json(
      { error: "Имя файла: латиница, цифры, точка, дефис и подчёркивание. До 64 символов, без папок." },
      400
    );
  }
  const lowerName = name.toLowerCase();
  if (SITE_FILE_NAMES.has(lowerName)) {
    return json({ error: "Это имя занято файлом сайта. Выберите другое." }, 400);
  }
  if (BLOCKED_UPLOAD_EXT.some((ext) => lowerName.endsWith(ext))) {
    return json(
      { error: "Нельзя загружать файлы .html, .htm, .xhtml, .svg и .xml: они могут изменить вид сайта." },
      400
    );
  }

  const contentBase64 = typeof data.contentBase64 === "string" ? data.contentBase64.replace(/\s+/g, "") : "";
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64) || contentBase64.length % 4 !== 0) {
    return json({ error: "Некорректное содержимое файла." }, 400);
  }
  const size = decodedBase64Size(contentBase64);
  if (size > MAX_UPLOAD_BYTES) return json({ error: "Файл слишком большой. Максимум 1 МБ." }, 413);

  const token = String(env.GITHUB_TOKEN || "").trim();
  if (!token) {
    return json(
      {
        error:
          "Загрузка файлов ещё не настроена. Добавьте секрет GITHUB_TOKEN в настройках Worker (право Contents: Read and write).",
      },
      503
    );
  }
  const repo = String(env.GITHUB_REPO || "").trim() || DEFAULT_GITHUB_REPO;
  const branch = String(env.GITHUB_BRANCH || "").trim() || DEFAULT_GITHUB_BRANCH;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return json({ error: "Неверно указан репозиторий GITHUB_REPO." }, 500);
  }

  const title = sanitizeText(data.title, 120);
  const description = sanitizeText(data.description, 300);

  try {
    const catalogResponse = await githubContentsRequest(env, "GET", repo, "docs/files.json", { ref: branch });
    let catalogSha = null;
    let files = [];
    if (catalogResponse.ok) {
      const payload = await catalogResponse.json();
      catalogSha = payload.sha || null;
      try {
        const catalogData = JSON.parse(decodeGithubText(payload.content));
        files = sanitizeCatalog(catalogData && catalogData.files);
      } catch {
        files = [];
      }
    } else if (catalogResponse.status !== 404) {
      throw new Error(`github_${catalogResponse.status}`);
    }

    const existingResponse = await githubContentsRequest(env, "GET", repo, `docs/${name}`, { ref: branch });
    let existingSha = null;
    if (existingResponse.ok) {
      const existing = await existingResponse.json();
      existingSha = existing.sha || null;
    } else if (existingResponse.status !== 404) {
      throw new Error(`github_${existingResponse.status}`);
    }

    const putFile = await githubContentsRequest(env, "PUT", repo, `docs/${name}`, {
      body: {
        message: `Add ${name} to site files`,
        content: contentBase64,
        branch,
        ...(existingSha ? { sha: existingSha } : {}),
      },
    });
    if (!putFile.ok) throw new Error(`github_${putFile.status}`);

    const previous = files.find((item) => item.name === name);
    const entry = {
      name,
      title: title || (previous && previous.title) || "",
      description: description || (previous && previous.description) || "",
      size,
    };
    files = [...files.filter((item) => item.name !== name), entry].sort((a, b) => a.name.localeCompare(b.name));

    const catalogText =
      JSON.stringify(
        {
          files: files.map((item) => ({
            name: item.name,
            title: item.title,
            description: item.description,
            size: item.size,
          })),
        },
        null,
        2
      ) + "\n";
    const catalogBase64 = bytesToBase64(encoder.encode(catalogText));
    const putCatalog = await githubContentsRequest(env, "PUT", repo, "docs/files.json", {
      body: {
        message: `Update file list for ${name}`,
        content: catalogBase64,
        branch,
        ...(catalogSha ? { sha: catalogSha } : {}),
      },
    });
    if (!putCatalog.ok) throw new Error(`github_${putCatalog.status}`);

    return json({ ok: true, file: entry, files, baseUrl: siteBaseUrl(request, env) }, 201);
  } catch (error) {
    console.error("Ошибка загрузки файла в GitHub:", error?.message || error);
    const status = String(error?.message || "");
    if (status === "github_401" || status === "github_403") {
      return json(
        { error: "GitHub отклонил доступ. Проверьте, что у токена GITHUB_TOKEN есть право Contents: Read and write." },
        502
      );
    }
    return json({ error: "Не удалось сохранить файл в GitHub. Попробуйте ещё раз." }, 502);
  }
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

// Преобразует SSE от API в NDJSON: {"type":"delta","delta":"..."} и {"type":"done"}.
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

async function handleChat(request, env) {
  const auth = await authenticate(request, env);
  if (!auth) return json({ error: "Требуется вход." }, 401);

  const parsed = await readJson(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status);
  const normalized = normalizeMessages(parsed.data?.messages);
  if (normalized.error) return json({ error: normalized.error }, 400);
  const config = resolveConfig(parsed.data?.settings, env);
  if (config.error) return json({ error: config.error }, 400);

  const messages = normalized.messages;
  const instructions = await buildInstructions(request, env);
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
      signal: request.signal,
    });
  } catch (error) {
    console.error("Ошибка связи с API:", error?.message || error);
    return json({ error: "Не удалось подключиться к API. Проверьте адрес и доступность сервиса." }, 502);
  }

  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => "");
    console.error("API вернул ошибку:", upstream.status, detail.slice(0, 500));
    return json({ error: upstreamErrorMessage(upstream.status, "chat", detail) }, 502);
  }

  const stream = upstream.body.pipeThrough(createEventStream(config.format));
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/* ---------- Маршруты ---------- */

async function routeApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/auth/login") return method === "POST" ? handleLogin(request, env) : methodNotAllowed("POST");
  if (path === "/api/auth/me") return method === "GET" ? handleMe(request, env) : methodNotAllowed("GET");
  if (path === "/api/auth/logout") return method === "POST" ? handleLogout(request, env) : methodNotAllowed("POST");
  if (path === "/api/auth/password") return method === "POST" ? handleChangePassword(request, env) : methodNotAllowed("POST");
  if (path === "/api/accounts") return method === "POST" ? handleCreateAccount(request, env) : methodNotAllowed("POST");
  if (path === "/api/models") return method === "POST" ? handleModels(request, env) : methodNotAllowed("POST");
  if (path === "/api/chat") return method === "POST" ? handleChat(request, env) : methodNotAllowed("POST");
  if (path === "/api/files/upload") {
    return method === "POST" ? handleUploadFile(request, env) : methodNotAllowed("POST");
  }
  return json({ error: "Не найдено." }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      const cors = corsHeaders(request);
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

      let response;
      try {
        response = await routeApi(request, env, url);
      } catch (error) {
        console.error("Ошибка API:", error?.message || error);
        response = json({ error: "Внутренняя ошибка сервера. Попробуйте ещё раз." }, 500);
      }

      const headers = new Headers(response.headers);
      for (const [name, value] of Object.entries(cors)) headers.set(name, value);
      return new Response(response.body, { status: response.status, headers });
    }

    if (!env.ASSETS) return new Response("Не найдено", { status: 404 });
    return env.ASSETS.fetch(request);
  },
};
