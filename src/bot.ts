// Логика Балапан-бота: что ответить на сообщение или нажатие кнопки.
// Та же логика, что в боте из ДЗ (src/balapan-bot.ts), но без бесконечного цикла getUpdates:
// сообщения теперь приносит webhook (см. index.ts).
//
// Где какой Promise (ищи метки [1]...[8]):
//  [1] new Promise              — timeout(): таймер-«проигрыш» для погоды
//  [2] .then / .catch / .finally — «🎯 Занятие»: возраст → библиотека → случайное занятие
//  [3] async / await + try/catch — «🌤 Можно гулять?», «⏱ Есть 5 минут?», квиз
//  [4] Promise.all              — библиотека: 3 файла занятий одновременно, нужны ВСЕ
//  [5] Promise.allSettled       — «📋 План на сегодня»: занятия обязательны, погода — по возможности
//  [6] Promise.race             — погода для плана должна успеть за 3 секунды
//  [7] Promise.any              — каждый файл данных качаем с двух зеркал, берём первое успешное
//  [8] Promise.resolve / reject — кэш библиотеки; requireAge(): нет возраста → сразу reject

import type { ChatStore } from "./index.ts";

// ===== Типы Telegram (только нужные поля) =====

export interface TgUser {
  id: number;
  first_name: string;
  username?: string;
}

export interface TgMessage {
  message_id: number;
  chat: { id: number };
  from?: TgUser;
  text?: string;
  location?: { latitude: number; longitude: number };
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

interface TgResponse<T> {
  ok: boolean;
  result: T;
  description?: string;
}

// ===== Типы данных Балапана =====

type Category = "speech" | "gross_motor" | "fine_motor" | "creative_sensory" | "emotions_social";
type Lang = "ru" | "kz";
type QuickPlace = "home" | "kitchen" | "car" | "bath";
type WeatherReason = "cold" | "hot" | "rain" | "snow";

interface LocalizedText {
  title: string;
  why: string;
  steps: string[];
  materials: string[];
}

interface LibraryActivity {
  id: string;
  category: Category;
  duration_min: number;
  age_min_months?: number;
  age_max_months?: number;
  outdoor?: boolean;
  place?: QuickPlace;
  ru: LocalizedText;
  kz: LocalizedText;
}

interface Library {
  activities: LibraryActivity[];
  quick: LibraryActivity[];
  infant: LibraryActivity[];
}

interface Milestone {
  id: string;
  age_months: number;
  area: string;
  ru: string;
  kz: string;
  isRedFlag: boolean;
  discuss_after_months: number;
}

interface MilestonesFile {
  items: Milestone[];
}

interface DayWeather {
  now: number;
  min: number;
  max: number;
  code: number;
}

interface OpenMeteoResponse {
  current: { temperature_2m: number; weather_code: number };
  daily: { temperature_2m_min: number[]; temperature_2m_max: number[] };
}

interface Point {
  name: string;
  latitude: number;
  longitude: number;
}

// ===== Состояние чата (хранится в Durable Object ChatStore) =====

interface Quiz {
  items: Milestone[];
  index: number;
  notYet: Milestone[];
}

export interface ChatState {
  months: number | null;
  lang: Lang;
  doneByCategory: Partial<Record<Category, number>>;
  minutesTogether: number;
  quiz: Quiz | null;
}

export interface Timer {
  chatId: number;
  activityId: string;
  title: string;
  minutes: number;
}

// ===== Настройки =====

const DATA_MIRRORS = [
  "https://raw.githubusercontent.com/timaarsenal/little-moments-growth-guide/main/src/data/",
  "https://cdn.jsdelivr.net/gh/timaarsenal/little-moments-growth-guide@main/src/data/",
];

const ASTANA: Point = { name: "Астана", latitude: 51.1694, longitude: 71.4491 };

// Правила погоды — как в src/lib/weather.ts приложения Балапан
const COLD_LIMIT = -15;
const HOT_LIMIT = 32;
const HEAVY_RAIN = new Set([65, 67, 82, 95, 96, 99]);
const HEAVY_SNOW = new Set([75, 86]);
const HOME_GAME_ID = "gm-02";

const CATEGORY_RU: Record<Category, string> = {
  speech: "Речь",
  gross_motor: "Крупная моторика",
  fine_motor: "Мелкая моторика",
  creative_sensory: "Творчество и сенсорика",
  emotions_social: "Эмоции и общение",
};

const PLACE_RU: Record<QuickPlace, string> = {
  home: "🏠 Дома",
  kitchen: "🍳 Кухня",
  car: "🚗 Машина",
  bath: "🛁 Ванная",
};

const AREA_RU: Record<string, string> = {
  social: "Общение и эмоции",
  language: "Речь и понимание",
  cognitive: "Мышление",
  movement: "Движение",
};

const REASON_RU: Record<WeatherReason, string> = {
  cold: "сильный мороз",
  hot: "сильная жара",
  rain: "ливень или гроза",
  snow: "сильный снег или метель",
};

const WEATHER_TEXT: Record<number, string> = {
  0: "ясно",
  1: "почти ясно",
  2: "переменная облачность",
  3: "пасмурно",
  45: "туман",
  51: "лёгкая морось",
  53: "морось",
  61: "небольшой дождь",
  63: "дождь",
  65: "сильный дождь",
  71: "небольшой снег",
  73: "снег",
  75: "сильный снег",
  80: "ливень",
  86: "сильный снегопад",
  95: "гроза",
};

const MENU = {
  keyboard: [
    [{ text: "🎯 Занятие" }, { text: "⏱ Есть 5 минут?" }],
    [{ text: "📋 План на сегодня" }, { text: "🌤 Можно гулять?" }],
    [{ text: "🧩 Этапы развития" }, { text: "📊 Прогресс" }],
    [{ text: "📍 Погода у меня", request_location: true }, { text: "🇰🇿 Қазақша / Русский" }],
  ],
  resize_keyboard: true,
};

// ===== Подключение к Telegram и хранилищу (задаётся из index.ts на каждый запрос) =====

let botToken = "";
let chatStores: DurableObjectNamespace<ChatStore> | null = null;
let cityKv: KVNamespace | null = null;

export function configure(token: string, stores: DurableObjectNamespace<ChatStore>, kv: KVNamespace): void {
  botToken = token;
  chatStores = stores;
  cityKv = kv;
}

function store(chatId: number): DurableObjectStub<ChatStore> {
  if (!chatStores) {
    throw new Error("Хранилище чатов не подключено");
  }
  return chatStores.getByName(String(chatId));
}

// ===== [1] new Promise: превращаем setTimeout в Promise =====

function timeout(ms: number, what: string): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error(`${what} не успела за ${ms / 1000} с`)), ms);
  });
}

