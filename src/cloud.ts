import { fetch } from 'expo/fetch';
import * as FS from 'expo-file-system/legacy';
import type { ChatMsg } from './engine';
import type { Settings } from './config';

export class CloudError extends Error {}
export class CloudAborted extends Error {
  constructor() {
    super('Остановлено.');
  }
}

export const MSG_UNREACHABLE =
  'Сервер не отвечает, возможно, сессия Kaggle закончилась. Запусти ноутбук заново и введи новый адрес.';
export const MSG_UNAUTHORIZED = 'Неверный ключ доступа (401). Проверь ключ в настройках облака.';

/** Приводит адрес к виду https://host (без пробелов, слэша и /v1 на конце). */
export function normalizeCloudUrl(raw: string): { url: string } | { error: string } {
  let u = (raw ?? '').trim().replace(/\s+/g, '');
  if (!u) return { error: 'Введи адрес сервера.' };
  u = u.replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
  if (/^http:\/\//i.test(u)) return { error: 'Нужен адрес с https:// (туннель Cloudflare/ngrok даёт https).' };
  if (!/^https:\/\//i.test(u)) return { error: 'Адрес должен начинаться с https://' };
  if (u.length <= 'https://'.length + 2 || !/^https:\/\/[^/\s]+\.[^/\s]+/i.test(u)) {
    return { error: 'Адрес выглядит неполным. Скопируй SERVER URL из последней ячейки ноутбука.' };
  }
  return { url: u };
}

function target(s: Pick<Settings, 'cloudUrl' | 'cloudKey'>): { url: string; key: string } {
  const n = normalizeCloudUrl(s.cloudUrl);
  if ('error' in n) throw new CloudError(n.error);
  if (!s.cloudKey.trim()) throw new CloudError('Введи ключ доступа (API KEY) в настройках облака.');
  return { url: n.url, key: s.cloudKey.trim() };
}

function headers(key: string): Record<string, string> {
  return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
}

function trimMsg(t: string): string {
  return t.replace(/\s+/g, ' ').trim().slice(0, 300);
}

/** Превращает HTTP-ответ с ошибкой в понятное русское сообщение. */
async function httpError(res: { status: number; text: () => Promise<string> }): Promise<CloudError> {
  if (res.status === 401 || res.status === 403) return new CloudError(MSG_UNAUTHORIZED);
  let body = '';
  try {
    body = await res.text();
  } catch {
    // тело недоступно
  }
  let msg = '';
  try {
    const j = JSON.parse(body);
    msg = j?.error?.message ?? (typeof j?.detail === 'string' ? j.detail : '');
  } catch {
    // не JSON
  }
  const looksHtml = /^\s*</.test(body);
  if ([404, 502, 503, 504, 521, 522, 523, 524, 530].includes(res.status) && (!msg || looksHtml)) {
    return new CloudError(`${MSG_UNREACHABLE} (HTTP ${res.status})`);
  }
  return new CloudError(`Ошибка сервера ${res.status}${msg ? `: ${trimMsg(msg)}` : ''}`);
}

function wrap(e: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted) return new CloudAborted();
  if (e instanceof CloudError || e instanceof CloudAborted) return e;
  return new CloudError(MSG_UNREACHABLE);
}

/** Проверка соединения: /health (без ключа), затем /v1/models (проверка ключа). */
export async function checkConnection(
  rawUrl: string,
  rawKey: string,
): Promise<{ ok: boolean; message: string }> {
  const n = normalizeCloudUrl(rawUrl);
  if ('error' in n) return { ok: false, message: n.error };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const r = await fetch(`${n.url}/health`, { signal: ctl.signal });
    if (!r.ok) return { ok: false, message: (await httpError(r)).message };
    let state = '';
    try {
      const j = await r.json();
      if (j?.status !== 'ok') return { ok: false, message: 'Сервер ответил, но статус не «ok».' };
      state = j.gpu_state ? ` GPU: ${j.gpu_state}.` : '';
    } catch {
      return { ok: false, message: 'Адрес отвечает, но это не наш сервер (ответ не похож на /health).' };
    }
    if (!rawKey.trim()) return { ok: true, message: `Сервер доступен.${state} Ключ не введён.` };
    const m = await fetch(`${n.url}/v1/models`, {
      headers: { Authorization: `Bearer ${rawKey.trim()}` },
      signal: ctl.signal,
    });
    if (m.status === 401 || m.status === 403) return { ok: false, message: `Сервер доступен, но ${MSG_UNAUTHORIZED}` };
    if (!m.ok) return { ok: false, message: (await httpError(m)).message };
    return { ok: true, message: `Соединение работает, ключ принят.${state}` };
  } catch (e) {
    if (ctl.signal.aborted) return { ok: false, message: `Нет ответа за 12 с. ${MSG_UNREACHABLE}` };
    return { ok: false, message: MSG_UNREACHABLE };
  } finally {
    clearTimeout(timer);
  }
}

