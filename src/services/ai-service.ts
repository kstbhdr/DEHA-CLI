import * as fs from 'fs';
import * as path from 'path';
import { getConversationRoutingId } from './session-memory';
import axios from 'axios';
import * as http from 'http';
import * as https from 'https';
import Anthropic from '@anthropic-ai/sdk';
import chalk from 'chalk';
import { DehaConfig, Provider, RoleConfig, resolveApiKey, resolveApiUrl } from '../config';
import { recordUsage, RoleLabel } from './usage-tracker';
import { getCached, setCache } from './cache';
import { sanitizeLoneSurrogates, safeSlice, safeJsonParse } from './text-utils';

export interface Message {
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string | null;
  tool_calls?: any[];
  tool_call_id?: string;
  reasoning_content?: string;
}

export type ToolDefinition = Anthropic.Tool;

const keepAliveAgentHttp = new http.Agent({ keepAlive: true });
const keepAliveAgentHttps = new https.Agent({ keepAlive: true });

/**
 * Uzun bir yerel beklemeden (wait_job, uzun run_shell) sonra havuzdaki boşta
 * soketler çoğu zaman ölüdür: Colab gibi NAT arkasındaki ortamlarda bağlantı
 * RST/EPIPE bile gelmeden sessizce düşer. İstek o sokete yazılır, cevap hiç
 * gelmez ve REQUEST_TIMEOUT_MS (15 dk) dolana kadar CLI "takılı" görünür.
 * Bu kadar süre boşta kalan soketleri istekten önce kapatıp yeni bağlantı aç.
 */
const STALE_SOCKET_IDLE_MS = 20_000;
let lastApiActivity = Date.now();

export function dropIdleSockets(): number {
  let dropped = 0;
  for (const agent of [keepAliveAgentHttp, keepAliveAgentHttps, http.globalAgent, https.globalAgent]) {
    const free = (agent as http.Agent & { freeSockets?: Record<string, import('net').Socket[] | undefined> }).freeSockets ?? {};
    for (const sockets of Object.values(free)) {
      for (const socket of sockets ?? []) { socket.destroy(); dropped++; }
    }
  }
  return dropped;
}

function refreshConnectionsIfIdle(): void {
  if (Date.now() - lastApiActivity > STALE_SOCKET_IDLE_MS) dropIdleSockets();
}

/**
 * Long-running reasoning models genuinely need minutes, so we can't use a short
 * timeout — but `timeout: 0` (fully disabled) means a server that stalls
 * mid-request (connection stays ESTABLISHED, no bytes, no error) hangs the CLI
 * forever with no recovery except the user manually hitting Ctrl+C. 15 minutes
 * is generous enough for any real reasoning response while still guaranteeing
 * the request eventually fails and the agent loop can report an error.
 */
const REQUEST_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * xAI's prompt caching is fully automatic (no cache_control markers like
 * Anthropic) but cache entries live per server, so requests with no routing
 * hint can bounce between servers and miss a cache another server already
 * has for the same prefix. xAI's own docs recommend a stable `x-grok-conv-id`
 * header per conversation to stick to one server. The persisted conversation
 * UUID is shared by Chat, tools and pipeline roles and survives resume.
 * https://docs.x.ai/developers/advanced-api-usage/prompt-caching/maximizing-cache-hits
 */