// ===== Общие помощники =====

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${new URL(url).hostname} ответил ${response.status}`);
  }
  return (await response.json()) as T;
}

// Любой метод Telegram Bot API. Токен передаётся явно: так его может вызвать и будильник в ChatStore.
export async function callTelegram<T>(token: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const data = (await response.json()) as TgResponse<T>;
  if (!data.ok) {
    throw new Error(`Telegram ${method}: ${data.description ?? "неизвестная ошибка"}`);
  }
  return data.result;
}

function tg<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return callTelegram<T>(botToken, method, params);
}

async function send(chatId: number, text: string, extra: Record<string, unknown> = {}): Promise<void> {
  await tg("sendMessage", { chat_id: chatId, text, ...extra });
}

function typing(chatId: number): Promise<unknown> {
  return tg("sendChatAction", { chat_id: chatId, action: "typing" });
}

function pickRandom<T>(list: T[], emptyMessage: string): T {
  const item = list[Math.floor(Math.random() * list.length)];
  if (item === undefined) {
    throw new Error(emptyMessage);
  }
  return item;
}

function formatTemp(n: number, units: Units = "celsius"): string {
  const value = units === "fahrenheit" ? (n * 9) / 5 + 32 : n;
  const r = Math.round(value);
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${Math.abs(r)} ${units === "fahrenheit" ? "°F" : "°C"}`;
}

function ageInMonths(birthISO: string, todayISO: string): number {
  const [by, bm, bd] = birthISO.split("-").map(Number);
  const [ty, tm, td] = todayISO.split("-").map(Number);
  if (!by || !bm || !bd || !ty || !tm || !td) return 0;
  let months = (ty - by) * 12 + (tm - bm);
  if (td < bd) months -= 1;
  return Math.max(0, months);
}

function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

// ===== Состояние чатов: загружаем из ChatStore в начале и сохраняем в конце =====

const chats = new Map<number, ChatState>();

function newState(): ChatState {
  return { months: null, lang: "ru", doneByCategory: {}, minutesTogether: 0, quiz: null };
}

function getState(chatId: number): ChatState {
  let state = chats.get(chatId);
  if (!state) {
    state = newState();
    chats.set(chatId, state);
  }
  return state;
}

async function loadState(chatId: number): Promise<void> {
  const saved = (await store(chatId).load()) as ChatState | undefined;
  chats.set(chatId, saved ?? newState());
}

async function saveState(chatId: number): Promise<void> {
  const state = chats.get(chatId);
  if (state) {
    await store(chatId).save(state);
  }
}

// [8] Promise.resolve / Promise.reject: сразу готовый Promise, без ожидания
function requireAge(state: ChatState): Promise<number> {
  if (state.months === null) {
    return Promise.reject(new Error("Сначала напиши, сколько месяцев малышу: числом (26) или датой рождения (15.09.2024)."));
  }
  return Promise.resolve(state.months);
}

// ===== Загрузка данных приложения Балапан =====

// [7] Promise.any: один и тот же файл у двух зеркал, побеждает первое успешное
function fetchData<T>(file: string): Promise<T> {
  return Promise.any(DATA_MIRRORS.map((base) => getJson<T>(base + file))).catch((error: unknown) => {
    const count = error instanceof AggregateError ? error.errors.length : 0;
    throw new Error(`не удалось скачать ${file}: упали все ${count} зеркала`);
  });
}

// [4] Promise.all + [8] Promise.resolve (кэш)
let libraryCache: Library | null = null;

function getLibrary(): Promise<Library> {
  if (libraryCache) {
    return Promise.resolve(libraryCache);
  }
  return Promise.all([
    fetchData<LibraryActivity[]>("activities.json"),
    fetchData<LibraryActivity[]>("quick-activities.json"),
    fetchData<LibraryActivity[]>("infant-activities.json"),
  ]).then(([activities, quick, infant]) => {
    libraryCache = { activities, quick, infant };
    return libraryCache;
  });
}

let milestonesCache: Milestone[] | null = null;

function getMilestones(): Promise<Milestone[]> {
  if (milestonesCache) {
    return Promise.resolve(milestonesCache);
  }
  return fetchData<MilestonesFile>("milestones.json").then((file) => {
    milestonesCache = file.items;
    return file.items;
  });
}

function findActivity(lib: Library, id: string): LibraryActivity | undefined {
  return [...lib.activities, ...lib.quick, ...lib.infant].find((a) => a.id === id);
}

function forAge(lib: Library, months: number): LibraryActivity[] {
  if (months < 12) {
    return lib.infant;
  }
  return [...lib.activities, ...lib.quick].filter(
    (a) => (a.age_min_months ?? 0) <= months && months <= (a.age_max_months ?? 36),
  );
}

