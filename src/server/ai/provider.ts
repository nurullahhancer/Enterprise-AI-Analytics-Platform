import { GoogleGenAI } from '@google/genai';
import { recordOperation } from '../../lib/metrics';

export type AiProviderName = 'gemini' | 'nvidia';

export interface AiConfiguration {
  provider: AiProviderName;
  configured: boolean;
  model: string;
  issue?: 'missing-key' | 'invalid-provider' | 'invalid-model';
}

export interface AiResponse {
  text: string;
  provider: AiProviderName;
  model: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    costMicroUsd: number;
    estimated: boolean;
  };
}

export class AiProviderError extends Error {
  status: number;
  code: string;
  retryAfter?: string;

  constructor(status: number, code: string, message: string, retryAfter?: string) {
    super(message);
    this.name = 'AiProviderError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

const NVIDIA_CHAT_COMPLETIONS_URL = process.env.NVIDIA_BASE_URL?.trim() || 'https://integrate.api.nvidia.com/v1/chat/completions';
const DEFAULT_NVIDIA_MODEL = 'nvidia/nemotron-3-super-120b-a12b';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const MODEL_NAME_RE = /^[a-z0-9][a-z0-9._/-]{1,120}$/i;

function selectedProvider(): AiProviderName | 'invalid' {
  const provider = (process.env.AI_PROVIDER || 'auto').trim().toLowerCase();
  if (provider === 'nvidia') return 'nvidia';
  if (provider === 'gemini') return 'gemini';
  if (provider === 'auto' || provider === '') {
    if (process.env.NVIDIA_API_KEY) return 'nvidia';
    return 'gemini';
  }
  return 'invalid';
}

function boundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(parsed, max));
}

function tokenCount(value: unknown, fallbackText: string): { value: number; estimated: boolean } {
  const parsed = Number(value);
  if (Number.isSafeInteger(parsed) && parsed >= 0) return { value: parsed, estimated: false };
  return { value: Math.max(1, Math.ceil(fallbackText.length / 4)), estimated: true };
}

function pricePerMillion(name: string): number {
  const parsed = Number(process.env[name] || 0);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1_000 ? parsed : 0;
}

const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  'gemini-2.5-flash': { input: 0.075, output: 0.30 },
  'gemini-1.5-flash': { input: 0.075, output: 0.30 },
  'gemini-1.5-pro': { input: 1.25, output: 5.00 },
  'meta/llama-3.3-70b-instruct': { input: 0.70, output: 0.80 },
  'meta/llama-3.1-70b-instruct': { input: 0.70, output: 0.80 },
  'nvidia/llama-3.1-nemotron-70b-instruct': { input: 0.70, output: 0.80 }
};

function usageFor(prompt: string, text: string, input: unknown, output: unknown, model?: string): AiResponse['usage'] {
  const inputTokens = tokenCount(input, prompt);
  const outputTokens = tokenCount(output, text);

  const pricing = model && MODEL_PRICING[model] ? MODEL_PRICING[model] : null;
  const inputRate = pricing ? pricing.input : pricePerMillion('AI_INPUT_COST_PER_MILLION_USD');
  const outputRate = pricing ? pricing.output : pricePerMillion('AI_OUTPUT_COST_PER_MILLION_USD');

  const costMicroUsd = Math.round(
    inputTokens.value * inputRate + outputTokens.value * outputRate
  );
  return {
    inputTokens: inputTokens.value,
    outputTokens: outputTokens.value,
    costMicroUsd,
    estimated: inputTokens.estimated || outputTokens.estimated
  };
}

/**
 * Ölçüldü (canlı bir testte): istemci bağlantıyı kestiğinde (Durdur/sekme
 * kapatma) sunucu, harici sinyali iç zaman-aşımı denetleyicisine bağladığı
 * için ortaya çıkan `AbortError`'ı hep "AI sağlayıcı zaman aşımına uğradı"
 * olarak logluyordu — oysa sağlayıcı hiç yavaş değildi, istemci vazgeçmişti.
 * Bu ayrım (`externallyAborted`) log/gözlemlenebilirlik doğruluğu için önemli:
 * aksi hâlde gerçek sağlayıcı yavaşlığı ile normal kullanıcı iptalleri
 * birbirinden ayırt edilemez, yanlış "sağlayıcı güvenilmez" izlenimi oluşur.
 */