export async function postWithRetry(url: string, data: any, config: any, retries = 2): Promise<any> {
  const mergedConfig = {
    ...config,
    httpAgent: keepAliveAgentHttp,
    httpsAgent: keepAliveAgentHttps,
  };

  for (let attempt = 0; attempt <= retries; attempt++) {
    refreshConnectionsIfIdle();
    lastApiActivity = Date.now();
    try {
      const response = await axios.post(url, data, mergedConfig);
      lastApiActivity = Date.now();
      // Akışlı yanıtta soket stream bitene kadar meşgul; bitince aktiviteyi tazele.
      response?.data?.on?.('end', () => { lastApiActivity = Date.now(); });
      return response;
    } catch (err: any) {
      lastApiActivity = Date.now();
      const msg = err.message || '';
      // EPIPE ("write EPIPE") happens when a request is issued on a
      // keep-alive socket the *server* already closed while it sat idle in
      // our agent's free pool — very common after a long tool call (e.g. a
      // multi-minute `sleep` while polling a job) between two API calls. The
      // write never reaches the server, so retrying is always safe (nothing
      // was processed), and the fresh attempt gets a new socket.
      // ENOTFOUND/EAI_AGAIN are DNS resolution failures — usually a brief
      // resolver hiccup (EAI_AGAIN literally means "temporary failure, try
      // again"), not a real "this domain doesn't exist". No request was ever
      // sent, so retrying is safe here too.
      const isNetworkError = msg.includes('socket hang up') ||
                             msg.includes('ECONNRESET') ||
                             msg.includes('ETIMEDOUT') ||
                             msg.includes('EPIPE') ||
                             msg.includes('ENOTFOUND') ||
                             msg.includes('EAI_AGAIN') ||
                             msg.includes('timeout') ||
                             err.code === 'ECONNRESET' ||
                             err.code === 'ETIMEDOUT' ||
                             err.code === 'EPIPE' ||
                             err.code === 'ENOTFOUND' ||
                             err.code === 'EAI_AGAIN';

      const status = err.response?.status;
      const isRateLimit = status === 429;
      if ((isNetworkError || isRateLimit) && attempt < retries) {
        const delay = isRateLimit ? 2500 * (attempt + 1) : 2000;
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      throw err;
    }
  }
}

// ─── Role-based çağrı (Pipeline için) ──────────────────────────────────────

export async function callRole(
  role: RoleConfig,
  globalConfig: DehaConfig,
  messages: Message[],
  systemPrompt: string,
  onChunk?: (chunk: string) => void,
  roleLabel: RoleLabel = 'chat',
  onReasoning?: (chunk: string) => void,
  abortSignal?: AbortSignal,
): Promise<string> {
  abortSignal?.throwIfAborted();
  const apiKey = resolveApiKey(role, globalConfig);
  const maxTokens = role.maxTokens ?? globalConfig.maxTokens;
  const temperature = role.temperature ?? globalConfig.temperature;
  const apiUrl = resolveApiUrl(role, globalConfig);

  const openrouterProvider =
    role.openrouterProvider ?? globalConfig.openrouterProvider ?? undefined;
  const openrouterIgnoreProviders =
    role.openrouterIgnoreProviders ?? globalConfig.openrouterIgnoreProviders ?? undefined;

  const track = (inp: number, out: number, reasoning = 0, cache = 0) =>
    recordUsage(role.provider, role.model, roleLabel, inp, out, globalConfig, reasoning, cache);

  switch (role.provider) {
    case 'claude':
      return onChunk
        ? streamClaude(messages, role.model, apiKey, maxTokens, systemPrompt, onChunk, track, abortSignal)
        : sendClaude(messages, role.model, apiKey, maxTokens, systemPrompt, track, abortSignal);

    case 'ollama':
      return onChunk
        ? streamOllama(messages, role.model, apiUrl, systemPrompt, maxTokens, temperature, onChunk, abortSignal)
        : sendOllama(messages, role.model, apiUrl, systemPrompt, maxTokens, temperature, abortSignal);

    case 'openai':
    case 'deepseek':
    case 'openrouter':
    case 'xai':
    case 'custom':
      return onChunk
        ? streamOpenAICompat(apiUrl, apiKey, role.provider, role.model, messages, systemPrompt, maxTokens, temperature, globalConfig, onChunk, track, openrouterProvider, onReasoning, openrouterIgnoreProviders, abortSignal)
        : sendOpenAICompat(apiUrl, apiKey, role.provider, role.model, messages, systemPrompt, maxTokens, temperature, globalConfig, track, openrouterProvider, openrouterIgnoreProviders, abortSignal);

    default:
      throw new Error(`Unknown provider: ${role.provider}`);
  }
}

function roleFromConfig(config: DehaConfig): RoleConfig {
  if (config.roleOverride) return config.roleOverride;
  const modelMap: Record<string, string> = {
    claude:     config.claudeModel,
    openai:     config.openaiModel,
    deepseek:   config.deepseekModel,
    openrouter: config.openrouterModel,
    xai:        config.xaiModel,
    ollama:     config.ollamaModel,
    custom:     config.customModel,
  };
  return {
    provider: config.provider,
    model: modelMap[config.provider] ?? config.customModel,
    apiUrl: config.provider === 'custom' ? config.customApiUrl : undefined,
  };
}

export async function sendMessage(messages: Message[], config: DehaConfig, useCache = false): Promise<string> {
  const model = roleFromConfig(config).model;
  if (useCache) {
    const cached = getCached(config.systemPrompt, messages, model);
    if (cached !== null) return cached;
  }
  const result = await callRole(roleFromConfig(config), config, messages, config.systemPrompt);
  if (useCache) setCache(config.systemPrompt, messages, model, result);
  return result;
}

export async function streamMessage(
  messages: Message[],
  config: DehaConfig,
  onChunk: (chunk: string) => void,
  onReasoning?: (chunk: string) => void,
): Promise<string> {
  return callRole(roleFromConfig(config), config, messages, config.systemPrompt, onChunk, 'chat', onReasoning);
}

// ─── Tool Calling ────────────────────────────────────────────────────────────

export type ToolCall = { name: string; input: Record<string, unknown>; id: string };
export type ToolResult = { id: string; content: string };

function toOpenAITools(tools: ToolDefinition[]): Record<string, unknown>[] {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: (t as unknown as { input_schema: Record<string, unknown> }).input_schema,
    },
  }));
}

/**
 * A long tool-calling round (big accumulated context, a reasoning model, a slow
 * upstream) can legitimately take minutes with zero output on screen — this was
 * previously a silent no-op, so a genuinely-working request was indistinguishable
 * from a hung one. Ora renders an animated spinner so the user always sees DEHA
 * is still working, not stuck.
 */
async function withSpinner<T>(
  _config: DehaConfig,
  label: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (!process.stdout.isTTY) return fn();

  const ora = (await import('ora')).default;
  const startedAt = Date.now();
  const spinner = ora({ text: label, discardStdin: false }).start();
  const tick = setInterval(() => {
    const secs = Math.floor((Date.now() - startedAt) / 1000);
    spinner.text = `${label} (${secs}s)`;
  }, 1000);

  try {
    return await fn();
  } finally {
    clearInterval(tick);
    spinner.stop();
  }
}

/**
 * Anthropic specific message mapper.
 * When `enableCache` is set, the last content block gets a cache_control
 * breakpoint so the growing conversation prefix is served from cache on
 * the next turn instead of being reprocessed at full price.
 */