// [3] async/await: погода на день
async function getDayWeather(point: Point): Promise<DayWeather> {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${point.latitude}&longitude=${point.longitude}` +
    `&current=temperature_2m,weather_code&daily=temperature_2m_min,temperature_2m_max&timezone=auto&forecast_days=1`;
  const data = await getJson<OpenMeteoResponse>(url);
  const min = data.daily.temperature_2m_min[0];
  const max = data.daily.temperature_2m_max[0];
  if (min === undefined || max === undefined) {
    throw new Error("Open-Meteo не прислал прогноз на день");
  }
  return { now: data.current.temperature_2m, min, max, code: data.current.weather_code };
}

// [6] Promise.race: погода против таймера
function getWeatherFast(point: Point, ms: number = 3000): Promise<DayWeather> {
  return Promise.race([getDayWeather(point), timeout(ms, "Погода")]);
}

function weatherReason(w: DayWeather): WeatherReason | null {
  if (w.min < COLD_LIMIT) return "cold";
  if (w.max > HOT_LIMIT) return "hot";
  if (HEAVY_SNOW.has(w.code)) return "snow";
  if (HEAVY_RAIN.has(w.code)) return "rain";
  return null;
}

// ===== Как показываем занятие =====

function activityText(a: LibraryActivity, lang: Lang): string {
  const t = a[lang];
  const lines = [
    `🐣 ${t.title}`,
    `${CATEGORY_RU[a.category]} · ${a.duration_min} мин`,
    "",
    `💡 ${t.why}`,
    "",
    ...t.steps.map((step, i) => `${i + 1}. ${step}`),
  ];
  if (t.materials.length > 0) {
    lines.push("", `🧺 ${t.materials.join(", ")}`);
  }
  return lines.join("\n");
}

function activityButtons(a: LibraryActivity): Record<string, unknown> {
  return {
    inline_keyboard: [
      [
        { text: "✅ Сделали", callback_data: `done:${a.id}` },
        { text: `▶️ Таймер ${a.duration_min} мин`, callback_data: `timer:${a.id}` },
      ],
      [{ text: "🔄 Другое занятие", callback_data: "another" }],
    ],
  };
}

function sendActivity(chatId: number, a: LibraryActivity, note: string = ""): Promise<void> {
  const state = getState(chatId);
  const text = note ? `${note}\n\n${activityText(a, state.lang)}` : activityText(a, state.lang);
  return send(chatId, text, { reply_markup: activityButtons(a) });
}

// ===== Действия бота =====

async function sendWelcome(chatId: number, name: string): Promise<void> {
  await send(
    chatId,
    `Привет, ${name}! 👋 Я Балапан-бот 🐣\n` +
      "Подбираю короткие развивающие занятия для малыша 0–3 лет — в те минуты, которые у вас уже есть.",
    { reply_markup: MENU },
  );
  await send(chatId, "Сколько месяцев малышу? Нажми кнопку или напиши число / дату рождения.", {
    reply_markup: {
      inline_keyboard: [
        [6, 12, 18].map((m) => ({ text: `${m} мес`, callback_data: `age:${m}` })),
        [24, 30, 36].map((m) => ({ text: `${m} мес`, callback_data: `age:${m}` })),
      ],
    },
  });
}

async function setAge(chatId: number, months: number): Promise<void> {
  getState(chatId).months = months;
  // Возраст, указанный вручную, важнее даты рождения: убираем её, иначе она перезапишет число при следующем сообщении
  let note = "";
  try {
    if ((await loadSettings(chatId)).birthDate) {
      await saveSettings(chatId, { birthDate: undefined });
      note = " Дату рождения убрал: возраст теперь указан вручную.";
    }
  } catch (error) {
    console.error("Не удалось убрать дату рождения:", errorText(error));
  }
  const hint = months < 12 ? "Покажу занятия для самых маленьких." : "Жми «🎯 Занятие» или «📋 План на сегодня».";
  return send(chatId, `Запомнил: ${months} мес. ${hint}${note}`, { reply_markup: MENU });
}

// [2] Цепочка .then → .then → .catch → .finally («матрёшка»: внутри первого .then ещё один Promise)
function sendRandomActivity(chatId: number): Promise<void> {
  const state = getState(chatId);
  return requireAge(state)
    .then((months) => getLibrary().then((lib) => pickRandom(forAge(lib, months), "Для этого возраста занятий пока нет.")))
    .then((activity) => sendActivity(chatId, activity))
    .catch((error: unknown) => send(chatId, `🐣 ${errorText(error)}`))
    .finally(() => console.log(`[занятие] чат ${chatId}`));
}

function askPlace(chatId: number): Promise<void> {
  const places: QuickPlace[] = ["home", "kitchen", "car", "bath"];
  return send(chatId, "⏱ Есть 5 минут? Где вы сейчас?", {
    reply_markup: {
      inline_keyboard: [places.slice(0, 2), places.slice(2)].map((row) =>
        row.map((place) => ({ text: PLACE_RU[place], callback_data: `place:${place}` })),
      ),
    },
  });
}

// [3] async/await + try/catch
async function sendQuickIdea(chatId: number, place: QuickPlace): Promise<void> {
  const state = getState(chatId);
  try {
    const months = await requireAge(state);
    const lib = await getLibrary();
    const options = lib.quick.filter(
      (a) => a.place === place && (a.age_min_months ?? 0) <= months && months <= (a.age_max_months ?? 36),
    );
    const activity = pickRandom(options, `Для ${months} мес. здесь занятий пока нет — попробуй «🎯 Занятие».`);
    await sendActivity(chatId, activity, `${PLACE_RU[place]} · ${activity.duration_min} мин`);
  } catch (error) {
    await send(chatId, `🐣 ${errorText(error)}`);
  }
}

// ===== Настройки чата: хранятся в Workers KV (привязка CITY_KV) =====
// Ключ — id чата, значение — один JSON, например {"city":"Астана","country":"KZ","babyName":"Амир"}

// Единицы температуры: только эти два слова считаются правильными
export type Units = "celsius" | "fahrenheit";

// Полная форма настроек одного чата; export, чтобы тип можно было взять в других файлах
export interface ChatSettings {
  // Название города, например «Астана» (для погоды обязательно)
  city: string;
  // Код страны из двух букв, например «KZ»; помогает геокодеру не путать одинаковые названия городов
  country?: string;
  // Имя малыша, чтобы бот обращался по имени
  babyName?: string;
  // В каких градусах показывать температуру; если не задано, то в Цельсиях
  units?: Units;
  // Дата рождения малыша в формате 2025-03-14; по ней возраст растёт сам
  birthDate?: string;
  // Когда настройки меняли в последний раз (время в формате ISO)
  updatedAt?: string;
}

// Сохранённые настройки: все поля необязательные, потому что человек может задать, например, имя раньше города
type SavedSettings = Partial<ChatSettings>;

// Форма ответа геокодера: список найденных городов; ? значит, что списка может не быть, если ничего не нашлось
interface GeocodingResponse {
  // У каждого найденного места есть название и координаты
  results?: { name: string; latitude: number; longitude: number }[];
}

// Название города -> координаты (геокодер Open-Meteo). null, если такого города нет; страна (если известна) сужает поиск
async function findCity(name: string, country?: string): Promise<Point | null> {
  // Если страна задана, добавляем в адрес фильтр по ней, иначе ничего не добавляем
  const countryFilter = country ? `&countryCode=${encodeURIComponent(country)}` : "";
  // Адрес запроса к геокодеру; encodeURIComponent переделывает русские буквы и пробелы так, чтобы они поместились в адрес; count=1 — нужен один лучший вариант
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=ru&format=json${countryFilter}`;
  // Идём по адресу и получаем ответ уже в виде объекта
  const data = await getJson<GeocodingResponse>(url);
  // Берём первый найденный город; ?. не даст упасть, если списка нет
  const first = data.results?.[0];
  // Если город нашёлся, возвращаем его название и координаты, иначе null («ничего не нашли»)
  return first ? { name: first.name, latitude: first.latitude, longitude: first.longitude } : null;
}

