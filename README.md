# balapan-bot

Telegram-бот «Балапан» на Cloudflare Worker. Telegram сам присылает сообщения на адрес Worker (webhook).

## Секреты

В репозитории нет ни токена, ни пароля webhook. Оба добавлены секретами в Cloudflare:
dash.cloudflare.com → Workers & Pages → `my-bot` → Settings → Variables and Secrets.

| Секрет | Что это |
|---|---|
| `BOT_TOKEN` | токен бота от @BotFather |
| `WEBHOOK_SECRET` | придуманный пароль (латиница, цифры, `_` и `-`), Telegram присылает его в заголовке каждого запроса |

Для локального запуска секреты лежат в `.dev.vars` (в `.gitignore`).

## Подключение webhook

После деплоя и добавления секретов один раз открыть `https://<адрес-worker>/setup`.

## Деплой

Workers Builds: каждый push в `main` публикует новую версию (Deployments).

## Проверка типов

```sh
npm install
npm run check
```