function toClaudeMessages(messages: Message[], enableCache = false): Anthropic.MessageParam[] {
  const filtered = messages.filter(m => m.role === 'user' || m.role === 'assistant');
  return filtered.map((m, i) => {
    const role = m.role as 'user' | 'assistant';
    const content = sanitizeLoneSurrogates(m.content || '');
    if (enableCache && i === filtered.length - 1) {
      return {
        role,
        content: [
          {
            type: 'text' as const,
            text: content,
            cache_control: { type: 'ephemeral' as const },
          },
        ],
      };
    }
    return { role, content };
  });
}

/** Wraps the system prompt in a cache_control breakpoint (also covers `tools`, which render before `system`). */
function toClaudeSystem(systemPrompt: string): Anthropic.TextBlockParam[] {
  return [
    {
      type: 'text',
      text: sanitizeLoneSurrogates(systemPrompt),
      cache_control: { type: 'ephemeral' },
    },
  ];
}

export function sanitizeHistoryForOpenAI(messages: Message[]): OAIMessage[] {
  // ── Pass 1: Mutual-pairing – collect IDs from both sides ───────────────
  const assistantToolCallIds = new Set<string>();
  const toolResultIds = new Set<string>();

  for (const m of messages) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.id) assistantToolCallIds.add(tc.id);
      }
    }
    if (m.role === 'tool' && m.tool_call_id) {
      toolResultIds.add(m.tool_call_id);
    }
  }

  // Paired = ID exists in BOTH assistant tool_calls AND tool results
  const pairedIds = new Set<string>();
  for (const id of assistantToolCallIds) {
    if (toolResultIds.has(id)) pairedIds.add(id);
  }

  // ── Pass 2: Build sanitized output ─────────────────────────────────────
  const sanitizedMessages: OAIMessage[] = [];

  for (const m of messages) {
    if (m.role === 'assistant') {
      const msg: OAIMessage = { role: 'assistant', content: sanitizeLoneSurrogates(m.content || '') };
      if (m.reasoning_content) msg.reasoning_content = sanitizeLoneSurrogates(m.reasoning_content);

      if (m.tool_calls && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        const validToolCalls = m.tool_calls.filter((tc: any) => tc?.id && pairedIds.has(tc.id));
        const orphanedToolCalls = m.tool_calls.filter((tc: any) => !(tc?.id && pairedIds.has(tc.id)));

        if (validToolCalls.length > 0) {
          msg.tool_calls = validToolCalls;
        }

        // A tool_call with no matching result usually means the process was
        // killed/interrupted mid-call (crash, Ctrl+C, session restart). Simply
        // dropping it — the API requires every tool_call to be immediately
        // followed by its result, so we can't just leave it in — erases the
        // model's memory that it was doing something. Note it in plain text
        // instead, so "devam et" resumes with the interrupted intent visible.
        if (orphanedToolCalls.length > 0) {
          const note = describeOrphanedToolCalls(orphanedToolCalls);
          msg.content = msg.content ? `${msg.content as string}\n\n${note}` : note;
        }
      }

      sanitizedMessages.push(msg);
    } else if (m.role === 'tool') {
      // Only keep tool results whose call_id is paired
      if (m.tool_call_id && pairedIds.has(m.tool_call_id)) {
        sanitizedMessages.push({
          role: 'tool',
          content: sanitizeLoneSurrogates(m.content || ''),
          tool_call_id: m.tool_call_id,
        });
      }
      // Drop orphaned tool results silently
    } else {
      sanitizedMessages.push({ role: m.role, content: sanitizeLoneSurrogates(m.content || '') });
    }
  }

  return sanitizedMessages;
}

/** Renders orphaned tool_calls (see `sanitizeHistoryForOpenAI`) as a short plain-text note. */
function describeOrphanedToolCalls(orphaned: Array<Record<string, unknown>>): string {
  const lines = orphaned.map((tc) => {
    const fn = tc?.function as { name?: unknown; arguments?: unknown } | undefined;
    const name = typeof fn?.name === 'string' ? fn.name : 'bilinmeyen_araç';
    const rawArgs = typeof fn?.arguments === 'string' ? fn.arguments : '';
    const argsPreview = rawArgs ? safeSlice(rawArgs, 0, 150) : '';
    return `- ${name}(${argsPreview}${rawArgs.length > 150 ? '…' : ''})`;
  });

  return [
    '[SİSTEM NOTU: Önceki turda aşağıdaki araç çağrısı/çağrıları sonucu alınamadan kesildi',
    '(bağlantı koptu / oturum yeniden başlatıldı). Sonuçları bilinmiyor:',
    ...lines,
    'Devam etmeden önce gerekiyorsa mevcut durumu kontrol et veya çağrıyı tekrarla.]',
  ].join('\n');
}

