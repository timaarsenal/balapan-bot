// Комментарии к этому файлу написал Claude (ИИ) по просьбе автора; автор сообщил об этом учителю.
// Берём класс DurableObject: это «мини-хранилище», которое Cloudflare выдаёт на каждый чат отдельно
import { DurableObject } from "cloudflare:workers";
// Берём из bot.ts готовые функции и типы: отправка запросов в Telegram, настройка, обработка сообщений и формы данных
import { callTelegram, configure, errorText, handleUpdate, type ChatState, type Timer, type TgUpdate, type TgUser } from "./bot.ts";

// Класс-хранилище одного чата: тут лежит возраст малыша, прогресс и таймер; export нужен, чтобы Cloudflare его нашёл
export class ChatStore extends DurableObject<Env> {
  // Метод «достать данные чата»; может вернуть пустоту, если чат ещё ничего не сохранял
  load(): Promise<ChatState | undefined> {
    // Читаем из хранилища запись по ключу "state"
    return this.ctx.storage.get<ChatState>("state");
  }

  // Метод «сохранить данные чата»; async, потому что запись идёт не мгновенно
  async save(state: ChatState): Promise<void> {
    // Кладём данные в хранилище под ключом "state" и ждём, пока запишется
    await this.ctx.storage.put("state", state);
  }

  // Метод «запустить таймер» (напоминание после занятия)
  async startTimer(timer: Timer): Promise<void> {
    // Запоминаем, что за таймер запущен
    await this.ctx.storage.put("timer", timer);
    // Ставим будильник: сейчас + минуты таймера, умноженные на 60 000 миллисекунд в минуте
    await this.ctx.storage.setAlarm(Date.now() + timer.minutes * 60_000);
  }

  // Cloudflare сам вызовет этот метод, когда сработает будильник
  async alarm(): Promise<void> {
    // Достаём из хранилища таймер, который мы запомнили
    const timer = await this.ctx.storage.get<Timer>("timer");
    // Берём токен бота из секретов и убираем лишние пробелы по краям
    const token = this.env.BOT_TOKEN?.trim();
    // Если таймера или токена нет, делать нечего
    if (!timer || !token) {
      // Выходим из метода, ничего не отправляя
      return;
    }
    // Удаляем таймер, чтобы напоминание не пришло дважды
    await this.ctx.storage.delete("timer");
    // Просим Telegram отправить сообщение в чат
    await callTelegram(token, "sendMessage", {
      // В какой чат писать
      chat_id: timer.chatId,
      // Текст напоминания с количеством минут и названием занятия
      text: `⏰ ${timer.minutes} мин прошло! Как прошло «${timer.title}»?`,
      // Под сообщением показываем кнопку «Сделали»; в callback_data спрятан id занятия, чтобы бот понял, какое занятие отмечено
      reply_markup: { inline_keyboard: [[{ text: "✅ Сделали", callback_data: `done:${timer.activityId}` }]] },
    });
  }
}

// Проверяем, что запрос пришёл именно от Telegram, а не от случайного человека
function isFromTelegram(request: Request, secret: string): boolean {
  // Telegram кладёт наш пароль в этот заголовок каждого запроса
  const received = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  // Если заголовка вообще нет
  if (!received) {
    // то это не Telegram
    return false;
  }
  // Кодировщик превращает текст в байты, чтобы сравнивать пароли побайтно
  const encoder = new TextEncoder();
  // Байты нашего настоящего пароля (WEBHOOK_SECRET)
  const expected = encoder.encode(secret);
  // Байты пароля, который прислали в запросе
  const actual = encoder.encode(received);
  // Сначала сверяем длину, потом сравниваем байты функцией, которая работает одинаково долго при любом ответе (так пароль нельзя подобрать по времени ответа)
  return actual.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(actual, expected);
}

