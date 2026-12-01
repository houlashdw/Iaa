export type Preset = {
  id: string;
  title: string;
  note: string;
  modelUrl: string;
  mmprojUrl: string;
};

const HF_8B =
  'https://huggingface.co/prithivMLmods/Qwen3-VL-8B-Instruct-abliterated-v2-GGUF/resolve/main';
const HF_4B =
  'https://huggingface.co/noctrex/Huihui-Qwen3-VL-4B-Instruct-abliterated-GGUF/resolve/main';

// Названия файлов проверены по страницам репозиториев на Hugging Face.
export const PRESETS: Preset[] = [
  {
    id: 'qwen3vl-4b',
    title: 'Huihui Qwen3-VL 4B abliterated (Q4_K_M) — рекомендуется',
    note: 'Быстрее и надёжно помещается в память. Скачать ~3.3 ГБ.',
    modelUrl: `${HF_4B}/Huihui-Qwen3-VL-4B-Instruct-abliterated-Q4_K_M.gguf`,
    mmprojUrl: `${HF_4B}/mmproj-F16.gguf`,
  },
  {
    id: 'qwen3vl-8b',
    title: 'Qwen3-VL 8B abliterated (Q4_K_M)',
    note:
      'Умнее, но тяжёлая: нужно ~8 ГБ СВОБОДНОЙ памяти (закрой всё остальное). ' +
      'Если ответы идут медленнее 1 токена в секунду, бери 4B. Скачать ~5.8 ГБ.',
    modelUrl: `${HF_8B}/Qwen3-VL-8B-Instruct-abliterated-v2.Q4_K_M.gguf`,
    mmprojUrl: `${HF_8B}/Qwen3-VL-8B-Instruct-abliterated-v2.mmproj-Q8_0.gguf`,
  },
];

export type SdProfile = {
  steps: number;
  size: number;
  cfg: number;
  sampler: string;
  scheduler: string;
};

export type SdPreset = {
  id: string;
  title: string;
  note: string;
  url: string;
  profile: SdProfile;
};

export const SD_PRESETS: SdPreset[] = [
  {
    id: 'sd-turbo',
    title: 'SD-Turbo (Q8): самый быстрый',
    note: '~2 ГБ. 4 шага. Быстро, но возможны артефакты (руки, лица, детали).',
    url: 'https://huggingface.co/Green-Sky/SD-Turbo-GGUF/resolve/main/sd_turbo-f16-q8_0.gguf',
    profile: { steps: 4, size: 512, cfg: 1.0, sampler: 'euler', scheduler: 'discrete' },
  },
  {
    id: 'dreamshaper-lcm',
    title: 'DreamShaper-7 LCM: качественнее',
    note:
      '~2.1 ГБ. 6 шагов, чище детали и лица, лучше с аниме и иллюстрациями. ' +
      'Лицензия CreativeML OpenRAIL-M.',
    url: 'https://huggingface.co/darkmaniac7/TokForge-DreamShaper-LCM-GGUF/resolve/main/dreamshaper-7-lcm-f16.gguf',
    profile: { steps: 6, size: 512, cfg: 1.5, sampler: 'lcm', scheduler: 'lcm' },
  },
];

export type DrawStyle = {
  id: string;
  title: string;
  suffix: string;
  negative: string;
  filter?: 'pencil';
};