function normalizeProviderError(error: unknown, externallyAborted = false): AiProviderError {
  if (error instanceof AiProviderError) return error;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    if (externallyAborted) {
      return new AiProviderError(499, 'AI_REQUEST_CANCELLED', 'İstek istemci tarafından iptal edildi.');
    }
    return new AiProviderError(504, 'AI_PROVIDER_TIMEOUT', 'AI sağlayıcı zaman aşımına uğradı.');
  }
  return new AiProviderError(502, 'AI_PROVIDER_UNAVAILABLE', 'AI sağlayıcıya ulaşılamadı.');
}

function retryable(error: AiProviderError): boolean {
  return error.status === 429 || error.status === 502 || error.status === 504;
}

/**
 * Bir çağıran (ör. `chat.ts`) sinyali abort edilmişse (kullanıcı "Durdur"a
 * bastı veya sekmeyi kapattı), bunu iç zaman-aşımı denetleyicisine
 * yansıtır — ki üst düzey `fetch`/SDK çağrısı GERÇEKTEN iptal edilsin.
 * Ölçüldü: eskiden istemci isteği iptal ettiğinde sunucu bunu hiç fark
 * etmiyor, ücretli sağlayıcı çağrısını sonuna kadar çalıştırmaya devam
 * ediyordu — hem gereksiz maliyet hem kapanmış bir yanıta yazma riski.
 */
function linkExternalAbort(controller: AbortController, externalSignal?: AbortSignal): () => void {
  if (!externalSignal) return () => undefined;
  if (externalSignal.aborted) { controller.abort(); return () => undefined; }
  const onAbort = () => controller.abort();
  externalSignal.addEventListener('abort', onAbort, { once: true });
  return () => externalSignal.removeEventListener('abort', onAbort);
}

async function withRetry<T>(operation: () => Promise<T>, externalSignal?: AbortSignal): Promise<T> {
  const retries = boundedInteger(process.env.AI_MAX_RETRIES, 2, 0, 3);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (rawError) {
      const error = normalizeProviderError(rawError, externalSignal?.aborted);
      // Kullanıcı isteği iptal ettiyse (sinyal abort edildiyse) YENİDEN
      // DENEME yapılmaz — aksi hâlde iptal edilmiş bir isteği 2 kez daha
      // (gereksiz maliyetle) tekrarlamış oluruz.
      if (externalSignal?.aborted || attempt >= retries || !retryable(error)) throw error;
      const providerDelay = Number(error.retryAfter);
      const delayMs = Number.isFinite(providerDelay)
        ? Math.min(Math.max(providerDelay * 1_000, 250), 5_000)
        : Math.min(250 * (2 ** attempt), 2_000);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

function modelFor(provider: AiProviderName): string {
  if (provider === 'nvidia') return process.env.NVIDIA_AI_MODEL || DEFAULT_NVIDIA_MODEL;
  return process.env.GEMINI_AI_MODEL || DEFAULT_GEMINI_MODEL;
}

function geminiClient(): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY!,
    httpOptions: { timeout: boundedInteger(process.env.AI_REQUEST_TIMEOUT_MS, 30_000, 5_000, 300_000) }
  });
}

export function getAiConfiguration(): AiConfiguration {
  const provider = selectedProvider();
  if (provider === 'invalid') {
    return { provider: 'gemini', configured: false, model: DEFAULT_GEMINI_MODEL, issue: 'invalid-provider' };
  }

  const model = modelFor(provider);
  if (!MODEL_NAME_RE.test(model)) {
    return { provider, configured: false, model, issue: 'invalid-model' };
  }

  const configured = provider === 'nvidia' ? Boolean(process.env.NVIDIA_API_KEY) : Boolean(process.env.GEMINI_API_KEY);
  return { provider, configured, model, issue: configured ? undefined : 'missing-key' };
}

