# gpt-sol-chat

Чат на русском с моделью GPT-6.1 Sol: Node-сервер с потоковым прокси, страница и Worker для публикации.

## Файлы сайта

Файлы лежат в папке `docs` и открыты всем по ссылке `https://drenergo.github.io/gpt-sol-chat/<имя>`. Например, `docs/empty.txt` — это `https://drenergo.github.io/gpt-sol-chat/empty.txt`.

Список файлов для страницы и для бота — `docs/files.json`:

```json
{
  "files": [
    { "name": "empty.txt", "title": "Пустой файл", "description": "Проверочный файл.", "size": 0 }
  ]
}
```

Бот получает этот список в системной инструкции и даёт ссылки только на файлы из него. Ссылки в ответах бота кликабельны, а ссылки на файлы из списка показываются карточкой.

Чтобы добавить файл вручную, положите его в `docs` и допишите строку в `docs/files.json`.

## Загрузка файлов с сайта

Владелец может загрузить файл через кнопку «Файлы» на странице (до 1 МБ). Имя файла: латиница, цифры, точка, дефис, подчёркивание. Файлы `.html`, `.htm`, `.xhtml`, `.svg` и `.xml` загружать нельзя.

- Локальный сервер (`npm start`) пишет файл прямо в `docs` и обновляет `docs/files.json`.
- Cloudflare Worker коммитит файл и `docs/files.json` в GitHub. Нужны секреты: `GITHUB_TOKEN` (токен GitHub с правом Contents: Read and write), `GITHUB_REPO` (по умолчанию `Drenergo/gpt-sol-chat`), `GITHUB_BRANCH` (по умолчанию `main`). Необязательный `SITE_URL` задаёт адрес сайта для ссылок (по умолчанию `https://drenergo.github.io/gpt-sol-chat/`).