export async function sendWithTools(
  messages: Message[],
  config: DehaConfig,
  tools: ToolDefinition[],
  onChunk?: (chunk: string) => void,
  abortSignal?: AbortSignal,
  toolChoice: 'auto' | 'required' = 'auto',
): Promise<{ text: string; toolCalls: ToolCall[]; stopReason: string | null }> {
  if (config.provider !== 'claude') {
    const sanitizedMessages = sanitizeHistoryForOpenAI(messages);
    const r = await sendWithToolsOpenAICompat(sanitizedMessages, config, tools, onChunk, abortSignal, toolChoice);
    return { text: r.text, toolCalls: r.toolCalls, stopReason: r.finishReason };
  }

  const apiKey = config.anthropicApiKey;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY eksik');

  const client = new Anthropic({ apiKey });
  const response = await withSpinner(config, 'düşünüyor', () => client.messages.create({
    model: config.claudeModel,
    max_tokens: config.toolMaxTokens ?? config.maxTokens,
    system: toClaudeSystem(config.systemPrompt),
    tools,
    tool_choice: toolChoice === 'required' ? { type: 'any' } : { type: 'auto' },
    messages: toClaudeMessages(messages, true),
  }, { signal: abortSignal }));

  recordUsage(
    'anthropic',
    config.claudeModel,
    config.agentRole ?? 'agent',
    response.usage.input_tokens,
    response.usage.output_tokens,
    config,
    0,
    response.usage.cache_read_input_tokens ?? 0,
  );

  let text = '';
  const toolCalls: ToolCall[] = [];

  for (const block of response.content) {
    if (block.type === 'text') {
      text += block.text;
      if (onChunk) onChunk(block.text);
    } else if (block.type === 'tool_use') {
      toolCalls.push({ name: block.name, input: block.input as Record<string, unknown>, id: block.id });
    }
  }

  return { text, toolCalls, stopReason: response.stop_reason ?? null };
}

export type OAIMessage = Record<string, unknown>;

/** OpenRouter forwards `cache_control` straight through to Anthropic's API when the
 * model is `anthropic/...`, but only if content is sent as a block array — a plain
 * string body never hits the prompt cache. */
function isAnthropicViaOpenRouter(provider: Provider, model: string): boolean {
  // OpenRouter model slugs can carry a leading "~" (their "-latest" alias routing, e.g. "~anthropic/claude-sonnet-latest")
  return provider === 'openrouter' && model.toLowerCase().replace(/^~/, '').startsWith('anthropic/');
}

