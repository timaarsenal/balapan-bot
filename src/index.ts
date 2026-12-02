
import { DurableObject } from "cloudflare:workers";
import { callTelegram, configure, errorText, handleUpdate, type ChatState, type Timer, type TgUpdate, type TgUser } from "./bot.ts";


export class ChatStore extends DurableObject<Env> {
  load(): Promise<ChatState | undefined> {
    return this.ctx.storage.get<ChatState>("state");
  }

  async save(state: ChatState): Promise<void> {
    await this.ctx.storage.put("state", state);
  }

  async startTimer(timer: Timer): Promise<void> {
    await this.ctx.storage.put("timer", timer);
    await this.ctx.storage.setAlarm(Date.now() + timer.minutes * 60_000);
  }

  async alarm(): Promise<void> {
    const timer = await this.ctx.storage.get<Timer>("timer");
    const token = this.env.BOT_TOKEN?.trim();
    if (!timer || !token) {
      return;
    }
    await this.ctx.storage.delete("timer");
    await callTelegram(token, "sendMessage", {
      chat_id: timer.chatId,
      text: `⏰ ${timer.minutes} мин прошло! Как прошло «${timer.title}»?`,
      reply_markup: { inline_keyboard: [[{ text: "✅ Сделали", callback_data: `done:${timer.activityId}` }]] },
    });
  }
}

function isFromTelegram(request: Request, secret: string): boolean {
  const received = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!received) {
    return false;
  }
  const encoder = new TextEncoder();
  const expected = encoder.encode(secret);
  const actual = encoder.encode(received);
  return actual.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(actual, expected);
}

async function setup(token: string, secret: string, origin: string): Promise<Response> {
  const url = `${origin}/webhook`;
  try {
    await callTelegram(token, "setWebhook", {
      url,
      secret_token: secret,
      allowed_updates: ["message", "callback_query"],
    });
    const me = await callTelegram<TgUser>(token, "getMe");
    return text(`Webhook подключён: ${url}\nНапишите боту @${me.username ?? me.first_name} команду /start`);
  } catch (error) {
    return text(`Не получилось подключить webhook: ${errorText(error)}. Проверьте секрет BOT_TOKEN.`, 502);
  }
}

function text(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname, origin } = new URL(request.url);
    const token = env.BOT_TOKEN?.trim();
    const secret = env.WEBHOOK_SECRET?.trim();

    if (request.method === "GET" && pathname === "/") {
      return text(
        token && secret
          ? "my-bot работает. Секреты BOT_TOKEN и WEBHOOK_SECRET добавлены."
          : "my-bot работает, но не хватает секрета BOT_TOKEN или WEBHOOK_SECRET.",
      );
    }

    const isSetup = request.method === "GET" && pathname === "/setup";
    const isWebhook = request.method === "POST" && pathname === "/webhook";
    if (!isSetup && !isWebhook) {
      return text("Not found", 404);
    }
    if (!token || !secret) {
      return text("Секреты BOT_TOKEN и WEBHOOK_SECRET должны быть добавлены в dash.cloudflare.com.", 503);
    }
    if (isSetup) {
      return setup(token, secret, origin);
    }

    if (!isFromTelegram(request, secret)) {
      return text("Unauthorized", 401);
    }

    const update = await request.json<TgUpdate>();
    configure(token, env.CHATS);
    ctx.waitUntil(
      handleUpdate(update).catch((error: unknown) => {
        console.error("Ошибка обработки:", errorText(error));
      }),
    );
    return text("ok");
  },
} satisfies ExportedHandler<Env>;