// Достаёт из памяти бота хранилище KV с настройками
function cityStore(): KVNamespace {
  // Если хранилище не передали из index.ts (configure не вызвали)
  if (!cityKv) {
    // то работать дальше нельзя: бросаем понятную ошибку
    throw new Error("Хранилище городов (CITY_KV) не подключено");
  }
  // Всё в порядке: отдаём хранилище
  return cityKv;
}

// Чистит текст: убирает пробелы по краям, обрезает по длине; если это не текст или пусто, возвращает undefined («ничего нет»)
function cleanText(value: unknown, max: number): string | undefined {
  // Если пришёл не текст
  if (typeof value !== "string") {
    // то значения нет
    return undefined;
  }
  // Убираем пробелы по краям и обрезаем до нужной длины
  const text = value.trim().slice(0, max);
  // Пустая строка тоже значит «ничего нет»
  return text === "" ? undefined : text;
}

// Проверяет, что строка — настоящая дата вида 2025-03-14 (а не 2025-02-31)
function isRealDate(value: string): boolean {
  // Сначала проверяем форму: четыре цифры, две, две
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    // не похоже на дату
    return false;
  }
  // Пробуем создать дату; Z — значит время по Гринвичу, чтобы часовой пояс не сдвигал день
  const date = new Date(`${value}T00:00:00Z`);
  // Дата настоящая, если она создалась и после обратного превращения в текст получилась та же строка
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Превращает текст из KV в настройки. Каждое поле проверяется отдельно: неправильные поля просто выбрасываются, бот не падает
function parseSettings(raw: string | null): SavedSettings {
  // Записи в KV вообще нет
  if (raw === null) {
    // значит, настроек нет
    return {};
  }
  // Значение, которое получится после JSON.parse; тип unknown — «неизвестно что», пока сами не проверим
  let data: unknown;
  // try нужен, потому что JSON.parse бросает ошибку на тексте, который не является JSON
  try {
    // Пробуем превратить текст в объект
    data = JSON.parse(raw);
  // Если это не JSON
  } catch {
    // считаем, что настроек нет
    return {};
  }
  // Нужен именно объект: не null, не число, не строка
  if (typeof data !== "object" || data === null) {
    // иначе настроек нет
    return {};
  }
  // Смотрим на объект как на «набор полей неизвестного типа»; дальше каждое поле проверяем сами
  const fields = data as Record<string, unknown>;
  // Сюда складываем только те поля, которые прошли проверку
  const result: SavedSettings = {};
  // Город: непустой текст
  const city = cleanText(fields.city, 100);
  // Если город в порядке, запоминаем его
  if (city) result.city = city;
  // Страна: текст, приведённый к заглавным буквам
  const country = cleanText(fields.country, 10)?.toUpperCase();
  // Подходит только код из двух латинских букв
  if (country && /^[A-Z]{2}$/.test(country)) result.country = country;
  // Имя малыша: непустой текст до 50 символов
  const babyName = cleanText(fields.babyName, 50);
  // Если имя в порядке, запоминаем его
  if (babyName) result.babyName = babyName;
  // Градусы: подходит только одно из двух разрешённых слов
  if (fields.units === "celsius" || fields.units === "fahrenheit") result.units = fields.units;
  // Дата рождения: подходит только настоящая дата вида 2025-03-14
  if (typeof fields.birthDate === "string" && isRealDate(fields.birthDate)) result.birthDate = fields.birthDate;
  // Время последнего изменения: любой непустой текст
  const updatedAt = cleanText(fields.updatedAt, 40);
  // Если оно есть, запоминаем
  if (updatedAt) result.updatedAt = updatedAt;
  // Отдаём только проверенные поля
  return result;
}

// ЧТЕНИЕ ИЗ KV: достаём запись по ключу — id чата, как обычный текст (если записи нет, придёт null); в объект превращаем сами в parseSettings
async function loadSettings(chatId: number): Promise<SavedSettings> {
  // Читаем и сразу разбираем
  return parseSettings(await cityStore().get(String(chatId)));
}

// ЗАПИСЬ В KV: берём старые настройки, накладываем новые поля и отмечаем время; так одна настройка не стирает остальные
async function saveSettings(chatId: number, patch: SavedSettings): Promise<SavedSettings> {
  // Склеиваем: сначала старое, поверх новое, и свежее время изменения
  const merged: SavedSettings = { ...(await loadSettings(chatId)), ...patch, updatedAt: new Date().toISOString() };
  // Кладём в KV: ключ — id чата (KV принимает только текст, поэтому String), значение — объект, превращённый в строку JSON
  await cityStore().put(String(chatId), JSON.stringify(merged));
  // Возвращаем результат, чтобы вызвавший мог им воспользоваться
  return merged;
}

