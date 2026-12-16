(() => {
  "use strict";

  // На GitHub Pages страница статическая, поэтому запрос идёт на прокси-сервер.
  // На самом сайте-прокси запрос идёт по относительному адресу.
  const REMOTE_API = "https://gpt-sol-chat-7v8fhf.freebuff.site/api/chat";
  const API_URL = location.hostname.endsWith(".github.io") ? REMOTE_API : "/api/chat";

  const STORAGE_KEY = "gpt61sol-chat-v1";
  const MAX_STORED = 60;
  const MAX_HISTORY_FOR_API = 24;

  const chatEl = document.getElementById("chat");
  const messagesEl = document.getElementById("messages");
  const welcomeEl = document.getElementById("welcome");
  const formEl = document.getElementById("composer");
  const inputEl = document.getElementById("input");
  const sendBtn = document.getElementById("send");
  const newChatBtn = document.getElementById("new-chat");
  const suggestionsEl = document.getElementById("suggestions");
  const srStatus = document.getElementById("sr-status");

  const SPARK_SVG =
    '<svg viewBox="0 0 24 24" aria-hidden="true">' +
    '<path d="M12 2.5c.55 4.6 2.9 7.1 7.5 7.7-4.6.6-6.95 3.1-7.5 7.7-.55-4.6-2.9-7.1-7.5-7.7 4.6-.6 6.95-3.1 7.5-7.7Z" fill="currentColor"/>' +
    '<circle cx="18.2" cy="18.2" r="2.1" fill="currentColor" opacity=".65"/>' +
    "</svg>";

  let messages = loadHistory();
  let isSending = false;
  let controller = null;
  let currentRun = null;
  let shouldStick = true;
  let pendingRender = 0;
  let pendingNode = null;
  let pendingText = "";

  function loadHistory() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const data = JSON.parse(raw);
      if (!Array.isArray(data)) return [];
      return data
        .filter(
          (item) =>
            item &&
            (item.role === "user" || item.role === "assistant") &&
            typeof item.content === "string" &&
            item.content.trim()
        )
        .slice(-MAX_STORED);
    } catch {
      return [];
    }
  }

  function saveHistory() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(messages.slice(-MAX_STORED)));
    } catch {
      // Хранилище может быть недоступно в приватном режиме — чат продолжит работать.
    }
  }

  function clearHistory() {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ничего не делаем.
    }
  }

  function escapeHtml(text) {
    return text.replace(/[&<>"']/g, (ch) => {
      switch (ch) {
        case "&":
          return "&amp;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        case '"':
          return "&quot;";
        default:
          return "&#39;";
      }
    });
  }

  // Безопасная разметка: экранируем весь текст, затем добавляем только свои теги.
  function renderMarkdown(text) {
    const blocks = [];
    let source = text.replace(/```([^\n`]*)\n?([\s\S]*?)(```|$)/g, (_match, _lang, code) => {
      const cleaned = code.replace(/\n$/, "");
      blocks.push("<pre><code>" + escapeHtml(cleaned) + "</code></pre>");
      return "\u0000" + (blocks.length - 1) + "\u0000";
    });
    source = escapeHtml(source);
    source = source.replace(/`([^`\n]+)`/g, "<code>$1</code>");
    source = source.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    source = source.replace(/\u0000(\d+)\u0000/g, (_match, index) => blocks[Number(index)] || "");
    return source;
  }

  function isNearBottom() {
    return chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 96;
  }

  function scrollToBottom(force = false) {
    if (force || shouldStick) chatEl.scrollTop = chatEl.scrollHeight;
  }

  function addUserMessage(text) {
    const row = document.createElement("div");
    row.className = "msg user";
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = text;
    row.appendChild(bubble);
    messagesEl.appendChild(row);
  }

  function addAssistantMessage(initialText = "") {
    const row = document.createElement("div");
    row.className = "msg assistant";

    const avatar = document.createElement("div");
    avatar.className = "msg-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.innerHTML = SPARK_SVG;

    const text = document.createElement("div");
    text.className = "msg-text";
    text.innerHTML = initialText ? renderMarkdown(initialText) : "";

    row.append(avatar, text);
    messagesEl.appendChild(row);
    return text;
  }

  function addNotice(message) {
    const note = document.createElement("div");
    note.className = "notice";
    note.setAttribute("role", "alert");
    const span = document.createElement("span");
    span.textContent = message;
    note.appendChild(span);
    messagesEl.appendChild(note);
    if (shouldStick) chatEl.scrollTop = chatEl.scrollHeight;
  }

  function renderAllMessages() {
    messagesEl.replaceChildren();
    if (!messages.length) {
      welcomeEl.hidden = false;
      return;
    }
    welcomeEl.hidden = true;
    for (const message of messages) {
      if (message.role === "user") addUserMessage(message.content);
      else addAssistantMessage(message.content);
    }
    requestAnimationFrame(() => {
      chatEl.scrollTop = chatEl.scrollHeight;
    });
  }

  function autoResize() {
    inputEl.style.height = "auto";
    const next = Math.min(inputEl.scrollHeight, 160);
    inputEl.style.height = next + "px";
    inputEl.style.overflowY = inputEl.scrollHeight > 160 ? "auto" : "hidden";
  }

  function updateSendAvailability() {
    sendBtn.disabled = !isSending && inputEl.value.trim().length === 0;
  }

  function setBusy(busy) {
    isSending = busy;
    sendBtn.classList.toggle("is-stop", busy);
    const label = busy ? "Остановить генерацию" : "Отправить сообщение";
    sendBtn.setAttribute("aria-label", label);
    sendBtn.title = label;
    suggestionsEl.querySelectorAll("button").forEach((button) => {
      button.disabled = busy;
    });
    updateSendAvailability();
  }

  function scheduleAssistantRender(textNode, text) {
    pendingNode = textNode;
    pendingText = text;
    if (pendingRender) return;
    pendingRender = requestAnimationFrame(() => {
      pendingRender = 0;
      if (pendingNode && pendingNode.isConnected) {
        pendingNode.innerHTML = renderMarkdown(pendingText);
      }
      if (shouldStick) chatEl.scrollTop = chatEl.scrollHeight;
    });
  }

  function finishAssistant(textNode, text) {
    if (pendingRender) {
      cancelAnimationFrame(pendingRender);
      pendingRender = 0;
    }
    pendingNode = null;
    textNode.innerHTML = renderMarkdown(text);
    if (shouldStick) chatEl.scrollTop = chatEl.scrollHeight;
  }

  async function sendMessage(rawText) {
    if (isSending) return;
    const text = rawText.trim();
    if (!text) return;

    shouldStick = true;
    welcomeEl.hidden = true;

    messages.push({ role: "user", content: text });
    addUserMessage(text);
    saveHistory();
    scrollToBottom(true);

    const recent = messages.slice(-MAX_HISTORY_FOR_API);
    while (recent.length && recent[0].role === "assistant") recent.shift();
    const payloadMessages = recent.map((item) => ({ role: item.role, content: item.content }));

    const assistant = { role: "assistant", content: "" };
    const textNode = addAssistantMessage("");
    textNode.innerHTML = '<span class="typing" aria-label="Модель печатает"><i></i><i></i><i></i></span>';
    pendingNode = null;
    pendingText = "";

    let reader = null;
    setBusy(true);
    controller = new AbortController();
    srStatus.textContent = "Модель готовит ответ.";

    try {
      const response = await fetch(API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: payloadMessages }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let errorMessage = `Сервер вернул ошибку (${response.status}). Попробуйте ещё раз.`;
        try {
          const data = await response.json();
          if (data && typeof data.error === "string") errorMessage = data.error;
        } catch {
          // Оставляем общий текст ошибки.
        }
        throw new Error(errorMessage);
      }
      if (!response.body) {
        throw new Error("Браузер не поддерживает потоковый ответ.");
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let done = false;

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let event;
        try {
          event = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (event.type === "delta" && typeof event.delta === "string") {
          assistant.content += event.delta;
          scheduleAssistantRender(textNode, assistant.content);
        } else if (event.type === "error") {
          throw new Error(typeof event.error === "string" ? event.error : "Не удалось получить ответ.");
        } else if (event.type === "done") {
          done = true;
        }
      };

      while (!done) {
        const { value, done: streamDone } = await reader.read();
        if (value) {
          buffer += decoder.decode(value, { stream: !streamDone });
          let newline;
          while (!done && (newline = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            handleLine(line);
          }
        }
        if (streamDone) {
          buffer += decoder.decode();
          if (!done && buffer.trim()) handleLine(buffer);
          break;
        }
      }

      if (done) {
        try {
          await reader.cancel();
        } catch {
          // Поток уже закрыт.
        }
      }

      if (!assistant.content.trim()) {
        throw new Error("Модель вернула пустой ответ. Попробуйте ещё раз.");
      }

      finishAssistant(textNode, assistant.content);
      messages.push({ role: "assistant", content: assistant.content });
      saveHistory();
      srStatus.textContent = "Ответ готов.";
    } catch (error) {
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // Игнорируем: поток мог быть уже прерван.
        }
      }

      if (error && error.name === "AbortError") {
        if (assistant.content.trim()) {
          finishAssistant(textNode, assistant.content);
          messages.push({ role: "assistant", content: assistant.content });
          saveHistory();
          srStatus.textContent = "Генерация остановлена.";
        } else {
          const row = textNode.closest(".msg");
          if (row) row.remove();
        }
      } else {
        if (assistant.content.trim()) {
          finishAssistant(textNode, assistant.content);
          messages.push({ role: "assistant", content: assistant.content });
          saveHistory();
        } else {
          const row = textNode.closest(".msg");
          if (row) row.remove();
        }
        addNotice(error && error.message ? error.message : "Не удалось получить ответ. Попробуйте ещё раз.");
        srStatus.textContent = "Ошибка при получении ответа.";
      }
    } finally {
      pendingNode = null;
      controller = null;
      setBusy(false);
      if (shouldStick) chatEl.scrollTop = chatEl.scrollHeight;
      if (window.matchMedia("(min-width: 700px) and (pointer: fine)").matches) {
        inputEl.focus();
      }
    }
  }

  function startRun(text) {
    const run = sendMessage(text);
    currentRun = run;
    run.finally(() => {
      if (currentRun === run) currentRun = null;
    });
  }

  function submit() {
    if (isSending) {
      if (controller) controller.abort();
      return;
    }
    const text = inputEl.value.trim();
    if (!text) {
      inputEl.focus();
      return;
    }
    inputEl.value = "";
    inputEl.style.height = "auto";
    inputEl.style.overflowY = "hidden";
    updateSendAvailability();
    startRun(text);
  }

  formEl.addEventListener("submit", (event) => {
    event.preventDefault();
    submit();
  });

  inputEl.addEventListener("input", () => {
    autoResize();
    updateSendAvailability();
  });

  inputEl.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    if (isSending) return;
    // На телефоне Enter вставляет перенос строки; отправка — кнопкой.
    if (window.matchMedia("(pointer: coarse)").matches) return;
    event.preventDefault();
    submit();
  });

  suggestionsEl.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-prompt]");
    if (!button || isSending) return;
    const prompt = button.getAttribute("data-prompt") || "";
    if (!prompt) return;
    startRun(prompt);
  });

  newChatBtn.addEventListener("click", async () => {
    if (controller) controller.abort();
    if (currentRun) {
      try {
        await currentRun;
      } catch {
        // sendMessage сам обрабатывает ошибки.
      }
    }
    messages = [];
    clearHistory();
    messagesEl.replaceChildren();
    welcomeEl.hidden = false;
    setBusy(false);
    srStatus.textContent = "Начат новый чат.";
    chatEl.scrollTop = 0;
    if (window.matchMedia("(pointer: fine)").matches) inputEl.focus();
  });

  chatEl.addEventListener(
    "scroll",
    () => {
      shouldStick = isNearBottom();
    },
    { passive: true }
  );

  renderAllMessages();
  setBusy(false);
  autoResize();
})();