function splitProviderList(value?: string): string[] {
  if (!value) return [];
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Builds the OpenRouter-specific `provider` request field (sub-provider
 * whitelist/blacklist + Zero Data Retention routing). Gated on
 * `provider === 'openrouter'` — these fields are meaningless to every other
 * OpenAI-compatible API this codebase talks to (DeepSeek, OpenAI, xAI, custom).
 * https://openrouter.ai/docs/features/provider-routing
 *   - `only` (whitelist): pins to exactly these sub-providers, disables
 *     fallback — use when you want ONE known-good provider and nothing else.
 *   - `ignore` (blacklist): excludes specific bad sub-providers (e.g. one
 *     that returns malformed/truncated tool-call JSON) while keeping normal
 *     load-balancing and automatic fallback among the rest.
 *   - `zdr: true` restricts routing to endpoints with a zero data retention policy.
 */
function buildOpenRouterProviderOptions(
  provider: Provider,
  config: DehaConfig,
  openrouterProvider?: string,
  openrouterIgnoreProviders?: string,
): Record<string, unknown> | undefined {
  if (provider !== 'openrouter') return undefined;

  const opts: Record<string, unknown> = {};
  const list = splitProviderList(openrouterProvider);
  if (list.length > 0) {
    opts.order = list;
    opts.allow_fallbacks = true;
  }
  const ignore = splitProviderList(openrouterIgnoreProviders);
  if (ignore.length > 0) opts.ignore = ignore;
  if (config.openrouterZdr) opts.zdr = true;

  return Object.keys(opts).length > 0 ? opts : undefined;
}

function withCacheBreakpoint(content: unknown): unknown {
  if (typeof content !== 'string') return content;
  return [
    {
      type: 'text',
      text: content,
      cache_control: { type: 'ephemeral' },
    },
  ];
}

/**
 * Adds Anthropic-style cache_control breakpoints to an OpenAI-compat message array
 * for OpenRouter requests routed to a Claude model. Two breakpoints: the system
 * message (also covers `tools`, which render before `system` on Anthropic's side)
 * and the last message (caches the growing conversation prefix turn over turn).
 */
function applyOpenRouterClaudeCache(messages: OAIMessage[]): OAIMessage[] {
  if (messages.length === 0) return messages;
  const out = messages.map(m => ({ ...m }));

  const sysIdx = out.findIndex(m => m.role === 'system');
  if (sysIdx !== -1) {
    out[sysIdx].content = withCacheBreakpoint(out[sysIdx].content);
  }

  const lastIdx = out.length - 1;
  if (lastIdx !== sysIdx) {
    out[lastIdx].content = withCacheBreakpoint(out[lastIdx].content);
  }

  return out;
}

/** Last-mile safety net before an `OAIMessage[]` becomes a request body — see `sanitizeLoneSurrogates`. */
function sanitizeOAIMessages(messages: OAIMessage[]): OAIMessage[] {
  return messages.map((m) => (
    typeof m.content === 'string'
      ? { ...m, content: sanitizeLoneSurrogates(m.content) }
      : m
  ));
}

export async function sendWithToolsOpenAICompat(
  messages: OAIMessage[],
  config: DehaConfig,
  tools: ToolDefinition[],
  onChunk?: (chunk: string) => void,
  abortSignal?: AbortSignal,
  toolChoice: 'auto' | 'required' = 'auto',
): Promise<{ text: string; toolCalls: ToolCall[]; rawAssistantMsg: OAIMessage; malformedToolCalls: number; finishReason: string | null }> {
  const role = roleFromConfig(config);
  const apiKey = resolveApiKey(role, config) || (role.provider === 'ollama' ? 'ollama' : undefined);
  const resolvedUrl = resolveApiUrl(role, config).replace(/\/+$/, '');
  const apiUrl = role.provider === 'ollama' && !resolvedUrl.endsWith('/v1') ? resolvedUrl + '/v1' : resolvedUrl;
  if (!apiKey) throw new Error(`API key missing (${apiUrl})`);
  const toolMaxTokens = role.maxTokens ?? config.toolMaxTokens ?? config.maxTokens;

  const sanitizedMessages = sanitizeOAIMessages(messages);
  const cacheableMessages = isAnthropicViaOpenRouter(role.provider, role.model as string)
    ? applyOpenRouterClaudeCache(sanitizedMessages)
    : sanitizedMessages;

  const body: Record<string, unknown> = {
    model: role.model,
    messages: cacheableMessages,
    tools: toOpenAITools(tools),
    tool_choice: toolChoice === 'required' ? 'required' : 'auto',
    max_tokens: toolMaxTokens,
    temperature: config.temperature,
  };
  if (role.provider === 'ollama') delete body.tool_choice;

  const openrouterOpts = buildOpenRouterProviderOptions(role.provider, config, config.openrouterProvider, config.openrouterIgnoreProviders);
  if (openrouterOpts) body.provider = openrouterOpts;
  applyOpenAICompatProviderOptions(body, role.provider, config);

  // DeepSeek non-reasoning models hard-cap at 8192 output tokens
  // Sending more causes 400 Bad Request from the API
  if (role.provider === 'deepseek' && !modelSupportsThinking(role.model as string)) {
    body.max_tokens = Math.min((body.max_tokens as number), 8192);
  }

  let response;
  try {
    response = await withSpinner(config, 'düşünüyor', () => postWithRetry(`${apiUrl}/chat/completions`, body, {
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...(role.provider === 'xai' ? { 'x-grok-conv-id': getConversationRoutingId() } : {}) },
      timeout: REQUEST_TIMEOUT_MS,
      signal: abortSignal,
    }));
  } catch (err: unknown) {
    writeOpenAICompatDebugFile('last-openai-tool-error.json', {
      phase: 'initial_request',
      url: `${apiUrl}/chat/completions`,
      body,
      error: extractAxiosErrorPayload(err),
    });
    if (shouldRetryWithAutoToolChoice(err, toolChoice)) {
      const fallbackBody = { ...body, tool_choice: 'auto' };
      response = await postWithRetry(`${apiUrl}/chat/completions`, fallbackBody, {
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...(role.provider === 'xai' ? { 'x-grok-conv-id': getConversationRoutingId() } : {}) },
        timeout: REQUEST_TIMEOUT_MS,
        signal: abortSignal,
      });
    } else {
      throw normalizeAxiosError(err);
    }
  }

  const choice = extractFirstChoice(`${apiUrl}/chat/completions`, response.data);
  const msg = choice.message;
  const finishReason: string | null = choice.finish_reason ?? null;
  const agentUsage = extractUsageTokens(response.data.usage, msg);
  if (agentUsage.input > 0 || agentUsage.output > 0) {
    recordUsage(role.provider, role.model, config.agentRole ?? 'agent', agentUsage.input, agentUsage.output, config, agentUsage.reasoning, agentUsage.cache);
  }
  writeOpenAICompatDebugFile('last-openai-tool-message.json', msg);
  const sanitizedAssistantMsg = sanitizeOpenAICompatAssistantMessage(
    msg,
    true
  );
  writeOpenAICompatDebugFile('last-openai-tool-message-sanitized.json', sanitizedAssistantMsg);

  const text: string = (sanitizedAssistantMsg.content as string) ?? '';
  if (text && onChunk) onChunk(text);

  const rawToolCalls = ((sanitizedAssistantMsg.tool_calls as Record<string, unknown>[]) ?? []);
  const toolCalls: ToolCall[] = rawToolCalls
    .map((tc) => {
      const fn = tc.function as { name?: string; arguments?: string } | undefined;
      const name = fn?.name?.trim();
      const rawArguments = normalizeToolArguments(fn?.arguments);
      if (!name || !rawArguments) {
        return null;
      }

      try {
        const input = safeJsonParse(rawArguments) as Record<string, unknown>;
        return { name, input, id: tc.id as string };
      } catch {
        return null;
      }
    })
    .filter((toolCall): toolCall is ToolCall => toolCall !== null);

  return {
    text,
    toolCalls,
    rawAssistantMsg: sanitizedAssistantMsg,
    malformedToolCalls: Math.max(0, rawToolCalls.length - toolCalls.length),
    finishReason,
  };
}

