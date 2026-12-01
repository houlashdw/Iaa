import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { SaveFormat, manipulateAsync } from 'expo-image-manipulator';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import * as FS from 'expo-file-system/legacy';
import * as MediaLibrary from 'expo-media-library';
import * as Sharing from 'expo-sharing';
import {
  DRAW_STYLES,
  ENHANCER_MAX_CHARS,
  CLOUD_ENHANCER_MAX_CHARS,
  cloudEnhancerSystem,
  PROMPT_ENHANCER_SYSTEM,
  Settings,
  looksLikeEnglishPrompt,
} from './config';
import {
  ChatMsg,
  ensureLoaded,
  generate,
  isLoaded,
  loadModel,
  stopGeneration,
  unloadModel,
} from './engine';
import { cancelDrawing, drawImage, releaseDrawer } from './sd';
import { CloudAborted, CloudImageInfo, cloudChat, cloudDraw, cloudImageInfo, composeCloudPrompt } from './cloud';
import SettingsModal from './SettingsModal';
import { C, S } from './theme';

type Props = {
  cloud?: boolean;
  modelUri: string;
  mmprojUri: string;
  sdUri: string | null;
  modelName: string;
  settings: Settings;
  onSettingsChange: (s: Settings) => void;
  onBack: () => void;
};

/**
 * Сторона картинки в JS: токены Qwen3-VL = пиксели / 32², поэтому больше sqrt(токены)*32
 * нет смысла отправлять: нативный код всё равно уменьшит. Округляем до 64, предел 448..1024.
 */
function maxSideFor(imageMaxTokens: number): number {
  const side = Math.round((Math.sqrt(imageMaxTokens) * 32) / 64) * 64;
  return Math.min(1024, Math.max(448, side));
}
const MAX_IMAGES = 4;
let counter = 0;
const uid = () => `${Date.now()}-${counter++}`;

const GALLERY_DIR = `${FS.documentDirectory}gallery/`;
const HISTORY_FILE = `${FS.documentDirectory}chat-history.json`;

async function ensureGallery(): Promise<void> {
  const info = await FS.getInfoAsync(GALLERY_DIR);
  if (!info.exists) await FS.makeDirectoryAsync(GALLERY_DIR, { intermediates: true });
}

/** Копирует файл из кэша в постоянную галерею приложения. */
async function persistImage(uri: string): Promise<string> {
  if (uri.startsWith(GALLERY_DIR)) return uri;
  await ensureGallery();
  const dest = `${GALLERY_DIR}img-${Date.now()}-${counter++}.jpg`;
  await FS.copyAsync({ from: uri, to: dest });
  return dest;
}

async function loadHistory(): Promise<ChatMsg[]> {
  try {
    const info = await FS.getInfoAsync(HISTORY_FILE);
    if (!info.exists) return [];
    const arr = JSON.parse(await FS.readAsStringAsync(HISTORY_FILE));
    if (!Array.isArray(arr)) return [];
    return (arr as ChatMsg[]).filter(
      (m) => m && m.id && (m.role === 'user' || m.text || (m.images && m.images.length > 0)),
    );
  } catch {
    return [];
  }
}

async function saveHistory(msgs: ChatMsg[]): Promise<void> {
  try {
    await FS.writeAsStringAsync(HISTORY_FILE, JSON.stringify(msgs));
  } catch {
    // игнорируем
  }
}

async function prepareImage(
  asset: ImagePicker.ImagePickerAsset,
  maxSide: number,
): Promise<string> {
  const { width, height } = asset;
  const big = Math.max(width, height) > maxSide;
  const actions = big
    ? [{ resize: width >= height ? { width: maxSide } : { height: maxSide } }]
    : [];
  const r = await manipulateAsync(asset.uri, actions, {
    compress: 0.85,
    format: SaveFormat.JPEG,
  });
  return r.uri;
}

