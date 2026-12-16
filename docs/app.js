(() => {
  "use strict";

  // На GitHub Pages страница статическая и обращается к прокси-серверу.
  // На самом сайте-прокси запросы идут по относительному адресу.
  const REMOTE_ORIGIN = "https://gpt-sol-chat-7v8fhf.freebuff.site";
  const API_BASE = location.hostname.endsWith(".github.io") ? REMOTE_ORIGIN : "";

  const DEFAULT_MODEL = "gpt-6.1-sol";
  const DEFAULT_ENDPOINT = "https://api.xingchiapi.com/v1/responses";
  const AUTH_KEY = "gpt61sol-auth-v2";
  const CHAT_PREFIX = "gpt61sol-chat-v2:";
  const SETTINGS_PREFIX = "gpt61sol-settings-v2:";
  const MAX_STORED = 60;
  const MAX_HISTORY_FOR_API = 24;

  const $ = (id) => document.getElementById(id);

  const authScreen = $("auth-screen");
  const loginForm = $("login-form");
  const loginInput = $("login-input");
  const loginPassword = $("login-password");
  const loginError = $("login-error");
  const loginSubmit = $("login-submit");

  const appEl = $("app");
  const brandTitle = $("brand-title");
  const openSettingsBtn = $("open-settings");
  const newChatBtn = $("new-chat");
  const chatEl = $("chat");
  const messagesEl = $("messages");
  const welcomeEl = $("welcome");
  const formEl = $("composer");
  const inputEl = $("input");
  const sendBtn = $("send");
  const suggestionsEl = $("suggestions");
  const srStatus = $("sr-status");

  const settingsOverlay = $("settings-overlay");
  const settingsPanel = $("settings-panel");
  const settingsCloseBtn = $("settings-close");
  const userAvatar = $("user-avatar");
  const userLogin = $("user-login");
  const userRole = $("user-role");
  const logoutBtn = $("logout-btn");

  const apiForm = $("api-form");
  const endpointInput = $("endpoint-input");
  const apiKeyInput = $("api-key-input");
  const modelInput = $("model-input");
  const modelOptions = $("model-options");
  const modelSelect = $("model-select");
  const scanModelsBtn = $("scan-models-btn");
  const modelsStatus = $("models-status");
  const saveSettingsBtn = $("save-settings-btn");
  const resetSettingsBtn = $("reset-settings-btn");
  const settingsStatus = $("settings-status");

  const passwordForm = $("password-form");
  const currentPasswordInput = $("current-password");
  const newPasswordInput = $("new-password");
  const changePasswordBtn = $("change-password-btn");
  const passwordStatus = $("password-status");

  const accountsSection = $("accounts-section");
  const accountForm = $("account-form");
  const newAccountLogin = $("new-account-login");
  const newAccountPassword = $("new-account-password");
  const createAccountBtn = $("create-account-btn");
  const accountStatus = $("account-status");

  const SPARK_SVG =
    '<svg viewBox="0 0 24 24" aria-hidden="true">' +
    '<path d="M12 2.5c.55 4.6 2.9 7.1 7.5 7.7-4.6.6-6.95 3.1-7.5 7.7-.55-4.6-2.9-7.1-7.5-7.7 4.6-.6 6.95-3.1 7.5-7.7Z" fill="currentColor"/>' +
    '<circle cx="18.2" cy="18.2" r="2.1" fill="currentColor" opacity=".65"/>' +
    "</svg>";

  let session = null;
  let messages = [];
  let settings = emptySettings();
  let isSending = false;
  let controller = null;
  let currentRun = null;
  let shouldStick = true;
  let pendingRender = 0;
  let pendingNode = null;
  let pendingText = "";
  let models = [];
  let modelsScanSeq = 0;

  /* ---------- Хранилище ---------- */

  function emptySettings() {
    return { apiKey: "", endpoint: "", model: "" };
  }

  function readStorage(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeStorage(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Приватный режим и т. п. — просто не сохраняем.
    }
  }

  function removeStorage(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ничего не делаем.
    }
  }

  function loadSession() {
    try {
      const parsed = JSON.parse(readStorage(AUTH_KEY) || "null");
      if (parsed && typeof parsed.token === "string" && parsed.user && typeof parsed.user.login === "string") {
        return { token: parsed.token, user: { login: parsed.user.login, role: parsed.user.role || "user" } };
      }
    } catch {
      // Повреждённые данные — как будто входа нет.
    }
    return null;
  }

  function saveSession() {
    if (session) writeStorage(AUTH_KEY, JSON.stringify(session));
  }

  function clearSession() {
    removeStorage(AUTH_KEY);
    session = null;
  }

  function chatKey() {
    return CHAT_PREFIX + (session?.user?.login || "");
  }

  function settingsKey() {
    return SETTINGS_PREFIX + (session?.user?.login || "");
  }

  function loadSettings() {
    try {
      const data = JSON.parse(readStorage(settingsKey()) || "null");
      if (data && typeof data === "object") {
        return {
          apiKey: typeof data.apiKey === "string" ? data.apiKey : "",
          endpoint: typeof data.endpoint === "string" ? data.endpoint : "",
          model: typeof data.model === "string" ? data.model : "",
        };
      }
    } catch {
      // Нет настроек — используем значения по умолчанию.
    }
    return emptySettings();
  }

  function saveSettings() {
    if (!settings.apiKey && !settings.endpoint && !settings.model) removeStorage(settingsKey());
    else writeStorage(settingsKey(), JSON.stringify(settings));
  }

  function loadMessages() {
    try {
      const data = JSON.parse(readStorage(chatKey()) || "null");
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
    if (!session) return;
    writeStorage(chatKey(), JSON.stringify(messages.slice(-MAX_STORED)));
  }

  function clearHistory() {
    removeStorage(chatKey());
  }

  /* ---------- Запросы к API ---------- */

  async function readJsonSafe(response) {
    try {
      return await response.json();
    } catch {
      return {};
    }
  }

  function apiRequest(path, { method = "POST", body, auth = true, signal } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (auth && session?.token) headers.Authorization = `Bearer ${session.token}`;
    return fetch(API_BASE + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  }

  function showLoginError(message) {
    loginError.textContent = message || "";
    loginError.hidden = !message;
  }

  function showAuth(message = "") {
    if (controller) {
      controller.abort();
      controller = null;
    }
    closeSettings();
    authScreen.hidden = false;
    appEl.hidden = true;
    loginPassword.value = "";
    loginSubmit.disabled = false;
    loginSubmit.textContent = "Войти";
    if (message) showLoginError(message);
    else showLoginError("");
  }

  function resetAppState() {
    if (pendingRender) {
      cancelAnimationFrame(pendingRender);
      pendingRender = 0;
    }
    pendingNode = null;
    messages = [];
    settings = emptySettings();
    models = [];
    messagesEl.replaceChildren();
    welcomeEl.hidden = false;
    inputEl.value = "";
    inputEl.style.height = "auto";
    inputEl.style.overflowY = "hidden";
    setBusy(false);
  }

  function handleUnauthorized(message = "Сессия истекла. Войдите снова.") {
    clearSession();
    resetAppState();
    showAuth(message);
  }

  function roleLabel(role) {
    return role === "owner" ? "владелец" : "пользователь";
  }

  function updateUserUI() {
    if (!session) return;
    const login = session.user.login;
    userLogin.textContent = login;
    userRole.textContent = roleLabel(session.user.role);
    userAvatar.textContent = login.slice(0, 1).toUpperCase();
    accountsSection.hidden = session.user.role !== "owner";
  }

  function currentModel() {
    return settings.model.trim() || DEFAULT_MODEL;
  }

  function updateBrandTitle() {
    const model = currentModel();
    const display = model === DEFAULT_MODEL ? "GPT‑6.1 Sol" : model;
    brandTitle.textContent = display;
    brandTitle.title = model;
    document.title = `${display} — чат`;
  }

  function enterApp() {
    closeSettings();
    hideLoginError();
    authScreen.hidden = true;
    appEl.hidden = false;
    settings = loadSettings();
    messages = loadMessages();
    updateUserUI();
    updateBrandTitle();
    fillApiForm();
    renderAllMessages();
    setBusy(false);
    autoResize();
    srStatus.textContent = "Вход выполнен.";
  }

  function hideLoginError() {
    showLoginError("");
  }

  /* ---------- Отрисовка чата ---------- */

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

  /* ---------- Отправка сообщения ---------- */

  async function sendMessage(rawText) {
    if (isSending || !session) return;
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
    const requestSettings = { apiKey: settings.apiKey, endpoint: settings.endpoint, model: settings.model };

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
      const response = await apiRequest("/api/chat", {
        body: { messages: payloadMessages, settings: requestSettings },
        signal: controller.signal,
      });

      if (response.status === 401) {
        handleUnauthorized();
        const error = new Error("unauthorized");
        error.handled = true;
        throw error;
      }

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
      if (!response.body) throw new Error("Браузер не поддерживает потоковый ответ.");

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
      if (error && error.handled) return;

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
      if (!appEl.hidden) {
        if (shouldStick) chatEl.scrollTop = chatEl.scrollHeight;
        if (window.matchMedia("(min-width: 700px) and (pointer: fine)").matches) inputEl.focus();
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

  /* ---------- Настройки: API, модели, пароль, аккаунты ---------- */

  function fillApiForm() {
    endpointInput.value = settings.endpoint;
    apiKeyInput.value = settings.apiKey;
    modelInput.value = settings.model;
    resetPasswordVisibility();
  }

  function readApiForm() {
    return {
      apiKey: apiKeyInput.value.trim(),
      endpoint: endpointInput.value.trim(),
      model: modelInput.value.trim(),
    };
  }

  function normalizeEndpointClient(raw) {
    const input = raw.trim();
    if (!input) return DEFAULT_ENDPOINT;
    let url;
    try {
      url = new URL(input);
    } catch {
      return null;
    }
    let pathname = url.pathname.replace(/\/+$/, "");
    if (/\/chat\/completions$/i.test(pathname)) {
      // Это уже полный адрес Chat Completions.
    } else if (/\/responses$/i.test(pathname)) {
      // Это уже полный адрес Responses API.
    } else {
      pathname += "/responses";
    }
    url.pathname = pathname;
    url.hash = "";
    return url.toString();
  }

  function isLocalHttpEndpoint(url) {
    const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname.toLowerCase());
    return local && url.protocol === "http:" && !API_BASE;
  }

  function validateSettings(candidate) {
    let isDefaultEndpoint = true;
    if (candidate.endpoint) {
      let url;
      try {
        url = new URL(candidate.endpoint);
      } catch {
        return "Некорректный адрес API. Пример: https://api.example.com/v1/responses";
      }
      if (url.protocol !== "https:" && !isLocalHttpEndpoint(url)) {
        return "Адрес API должен начинаться с https://.";
      }
      if (url.username || url.password) return "В адресе API не должно быть логина и пароля.";
      const normalized = normalizeEndpointClient(candidate.endpoint);
      if (!normalized) return "Некорректный адрес API.";
      isDefaultEndpoint = normalized === DEFAULT_ENDPOINT;
    }
    if (candidate.apiKey && candidate.apiKey.length < 8) return "Ключ API слишком короткий.";
    const isDefaultModel = !candidate.model || candidate.model === DEFAULT_MODEL;
    if (!candidate.apiKey && (!isDefaultEndpoint || !isDefaultModel)) {
      return "Для своего адреса API или своей модели укажите свой ключ API.";
    }
    return "";
  }

  function showStatus(element, message, state = "ok") {
    element.textContent = message || "";
    element.hidden = !message;
    if (message) element.dataset.state = state;
    else delete element.dataset.state;
  }

  function setModelsStatus(message, state = "") {
    modelsStatus.textContent = message || "";
    if (state) modelsStatus.dataset.state = state;
    else delete modelsStatus.dataset.state;
  }

  function fillModelOptions(list) {
    modelOptions.replaceChildren();
    modelSelect.replaceChildren();
    if (!list.length) {
      modelSelect.hidden = true;
      return;
    }
    for (const id of list) {
      const option = document.createElement("option");
      option.value = id;
      modelOptions.appendChild(option);

      const selectOption = document.createElement("option");
      selectOption.value = id;
      selectOption.textContent = id;
      modelSelect.appendChild(selectOption);
    }
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = `Выберите из ${list.length} найденных`;
    modelSelect.prepend(placeholder);
    modelSelect.hidden = false;
    const current = modelInput.value.trim();
    modelSelect.value = list.includes(current) ? current : "";
  }

  async function scanModels() {
    if (!session || !session.token) return;
    const candidate = readApiForm();
    const seq = ++modelsScanSeq;
    scanModelsBtn.disabled = true;
    setModelsStatus("Сканирую доступные модели…");

    try {
      const response = await apiRequest("/api/models", { body: { settings: candidate } });
      if (seq !== modelsScanSeq) return;
      if (response.status === 401) {
        handleUnauthorized();
        return;
      }
      const data = await readJsonSafe(response);
      if (!response.ok) {
        models = [];
        fillModelOptions(models);
        setModelsStatus(data.error || "Не удалось получить список моделей.", "error");
        return;
      }
      models = Array.isArray(data.models) ? data.models : [];
      if (!candidate.model && models.length) modelInput.value = models[0];
      fillModelOptions(models);
      if (models.length) {
        setModelsStatus(`Найдено моделей: ${models.length}. Выберите из списка или введите ID вручную.`, "ok");
      } else {
        setModelsStatus("Сервис не вернул список моделей. Введите ID вручную.", "warn");
      }
    } catch {
      if (seq === modelsScanSeq) setModelsStatus("Не удалось связаться с сервером для сканирования моделей.", "error");
    } finally {
      if (seq === modelsScanSeq) scanModelsBtn.disabled = false;
    }
  }

  function openSettings() {
    if (!session) return;
    fillApiForm();
    updateUserUI();
    showStatus(settingsStatus, "");
    showStatus(passwordStatus, "");
    showStatus(accountStatus, "");
    currentPasswordInput.value = "";
    newPasswordInput.value = "";
    newAccountLogin.value = "";
    newAccountPassword.value = "";
    models = [];
    fillModelOptions(models);
    setModelsStatus("");
    settingsOverlay.hidden = false;
    settingsPanel.hidden = false;
    scanModels();
  }

  function closeSettings() {
    settingsOverlay.hidden = true;
    settingsPanel.hidden = true;
    modelsScanSeq += 1;
    scanModelsBtn.disabled = false;
  }

  function resetPasswordVisibility() {
    document.querySelectorAll("[data-toggle-password]").forEach((button) => {
      const input = $(button.getAttribute("data-toggle-password"));
      if (input) input.type = "password";
      button.textContent = "Показать";
      button.setAttribute("aria-label", "Показать пароль");
    });
  }

  /* ---------- События входа ---------- */

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (loginSubmit.disabled) return;
    hideLoginError();

    const login = loginInput.value.trim();
    const password = loginPassword.value;
    if (!login || !password) {
      showLoginError("Введите логин и пароль.");
      return;
    }

    loginSubmit.disabled = true;
    loginSubmit.textContent = "Вход…";
    try {
      const response = await fetch(API_BASE + "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ login, password }),
      });
      const data = await readJsonSafe(response);
      if (!response.ok) throw new Error(data.error || "Не удалось войти.");
      session = { token: data.token, user: data.user };
      saveSession();
      loginPassword.value = "";
      enterApp();
    } catch (error) {
      showLoginError(error && error.message ? error.message : "Не удалось войти. Проверьте соединение.");
    } finally {
      loginSubmit.disabled = false;
      loginSubmit.textContent = "Войти";
    }
  });

  document.querySelectorAll("[data-toggle-password]").forEach((button) => {
    button.addEventListener("click", () => {
      const input = $(button.getAttribute("data-toggle-password"));
      if (!input) return;
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      button.textContent = show ? "Скрыть" : "Показать";
      button.setAttribute("aria-label", show ? "Скрыть пароль" : "Показать пароль");
    });
  });

  /* ---------- События чата ---------- */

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
    if (!button || isSending || !session) return;
    const prompt = button.getAttribute("data-prompt") || "";
    if (!prompt) return;
    startRun(prompt);
  });

  newChatBtn.addEventListener("click", async () => {
    if (!session) return;
    if (controller) controller.abort();
    if (currentRun) {
      try {
        await currentRun;
      } catch {
        // sendMessage сам обрабатывает ошибки.
      }
    }
    if (!session) return;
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

  /* ---------- События настроек ---------- */

  openSettingsBtn.addEventListener("click", openSettings);
  settingsCloseBtn.addEventListener("click", closeSettings);
  settingsOverlay.addEventListener("click", closeSettings);

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !settingsPanel.hidden) closeSettings();
  });

  logoutBtn.addEventListener("click", async () => {
    if (!session || logoutBtn.disabled) return;
    logoutBtn.disabled = true;
    const token = session.token;
    if (controller) controller.abort();
    if (currentRun) {
      try {
        await currentRun;
      } catch {
        // Старый запрос уже завершён или прерван.
      }
    }
    try {
      await fetch(API_BASE + "/api/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: "{}",
      });
    } catch {
      // Даже без сети выходим локально.
    }
    logoutBtn.disabled = false;
    clearSession();
    resetAppState();
    showAuth();
  });

  apiForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const candidate = readApiForm();
    const error = validateSettings(candidate);
    if (error) {
      showStatus(settingsStatus, error, "error");
      return;
    }
    settings = candidate;
    saveSettings();
    updateBrandTitle();
    showStatus(settingsStatus, "Настройки сохранены. Они действуют для следующих сообщений.", "ok");
  });

  resetSettingsBtn.addEventListener("click", () => {
    settings = emptySettings();
    saveSettings();
    fillApiForm();
    updateBrandTitle();
    models = [];
    fillModelOptions(models);
    showStatus(settingsStatus, "Восстановлены настройки по умолчанию.", "ok");
    scanModels();
  });

  scanModelsBtn.addEventListener("click", scanModels);
  apiKeyInput.addEventListener("change", scanModels);
  endpointInput.addEventListener("change", scanModels);

  modelSelect.addEventListener("change", () => {
    if (modelSelect.value) modelInput.value = modelSelect.value;
  });

  modelInput.addEventListener("input", () => {
    const current = modelInput.value.trim();
    modelSelect.value = models.includes(current) ? current : "";
  });

  passwordForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!session || changePasswordBtn.disabled) return;
    showStatus(passwordStatus, "");
    const currentPassword = currentPasswordInput.value;
    const newPassword = newPasswordInput.value;
    if (!currentPassword) {
      showStatus(passwordStatus, "Введите текущий пароль.", "error");
      return;
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      showStatus(passwordStatus, "Новый пароль должен быть от 8 до 128 символов.", "error");
      return;
    }
    changePasswordBtn.disabled = true;
    try {
      const response = await apiRequest("/api/auth/password", { body: { currentPassword, newPassword } });
      if (response.status === 401) {
        handleUnauthorized();
        return;
      }
      const data = await readJsonSafe(response);
      if (!response.ok) {
        showStatus(passwordStatus, data.error || "Не удалось сменить пароль.", "error");
        return;
      }
      currentPasswordInput.value = "";
      newPasswordInput.value = "";
      showStatus(passwordStatus, "Пароль изменён. Другие устройства вышли из аккаунта.", "ok");
    } catch {
      showStatus(passwordStatus, "Не удалось связаться с сервером. Попробуйте ещё раз.", "error");
    } finally {
      changePasswordBtn.disabled = false;
    }
  });

  accountForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!session || createAccountBtn.disabled) return;
    showStatus(accountStatus, "");
    const login = newAccountLogin.value.trim().toLowerCase();
    const password = newAccountPassword.value;
    if (!/^[a-z0-9._-]{3,32}$/.test(login)) {
      showStatus(accountStatus, "Логин: 3–32 символа. Можно латиницу, цифры, точку, дефис и подчёркивание.", "error");
      return;
    }
    if (password.length < 8 || password.length > 128) {
      showStatus(accountStatus, "Пароль должен быть от 8 до 128 символов.", "error");
      return;
    }
    createAccountBtn.disabled = true;
    try {
      const response = await apiRequest("/api/accounts", { body: { login, password } });
      if (response.status === 401) {
        handleUnauthorized();
        return;
      }
      const data = await readJsonSafe(response);
      if (!response.ok) {
        showStatus(accountStatus, data.error || "Не удалось создать аккаунт.", "error");
        return;
      }
      newAccountLogin.value = "";
      newAccountPassword.value = "";
      showStatus(accountStatus, `Аккаунт «${data.account.login}» создан. Теперь можно войти под ним.`, "ok");
    } catch {
      showStatus(accountStatus, "Не удалось связаться с сервером. Попробуйте ещё раз.", "error");
    } finally {
      createAccountBtn.disabled = false;
    }
  });

  /* ---------- Старт ---------- */

  async function init() {
    const saved = loadSession();
    if (!saved) {
      showAuth();
      return;
    }
    session = saved;
    try {
      const response = await apiRequest("/api/auth/me", { method: "GET" });
      if (response.status === 401) {
        clearSession();
        showAuth("Сессия истекла. Войдите снова.");
        return;
      }
      if (!response.ok) throw new Error("server");
      const data = await readJsonSafe(response);
      if (!data.user) throw new Error("bad");
      session = { token: saved.token, user: { login: data.user.login, role: data.user.role || "user" } };
      saveSession();
      enterApp();
    } catch {
      clearSession();
      showAuth("Не удалось проверить вход. Проверьте соединение и войдите снова.");
    }
  }

  init();
})();