function sanitizeOpenAICompatAssistantMessage(
  msg: OAIMessage,
  preserveReasoningForToolCalls = false,
): OAIMessage {
  const msgToolCalls = Array.isArray(msg.tool_calls)
    ? msg.tool_calls as Record<string, unknown>[]
    : [];
  const hasToolCalls = msgToolCalls.length > 0;
  const sanitized: OAIMessage = {
    role: 'assistant',
    content: hasToolCalls ? null : (typeof msg.content === 'string' ? msg.content : ''),
  };

  if (
    typeof msg.reasoning_content === 'string' &&
    msg.reasoning_content.trim() &&
    (!hasToolCalls || preserveReasoningForToolCalls)
  ) {
    sanitized.reasoning_content = msg.reasoning_content;
  }

  if (hasToolCalls) {
    sanitized.tool_calls = msgToolCalls
      .map((tc) => {
        const id = typeof tc?.id === 'string' ? tc.id : '';
        const fn = tc?.function as { name?: unknown; arguments?: unknown } | undefined;
        const name = typeof fn?.name === 'string' ? fn.name : '';
        const rawArguments = normalizeToolArguments(fn?.arguments);
        if (!id || !name || !rawArguments) {
          return null;
        }

        return {
          id,
          type: 'function',
          function: {
            name,
            arguments: rawArguments,
          },
        };
      })
      .filter(Boolean) as Record<string, unknown>[];
  }

  return sanitized;
}

function normalizeToolArguments(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '';
    }
  }
  return '';
}

const DEEPSEEK_REASONING_MODELS = new Set([
  'deepseek-reasoner',
  'deepseek-r1',
  'deepseek-r1-zero',
]);

function modelSupportsThinking(model: string): boolean {
  const lower = model.toLowerCase();
  return DEEPSEEK_REASONING_MODELS.has(lower)
    || lower.includes('reasoner')
    || lower.includes('-r1');
}

function applyOpenAICompatProviderOptions(
  body: Record<string, unknown>,
  provider: Provider,
  config: DehaConfig,
): void {
  if (provider !== 'deepseek') return;

  const model = (body.model as string) ?? '';

  if (config.deepseekThinking === 'enabled' && modelSupportsThinking(model)) {
    // Reasoning models: enable thinking, drop temperature
    body.thinking = { type: 'enabled' };
    body.reasoning_effort = config.deepseekReasoningEffort;
    delete body.temperature;
  } else {
    // Non-reasoning models (deepseek-chat, deepseek-v4-flash, etc.):
    // Do NOT send thinking param — unsupported models return errors or behave oddly
    delete body.thinking;
    delete body.reasoning_effort;
  }
}

function shouldRetryWithAutoToolChoice(err: unknown, toolChoice: 'auto' | 'required'): boolean {
  if (toolChoice !== 'required' || !axios.isAxiosError(err)) return false;
  const status = err.response?.status;
  if (status !== 400) return false;

  const payload = typeof err.response?.data === 'string'
    ? err.response.data
    : JSON.stringify(err.response?.data ?? {});

  // Normalize underscores/hyphens to spaces so `tool_choice` and `Tool choice`
  // (seen from Z.AI/GLM via OpenRouter: "Tool choice must be auto") both match.
  const normalized = payload.toLowerCase().replace(/[_-]/g, ' ');
  return normalized.includes('tool choice')
    || normalized.includes('required')
    || normalized.includes('tool use')
    || normalized.includes('tool calls');
}

/**
 * Local/self-hosted OpenAI-compatible servers (LM Studio, text-generation-webui,
 * llama.cpp server, ...) frequently return HTTP 200 with a body that doesn't
 * match the OpenAI schema — e.g. `{"error": "No models loaded"}`, an empty
 * object, or (if the base URL is wrong / no route matched) an HTML error page
 * that still gets parsed as a string. Blindly indexing `.choices[0]` on that
 * throws a generic "Cannot read properties of undefined (reading '0')" with
 * no hint of what actually went wrong. Validate the shape and surface the raw
 * response body instead.
 */
function extractFirstChoice(url: string, data: unknown): { message: OAIMessage; finish_reason?: string } {
  const choices = (data as { choices?: unknown } | null)?.choices;
  if (Array.isArray(choices) && choices.length > 0 && choices[0] && typeof choices[0] === 'object') {
    return choices[0] as { message: OAIMessage; finish_reason?: string };
  }

  const raw = typeof data === 'string' ? data : JSON.stringify(data ?? null);
  throw new Error(
    `${url} beklenen OpenAI formatında yanıt vermedi (choices dizisi yok). ` +
    `Sunucu şunu döndürdü: ${safeSlice(raw, 0, 500)}`,
  );
}

function normalizeAxiosError(err: unknown): Error {
  if (!axios.isAxiosError(err)) {
    return err instanceof Error ? err : new Error(String(err));
  }

  const status = err.response?.status;
  const payload = typeof err.response?.data === 'string'
    ? err.response.data
    : JSON.stringify(err.response?.data ?? {});

  const detail = payload && payload !== '{}' ? ` - ${payload}` : '';
  const axiosMsg = err.message ? `: ${err.message}` : '';
  return new Error(`API request failed${status ? ` (${status})` : ''}${axiosMsg}${detail}`);
}

function extractAxiosErrorPayload(err: unknown): unknown {
  if (!axios.isAxiosError(err)) {
    return err instanceof Error ? { message: err.message, stack: err.stack } : String(err);
  }

  return {
    message: err.message,
    status: err.response?.status ?? null,
    data: err.response?.data ?? null,
  };
}

function writeOpenAICompatDebugFile(fileName: string, payload: unknown): void {
  if (!process.env.DEHA_DEBUG_TOOL_CALLS) return;

  try {
    const debugDir = path.join(process.cwd(), '.deha');
    fs.mkdirSync(debugDir, { recursive: true });
    fs.writeFileSync(
      path.join(debugDir, fileName),
      JSON.stringify(payload, null, 2),
      'utf-8',
    );
  } catch {
  }
}