export default function ChatScreen(p: Props) {
  const cloud = !!p.cloud;
  const abortRef = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>(cloud ? 'ready' : 'loading');
  const [loadError, setLoadError] = useState('');
  const [visionOk, setVisionOk] = useState(true);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState('');
  const [pending, setPending] = useState<string[]>([]);
  const [generating, setGenerating] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [drawMode, setDrawMode] = useState(false);
  const [enhance, setEnhance] = useState(true);
  const [drawing, setDrawing] = useState(false);
  const [status, setStatus] = useState('Думаю… (с картинкой первый ответ может идти до минуты)');
  const [slow, setSlow] = useState<string | null>(null);
  const listRef = useRef<FlatList<ChatMsg>>(null);
  const historyLoaded = useRef(false);

  useEffect(() => {
    loadHistory().then((h) => {
      historyLoaded.current = true;
      if (h.length > 0) setMessages((cur) => (cur.length === 0 ? h : cur));
    });
  }, []);

  // сохраняем историю после каждого завершённого ответа
  useEffect(() => {
    if (!historyLoaded.current || generating) return;
    saveHistory(messages);
  }, [messages, generating]);

  const load = useCallback(
    async (s: Settings) => {
      setPhase('loading');
      setLoadError('');
      try {
        const r = await loadModel(p.modelUri, p.mmprojUri, s);
        setVisionOk(r.vision);
        setPhase('ready');
      } catch (e: any) {
        setLoadError(String(e?.message ?? e));
        setPhase('error');
      }
    },
    [p.modelUri, p.mmprojUri],
  );

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    if (cloud) return;
    load(p.settings);
    // загружаем один раз при открытии экрана
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const addImages = async (assets: ImagePicker.ImagePickerAsset[]) => {
    try {
      const room = MAX_IMAGES - pending.length;
      const uris: string[] = [];
      for (const a of assets.slice(0, Math.max(room, 0))) uris.push(await prepareImage(a, cloud ? 1024 : maxSideFor(p.settings.imageMaxTokens)));
      setPending((cur) => [...cur, ...uris]);
    } catch (e: any) {
      Alert.alert('Не удалось обработать картинку', String(e?.message ?? e));
    }
  };

  const pickGallery = async () => {
    const r = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      selectionLimit: MAX_IMAGES,
      quality: 1,
    });
    if (!r.canceled) await addImages(r.assets);
  };

  const pickCamera = async () => {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Нет доступа к камере', 'Разреши камеру в настройках приложения.');
      return;
    }
    const r = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 1 });
    if (!r.canceled) await addImages(r.assets);
  };

  const patchFor = (id: string) => (fn: (m: ChatMsg) => ChatMsg) =>
    setMessages((cur) => cur.map((m) => (m.id === id ? fn(m) : m)));

  const send = async () => {
    const text = input.trim();
    if (generating || phase !== 'ready') return;
    if (drawMode) {
      if (text) await draw(text);
      return;
    }
    if (!text && pending.length === 0) return;
    let kept = pending;
    try {
      kept = await Promise.all(pending.map(persistImage));
    } catch {
      // оставляем исходные пути
    }
    const userMsg: ChatMsg = { id: uid(), role: 'user', text, images: kept };
    const asst: ChatMsg = { id: uid(), role: 'assistant', text: '', images: [] };
    const history = [...messages, userMsg];
    setMessages([...history, asst]);
    setInput('');
    setPending([]);
    setGenerating(true);
    setSlow(null);
    const hasImg = history.some((m) => m.images.length > 0);
    const readingStatus = hasImg
      ? 'Читаю промпт и разбираю картинку… (первый раз может занять до минуты)'
      : 'Читаю промпт…';
    setStatus(readingStatus);
    await activateKeepAwakeAsync('gen');
    const patch = patchFor(asst.id);
    try {
      if (!cloud && !isLoaded()) {
        setStatus('Загружаю модель…');
        await ensureLoaded();
      }
      setStatus(cloud ? 'Жду ответ сервера… (первый запрос после паузы может занять до минуты)' : readingStatus);
      let tFirst = 0;
      const ctl = new AbortController();
      abortRef.current = ctl;
      const gen = cloud
        ? (h: ChatMsg[], s: Settings, cb: (a: string, c: number) => void, tp: number) =>
            cloudChat(h, s, cb, ctl.signal, tp)
        : (h: ChatMsg[], s: Settings, cb: (a: string, c: number) => void, tp: number) =>
            generate(h, s, cb, tp, setStatus);
      const r = await gen(history, p.settings, (acc, count) => {
        const now = Date.now();
        if (count === 1) tFirst = now;
        let stats: string | undefined;
        if (count >= 4 && now > tFirst) {
          const rate = (count - 1) / ((now - tFirst) / 1000);
          stats = `${rate.toFixed(1)} ток/с…`;
          if (!cloud && count >= 10 && rate < 1) {
            setSlow(
              `Очень медленно (${rate.toFixed(1)} ток/с). Скорее всего, модели не хватает свободной памяти. ` +
                'Закрой другие приложения или выбери модель 4B.',
            );
          } else if (rate >= 1) {
            setSlow(null);
          }
        }
        patch((m) => ({ ...m, text: acc, stats }));
      }, 0.9);
      patch((m) => ({ ...m, text: r.text || m.text, stats: r.stats }));
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      const hint = /context|ctx|n_ctx|kv/i.test(msg)
        ? '\nКонтекст заполнен. Начни новый чат или увеличь размер контекста в настройках.'
        : '';
      patch((m) => ({ ...m, text: m.text && e instanceof CloudAborted ? m.text : `⚠️ ${msg}${cloud ? '' : hint}` }));
    } finally {
      abortRef.current = null;
      setGenerating(false);
      deactivateKeepAwake('gen');
    }
  };

  const phasePlan = useRef({ i: 0, n: 2 });
  const phaseStatus = (text: string) => {
    phasePlan.current.i = Math.min(phasePlan.current.i + 1, phasePlan.current.n);
    setStatus(`[${phasePlan.current.i}/${phasePlan.current.n}] ${text}`);
  };
  // Держать ли LLM в памяти во время рисования (авто: только для маленьких моделей 1-4B).
  const keepLlm =
    p.settings.keepLlmDrawing === 'on' ||
    (p.settings.keepLlmDrawing === 'auto' && /(^|[^0-9])[1-4]b/i.test(p.modelName));

  const draw = async (request: string) => {
    const userMsg: ChatMsg = { id: uid(), role: 'user', text: request, images: [] };
    const asst: ChatMsg = { id: uid(), role: 'assistant', text: '', images: [] };
    setMessages((cur) => [...cur, userMsg, asst]);
    setInput('');
    const needEnhance = enhance && !looksLikeEnglishPrompt(request);
    // этапы: [улучшатель] -> загрузка художника -> рисование
    phasePlan.current = { i: 0, n: (needEnhance ? 1 : 0) + (cloud ? 1 : 2) };
    await renderImage(asst.id, async () => {
      let prompt = request;
      let info: CloudImageInfo = { promptStyle: 'tags', maxWords: 55 };
      if (cloud) info = await cloudImageInfo(p.settings);
      if (needEnhance) {
        if (!cloud && !isLoaded()) {
          setStatus('Загружаю языковую модель для промпта…');
          await ensureLoaded();
        }
        phaseStatus(cloud ? 'Облачная модель пишет промпт для художника…' : 'Модель пишет промпт для художника…');
        const enhHistory: ChatMsg[] = [{ id: 'enh', role: 'user', text: request, images: [] }];
        const enhSettings = {
          ...p.settings,
          systemPrompt: cloud ? cloudEnhancerSystem(info.promptStyle, info.maxWords) : PROMPT_ENHANCER_SYSTEM,
          maxNewTokens: cloud && info.promptStyle === 'natural' ? 220 : 100,
          temperature: 0.9,
        };
        let r: { text: string; stats: string };
        if (cloud) {
          const ctl = new AbortController();
          abortRef.current = ctl;
          r = await cloudChat(enhHistory, enhSettings, () => {}, ctl.signal, 0.95);
        } else {
          r = await generate(enhHistory, enhSettings, () => {}, 0.95, setStatus);
        }
        const cleaned = r.text
          .replace(/<think>[\s\S]*?<\/think>/g, '')
          .replace(/^\s*prompt\s*:\s*/i, '')
          .replace(/^["'\s]+|["'\s]+$/g, '')
          .replace(/\s*\n+\s*/g, ' ');
        const same = cleaned.toLowerCase() === request.trim().toLowerCase();
        if (cleaned.length >= 8 && cleaned.length <= (cloud ? CLOUD_ENHANCER_MAX_CHARS : ENHANCER_MAX_CHARS) && !same && !/^⚠/.test(cleaned)) {
          prompt = cleaned;
        }
      }
      const style = DRAW_STYLES.find((x) => x.id === p.settings.sdStyle) ?? DRAW_STYLES[0];
      if (cloud) return composeCloudPrompt(prompt, style.suffix, info.maxWords);
      return style.suffix ? `${prompt}, ${style.suffix}` : prompt;
    });
  };

  /** Ещё один вариант с тем же финальным промптом (новый seed), без повторного вызова LLM. */
  const canDraw = cloud || !!p.sdUri;

  const redraw = async (finalPrompt: string) => {
    if (generating || phase !== 'ready' || !canDraw) return;
    phasePlan.current = { i: 0, n: cloud ? 1 : 2 };
    const asst: ChatMsg = { id: uid(), role: 'assistant', text: '', images: [] };
    setMessages((cur) => [...cur, asst]);
    await renderImage(asst.id, async () => finalPrompt, true);
  };

  const renderImage = async (
    asstId: string,
    getPrompt: () => Promise<string>,
    fromRedraw = false,
  ) => {
    setGenerating(true);
    setDrawing(true);
    setSlow(null);
    await activateKeepAwakeAsync('gen');
    const patch = patchFor(asstId);
    let timer: ReturnType<typeof setInterval> | null = null;
    try {
      const finalPrompt = await getPrompt();
      const style = DRAW_STYLES.find((x) => x.id === p.settings.sdStyle) ?? DRAW_STYLES[0];
      const negative = [p.settings.sdNegative, style.negative].filter(Boolean).join(', ');
      patch((m) => ({ ...m, text: `🎨 ${finalPrompt}`, drawPrompt: finalPrompt }));
      await ensureGallery();
      const out = `${GALLERY_DIR}gen-${Date.now()}.png`;
      const fixed = parseInt((p.settings.sdSeed ?? '').trim(), 10);
      let seed =
        !fromRedraw && isFinite(fixed) && fixed >= 0
          ? fixed
          : Math.floor(Math.random() * 2147483647);
      if (cloud) {
        const n = phasePlan.current.n;
        phasePlan.current.i = n;
        const t0 = Date.now();
        const tick = () =>
          setStatus(
            `[${n}/${n}] Рисую в облаке… ${Math.round((Date.now() - t0) / 1000)} с ` +
              '(первый запрос может занять до минуты)',
          );
        tick();
        timer = setInterval(tick, 1000);
        const ctl = new AbortController();
        abortRef.current = ctl;
        const r = await cloudDraw(
          p.settings,
          {
            prompt: finalPrompt,
            negative,
            width: p.settings.cloudSdSize,
            height: p.settings.cloudSdSize,
            steps: p.settings.cloudSdSteps,
            guidance: p.settings.cloudSdCfg,
            quality: p.settings.cloudQuality,
            seed,
            outUri: out,
          },
          ctl.signal,
        );
        seed = r.seed;
      } else {
        if (keepLlm) {
          phaseStatus('Загружаю художника (языковая модель остаётся в памяти)…');
        } else {
          phaseStatus('Выгружаю языковую модель и загружаю художника…');
          await unloadModel();
        }
        await drawImage({
          seed,
          modelUri: p.sdUri as string,
          prompt: finalPrompt,
          negative,
          size: p.settings.sdSize,
          steps: p.settings.sdSteps,
          cfg: p.settings.sdCfg,
          threads: p.settings.nThreads,
          outUri: out,
          sampler: p.settings.sdSampler,
          scheduler: p.settings.sdScheduler,
          filter: style.filter ?? '',
          onProgress: (step, steps) => {
            const n = phasePlan.current.n;
            phasePlan.current.i = n;
            setStatus(`[${n}/${n}] Рисую: шаг ${step} из ${steps}…`);
          },
        });
      }
      patch((m) => ({
        ...m,
        text: `🎨 ${finalPrompt}`,
        images: [out],
        generated: true,
        stats: `seed ${seed}`,
      }));
    } catch (e: any) {
      patch((m) => ({ ...m, text: `⚠️ ${String(e?.message ?? e)}` }));
    } finally {
      if (timer) clearInterval(timer);
      abortRef.current = null;
      if (!cloud) await releaseDrawer(); // отдаём память обратно под чат
      setDrawing(false);
      setGenerating(false);
      deactivateKeepAwake('gen');
    }
  };

  const saveToGallery = async (uri: string) => {
    try {
      const perm = await MediaLibrary.requestPermissionsAsync(true);
      if (!perm.granted) {
        Alert.alert('Нет доступа', 'Разреши сохранение в галерею в настройках приложения.');
        return;
      }
      await MediaLibrary.saveToLibraryAsync(uri);
      Alert.alert('Готово', 'Картинка сохранена в галерею.');
    } catch (e: any) {
      Alert.alert('Не удалось сохранить', String(e?.message ?? e));
    }
  };

  const toggleDraw = () => {
    if (!canDraw) {
      Alert.alert(
        'Нет модели-художника',
        'Вернись на экран «Модели», скачай художника (SD-Turbo) и отметь его.',
      );
      return;
    }
    setDrawMode((v) => !v);
  };

  const shareImage = async (uri: string) => {
    try {
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, { mimeType: 'image/png' });
      }
    } catch (e: any) {
      Alert.alert('Не удалось поделиться', String(e?.message ?? e));
    }
  };

  const newChat = () => {
    if (generating) return;
    setMessages([]);
    setPending([]);
    FS.deleteAsync(HISTORY_FILE, { idempotent: true }).catch(() => {});
  };

  const renderItem = ({ item }: { item: ChatMsg }) => {
    const mine = item.role === 'user';
    const waiting = !mine && generating && (!item.text || (drawing && item.images.length === 0));
    return (
      <View
        style={{
          alignSelf: mine ? 'flex-end' : 'flex-start',
          maxWidth: '88%',
          backgroundColor: mine ? C.user : C.card,
          borderRadius: 14,
          padding: 10,
          marginVertical: 5,
          borderWidth: 1,
          borderColor: C.border,
        }}
      >
        {item.images.length > 0 ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginBottom: 6 }}>
            {item.images.map((u) => (
              <Pressable key={u} onPress={() => item.generated && shareImage(u)}>
                <Image
                  source={{ uri: u }}
                  style={
                    item.generated
                      ? { width: 260, height: 260, borderRadius: 10, marginBottom: 6 }
                      : { width: 110, height: 110, borderRadius: 8, marginRight: 6, marginBottom: 6 }
                  }
                />
              </Pressable>
            ))}
          </View>
        ) : null}
        {waiting && item.text ? <Text style={[S.text, { marginBottom: 6 }]} selectable>{item.text}</Text> : null}
        {waiting ? (
          <View style={S.row}>
            <ActivityIndicator color={C.accent} />
            <Text style={[S.dim, { marginLeft: 8, flexShrink: 1 }]}>{status}</Text>
          </View>
        ) : (
          <Text style={S.text} selectable>
            {item.text}
          </Text>
        )}
        {item.generated && item.images.length > 0 ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginTop: 4 }}>
            <Pressable
              onPress={() => item.images[0] && saveToGallery(item.images[0])}
              style={[S.btn2, { paddingVertical: 6, marginRight: 6, marginBottom: 4 }]}
            >
              <Text style={S.btn2Text}>Сохранить в галерею</Text>
            </Pressable>
            {item.drawPrompt && canDraw ? (
              <Pressable
                onPress={() => redraw(item.drawPrompt as string)}
                disabled={generating}
                style={[
                  S.btn2,
                  { paddingVertical: 6, marginBottom: 4 },
                  generating ? S.disabled : null,
                ]}
              >
                <Text style={S.btn2Text}>Ещё вариант</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        {item.generated ? (
          <Text style={[S.dim, { fontSize: 11 }]}>Нажми на картинку, чтобы поделиться</Text>
        ) : null}
        {item.stats ? <Text style={[S.dim, { marginTop: 4, fontSize: 11 }]}>{item.stats}</Text> : null}
      </View>
    );
  };

  return (
    <KeyboardAvoidingView style={S.fill} behavior="padding">
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          padding: 10,
          borderBottomWidth: 1,
          borderBottomColor: C.border,
        }}
      >
        <Pressable onPress={p.onBack} style={[S.btn2, { paddingVertical: 6 }]}>
          <Text style={S.btn2Text}>‹ Модели</Text>
        </Pressable>
        <Text style={[S.dim, { flex: 1, marginHorizontal: 10 }]} numberOfLines={1}>
          {p.modelName}
        </Text>
        <Pressable onPress={newChat} style={[S.btn2, { paddingVertical: 6, marginRight: 6 }]}>
          <Text style={S.btn2Text}>Новый</Text>
        </Pressable>
        <Pressable
          onPress={() => setShowSettings(true)}
          style={[S.btn2, { paddingVertical: 6 }]}
        >
          <Text style={S.btn2Text}>⚙</Text>
        </Pressable>
      </View>

      {phase === 'loading' ? (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <ActivityIndicator size="large" color={C.accent} />
          <Text style={[S.text, { marginTop: 14, textAlign: 'center' }]}>Загружаю модель…</Text>
          <Text style={[S.dim, { marginTop: 6, textAlign: 'center' }]}>
            Первый запуск может занять до минуты.
          </Text>
        </View>
      ) : phase === 'error' ? (
        <View style={{ flex: 1, padding: 24, justifyContent: 'center' }}>
          <Text style={[S.text, { color: C.danger }]}>Не удалось запустить модель</Text>
          <Text style={[S.dim, { marginTop: 8 }]}>{loadError}</Text>
          <Pressable style={[S.btn, { marginTop: 16 }]} onPress={() => load(p.settings)}>
            <Text style={S.btnText}>Попробовать снова</Text>
          </Pressable>
          <Text style={[S.dim, { marginTop: 12 }]}>
            Если не хватает памяти: закрой другие приложения, выбери модель 4B или уменьши размер
            контекста в настройках.
          </Text>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(m) => m.id}
          renderItem={renderItem}
          contentContainerStyle={{ padding: 12, flexGrow: 1 }}
          onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
          ListEmptyComponent={
            <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24 }}>
              <Text style={[S.dim, { textAlign: 'center' }]}>
                Напиши сообщение или прикрепи картинку.
                {visionOk ? '' : '\n⚠️ Зрение не активно: проверь mmproj.'}
              </Text>
            </View>
          }
        />
      )}

      {phase === 'ready' ? (
        <View style={{ borderTopWidth: 1, borderTopColor: C.border, padding: 8 }}>
          {slow ? <Text style={[S.dim, { color: C.danger, marginBottom: 6 }]}>{slow}</Text> : null}
          {drawMode ? (
            <Pressable onPress={() => setEnhance((v) => !v)} style={{ marginBottom: 6 }}>
              <Text style={S.dim}>
                🎨 Режим рисования ({cloud ? p.settings.cloudSdSize : p.settings.sdSize}px, {cloud ? (p.settings.cloudSdSteps > 0 ? `${p.settings.cloudSdSteps} шагов` : 'авто-шаги') + (p.settings.cloudQuality === 'high' ? ', высокое качество' : '') : `${p.settings.sdSteps} шагов`}). Модель
                пишет промпт за тебя: {enhance ? 'ВКЛ' : 'ВЫКЛ'} (нажми, чтобы переключить).
                Готовый английский промпт (от 12 слов) пропускает этот шаг. Если выключено, пиши по-английски.
              </Text>
            </Pressable>
          ) : null}
          {drawMode ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ marginBottom: 6 }}
              keyboardShouldPersistTaps="handled"
            >
              {DRAW_STYLES.map((st) => {
                const on = p.settings.sdStyle === st.id;
                return (
                  <Pressable
                    key={st.id}
                    onPress={() => p.onSettingsChange({ ...p.settings, sdStyle: st.id })}
                    style={[S.btn2, { marginRight: 6, paddingVertical: 6 }, on ? { borderColor: C.accent } : null]}
                  >
                    <Text style={[S.btn2Text, on ? { color: C.accent } : null]}>{st.title}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}
          {pending.length > 0 ? (
            <View style={{ flexDirection: 'row', marginBottom: 6 }}>
              {pending.map((u) => (
                <Pressable
                  key={u}
                  onPress={() => setPending((cur) => cur.filter((x) => x !== u))}
                  style={{ marginRight: 6 }}
                >
                  <Image source={{ uri: u }} style={{ width: 56, height: 56, borderRadius: 8 }} />
                  <Text
                    style={{
                      position: 'absolute',
                      right: 2,
                      top: 0,
                      color: '#fff',
                      fontWeight: '700',
                    }}
                  >
                    ✕
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          <View style={{ flexDirection: 'row', alignItems: 'flex-end' }}>
            <Pressable
              onPress={pickCamera}
              disabled={generating || drawMode}
              style={[S.btn2, { marginRight: 6 }, generating || drawMode ? S.disabled : null]}
            >
              <Text style={S.btn2Text}>📷</Text>
            </Pressable>
            <Pressable
              onPress={pickGallery}
              disabled={generating || drawMode}
              style={[S.btn2, { marginRight: 6 }, generating || drawMode ? S.disabled : null]}
            >
              <Text style={S.btn2Text}>🖼</Text>
            </Pressable>
            <Pressable
              onPress={toggleDraw}
              disabled={generating}
              style={[
                S.btn2,
                { marginRight: 6 },
                drawMode ? { borderColor: C.accent } : null,
                generating ? S.disabled : null,
              ]}
            >
              <Text style={S.btn2Text}>🎨</Text>
            </Pressable>
            <TextInput
              style={[S.input, { flex: 1, maxHeight: 120 }]}
              value={input}
              onChangeText={setInput}
              placeholder={drawMode ? 'Опиши картинку' : 'Сообщение'}
              placeholderTextColor={C.dim}
              multiline
            />
            {generating ? (
              <Pressable
                onPress={() => (cloud ? abortRef.current?.abort() : drawing ? cancelDrawing() : stopGeneration())}
                style={[S.btn, { marginLeft: 6 }]}
              >
                <Text style={S.btnText}>■</Text>
              </Pressable>
            ) : (
              <Pressable onPress={send} style={[S.btn, { marginLeft: 6 }]}>
                <Text style={S.btnText}>➤</Text>
              </Pressable>
            )}
          </View>
        </View>
      ) : null}

      <SettingsModal
        key={showSettings ? 'open' : 'closed'}
        visible={showSettings}
        cloud={cloud}
        settings={p.settings}
        onClose={() => setShowSettings(false)}
        onSave={(ns) => {
          const reload =
            !cloud &&
            ns.nCtx !== p.settings.nCtx ||
            ns.nThreads !== p.settings.nThreads ||
            ns.nUbatch !== p.settings.nUbatch ||
            ns.flashAttn !== p.settings.flashAttn ||
            ns.lazyVision !== p.settings.lazyVision ||
            ns.imageMaxTokens !== p.settings.imageMaxTokens;
          p.onSettingsChange(ns);
          setShowSettings(false);
          if (reload) {
            setMessages([]);
            load(ns);
          }
        }}
      />
    </KeyboardAvoidingView>
  );
}