// Дата 2025-03-14 -> «14.03.2025» для показа человеку
function formatDate(iso: string): string {
  // Режем строку на год, месяц, день
  const [year, month, day] = iso.split("-");
  // Собираем в привычном порядке: день.месяц.год
  return `${day}.${month}.${year}`;
}

// Разбирает дату, которую написал человек: 2025-03-14 или 14.03.2025; если не похоже, возвращает null
function parseBirthDate(text: string): string | null {
  // Убираем пробелы по краям
  const value = text.trim();
  // Если уже написано как 2025-03-14, берём как есть (если дата настоящая)
  if (isRealDate(value)) {
    // подходит
    return value;
  }
  // Пробуем форму 14.03.2025: день, месяц, год
  const dotted = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value);
  // Если форма подошла
  if (dotted) {
    // переставляем в 2025-03-14 и проверяем, что дата настоящая
    const iso = `${dotted[3]}-${dotted[2]}-${dotted[1]}`;
    // Возвращаем, если настоящая, иначе null
    return isRealDate(iso) ? iso : null;
  }
  // Ни одна форма не подошла
  return null;
}

// Слова, которые бот считает командами настроек
const SETTINGS_COMMANDS = new Set(["city", "country", "name", "birth", "units", "settings"]);

// /city Астана — проверяем, что город существует (в нужной стране), и запоминаем его
async function setCity(chatId: number, arg: string): Promise<void> {
  // Убираем пробелы по краям и обрезаем до 100 символов, чтобы в хранилище не попал огромный текст
  const name = arg.trim().slice(0, 100);
  // Если после /city ничего не написали
  if (!name) {
    // подсказываем, как писать правильно, и выходим
    return send(chatId, "Напиши город после команды, например: /city Астана");
  }
  // Достаём настройки, чтобы знать страну
  const settings = await loadSettings(chatId);
  // Спрашиваем геокодер, есть ли такой город
  const point = await findCity(name, settings.country);
  // Если такого города нет
  if (!point) {
    // говорим об этом и ничего не сохраняем
    return send(chatId, `Не нашёл город «${name}» 🤔 Проверь название и попробуй ещё раз.`);
  }
  // Сохраняем название из геокодера, чтобы «астана» стала «Астана»
  await saveSettings(chatId, { city: point.name });
  // Сообщаем человеку, что город запомнили
  await send(chatId, `📍 Запомнил город: ${point.name}. Теперь «🌤 Можно гулять?» смотрит погоду там.`);
}

// /country KZ — запоминаем страну (код из двух букв)
async function setCountry(chatId: number, arg: string): Promise<void> {
  // Приводим к заглавным буквам без пробелов
  const code = arg.trim().toUpperCase();
  // Подходит только код из двух латинских букв
  if (!/^[A-Z]{2}$/.test(code)) {
    // иначе подсказываем формат
    return send(chatId, "Напиши код страны из двух букв, например: /country KZ");
  }
  // Сохраняем страну
  await saveSettings(chatId, { country: code });
  // Сообщаем человеку
  await send(chatId, `🌍 Запомнил страну: ${code}. Города теперь ищу в ней.`);
}

// /name Амир — запоминаем имя малыша
async function setBabyName(chatId: number, arg: string): Promise<void> {
  // Чистим имя: пробелы по краям, не длиннее 50 символов
  const name = cleanText(arg, 50);
  // Если имени нет
  if (!name) {
    // подсказываем, как писать
    return send(chatId, "Напиши имя малыша после команды, например: /name Амир");
  }
  // Сохраняем имя
  await saveSettings(chatId, { babyName: name });
  // Сообщаем человеку
  await send(chatId, `👶 Запомнил имя малыша: ${name}.`);
}

// /birth 14.03.2025 — запоминаем дату рождения; по ней возраст растёт сам
async function setBirthDate(chatId: number, arg: string): Promise<void> {
  // Разбираем дату, которую написал человек
  const iso = parseBirthDate(arg);
  // Если не получилось разобрать
  if (!iso) {
    // подсказываем формат
    return send(chatId, "Напиши дату рождения малыша, например: /birth 14.03.2025");
  }
  // Считаем возраст в месяцах на сегодня
  const months = ageInMonths(iso, todayISO());
  // Дата в будущем (текст «2026-12-02» больше «2026-12-01» при сравнении строк)
  if (iso > todayISO()) {
    // такого быть не может
    return send(chatId, "Эта дата ещё не наступила 🙂 Проверь, пожалуйста.");
  }
  // Бот рассчитан на малышей до 36 месяцев
  if (months > 36) {
    // сообщаем про границу
    return send(chatId, "Балапан рассчитан на малышей от 0 до 36 месяцев 🐣");
  }
  // Сохраняем дату рождения
  await saveSettings(chatId, { birthDate: iso });
  // Обновляем возраст в состоянии чата сразу, не дожидаясь следующего сообщения
  getState(chatId).months = months;
  // Сообщаем человеку
  await send(chatId, `🎂 Запомнил дату рождения: ${formatDate(iso)}. Сейчас малышу ${months} мес., дальше возраст будет расти сам.`);
}

// /units celsius или /units fahrenheit — в каких градусах показывать температуру
async function setUnits(chatId: number, arg: string): Promise<void> {
  // Приводим к маленьким буквам без пробелов
  const value = arg.trim().toLowerCase();
  // Цельсий: подходят несколько написаний
  if (["c", "celsius", "цельсий", "°c"].includes(value)) {
    // сохраняем Цельсий
    await saveSettings(chatId, { units: "celsius" });
    // сообщаем человеку
    return send(chatId, "🌡 Буду показывать температуру в градусах Цельсия (°C).");
  }
  // Фаренгейт: подходят несколько написаний
  if (["f", "fahrenheit", "фаренгейт", "°f"].includes(value)) {
    // сохраняем Фаренгейт
    await saveSettings(chatId, { units: "fahrenheit" });
    // сообщаем человеку
    return send(chatId, "🌡 Буду показывать температуру в градусах Фаренгейта (°F).");
  }
  // Ничего не подошло: подсказываем, как писать
  return send(chatId, "Напиши /units celsius или /units fahrenheit");
}