type TrackFn = (inp: number, out: number, reasoning?: number, cache?: number) => void;

interface UsageTokens {
  input: number;
  output: number;
  reasoning: number;
  cache: number;
}

function extractUsageTokens(usage: unknown, assistantMessage?: OAIMessage): UsageTokens {
  const u = (usage && typeof usage === 'object') ? usage as Record<string, unknown> : {};
  const input = readNumber(u.prompt_tokens) ?? readNumber(u.input_tokens) ?? 0;
  const baseOutput = readNumber(u.completion_tokens) ?? readNumber(u.output_tokens) ?? 0;
  
  const explicitReasoning = extractReasoningTokens(u);
  const explicitCache = extractCacheTokens(u);
  
  const visibleText = typeof assistantMessage?.content === 'string' ? assistantMessage.content : '';
  const reasoningText = typeof assistantMessage?.reasoning_content === 'string' ? assistantMessage.reasoning_content : '';
  const visibleEstimate = estimateTextTokens(visibleText);
  const reasoningEstimate = explicitReasoning > 0 ? explicitReasoning : estimateTextTokens(reasoningText);
  const fallbackOutput = visibleEstimate + reasoningEstimate;

  return {
    input,
    output: Math.max(baseOutput, fallbackOutput),
    reasoning: reasoningEstimate,
    cache: explicitCache,
  };
}

function extractCacheTokens(usage: Record<string, unknown>): number {
  const details =
    asRecord(usage.prompt_tokens_details) ??
    asRecord(usage.input_tokens_details) ??
    asRecord(usage.usage_details);

  return readNumber(details?.cached_tokens) ??
    readNumber(details?.cache_read_tokens) ??
    readNumber(details?.cache_hit_tokens) ??
    readNumber(usage.prompt_cache_hit_tokens) ??
    0;
}

function extractReasoningTokens(usage: Record<string, unknown>): number {
  const details =
    asRecord(usage.completion_tokens_details) ??
    asRecord(usage.output_tokens_details) ??
    asRecord(usage.usage_details);

  return readNumber(details?.reasoning_tokens) ??
    readNumber(details?.reasoning) ??
    readNumber(usage.reasoning_tokens) ??
    0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function estimateTextTokens(text: string): number {
  if (!text.trim()) return 0;
  return Math.ceil(text.length / 4);
}

async function sendClaude(
  messages: Message[],
  model: string,
  apiKey: string | undefined,
  maxTokens: number,
  systemPrompt: string,
  track?: TrackFn,
  abortSignal?: AbortSignal,
): Promise<string> {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set.');
  const client = new Anthropic({ apiKey });
  const response = await client.messages.create({
    model, max_tokens: maxTokens, system: toClaudeSystem(systemPrompt),
    messages: toClaudeMessages(messages, true),
  }, { signal: abortSignal });
  track?.(response.usage.input_tokens, response.usage.output_tokens, 0, response.usage.cache_read_input_tokens ?? 0);
  const block = response.content[0];
  if (block.type !== 'text') throw new Error('Unexpected response type');
  return block.text;
}

async function streamClaude(
  messages: Message[],
  model: string,
  apiKey: string | undefined,
  maxTokens: number,
  systemPrompt: string,
  onChunk: (chunk: string) => void,
  track?: TrackFn,
  abortSignal?: AbortSignal,
): Promise<string> {
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set.');
  const client = new Anthropic({ apiKey });
  let full = '';
  const stream = client.messages.stream({
    model, max_tokens: maxTokens, system: toClaudeSystem(systemPrompt),
    messages: toClaudeMessages(messages, true),
  }, { signal: abortSignal });
  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      onChunk(event.delta.text);
      full += event.delta.text;
    }
  }
  const final = await stream.finalMessage();
  track?.(final.usage.input_tokens, final.usage.output_tokens, 0, final.usage.cache_read_input_tokens ?? 0);
  return full;
}

async function sendOpenAICompat(
  baseUrl: string,
  apiKey: string | undefined,
  provider: Provider,
  model: string,
  messages: Message[],
  systemPrompt: string,
  maxTokens: number,
  temperature: number,
  config: DehaConfig,
  track?: TrackFn,
  openrouterProvider?: string,
  openrouterIgnoreProviders?: string,
  abortSignal?: AbortSignal,
): Promise<string> {
  if (!apiKey) throw new Error(`API key missing (${baseUrl})`);
  let oaiMessages: OAIMessage[] = [
      { role: 'system', content: sanitizeLoneSurrogates(systemPrompt) },
      ...sanitizeHistoryForOpenAI(messages)
  ];
  if (isAnthropicViaOpenRouter(provider, model)) {
    oaiMessages = applyOpenRouterClaudeCache(oaiMessages);
  }
  const body: Record<string, unknown> = {
    model,
    messages: oaiMessages,
    max_tokens: maxTokens,
    temperature,
  };
  const openrouterOpts = buildOpenRouterProviderOptions(provider, config, openrouterProvider, openrouterIgnoreProviders);
  if (openrouterOpts) body.provider = openrouterOpts;
  applyOpenAICompatProviderOptions(body, provider, config);
  const response = await postWithRetry(`${baseUrl}/chat/completions`, body, {
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...(provider === 'xai' ? { 'x-grok-conv-id': getConversationRoutingId() } : {}) },
    timeout: REQUEST_TIMEOUT_MS,
    signal: abortSignal,
  });
  const msg = extractFirstChoice(`${baseUrl}/chat/completions`, response.data).message;
  const usage = extractUsageTokens(response.data.usage, msg);
  if (usage.input > 0 || usage.output > 0) track?.(usage.input, usage.output, usage.reasoning, usage.cache);
  return typeof msg.content === 'string' ? msg.content : '';
}