export const DRAW_STYLES: DrawStyle[] = [
  { id: 'none', title: 'Без стиля', suffix: '', negative: '' },
  {
    id: 'digital',
    title: 'Диджитал-арт (планшет)',
    suffix: 'digital painting, painterly soft shading, rim lighting, rich colors, concept art, detailed',
    negative: 'photo, 3d render, lowres, blurry, deformed, bad anatomy, bad hands, extra fingers, watermark',
  },
  {
    id: 'digital-anime',
    title: 'Диджитал аниме-арт',
    suffix: 'anime illustration, clean lineart, soft shading, vibrant colors, detailed eyes, sharp focus',
    negative: 'photo, realistic, 3d render, lowres, blurry, bad anatomy, bad hands, extra fingers, watermark',
  },
  {
    id: 'anime',
    title: 'Аниме',
    suffix: 'anime style, clean lineart, cel shading, vibrant colors, sharp focus',
    negative: 'photo, realistic, 3d, lowres, bad anatomy, bad hands, extra fingers',
  },
  {
    id: 'pencil',
    title: 'Карандаш + штриховка',
    suffix: 'graphite pencil drawing, hatching and cross-hatching, monochrome sketch on paper, fine linework',
    negative: 'color, photo, blurry, lowres, deformed',
    filter: 'pencil',
  },
  {
    id: 'ink',
    title: 'Тушь / манга',
    suffix: 'black ink illustration, bold linework, hatching, high contrast, manga style, monochrome',
    negative: 'color, photo, blurry, lowres, deformed',
  },
  {
    id: 'watercolor',
    title: 'Акварель',
    suffix: 'watercolor painting, soft washes, paper texture, delicate gradients',
    negative: 'photo, lowres, blurry, deformed',
  },
  {
    id: 'oil',
    title: 'Масло',
    suffix: 'oil painting, visible brush strokes, rich colors, dramatic lighting',
    negative: 'photo, lowres, blurry, deformed',
  },
  {
    id: 'real',
    title: 'Реализм',
    suffix: 'photorealistic, natural lighting, 85mm photo, sharp focus',
    negative: 'cartoon, anime, painting, lowres, blurry, deformed, bad anatomy',
  },
  {
    id: '3d',
    title: '3D',
    suffix: '3d render, soft studio lighting, smooth materials, octane render',
    negative: 'lowres, blurry, deformed, flat',
  },
];

export const PROMPT_ENHANCER_SYSTEM =
  'You are a prompt writer for Stable Diffusion 1.5 / 2.1 (CLIP text encoder, 77-token limit). ' +
  "Turn the user's request (any language) into ONE English image prompt of at most 45 words. " +
  'Structure: main subject with 2-3 concrete visual details (pose, clothing, expression, colors), ' +
  'then setting/background, then lighting and mood, then camera angle or composition. ' +
  'Rules: describe exactly ONE main subject unless the user asks for more; do not copy the user\'s ' +
  'wording, rephrase it with fresh, specific details; invent a distinct composition each time ' +
  '(vary angle, time of day, palette); no negations, no style or quality words like "masterpiece" ' +
  '(the style is added separately); no text in the image. ' +
  'Output ONLY the prompt as comma-separated phrases, no quotes, no explanations.\n\n' +
  'Examples:\n' +
  'User: кошка на подоконнике\n' +
  'Prompt: a fluffy ginger cat curled up on a wooden windowsill, rainy window behind it, ' +
  'warm lamp glow, cozy evening, low side-angle view\n' +
  'User: дракон над городом\n' +
  'Prompt: a huge green dragon with spread wings soaring above a medieval city at sunset, ' +
  'orange clouds, tiny rooftops below, dramatic wide aerial view\n' +
  'User: девушка-самурай\n' +
  'Prompt: a young female samurai in red and black armor holding a katana, standing in a bamboo ' +
  'forest, misty morning light, calm fierce expression, medium shot from slightly below';