// /settings — показываем всё, что бот помнит про этот чат
async function showSettings(chatId: number): Promise<void> {
  // Достаём настройки
  const s = await loadSettings(chatId);
  // Возраст по дате рождения (если дата есть)
  const age = s.birthDate ? ` (${ageInMonths(s.birthDate, todayISO())} мес.)` : "";
  // Собираем строки; если поля нет, показываем, какой командой его задать
  const lines = [
    "⚙️ Настройки чата",
    `📍 Город: ${s.city ?? "не задан — /city Астана"}`,
    `🌍 Страна: ${s.country ?? "не задана — /country KZ"}`,
    `👶 Малыш: ${s.babyName ?? "не задано — /name Амир"}`,
    `🎂 Дата рождения: ${s.birthDate ? formatDate(s.birthDate) + age : "не задана — /birth 14.03.2025"}`,
    `🌡 Градусы: ${s.units === "fahrenheit" ? "Фаренгейт (°F)" : "Цельсий (°C)"}`,
    `🕒 Обновлено: ${s.updatedAt ? s.updatedAt.slice(0, 16).replace("T", " ") + " UTC" : "ещё не менялось"}`,
  ];
  // Отправляем одним сообщением
  await send(chatId, lines.join("\n"));
}

// Выбирает, какую команду настроек выполнить; любая ошибка превращается в понятное сообщение, а не в падение
async function handleSettingsCommand(chatId: number, command: string, arg: string): Promise<void> {
  // try нужен, чтобы поймать ошибки хранилища и геокодера
  try {
    // По названию команды выбираем действие
    switch (command) {
      // /city
      case "city":
        // запоминаем город
        return await setCity(chatId, arg);
      // /country
      case "country":
        // запоминаем страну
        return await setCountry(chatId, arg);
      // /name
      case "name":
        // запоминаем имя малыша
        return await setBabyName(chatId, arg);
      // /birth
      case "birth":
        // запоминаем дату рождения
        return await setBirthDate(chatId, arg);
      // /units
      case "units":
        // запоминаем градусы
        return await setUnits(chatId, arg);
      // /settings
      case "settings":
        // показываем всё сохранённое
        return await showSettings(chatId);
    }
  // Если что-то пошло не так
  } catch (error) {
    // пишем человеку об ошибке, а не молчим
    await send(chatId, `😕 Не получилось выполнить команду: ${errorText(error)}`);
  }
}

// Если у чата есть дата рождения, пересчитываем возраст по ней; так малыш «взрослеет» сам
async function syncAgeFromBirthDate(chatId: number): Promise<void> {
  // try нужен, чтобы сбой хранилища не мешал боту отвечать
  try {
    // Достаём дату рождения из настроек
    const { birthDate } = await loadSettings(chatId);
    // Если она есть, записываем свежий возраст в состояние чата
    if (birthDate) getState(chatId).months = ageInMonths(birthDate, todayISO());
  // Если что-то пошло не так
  } catch (error) {
    // пишем в логи (их видно в Observability) и идём дальше
    console.error("Возраст по дате рождения не обновился:", errorText(error));
  }
}

// Погода для города, который чат сохранил командой /city
async function sendWalkForSavedCity(chatId: number): Promise<void> {
  // try нужен, чтобы поймать ошибки хранилища и геокодера
  try {
    // Достаём настройки чата из KV
    const settings = await loadSettings(chatId);
    // Если города нет (записи нет, она сломана или город пустой)
    if (!settings.city) {
      // просим задать город (текст ответа задан в задании)
      return send(chatId, "Напиши /city и свой город");
    }
    // В KV лежит только название, а погоде нужны координаты: спрашиваем геокодер (с учётом страны)
    const point = await findCity(settings.city, settings.country);
    // Редкий случай: город был сохранён, но геокодер его больше не находит
    if (!point) {
      // просим задать город заново
      return send(chatId, `Не нашёл город «${settings.city}» 🤔 Задай его заново: /city и название.`);
    }
    // Дальше работает готовая функция погоды, но уже для города этого чата и с его настройками
    return sendWalkAdvice(chatId, point, settings);
  // Если что-то пошло не так
  } catch (error) {
    // пишем человеку об ошибке
    await send(chatId, `😕 Не получилось определить город: ${errorText(error)}`);
  }
}

// [3] async/await: можно ли гулять (правила приложения)
async function sendWalkAdvice(chatId: number, point: Point, saved?: SavedSettings): Promise<void> {
  await typing(chatId);
  try {
    // Настройки чата (градусы, имя малыша): если их не передали, читаем из KV; сбой KV не мешает показать погоду
    const prefs = saved ?? (await loadSettings(chatId).catch((): SavedSettings => ({})));
    const units = prefs.units ?? "celsius";
    const w = await getDayWeather(point);
    const sky = WEATHER_TEXT[w.code] ?? `код погоды ${w.code}`;
    const head = `🌤 ${point.name}: сейчас ${formatTemp(w.now, units)}, ${sky}; днём от ${formatTemp(w.min, units)} до ${formatTemp(w.max, units)}.`;
    const reason = weatherReason(w);
    if (!reason) {
      const good = prefs.babyName ? `${prefs.babyName}, можно гулять!` : "Можно гулять!";
      await send(chatId, `${head}\n\n✅ ${good} Одевайтесь по погоде 🧣`);
      return;
    }
    const today = prefs.babyName ? `${prefs.babyName}, сегодня` : "Сегодня";
    await send(chatId, `${head}\n\n🏠 ${today} ${REASON_RU[reason]} — прогулку лучше заменить активной игрой дома.`);
    const lib = await getLibrary();
    const homeGame = findActivity(lib, HOME_GAME_ID);
    if (homeGame) {
      await sendActivity(chatId, homeGame, "Вместо прогулки:");
    }
  } catch (error) {
    await send(chatId, `😕 Погода не загрузилась: ${errorText(error)}`);
  }
}