async function streamOpenAICompat(
  baseUrl: string,
  apiKey: string | undefined,
  provider: Provider,
  model: string,
  messages: Message[],
  systemPrompt: string,
  maxTokens: number,
  temperature: number,
  config: DehaConfig,
  onChunk: (chunk: string) => void,
  track?: TrackFn,
  openrouterProvider?: string,
  onReasoning?: (chunk: string) => void,
  openrouterIgnoreProviders?: string,
  abortSignal?: AbortSignal,
): Promise<string> {
  if (!apiKey) throw new Error(`API key missing (${baseUrl})`);
  let oaiMessages: OAIMessage[] = [
      { role: 'system', content: sanitizeLoneSurrogates(systemPrompt) },
      ...sanitizeHistoryForOpenAI(messages)
  ];
  if (isAnthropicViaOpenRouter(provider, model)) {
    oaiMessages = applyOpenRouterClaudeCache(oaiMessages);
  }
  const body: Record<string, unknown> = {
    model,
    messages: oaiMessages,
    max_tokens: maxTokens,
    temperature,
    stream: true,
    stream_options: { include_usage: true },
  };
  const openrouterOpts = buildOpenRouterProviderOptions(provider, config, openrouterProvider, openrouterIgnoreProviders);
  if (openrouterOpts) body.provider = openrouterOpts;
  applyOpenAICompatProviderOptions(body, provider, config);
  const response = await postWithRetry(`${baseUrl}/chat/completions`, body, {
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...(provider === 'xai' ? { 'x-grok-conv-id': getConversationRoutingId() } : {}) },
    responseType: 'stream',
    timeout: REQUEST_TIMEOUT_MS,
    signal: abortSignal,
  });
  return parseSSEStream(response.data, onChunk, track, onReasoning);
}

async function sendOllama(
  messages: Message[],
  model: string,
  host: string,
  systemPrompt: string,
  maxTokens: number,
  temperature: number,
  abortSignal?: AbortSignal,
): Promise<string> {
  const response = await postWithRetry(
    `${host}/api/chat`,
    {
      model,
      messages: [
          { role: 'system', content: systemPrompt }, 
          ...messages.map(m => ({ role: m.role, content: m.content }))
      ],
      stream: false,
      options: { temperature, num_predict: maxTokens },
    },
    { timeout: REQUEST_TIMEOUT_MS, signal: abortSignal },
  );
  return response.data.message.content;
}

async function streamOllama(
  messages: Message[],
  model: string,
  host: string,
  systemPrompt: string,
  maxTokens: number,
  temperature: number,
  onChunk: (chunk: string) => void,
  abortSignal?: AbortSignal,
): Promise<string> {
  const response = await postWithRetry(
    `${host}/api/chat`,
    {
      model,
      messages: [
          { role: 'system', content: systemPrompt }, 
          ...messages.map(m => ({ role: m.role, content: m.content }))
      ],
      stream: true,
      options: { temperature, num_predict: maxTokens },
    },
    { responseType: 'stream', timeout: REQUEST_TIMEOUT_MS, signal: abortSignal },
  );
  let full = '';
  return new Promise((resolve, reject) => {
    response.data.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        try {
          const parsed = JSON.parse(line);
          const text: string = parsed.message?.content ?? '';
          if (text) { onChunk(text); full += text; }
        } catch { /* skip */ }
      }
    });
    response.data.on('end', () => resolve(full));
    response.data.on('error', reject);
  });
}

function parseSSEStream(
  stream: NodeJS.ReadableStream,
  onChunk: (chunk: string) => void,
  track?: TrackFn,
  onReasoning?: (chunk: string) => void,
): Promise<string> {
  let full = '';
  let reasoningContent = '';
  let buf = '';
  return new Promise((resolve, reject) => {
    stream.on('data', (raw: Buffer) => {
      buf += raw.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.replace(/^data: /, '').trim();
        if (!trimmed || trimmed === '[DONE]') continue;
        try {
          const parsed = JSON.parse(trimmed);
          const delta: string = parsed.choices?.[0]?.delta?.content ?? '';
          const reasoningDelta: string = parsed.choices?.[0]?.delta?.reasoning_content ?? '';
          if (delta) { onChunk(delta); full += delta; }
          if (reasoningDelta) {
            if (onReasoning) onReasoning(reasoningDelta);
            reasoningContent += reasoningDelta;
          }
          if (parsed.usage && track) {
            const usage = extractUsageTokens(parsed.usage, {
              role: 'assistant',
              content: full,
              reasoning_content: reasoningContent,
            });
            track(usage.input, usage.output, usage.reasoning, usage.cache);
          }
        } catch { /* skip */ }
      }
    });
    stream.on('end', () => resolve(full));
    stream.on('error', reject);
  });
}
