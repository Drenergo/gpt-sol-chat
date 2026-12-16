import http from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
loadEnvFiles();

const PUBLIC_DIR = path.join(ROOT, "docs");
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";

const API_URL = "https://api.xingchiapi.com/v1/responses";
const MODEL = "gpt-6.1-sol";
const UPSTREAM_USER_AGENT = "codex_cli_rs/0.178.0";
const UPSTREAM_ACTOR = "local-image-extension";
const INSTRUCTIONS =
  "Ты — полезный ассистент. Всегда отвечай на русском языке, если пользователь явно не попросил ответить на другом языке. Пиши понятно и по делу.";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_MESSAGE_CHARS = 16000;
const MAX_MESSAGES = 40;
const MAX_TOTAL_CHARS = 180000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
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

function notFound(res) {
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
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return notFound(res);
  }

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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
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

function normalizeMessages(value) {
  if (!Array.isArray(value) || value.length === 0) {
    return { error: "Нет сообщений для отправки." };
  }
  if (value.length > MAX_MESSAGES) {
    return { error: "Слишком длинная история. Начните новый чат." };
  }

  const messages = [];
  let total = 0;
  for (const item of value) {
    if (!item || (item.role !== "user" && item.role !== "assistant")) {
      return { error: "Некорректная роль сообщения." };
    }
    if (typeof item.content !== "string") {
      return { error: "Некорректный текст сообщения." };
    }
    const content = item.content.trim();
    if (!content) return { error: "Пустое сообщение." };
    if (content.length > MAX_MESSAGE_CHARS) {
      return { error: `Сообщение слишком длинное (максимум ${MAX_MESSAGE_CHARS} символов).` };
    }
    total += content.length;
    if (total > MAX_TOTAL_CHARS) {
      return { error: "Слишком длинная история. Начните новый чат." };
    }
    messages.push({ role: item.role, content });
  }

  if (messages[messages.length - 1].role !== "user") {
    return { error: "Последнее сообщение должно быть от пользователя." };
  }
  return { messages };
}

function upstreamMessage(status) {
  if (status === 401 || status === 403) {
    return `Сервис модели отклонил запрос (код ${status}). Проверьте ключ и заголовки доступа.`;
  }
  if (status === 429) {
    return "Слишком много запросов. Подождите немного и повторите.";
  }
  if (status === 400 || status === 422) {
    return `Сервис модели отклонил запрос (код ${status}). Попробуйте начать новый чат.`;
  }
  return `Сервис модели временно недоступен (код ${status}). Попробуйте ещё раз.`;
}

// Преобразует SSE от API в NDJSON: {"type":"delta","delta":"..."} и {"type":"done"}.
function createEventStream() {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let dataLines = [];
  let emitted = false;
  let finished = false;
  let failed = false;

  const send = (controller, event) => {
    controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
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

    if (event.type === "response.output_text.delta") {
      if (typeof event.delta === "string" && event.delta) {
        emitted = true;
        send(controller, { type: "delta", delta: event.delta });
      }
    } else if (event.type === "response.completed" || event.type === "response.incomplete") {
      finished = true;
      send(controller, { type: "done" });
    } else if (event.type === "response.failed" || event.type === "error") {
      failed = true;
      const detail = event.response?.error?.message || event.error?.message || event.message || "";
      console.error("API сообщил об ошибке в потоке:", String(detail).slice(0, 500));
      send(controller, { type: "error", error: "Модель не смогла завершить ответ. Попробуйте ещё раз." });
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
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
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
        failed = true;
        send(controller, { type: "error", error: "Модель вернула пустой ответ. Попробуйте ещё раз." });
      }
    },
  });
}

async function handleChat(req, res) {
  const apiKey = process.env.API_KEY;
  if (!apiKey) {
    return sendJson(res, 500, {
      error: "Сервер не настроен: добавьте API_KEY в переменные окружения.",
    });
  }

  let data;
  try {
    data = await readJsonBody(req);
  } catch (error) {
    if (error?.code === "TOO_LARGE") {
      return sendJson(res, 413, { error: "Слишком большой запрос." });
    }
    return sendJson(res, 400, { error: "Некорректный JSON в запросе." });
  }

  const normalized = normalizeMessages(data?.messages);
  if (normalized.error) {
    return sendJson(res, 400, { error: normalized.error });
  }

  const input = normalized.messages.map((message) => ({
    role: message.role,
    content: [
      {
        type: message.role === "assistant" ? "output_text" : "input_text",
        text: message.content,
      },
    ],
  }));

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });

  let upstream;
  try {
    upstream = await fetch(API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": UPSTREAM_USER_AGENT,
        "x-openai-actor-authorization": UPSTREAM_ACTOR,
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        model: MODEL,
        input,
        stream: true,
        instructions: INSTRUCTIONS,
      }),
      signal: abort.signal,
    });
  } catch (error) {
    if (abort.signal.aborted) return;
    console.error("Ошибка связи с API:", error?.message || error);
    return sendJson(res, 502, {
      error: "Не удалось связаться с сервисом модели. Попробуйте позже.",
    });
  }

  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => "");
    console.error("API вернул ошибку:", upstream.status, detail.slice(0, 600));
    return sendJson(res, 502, { error: upstreamMessage(upstream.status) });
  }

  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
    ...SECURITY_HEADERS,
  });
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  try {
    const reader = upstream.body.pipeThrough(createEventStream()).getReader();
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

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url || "/", "http://localhost");
  } catch {
    return notFound(res);
  }

  if (url.pathname === "/api/chat") {
    if (req.method !== "POST") {
      return sendJson(res, 405, { error: "Метод не поддерживается." }, { Allow: "POST" });
    }
    handleChat(req, res).catch((error) => {
      console.error("Необработанная ошибка:", error?.message || error);
      if (!res.headersSent) sendJson(res, 500, { error: "Внутренняя ошибка сервера." });
      else res.end();
    });
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    return sendJson(res, 404, { error: "Не найдено." });
  }

  serveStatic(req, res, url.pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`Чат запущен: http://localhost:${PORT}`);
  if (!process.env.API_KEY) console.warn("Внимание: API_KEY не задан.");
});