// [5] Promise.allSettled + [6] Promise.race
async function sendTodayPlan(chatId: number): Promise<void> {
  const state = getState(chatId);
  let months: number;
  try {
    months = await requireAge(state);
  } catch (error) {
    await send(chatId, `🐣 ${errorText(error)}`);
    return;
  }

  await typing(chatId);
  const [libResult, weatherResult] = await Promise.allSettled([getLibrary(), getWeatherFast(ASTANA)]);

  if (libResult.status === "rejected") {
    await send(chatId, `😕 Не получилось загрузить занятия: ${errorText(libResult.reason)}`);
    return;
  }
  const lib = libResult.value;

  let reason: WeatherReason | null = null;
  let weatherLine: string;
  if (weatherResult.status === "fulfilled") {
    const w = weatherResult.value;
    reason = weatherReason(w);
    weatherLine = `🌤 ${ASTANA.name}: от ${formatTemp(w.min)} до ${formatTemp(w.max)}`;
    weatherLine += reason ? ` — ${REASON_RU[reason]}, прогулку заменим игрой дома` : " — можно гулять";
  } else {
    weatherLine = `🌤 ${errorText(weatherResult.reason)} — план без учёта погоды`;
  }

  const shuffled = [...forAge(lib, months)].sort(() => Math.random() - 0.5);
  const plan: LibraryActivity[] = [];
  for (const activity of shuffled) {
    if (plan.length < 3 && !plan.some((p) => p.category === activity.category)) {
      plan.push(activity);
    }
  }

  const homeGame = findActivity(lib, HOME_GAME_ID);
  const finalPlan = plan.map((a) => (reason && a.outdoor && homeGame ? homeGame : a));

  if (finalPlan.length === 0) {
    await send(chatId, "Для этого возраста занятий пока нет.");
    return;
  }

  const slots = ["🌅 Утро", "🌇 Вечер", "⚡ В свободную минуту"];
  const total = finalPlan.reduce((sum, a) => sum + a.duration_min, 0);
  const lines = finalPlan.map(
    (a, i) => `${slots[i] ?? "•"}: ${a[state.lang].title} (${a.duration_min} мин, ${CATEGORY_RU[a.category]})`,
  );

  await send(
    chatId,
    `📋 План на сегодня — ${total} мин вместе\n${weatherLine}\n\n${lines.join("\n")}\n\nНажми на занятие, чтобы открыть его:`,
    {
      reply_markup: {
        inline_keyboard: finalPlan.map((a) => [{ text: a[state.lang].title, callback_data: `show:${a.id}` }]),
      },
    },
  );
}

// ===== Квиз по этапам развития =====

async function startQuiz(chatId: number): Promise<void> {
  const state = getState(chatId);
  try {
    const months = await requireAge(state);
    const all = await getMilestones();
    const bands = [...new Set(all.map((m) => m.age_months))].filter((band) => band <= months);
    if (bands.length === 0) {
      throw new Error("Этапы развития в Балапане начинаются с 12 месяцев.");
    }
    const band = Math.max(...bands);
    state.quiz = { items: all.filter((m) => m.age_months === band), index: 0, notYet: [] };
    await send(chatId, `🧩 Этапы к ${band} мес. (по материалам CDC). Отвечай честно — это не экзамен 🙂`);
    await askQuizQuestion(chatId);
  } catch (error) {
    await send(chatId, `🐣 ${errorText(error)}`);
  }
}

async function askQuizQuestion(chatId: number): Promise<void> {
  const state = getState(chatId);
  const quiz = state.quiz;
  if (!quiz) {
    return;
  }
  const item = quiz.items[quiz.index];
  if (!item) {
    return finishQuiz(chatId);
  }
  await send(chatId, `${quiz.index + 1}/${quiz.items.length} · ${AREA_RU[item.area] ?? item.area}\n\n${item[state.lang]}`, {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "✅ Да", callback_data: "ms:yes" },
          { text: "⏳ Пока нет", callback_data: "ms:no" },
        ],
      ],
    },
  });
}

async function answerQuiz(chatId: number, yes: boolean): Promise<void> {
  const quiz = getState(chatId).quiz;
  if (!quiz) {
    return send(chatId, "Квиз не начат — нажми «🧩 Этапы развития».");
  }
  const item = quiz.items[quiz.index];
  if (item && !yes) {
    quiz.notYet.push(item);
  }
  quiz.index += 1;
  return askQuizQuestion(chatId);
}

async function finishQuiz(chatId: number): Promise<void> {
  const state = getState(chatId);
  const quiz = state.quiz;
  if (!quiz) {
    return;
  }
  state.quiz = null;
  const total = quiz.items.length;
  const lines = [`🎉 Готово! Уже получается: ${total - quiz.notYet.length} из ${total} 👏`];
  if (quiz.notYet.length > 0) {
    lines.push("", "Ещё впереди:", ...quiz.notYet.map((m) => `• ${m[state.lang]}`));
  }
  const toDiscuss = quiz.notYet.filter((m) => m.isRedFlag && (state.months ?? 0) >= m.discuss_after_months);
  if (toDiscuss.length > 0) {
    lines.push("", "🩺 Это стоит обсудить с педиатром на ближайшем приёме:", ...toDiscuss.map((m) => `• ${m[state.lang]}`));
  }
  lines.push("", "Балапан не заменяет консультацию педиатра.");
  await send(chatId, lines.join("\n"));
}

// ===== Прогресс, таймер, отметка «Сделали» =====