const b64Cache = new Map<string, string>();
async function imageDataUrl(uri: string): Promise<string> {
  const hit = b64Cache.get(uri);
  if (hit) return hit;
  const b64 = await FS.readAsStringAsync(uri, { encoding: FS.EncodingType.Base64 });
  const mime = /\.png$/i.test(uri) ? 'image/png' : 'image/jpeg';
  const url = `data:${mime};base64,${b64}`;
  if (b64Cache.size > 12) b64Cache.clear();
  b64Cache.set(uri, url);
  return url;
}

async function buildMessages(history: ChatMsg[], system: string) {
  const msgs: { role: string; content: any }[] = [];
  if (system.trim()) msgs.push({ role: 'system', content: system.trim() });
  for (const m of history) {
    if (m.role === 'user' && m.images.length > 0) {
      const urls = await Promise.all(m.images.map(imageDataUrl));
      msgs.push({
        role: 'user',
        content: [
          ...urls.map((url) => ({ type: 'image_url', image_url: { url } })),
          { type: 'text', text: m.text.trim() || 'Опиши, что на изображении.' },
        ],
      });
    } else {
      msgs.push({ role: m.role, content: m.text });
    }
  }
  return msgs;
}

function statsLine(count: number, t0: number, tFirst: number, note = ''): string {
  const parts: string[] = [];
  if (count > 1 && tFirst > 0) {
    const dt = (Date.now() - tFirst) / 1000;
    if (dt > 0) parts.push(`~${((count - 1) / dt).toFixed(1)} ток/с (прибл.)`);
  }
  parts.push(`~${count} ток.`);
  if (tFirst > 0) parts.push(`до 1-го токена ${((tFirst - t0) / 1000).toFixed(1)} с`);
  parts.push('облако');
  if (note) parts.push(note);
  return parts.join(' · ');
}

/** Чат с облаком. Потоковый ответ (expo/fetch), при отсутствии потока: обычный JSON. */
export async function cloudChat(
  history: ChatMsg[],
  s: Settings,
  onToken: (accumulated: string, count: number) => void,
  signal: AbortSignal,
  topP = 0.9,
): Promise<{ text: string; stats: string }> {
  const { url, key } = target(s);
  const messages = await buildMessages(history, s.systemPrompt);
  const t0 = Date.now();
  let acc = '';
  let count = 0;
  let tFirst = 0;
  let res;
  try {
    res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: headers(key),
      signal,
      body: JSON.stringify({
        model: 'qwen3-vl',
        stream: true,
        messages,
        max_tokens: s.maxNewTokens,
        temperature: s.temperature,
        top_p: topP,
      }),
    });
  } catch (e) {
    throw wrap(e, signal);
  }
  if (!res.ok) throw await httpError(res);

  const reader = (res.body as any)?.getReader?.();
  if (!reader) {
    // Поток недоступен: ждём весь ответ целиком.
    try {
      const j = await res.json();
      if (j?.error) throw new CloudError(trimMsg(String(j.error.message ?? 'ошибка сервера')));
      acc = String(j?.choices?.[0]?.message?.content ?? '');
    } catch (e) {
      throw wrap(e, signal);
    }
    const tokens = Math.max(1, Math.round(acc.length / 3));
    onToken(acc, tokens);
    return { text: acc.trim(), stats: `${((Date.now() - t0) / 1000).toFixed(1)} с · облако (без потока)` };
  }

  const dec = new TextDecoder('utf-8');
  let left: Uint8Array = new Uint8Array(0);
  let done = false;
  const handleLine = (line: string) => {
    const t = line.trim();
    if (!t.startsWith('data:')) return;
    const payload = t.slice(5).trim();
    if (payload === '[DONE]') {
      done = true;
      return;
    }
    let j: any;
    try {
      j = JSON.parse(payload);
    } catch {
      return;
    }
    if (j?.error) throw new CloudError(trimMsg(String(j.error.message ?? 'ошибка сервера')));
    const c = j?.choices?.[0]?.delta?.content;
    if (typeof c === 'string' && c.length > 0) {
      acc += c;
      count += 1;
      if (count === 1) tFirst = Date.now();
      onToken(acc, count);
    }
  };

  try {
    while (!done) {
      const { value, done: fin } = await reader.read();
      if (fin) break;
      if (!value) continue;
      const merged = new Uint8Array(left.length + value.length);
      merged.set(left, 0);
      merged.set(value, left.length);
      let start = 0;
      for (let i = 0; i < merged.length; i++) {
        if (merged[i] === 0x0a) {
          handleLine(dec.decode(merged.subarray(start, i)));
          start = i + 1;
        }
      }
      left = merged.slice(start);
    }
    if (!done && left.length > 0) handleLine(dec.decode(left));
  } catch (e) {
    if (signal.aborted) return { text: acc.trim(), stats: statsLine(count, t0, tFirst, 'остановлено') };
    if (e instanceof CloudError) throw e;
    if (acc) return { text: acc.trim(), stats: statsLine(count, t0, tFirst, 'соединение оборвалось') };
    throw new CloudError(MSG_UNREACHABLE);
  } finally {
    try {
      reader.cancel?.();
    } catch {
      // уже закрыт
    }
  }
  return { text: acc.trim(), stats: statsLine(count, t0, tFirst) };
}