/** Улучшатель для облачной модели: стиль промпта зависит от активной модели (/v1/models). */
export function cloudEnhancerSystem(style: 'tags' | 'natural', maxWords: number): string {
  if (style === 'tags') {
    const w = Math.max(20, Math.min(maxWords - 10, 50));
    return PROMPT_ENHANCER_SYSTEM.replace(/Stable Diffusion 1\.5 \/ 2\.1 \(CLIP text encoder, 77-token limit\)/, 'Stable Diffusion XL (77-token limit)').replace('at most 45 words', `at most ${w} words`);
  }
  const w = Math.max(30, Math.min(maxWords - 20, 80));
  return (
    'You are a prompt writer for a modern text-to-image model (FLUX / Z-Image) that understands natural language. ' +
    "Turn the user's request (any language) into ONE English image description of 2-4 sentences, at most " +
    `${w} words. Describe: the main subject with concrete details (pose, anatomy, clothing, expression, colors), ` +
    'the setting, the lighting and mood, and the camera angle or composition, in plain flowing sentences. ' +
    'Rules: exactly ONE main subject unless the user asks for more, say clearly how many people or objects there are; ' +
    'show hands naturally (resting, holding something) and keep the pose simple; no negations ("no", "without"), ' +
    'no tag lists, no words like "masterpiece" or "8k" (the style is added separately); no text in the image. ' +
    'Output ONLY the description, no quotes, no explanations.\n\n' +
    'Example:\nUser: кошка на подоконнике\n' +
    'Description: A fluffy ginger cat is curled up asleep on a wooden windowsill. Rain streaks the window behind it ' +
    'and a warm lamp lights the room softly. Low side-angle view, cozy evening mood.'
  );
}

/** Допустимая длина ответа улучшателя (иначе берём исходный запрос). */
export const ENHANCER_MAX_CHARS = 420;
/** То же для облака: описания для FLUX/Z-Image длиннее. */
export const CLOUD_ENHANCER_MAX_CHARS = 900;

/** Прежнее значение imageMaxTokens по умолчанию (для миграции настроек). */
export const OLD_DEFAULT_IMAGE_TOKENS = 512;

/** Запрос уже похож на готовый английский промпт: улучшатель не нужен. */
export function looksLikeEnglishPrompt(s: string): boolean {
  if (/[\u0400-\u04FF]/.test(s)) return false;
  const words = s.split(/\s+/).filter((w) => /[A-Za-z]/.test(w));
  return words.length >= 12;
}

export const DEFAULT_SYSTEM_PROMPT =
  'Ты полезный ассистент. Отвечай на языке пользователя. Если есть изображение, внимательно его опиши и ответь на вопрос.';

export type Settings = {
  systemPrompt: string;
  nCtx: number;
  nThreads: number;
  imageMaxTokens: number;
  nUbatch: number; // физический батч обработки промпта
  flashAttn: boolean; // flash attention ('auto' в llama.cpp)
  lazyVision: boolean; // грузить mmproj только при первой картинке
  keepLlmDrawing: 'auto' | 'on' | 'off'; // держать LLM в памяти при рисовании
  temperature: number;
  maxNewTokens: number;
  sdSteps: number;
  sdSize: number;
  sdCfg: number;
  sdNegative: string;
  sdSampler: string;
  sdScheduler: string;
  sdStyle: string;
  sdSeed: string; // пусто = случайный
  cloudEnabled: boolean; // режим «Облако»
  cloudUrl: string;
  cloudKey: string;
  cloudSdSize: number;
  cloudSdSteps: number;
  cloudSdCfg: number;
  cloudQuality: 'fast' | 'high'; // «быстро» / «высокое» (hires-проход на сервере)
};

export const DEFAULT_SETTINGS: Settings = {
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  nCtx: 4096,
  nThreads: 4,
  imageMaxTokens: 384,
  nUbatch: 512,
  flashAttn: true,
  lazyVision: true,
  keepLlmDrawing: 'auto',
  temperature: 0.7,
  maxNewTokens: 1024,
  sdSteps: 4,
  sdSize: 512,
  sdCfg: 1.0,
  sdNegative: 'blurry, low quality, deformed, watermark, text',
  sdSampler: 'euler',
  sdScheduler: 'discrete',
  sdStyle: 'digital',
  sdSeed: '',
  cloudEnabled: false,
  cloudUrl: '',
  cloudKey: '',
  cloudSdSize: 1024,
  cloudSdSteps: 0, // 0 = по умолчанию для модели на сервере
  cloudSdCfg: -1, // <0 = по умолчанию для модели на сервере
  cloudQuality: 'fast',
};