// Подключаем webhook: говорим Telegram, куда присылать сообщения
async function setup(token: string, secret: string, origin: string): Promise<Response> {
  // Адрес нашего Worker плюс /webhook: именно сюда Telegram будет стучаться
  const url = `${origin}/webhook`;
  // try нужен, чтобы поймать ошибку, если Telegram не принял запрос
  try {
    // Вызываем метод Telegram setWebhook
    await callTelegram(token, "setWebhook", {
      // Адрес, куда присылать сообщения
      url,
      // Пароль, который Telegram будет добавлять в заголовок каждого запроса
      secret_token: secret,
      // Нужны только обычные сообщения и нажатия на кнопки, остальное нам не интересно
      allowed_updates: ["message", "callback_query"],
    });
    // Спрашиваем у Telegram, как зовут нашего бота
    const me = await callTelegram<TgUser>(token, "getMe");
    // Отвечаем текстом: webhook подключён, и показываем имя бота (если username нет, берём имя)
    return text(`Webhook подключён: ${url}\nНапишите боту @${me.username ?? me.first_name} команду /start`);
  // Если что-то пошло не так
  } catch (error) {
    // Отвечаем ошибкой 502 и подсказкой проверить токен
    return text(`Не получилось подключить webhook: ${errorText(error)}. Проверьте секрет BOT_TOKEN.`, 502);
  }
}

// Короткая помощница: делает ответ из обычного текста (по умолчанию статус 200 = «всё хорошо»)
function text(body: string, status = 200): Response {
  // Возвращаем ответ с текстом, статусом и пометкой, что это простой текст в кодировке UTF-8
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

// Это главный экспорт Worker: Cloudflare вызывает fetch на каждый входящий запрос
export default {
  // request — что пришло, env — секреты и хранилище, ctx — управление работой после ответа
  async fetch(request, env, ctx): Promise<Response> {
    // Из адреса запроса достаём путь (например /setup) и адрес самого Worker
    const { pathname, origin } = new URL(request.url);
    // Токен бота из секретов без лишних пробелов
    const token = env.BOT_TOKEN?.trim();
    // Пароль webhook из секретов без лишних пробелов
    const secret = env.WEBHOOK_SECRET?.trim();

    // Если открыли главную страницу браузером (GET на /)
    if (request.method === "GET" && pathname === "/") {
      // Отвечаем текстом
      return text(
        // Если оба секрета на месте
        token && secret
          // то пишем, что всё хорошо
          ? "my-bot работает. Секреты BOT_TOKEN и WEBHOOK_SECRET добавлены."
          // иначе говорим, чего не хватает
          : "my-bot работает, но не хватает секрета BOT_TOKEN или WEBHOOK_SECRET.",
      );
    }

    // Это запрос на подключение webhook? (GET на /setup)
    const isSetup = request.method === "GET" && pathname === "/setup";
    // Это сообщение от Telegram? (POST на /webhook)
    const isWebhook = request.method === "POST" && pathname === "/webhook";
    // Если запрос не подходит ни под один из двух адресов
    if (!isSetup && !isWebhook) {
      // отвечаем «не найдено», статус 404
      return text("Not found", 404);
    }
    // Если не хватает токена или пароля
    if (!token || !secret) {
      // отвечаем 503 («сервис пока не готов») и просим добавить секреты
      return text("Секреты BOT_TOKEN и WEBHOOK_SECRET должны быть добавлены в dash.cloudflare.com.", 503);
    }
    // Если это запрос на подключение webhook
    if (isSetup) {
      // выполняем подключение и отдаём его результат
      return setup(token, secret, origin);
    }

    // Дальше только сообщения от Telegram; проверяем пароль в заголовке
    if (!isFromTelegram(request, secret)) {
      // Пароль не совпал: отвечаем 401 «нет доступа»
      return text("Unauthorized", 401);
    }

    // Читаем тело запроса: это update, то есть что именно сделал пользователь (написал, нажал кнопку)
    const update = await request.json<TgUpdate>();
    // Передаём боту токен и хранилище чатов (Durable Object)
    configure(token, env.CHATS);
    // Просим Cloudflare доделать работу уже после того, как мы ответили Telegram
    ctx.waitUntil(
      // Обрабатываем сообщение; .catch ловит ошибку, чтобы Worker не упал
      handleUpdate(update).catch((error: unknown) => {
        // Пишем ошибку в логи, потом её видно в Observability
        console.error("Ошибка обработки:", errorText(error));
      }),
    );
    // Сразу отвечаем Telegram «ok», иначе он будет ждать, пока бот сходит за погодой и занятиями
    return text("ok");
  },
  // satisfies проверяет, что объект подходит под тип ExportedHandler, но не меняет его тип
} satisfies ExportedHandler<Env>;