export interface AiRequestOptions {
  /** Verildiğinde ve abort edildiğinde, devam eden sağlayıcı çağrısı da iptal edilir. */
  signal?: AbortSignal;
}

export async function generateAiResponse(prompt: string, options: AiRequestOptions = {}): Promise<AiResponse> {
  const config = getAiConfiguration();
  if (!config.configured) {
    throw new AiProviderError(503, 'AI_NOT_CONFIGURED', 'AI servis anahtarı yapılandırılmadı.');
  }

  const started = performance.now();
  try {
    const response = await withRetry(() => config.provider === 'nvidia'
      ? generateNvidiaResponse(prompt, config.model, options.signal)
      : generateGeminiResponse(prompt, config.model, options.signal), options.signal);
    recordOperation('llm', performance.now() - started, true);
    return response;
  } catch (error) {
    recordOperation('llm', performance.now() - started, false);
    throw error;
  }
}

async function generateGeminiResponse(prompt: string, model: string, signal?: AbortSignal): Promise<AiResponse> {
  const ai = geminiClient();
  const response = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    config: {
      maxOutputTokens: boundedInteger(process.env.AI_MAX_OUTPUT_TOKENS, 8_192, 128, 8_192),
      temperature: 0.2,
      abortSignal: signal
    }
  });
  if (!response.text) {
    throw new AiProviderError(502, 'AI_EMPTY_RESPONSE', 'AI servisinden boş yanıt alındı.');
  }
  const metadata = (response as unknown as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } }).usageMetadata;
  return {
    text: response.text,
    provider: 'gemini',
    model,
    usage: usageFor(prompt, response.text, metadata?.promptTokenCount, metadata?.candidatesTokenCount, model)
  };
}

async function generateNvidiaResponse(prompt: string, model: string, externalSignal?: AbortSignal): Promise<AiResponse> {
  const timeoutMs = boundedInteger(process.env.AI_REQUEST_TIMEOUT_MS, 60_000, 5_000, 300_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const unlink = linkExternalAbort(controller, externalSignal);

  try {
    const response = await fetch(NVIDIA_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.NVIDIA_API_KEY!}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.2,
        top_p: 0.9,
        max_tokens: boundedInteger(process.env.AI_MAX_OUTPUT_TOKENS, 8_192, 128, 16_384),
        stream: false,
        chat_template_kwargs: { thinking: false }
      }),
      signal: controller.signal
    });

    const retryAfter = response.headers.get('retry-after') || undefined;
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new AiProviderError(503, 'AI_PROVIDER_AUTH_FAILED', 'AI servis anahtarı geçersiz veya yetkisiz.');
      }
      if (response.status === 429) {
        throw new AiProviderError(429, 'AI_PROVIDER_RATE_LIMITED', 'AI sağlayıcı kullanım limitine ulaştı.', retryAfter);
      }
      if (response.status === 422) {
        throw new AiProviderError(502, 'AI_PROVIDER_REQUEST_REJECTED', 'AI sağlayıcı isteği kabul etmedi.');
      }
      throw new AiProviderError(502, 'AI_PROVIDER_UNAVAILABLE', 'AI sağlayıcı geçici olarak yanıt veremiyor.');
    }

    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > 2_000_000) {
      throw new AiProviderError(502, 'AI_RESPONSE_TOO_LARGE', 'AI sağlayıcı beklenenden büyük yanıt döndürdü.');
    }

    const body = await response.json() as {
      choices?: Array<{ message?: { content?: unknown }, delta?: { content?: unknown } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = body.choices?.[0]?.message?.content ?? body.choices?.[0]?.delta?.content;
    if (typeof text !== 'string' || !text.trim()) {
      throw new AiProviderError(502, 'AI_EMPTY_RESPONSE', 'AI servisinden boş yanıt alındı.');
    }
    return {
      text,
      provider: 'nvidia',
      model,
      usage: usageFor(prompt, text, body.usage?.prompt_tokens, body.usage?.completion_tokens, model)
    };
  } catch (error) {
    if (error instanceof AiProviderError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      if (externalSignal?.aborted) {
        throw new AiProviderError(499, 'AI_REQUEST_CANCELLED', 'İstek istemci tarafından iptal edildi.');
      }
      throw new AiProviderError(504, 'AI_PROVIDER_TIMEOUT', 'AI sağlayıcı zaman aşımına uğradı.');
    }
    throw new AiProviderError(502, 'AI_PROVIDER_UNAVAILABLE', 'AI sağlayıcıya ulaşılamadı.');
  } finally {
    clearTimeout(timer);
    unlink();
  }
}