export type CloudImageOpts = {
  prompt: string;
  negative: string;
  width: number;
  height: number;
  steps: number;
  guidance: number;
  seed: number;
  quality?: 'fast' | 'high';
  outUri: string;
};

export type CloudImageInfo = { promptStyle: 'tags' | 'natural'; maxWords: number };
const DEFAULT_INFO: CloudImageInfo = { promptStyle: 'tags', maxWords: 55 };
const infoCache = new Map<string, CloudImageInfo>();

/** Какой стиль промпта нужен активной модели картинок на сервере (/v1/models). Старый сервер: теги. */
export async function cloudImageInfo(s: Settings, signal?: AbortSignal): Promise<CloudImageInfo> {
  let t: { url: string; key: string };
  try {
    t = target(s);
  } catch {
    return DEFAULT_INFO;
  }
  const hit = infoCache.get(t.url);
  if (hit) return hit;
  try {
    const r = await fetch(`${t.url}/v1/models`, { headers: { Authorization: `Bearer ${t.key}` }, signal });
    if (!r.ok) return DEFAULT_INFO;
    const j = await r.json();
    const im = j?.image ?? j?.data?.find?.((m: any) => m?.id === 'image');
    if (!im) return DEFAULT_INFO;
    const info: CloudImageInfo = {
      promptStyle: im.prompt_style === 'natural' ? 'natural' : 'tags',
      maxWords: Math.max(20, Math.min(200, Number(im.max_prompt_words) || DEFAULT_INFO.maxWords)),
    };
    infoCache.set(t.url, info);
    return info;
  } catch {
    return DEFAULT_INFO;
  }
}

/** Генерация картинки в облаке; PNG сохраняется в outUri. Возвращает реальный seed. */
export async function cloudDraw(
  s: Settings,
  o: CloudImageOpts,
  signal: AbortSignal,
): Promise<{ seed: number }> {
  const { url, key } = target(s);
  let res;
  try {
    res = await fetch(`${url}/v1/images/generations`, {
      method: 'POST',
      headers: headers(key),
      signal,
      body: JSON.stringify({
        prompt: o.prompt,
        negative_prompt: o.negative,
        width: o.width,
        height: o.height,
        // steps <= 0 / guidance < 0: не отправляем, сервер подставит значения модели
        ...(o.steps > 0 ? { steps: o.steps } : {}),
        ...(o.guidance >= 0 ? { guidance: o.guidance } : {}),
        seed: o.seed,
        quality: o.quality ?? 'fast',
        n: 1,
      }),
    });
  } catch (e) {
    throw wrap(e, signal);
  }
  if (!res.ok) throw await httpError(res);
  let j: any;
  try {
    j = await res.json();
  } catch (e) {
    throw wrap(e, signal);
  }
  if (j?.error) throw new CloudError(trimMsg(String(j.error.message ?? 'ошибка сервера')));
  const item = j?.data?.[0];
  if (!item?.b64_json) throw new CloudError('Сервер не вернул картинку.');
  await FS.writeAsStringAsync(o.outUri, item.b64_json, { encoding: FS.EncodingType.Base64 });
  return { seed: typeof item.seed === 'number' ? item.seed : o.seed };
}

/** Ограничивает промпт для SDXL (лимит ~77 токенов): режет основную часть, стиль сохраняет. */
export function composeCloudPrompt(prompt: string, suffix: string, maxWords = 60): string {
  const sw = suffix ? suffix.split(/\s+/).filter(Boolean).length : 0;
  const words = prompt.split(/\s+/).filter(Boolean);
  const room = Math.max(20, maxWords - sw);
  const body = words.length > room ? words.slice(0, room).join(' ').replace(/[,;.]+$/, '') : prompt;
  return suffix ? `${body}, ${suffix}` : body;
}
