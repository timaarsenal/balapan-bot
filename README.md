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

## Настройки чата (Workers KV `CITY_KV`)

Бот помнит настройки каждого чата: ключ в KV — id чата, значение — один JSON (`interface ChatSettings` в `src/bot.ts`).

| Команда | Что делает |
|---|---|
| `/city Астана` | запоминает город для погоды (проверяет, что он существует) |
| `/country KZ` | страна (код из двух букв): помогает не путать одинаковые города |
| `/name Амир` | имя малыша: бот обращается по имени |
| `/birth 14.03.2025` | дата рождения: возраст растёт сам |
| `/units celsius` или `/units fahrenheit` | градусы в погоде |
| `/settings` | показывает всё, что бот помнит |

Если в KV лежит что-то неправильное (не JSON, нет поля `city`), бот не падает: для погоды отвечает «Напиши /city и свой город».

## Подключение webhook

После деплоя и добавления секретов один раз открыть `https://<адрес-worker>/setup`.

## Деплой

Workers Builds: каждый push в `main` публикует новую версию (Deployments).

## Проверка типов

```sh
npm install
npm run check
```