function sendProgress(chatId: number): Promise<void> {
  const state = getState(chatId);
  const entries = Object.entries(state.doneByCategory) as [Category, number][];
  const count = entries.reduce((sum, [, n]) => sum + n, 0);
  if (count === 0) {
    return send(chatId, "📊 Пока нет отмеченных занятий. Выбери «🎯 Занятие» и нажми «✅ Сделали» после игры!");
  }
  const lines = entries.map(([category, n]) => `• ${CATEGORY_RU[category]}: ${n}`);
  return send(chatId, `📊 Занятий сделано: ${count}\n⏱ Минут вместе: ${state.minutesTogether}\n\n${lines.join("\n")}`);
}

async function markDone(chatId: number, activity: LibraryActivity): Promise<void> {
  const state = getState(chatId);
  state.doneByCategory[activity.category] = (state.doneByCategory[activity.category] ?? 0) + 1;
  state.minutesTogether += activity.duration_min;
  await send(chatId, `✅ «${activity[state.lang].title}» отмечено! Минут вместе: ${state.minutesTogether} 💛`);
}

// Таймер: Worker не может ждать 10 минут внутри запроса, поэтому заводим будильник
// в хранилище чата (alarm Durable Object). Когда время выйдет, ChatStore.alarm() пришлёт напоминание.
async function startTimer(chatId: number, activity: LibraryActivity): Promise<void> {
  const state = getState(chatId);
  await store(chatId).startTimer({
    chatId,
    activityId: activity.id,
    title: activity[state.lang].title,
    minutes: activity.duration_min,
  });
  await send(chatId, `⏱ Таймер на ${activity.duration_min} мин запущен. Играйте, я напомню!`);
}

// ===== Разбор ввода без команд =====

function parseAge(text: string): number | null {
  const trimmed = text.trim();
  if (/^\d{1,2}$/.test(trimmed)) {
    return Number(trimmed);
  }
  if (/^(\d{4})-(\d{2})-(\d{2})$/.test(trimmed)) {
    return ageInMonths(trimmed, todayISO());
  }
  const dotted = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(trimmed);
  if (dotted) {
    return ageInMonths(`${dotted[3]}-${dotted[2]}-${dotted[1]}`, todayISO());
  }
  return null;
}

function isQuickPlace(value: string): value is QuickPlace {
  return value === "home" || value === "kitchen" || value === "car" || value === "bath";
}

// ===== Маршрутизация =====

async function handleMessage(message: TgMessage): Promise<void> {
  const chatId = message.chat.id;

  if (message.location) {
    const { latitude, longitude } = message.location;
    return sendWalkAdvice(chatId, { name: "там, где ты", latitude, longitude });
  }

  const text = message.text ?? "";
  const command = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]+))?$/.exec(text.trim());
  const commandName = command?.[1]?.toLowerCase() ?? "";
  if (command && SETTINGS_COMMANDS.has(commandName)) {
    return handleSettingsCommand(chatId, commandName, command[2] ?? "");
  }
  switch (text) {
    case "/start":
      return sendWelcome(chatId, message.from?.first_name ?? "друг");
    case "🎯 Занятие":
      return sendRandomActivity(chatId);
    case "⏱ Есть 5 минут?":
      return askPlace(chatId);
    case "📋 План на сегодня":
      return sendTodayPlan(chatId);
    case "🌤 Можно гулять?":
      return sendWalkForSavedCity(chatId);
    case "🧩 Этапы развития":
      return startQuiz(chatId);
    case "📊 Прогресс":
      return sendProgress(chatId);
    case "🇰🇿 Қазақша / Русский": {
      const state = getState(chatId);
      state.lang = state.lang === "ru" ? "kz" : "ru";
      return send(chatId, state.lang === "kz" ? "Енді сабақтар қазақша 🇰🇿" : "Теперь занятия на русском 🇷🇺");
    }
  }

  const months = parseAge(text);
  if (months !== null) {
    if (months > 36) {
      return send(chatId, "Балапан рассчитан на малышей от 0 до 36 месяцев 🐣");
    }
    return setAge(chatId, months);
  }

  if (/гуля|погод/i.test(text)) {
    return sendWalkForSavedCity(chatId);
  }
  return send(chatId, "Не понял 🤔 Нажми кнопку в меню или напиши возраст малыша числом.", { reply_markup: MENU });
}

async function handleCallback(query: TgCallbackQuery): Promise<void> {
  await tg("answerCallbackQuery", { callback_query_id: query.id });
  const message = query.message;
  if (!message) {
    return;
  }
  const chatId = message.chat.id;
  const [action = "", value = ""] = (query.data ?? "").split(":");

  // Одноразовые кнопки убираем, чтобы их не нажали дважды
  if (action === "ms" || action === "age" || action === "done") {
    tg("editMessageReplyMarkup", {
      chat_id: chatId,
      message_id: message.message_id,
      reply_markup: { inline_keyboard: [] },
    }).catch(() => {});
  }

  switch (action) {
    case "age":
      return setAge(chatId, Number(value));
    case "ms":
      return answerQuiz(chatId, value === "yes");
    case "another":
      return sendRandomActivity(chatId);
    case "place":
      return isQuickPlace(value) ? sendQuickIdea(chatId, value) : undefined;
    case "done":
    case "timer":
    case "show": {
      const activity = findActivity(await getLibrary(), value);
      if (!activity) {
        return send(chatId, "Это занятие не нашлось 🤔");
      }
      if (action === "done") return markDone(chatId, activity);
      if (action === "timer") return startTimer(chatId, activity);
      return sendActivity(chatId, activity);
    }
  }
}

// Главная функция: одно обновление от Telegram.
// Загружаем состояние чата → отвечаем → сохраняем состояние (даже если была ошибка).
export async function handleUpdate(update: TgUpdate): Promise<void> {
  const chatId = update.message?.chat.id ?? update.callback_query?.message?.chat.id;
  if (chatId === undefined) {
    return;
  }
  await loadState(chatId);
  await syncAgeFromBirthDate(chatId);
  try {
    if (update.message) {
      await handleMessage(update.message);
    } else if (update.callback_query) {
      await handleCallback(update.callback_query);
    }
  } finally {
    await saveState(chatId);
  }
}