export async function generateAiResponseStream(
  prompt: string,
  onChunk: (text: string) => void,
  options: AiRequestOptions = {}
): Promise<AiResponse> {
  const config = getAiConfiguration();
  if (!config.configured) {
    throw new AiProviderError(503, 'AI_NOT_CONFIGURED', 'AI servis anahtarı yapılandırılmadı.');
  }

  const started = performance.now();
  try {
    const response = await withRetry(() => config.provider === 'nvidia'
      ? generateNvidiaResponseStream(prompt, config.model, onChunk, options.signal)
      : generateGeminiResponseStream(prompt, config.model, onChunk, options.signal), options.signal);
    recordOperation('llm', performance.now() - started, true);
    return response;
  } catch (error) {
    recordOperation('llm', performance.now() - started, false);
    throw error;
  }
}

async function generateGeminiResponseStream(prompt: string, model: string, onChunk: (text: string) => void, signal?: AbortSignal): Promise<AiResponse> {
  const ai = geminiClient();
  const responseStream = await ai.models.generateContentStream({
    model,
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    config: {
      maxOutputTokens: boundedInteger(process.env.AI_MAX_OUTPUT_TOKENS, 8_192, 128, 8_192),
      temperature: 0.2,
      abortSignal: signal
    }
  });
  let text = '';
  let lastUsage: { promptTokenCount?: number; candidatesTokenCount?: number } | undefined = undefined;

  for await (const chunk of responseStream) {
    const chunkText = chunk.text || '';
    text += chunkText;
    if (chunkText) {
      onChunk(chunkText);
    }
    const metadata = (chunk as unknown as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } }).usageMetadata;
    if (metadata) {
      lastUsage = metadata;
    }
  }
  if (!text) {
    throw new AiProviderError(502, 'AI_EMPTY_RESPONSE', 'AI servisinden boş yanıt alındı.');
  }
  return {
    text,
    provider: 'gemini',
    model,
    usage: usageFor(prompt, text, lastUsage?.promptTokenCount, lastUsage?.candidatesTokenCount, model)
  };
}

