// Cloudflare Worker для публикации на Freebuff Sites.
// Отдаёт статическую страницу через env.ASSETS и проксирует POST /api/chat в API модели.

const API_URL = "https://api.xingchiapi.com/v1/responses";
const MODEL = "gpt-6.1-sol";
const UPSTREAM_USER_AGENT = "codex_cli_rs/0.178.0";
const UPSTREAM_ACTOR = "local-image-extension";
const INSTRUCTIONS =
  "Ты — полезный ассистент. Всегда отвечай на русском языке, если пользователь явно не попросил ответить на другом языке. Пиши понятно и по делу.";

const ALLOWED_ORIGINS = new Set(["https://drenergo.github.io"]);
const MAX_BODY_BYTES = 256 * 1024;
const MAX_MESSAGE_CHARS = 16000;
const MAX_MESSAGES = 40;
const MAX_TOTAL_CHARS = 180000;

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return {};
  const ownOrigin = new URL(request.url).origin;
  if (origin !== ownOrigin && !ALLOWED_ORIGINS.has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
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

async function handleChat(request, env) {
  const apiKey = env.API_KEY;
  if (!apiKey) {
    return json({ error: "Сервер не настроен: добавьте секрет API_KEY." }, 500);
  }

  let data;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return json({ error: "Слишком большой запрос." }, 413);
    }
    data = JSON.parse(raw);
  } catch {
    return json({ error: "Некорректный JSON в запросе." }, 400);
  }

  const normalized = normalizeMessages(data?.messages);
  if (normalized.error) {
    return json({ error: normalized.error }, 400);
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
    });
  } catch (error) {
    console.error("Ошибка связи с API:", error?.message || error);
    return json({ error: "Не удалось связаться с сервисом модели. Попробуйте позже." }, 502);
  }

  if (!upstream.ok || !upstream.body) {
    const detail = await upstream.text().catch(() => "");
    console.error("API вернул ошибку:", upstream.status, detail.slice(0, 600));
    return json({ error: upstreamMessage(upstream.status) }, 502);
  }

  const stream = upstream.body.pipeThrough(createEventStream());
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/chat") {
      const cors = corsHeaders(request);
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: cors });
      }
      if (request.method !== "POST") {
        return json({ error: "Метод не поддерживается." }, 405, { Allow: "POST", ...cors });
      }
      const response = await handleChat(request, env);
      const headers = new Headers(response.headers);
      for (const [name, value] of Object.entries(cors)) headers.set(name, value);
      return new Response(response.body, { status: response.status, headers });
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ error: "Не найдено." }, 404);
    }

    if (!env.ASSETS) {
      return new Response("Не найдено", { status: 404 });
    }
    return env.ASSETS.fetch(request);
  },
};