async function generateNvidiaResponseStream(prompt: string, model: string, onChunk: (text: string) => void, externalSignal?: AbortSignal): Promise<AiResponse> {
  const timeoutMs = boundedInteger(process.env.AI_REQUEST_TIMEOUT_MS, 30_000, 5_000, 300_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const unlink = linkExternalAbort(controller, externalSignal);

  try {
    const response = await fetch(NVIDIA_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.NVIDIA_API_KEY!}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream'
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.2,
        top_p: 0.9,
        // Ölçüldü: bu varsayılan (1024) non-streaming yoldakinden (8192)
        // farklıydı — `AI_MAX_OUTPUT_TOKENS` tanımlı değilse (ör. taze bir
        // dağıtımda) akan sohbet yanıtları sessizce yaklaşık 700-800 kelimede
        // kesiliyordu, aynı istem non-streaming'de tam tamamlanıyordu. İki
        // yol da AYNI ortam değişkenini okur; varsayılanları da aynı olmalı.
        max_tokens: boundedInteger(process.env.AI_MAX_OUTPUT_TOKENS, 8_192, 128, 16_384),
        stream: true,
        stream_options: { include_usage: true },
        chat_template_kwargs: { thinking: false }
      }),
      signal: controller.signal
    });

    const retryAfter = response.headers.get('retry-after') || undefined;
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new AiProviderError(503, 'AI_PROVIDER_AUTH_FAILED', 'AI servis anahtarı geçersiz veya yetkisiz.');
      }
      if (response.status === 429) {
        throw new AiProviderError(429, 'AI_PROVIDER_RATE_LIMITED', 'AI sağlayıcı kullanım limitine ulaştı.', retryAfter);
      }
      if (response.status === 422) {
        throw new AiProviderError(502, 'AI_PROVIDER_REQUEST_REJECTED', 'AI sağlayıcı isteği kabul etmedi.');
      }
      throw new AiProviderError(502, 'AI_PROVIDER_UNAVAILABLE', 'AI sağlayıcı geçici olarak yanıt veremiyor.');
    }

    if (!response.body) {
      throw new AiProviderError(502, 'AI_EMPTY_RESPONSE', 'AI servisinden boş yanıt alındı.');
    }

    let text = '';
    // Tip açıkça yazılır: değer bir closure içinde atandığı için TypeScript
    // aksi hâlde `never` olarak daraltıyor.
    type NvidiaUsage = { prompt_tokens?: number; completion_tokens?: number };
    let nvidiaUsage: NvidiaUsage | undefined;
    const handleUsage = (usage: { prompt_tokens?: number; completion_tokens?: number }) => {
      if (usage) nvidiaUsage = usage;
    };

    const reader = response.body.getReader ? response.body.getReader() : null;
    const decoder = new TextDecoder();
    let buffer = '';

    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = parseSseBuffer(buffer, (content) => {
          text += content;
          onChunk(content);
        }, handleUsage);
      }
    } else {
      for await (const chunk of response.body as any) {
        buffer += decoder.decode(chunk, { stream: true });
        buffer = parseSseBuffer(buffer, (content) => {
          text += content;
          onChunk(content);
        }, handleUsage);
      }
    }

    buffer += decoder.decode();
    parseSseBuffer(buffer, (content) => {
      text += content;
      onChunk(content);
    }, handleUsage);

    if (!text.trim()) {
      throw new AiProviderError(502, 'AI_EMPTY_RESPONSE', 'AI servisinden boş yanıt alındı.');
    }
    return {
      text,
      provider: 'nvidia',
      model,
      usage: usageFor(prompt, text, (nvidiaUsage as NvidiaUsage | undefined)?.prompt_tokens, (nvidiaUsage as NvidiaUsage | undefined)?.completion_tokens, model)
    };
  } catch (error) {
    if (error instanceof AiProviderError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      if (externalSignal?.aborted) {
        throw new AiProviderError(499, 'AI_REQUEST_CANCELLED', 'İstek istemci tarafından iptal edildi.');
      }
      throw new AiProviderError(504, 'AI_PROVIDER_TIMEOUT', 'AI sağlayıcı zaman aşımına uğradı.');
    }
    throw new AiProviderError(502, 'AI_PROVIDER_UNAVAILABLE', 'AI sağlayıcıya ulaşılamadı.');
  } finally {
    clearTimeout(timer);
    unlink();
  }
}

function parseSseBuffer(
  buffer: string,
  onContent: (content: string) => void,
  onUsage?: (usage: { prompt_tokens?: number; completion_tokens?: number }) => void
): string {
  const lines = buffer.split('\n');
  const lastLine = lines.pop() || '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('data:')) {
      const dataStr = trimmed.slice(5).trim();
      if (dataStr === '[DONE]') continue;
      try {
        const parsed = JSON.parse(dataStr);
        const content = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content;
        if (typeof content === 'string') {
          onContent(content);
        }
        if (parsed.usage && onUsage) {
          onUsage(parsed.usage);
        }
      } catch (e) {
        // Ignore JSON parse errors for partial lines
      }
    }
  }
  return lastLine;
}
