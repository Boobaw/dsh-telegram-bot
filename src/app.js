/** Host runtime: Telegram polling, topic routing and the DSH session bridge. */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { basename, extname, isAbsolute, resolve } from 'node:path'
import {
  BOT_COMMANDS,
  BOT_COMMANDS_RU,
  FORWARD_BATCH_MS,
  MAX_TELEGRAM_TEXT,
  SILENT_REPLY,
  POLL_TIMEOUT_SECONDS,
  RESTART_DEBOUNCE_MS,
  RETRY_DELAY_MS,
  STATUS_DIR,
  name,
} from './constants.js'
import { classifyError } from './errors.js'
import {
  clipPreview,
  compactToolValue,
  fitAnswerText,
  htmlToPlain,
  isAllThread,
  isTelegramParseError,
  normalizeCommand,
  parseToolArguments,
  routeMessage,
  wrapThinkingLines,
  splitAnswerText,
  toTelegramMarkdown,
  toolArg,
} from './formatting.js'
import { admitText, promptRequestId } from './admission.js'
import { MAX_PENDING_PRINCIPALS, createPrincipalTagger, telegramUserPrincipal } from './sender.js'
import { composePrompt, DOWNLOAD_LIMIT_BYTES, downloadableFile, isForwarded, messageBody, repliedMessage } from './message-context.js'
import { loadState, loadTopics, STATE_PATH, TOPICS_PATH } from './state.js'
import { createUpdateAdmission } from './update-ledger.js'
import { createOutbox } from './outbox.js'
import { createExtensions, describeCommand } from './extensions.js'
import { deliveredToTopic, isAutoCommandTopic, isTopicGone, resolveSendTarget, resolveTopicTarget, topicNameOf, topicTargetFor } from './topics.js'
import { catalogKey, createModelCatalog, effortChoices, effortName, findModel, modelByKey, modelName, pageOf, pickedSelection, providerByKey, sessionModelOf, sameSelection } from './models.js'
import { publishStatus } from './status.js'
import {
  allowedChatsOf,
  allowedUsersOf,
  chatAllowed,
  isEnabled,
  messageOf,
  readLive,
  sleep,
  tokenRefOf,
  userAllowed,
} from './utils.js'

/**
 * Mount the settings namespace and the small Telegram runtime.
 * @param ctx - Host plugin context.
 * @param config - live plugin configuration.
 */
export function apply(ctx, config) {
  /** Active runtime lifetime, if polling is running. */
  let lifetime
  /** Bot identity from getMe, when connected. */
  let me
  /** When the current runtime started, in milliseconds. */
  let startedAt = 0
  /** Pending debounced restart. */
  let restartTimer
  /** Whether a restart is currently stopping or starting. */
  let restarting = false
  /** A restart requested while another was in flight. */
  let restartQueued = false
  /** Retry timer for a missing or not-yet-ready credential. */
  let startRetryTimer
  /** Coalesces concurrent start requests into one poller. */
  let startInFlight
  /** Invalidates a start that was overtaken by stop/restart. */
  let startEpoch = 0
  /** Durable chat → session mapping. */
  let state = { version: 2, sessions: {}, threads: {}, updateLedger: {}, updateOffset: 0, topicNames: {}, directChats: {}, directTopics: {}, goalPanels: {} }
  /** Serializes state-file writes. */
  let stateWrite = Promise.resolve()
  /** Diagnostic counter for topic creation attempts. */
  let createTopicSeq = 0
  /** Per-chat live bridge state. */
  const chats = new Map()
  /** Per-chat token buckets for outbound Bot API traffic. */
  const outboundStates = new Map()
  // Telegram senders by `<chatId>:<messageId>`, kept from routing until the
  // prompt reaches DSH.
  const promptSenders = new Map()
  const principals = createPrincipalTagger()
  /** What other plugins add through `telegramTopics.extend()` (src/extensions.js). */
  const extensions = createExtensions({
    builtIn: BOT_COMMANDS.map((entry) => entry.command),
    onChange: () => republishCommands(),
    onError: (name, error) => reportError(`extension ${name}`, error),
  })
  /** Messages an inbound extension handed on, with the marker line it gave them. */
  const extended = new WeakMap()
  /** Bytes of the file ids inbound extensions made up, until `downloadTelegramFile` takes them. */
  const extensionFiles = new Map()
  /** The polling lifetime the command menu was published with, to publish it again when extensions change. */
  let commandsSignal
  let commandsTimer
  /** Agent API calls use this lifetime; the bot polling lifetime is separate. */
  const bridgeAbort = new AbortController()
  /** Control chat id used for lifecycle notifications. */
  let topics = { chatId: 0 }
  /** Set once the mapping and topic files have been read. */
  let stateLoaded = false
  /** Resolves after the mapping and topic files have been read. */
  const stateReady = Promise.all([
    loadState().then((loaded) => { state = loaded }),
    loadTopics().then((loaded) => { topics = loaded }),
  ]).catch((error) => warn(`state load failed: ${messageOf(error)}`))
    .finally(() => {
      state.topicNames ??= {}
      state.directChats ??= {}
      state.directTopics ??= {}
      // Private-chat topics are addressed by their thread id. Drop direct-topic
      // ids cached by older versions, which could point at a service message.
      let cleaned = false
      for (const key of Object.keys(state.directTopics)) {
        const chatId = key.slice(0, key.lastIndexOf(':'))
        if (state.directChats[chatId] !== true) continue
        delete state.directTopics[key]
        cleaned = true
      }
      if (cleaned) void persistState()
      // Earlier versions renamed topics after their session title, so a stored
      // title is the best known name of an existing topic.
      for (const record of Object.values(state.sessions)) {
        if (typeof record?.chatId !== 'number' || typeof record.threadId !== 'number') continue
        const key = `${record.chatId}:${record.threadId}`
        if (state.topicNames[key] === undefined && typeof record.title === 'string' && record.title.trim().length > 0) {
          state.topicNames[key] = record.title.trim()
        }
      }
      stateLoaded = true
    })

  /**
   * Persist the chat → session mapping atomically.
   * @returns the queued write.
   */
  function persistState() {
    stateWrite = stateWrite.then(async () => {
      await mkdir(STATUS_DIR, { recursive: true })
      const temporary = `${STATE_PATH}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
      await rename(temporary, STATE_PATH)
    }).catch((error) => warn(`state write failed: ${messageOf(error)}`))
    return stateWrite
  }

  /**
   * Resolve one chat's transient bridge state.
   * @param chatId - Telegram chat id.
   * @returns the chat state.
   */
  async function chatFor(chatId, threadId) {
    await stateReady
    return loadedChat(chatId, threadId)
  }

  /** Resolve one chat's bridge state once the state file has been read. */
  function loadedChat(chatId, threadId) {
    const key = `${chatId}:${threadId ?? 0}`
    let chat = chats.get(key)
    if (chat === undefined) {
      const boundSession = state.threads[key]
      chat = {
        key,
        chatId,
        threadId,
        sessionId: boundSession,
        cwd: boundSession === undefined ? undefined : state.sessions[boundSession]?.cwd,
        selection: undefined,
        permission: boundSession === undefined ? undefined : state.sessions[boundSession]?.permission,
        busy: false,
        done: true,
        turnSource: undefined,
        awaitingTurn: false,
        pendingPrompts: [],
        turnEpoch: 0,
        activeTurn: undefined,
        pendingTurn: undefined,
        queuedGoalTurn: undefined,
        finalizing: false,
        adopting: false,
        goalPanelEdit: Promise.resolve(),
        goalPanelPinCleared: false,
        text: '',
        textSeparator: false,
        lastText: '',
        answerFlushing: false,
        lastTextDeltaAt: 0,
        messageId: null,
        editTimer: null,
        thinkingText: '',
        thinkingShown: 0,
        thinkingMessageId: null,
        thinkingTimer: null,
        thinkingLastText: '',
        tools: [],
        toolMessageId: null,
        toolEpoch: 0,
        toolEdit: Promise.resolve(),
        thinkingEdit: Promise.resolve(),
        toolTimer: null,
        toolLastText: '',
        typingTimer: null,
        typingInFlight: false,
        boundAgent: undefined,
        questionAgent: undefined,
      }
      chats.set(key, chat)
    }
    return chat
  }

  /**
   * Bind one session to a Telegram topic.
   * @param chat - chat bridge state.
   * @param sessionId - DSH session id.
   * @param title - display title.
   */
  async function bindSession(chat, sessionId, title, cwd) {
    chat.sessionId = sessionId
    if (typeof cwd === 'string' && cwd.length > 0) chat.cwd = cwd
    state.threads[chat.key] = sessionId
    state.sessions[sessionId] = {
      sessionId,
      chatId: chat.chatId,
      threadId: chat.threadId,
      title: title ?? state.sessions[sessionId]?.title ?? '',
      ...(state.sessions[sessionId]?.titleLocked === true ? { titleLocked: true } : {}),
      ...(chat.cwd === undefined ? {} : { cwd: chat.cwd }),
      ...(chat.selection?.current?.model === undefined ? {} : { model: chat.selection.current.model }),
      ...(chat.selection?.current?.reasoningEffort === undefined ? {} : { effort: chat.selection.current.reasoningEffort }),
      ...(chat.permission === undefined ? {} : { permission: chat.permission }),
      updatedAt: Date.now(),
    }
    await persistState()
  }

  /** @returns the configured session working directory. */
  function cwdOf() {
    const configured = readLive(config.cwd, process.cwd())
    return typeof configured === 'string' && configured.length > 0 ? resolve(configured) : process.cwd()
  }

  /** @returns the default Workspace path, or the configured fallback cwd. */
  function defaultWorkspaceCwd() {
    try {
      const workspaces = ctx.get('workspaceRegistry')?.list() ?? []
      const preferred = workspaces.find((entry) => basename(entry.path) === 'default-workspace') ?? workspaces[0]
      if (typeof preferred?.path === 'string' && preferred.path.length > 0) return preferred.path
    } catch {
      // Fall through to the agent default.
    }
    return cwdOf()
  }

  /** @returns the configured preset name, or undefined. */
  function presetOf() {
    const preset = readLive(config.agentPreset, '')
    return typeof preset === 'string' && preset.trim().length > 0 ? preset.trim() : undefined
  }

  /** @returns the current default model selection, when the service exists. */
  function modelSelection() {
    const service = ctx.get('agentDefaultModel')
    if (service === undefined) return undefined
    try {
      const selection = service.currentSelection()
      if (selection !== undefined && typeof selection.provider === 'string' && typeof selection.model === 'string') return selection
    } catch {
      // A deployment without a default-model service creates a plain agent.
    }
    return undefined
  }

  /**
   * Resolve the preferred model state for one chat from durable prefs or defaults.
   * @param chat - chat bridge state.
   * @returns mutable selection state used by the model-selection listener.
   */
  function selectionForChat(chat) {
    if (chat.selection !== undefined) return chat.selection
    const record = typeof chat.sessionId === 'string' ? state.sessions[chat.sessionId] : undefined
    const fallback = modelSelection()
    const provider = record?.provider ?? fallback?.provider ?? 'deepseek-official'
    const model = record?.model ?? fallback?.model ?? 'deepseek-flash'
    // No forced effort: without a saved or default choice the model's own default applies.
    const effort = record?.effort ?? fallback?.reasoningEffort
    chat.selection = {
      current: {
        provider,
        model,
        reasoningEffort: effort,
      },
      assembled: undefined,
    }
    return chat.selection
  }

  /**
   * Recover the current model/effort for a selected session when state has no override.
   * @param chat - chat bridge state.
   */
  async function hydrateSelection(chat) {
    if (chat.selection !== undefined) return
    const record = typeof chat.sessionId === 'string' ? state.sessions[chat.sessionId] : undefined
    let provider = record?.provider
    let model = record?.model
    let effort = record?.effort
    if ((model === undefined || provider === undefined) && typeof chat.sessionId === 'string') {
      try {
        const snapshot = await ctx.get('sessionQuery')?.readSession(chat.sessionId)
        const events = snapshot?.events ?? []
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index]
          if (event?.type !== 'request/header') continue
          const config = event.data?.header?.config
          if (typeof config?.provider === 'string') provider = config.provider
          if (typeof config?.model === 'string') model = config.model
          if (typeof config?.reasoningEffort === 'string') effort = config.reasoningEffort
          break
        }
      } catch {
        // A corrupt or empty session falls back to the default selection.
      }
    }
    chat.selection = selectionForChat({
      ...chat,
      selection: {
        current: {
          provider: provider ?? modelSelection()?.provider ?? 'deepseek-official',
          model: model ?? modelSelection()?.model ?? 'deepseek-flash',
          reasoningEffort: effort ?? modelSelection()?.reasoningEffort,
        },
        assembled: undefined,
      },
    })
  }

  /** @returns the session's current model, read from the live agent when possible. */
  async function currentModel(chat) {
    const live = await sessionModelOf(ctx, chat.sessionId)
    if (live !== undefined) {
      const selection = selectionForChat(chat)
      if (!sameSelection(selection.current, live)) {
        selection.current = live
        selection.assembled = undefined
        await persistPreferences(chat)
      }
      return live
    }
    return selectionForChat(chat).current
  }

  /** @returns the label for a model's provider-default effort. */
  function defaultEffortLabel() {
    return tr('Default', 'По умолчанию')
  }

  /**
   * Pick a distinct emoji for the tool currently being called.
   * @param name - tool name.
   * @returns a short visual marker.
   */
  function toolEmoji(name) {
    const tool = String(name ?? '').toLowerCase()
    if (tool.includes('bash') || tool.includes('shell') || tool.includes('pwsh')) return '💻'
    if (tool.includes('read') && !tool.includes('read_image')) return '📖'
    if (tool.includes('write') || tool.includes('edit')) return '✍️'
    if (tool.includes('read_image')) return '🖼️'
    if (tool.includes('web_fetch') || tool.includes('web_search')) return '🌐'
    if (tool.includes('grep') || tool.includes('glob') || tool.includes('search')) return '🔎'
    if (tool.includes('subagent') || tool.includes('agent')) return '🤖'
    if (tool.includes('workflow')) return '🔄'
    if (tool.includes('ask_user') || tool.includes('question')) return '💬'
    if (tool.includes('todo')) return '📋'
    if (tool.includes('goal')) return '🎯'
    if (tool.includes('schedule')) return '⏰'
    if (tool.includes('job')) return '🧵'
    if (tool.includes('present')) return '🎁'
    if (tool.includes('skill')) return '🧩'
    if (tool.includes('send_message')) return '✉️'
    if (tool.includes('working_directory')) return '📁'
    return '🔧'
  }

  /**
   * Format one tool call as a compact Telegram HTML line.
   * @param tool - tool name and streamed JSON arguments.
   * @returns HTML for the rolling tool message.
   */
  function formatToolCall(tool) {
    const name = String(tool.name || 'tool')
    const args = parseToolArguments(tool.args)
    let detail
    if (args !== undefined) {
      switch (name) {
        case 'bash':
        case 'shell':
          detail = toolArg(args, 'command', 'cmd', 'input')
          break
        case 'read':
        case 'read_image':
          detail = toolArg(args, 'path', 'file_path', 'filename')
          break
        case 'write': {
          const path = toolArg(args, 'path', 'file_path')
          const content = toolArg(args, 'content', 'text')
          detail = `${path ?? ''}${typeof content === 'string' ? ` · ${content.length} chars` : ''}`
          break
        }
        case 'edit': {
          const path = toolArg(args, 'path', 'file_path')
          detail = path === undefined ? undefined : `${path}`
          break
        }
        case 'glob': {
          const pattern = toolArg(args, 'pattern')
          const path = toolArg(args, 'path')
          detail = pattern === undefined ? path : `${pattern}${path === undefined ? '' : ` in ${path}`}`
          break
        }
        case 'grep': {
          const pattern = toolArg(args, 'pattern')
          const path = toolArg(args, 'path', 'include')
          detail = pattern === undefined ? path : `${pattern}${path === undefined ? '' : ` in ${path}`}`
          break
        }
        case 'web_search':
        case 'free_search':
          detail = toolArg(args, 'query')
          break
        case 'web_fetch':
          detail = toolArg(args, 'url')
          break
        case 'ask_user_question': {
          const questions = toolArg(args, 'questions')
          detail = Array.isArray(questions) && questions[0] !== undefined ? questions[0].question : undefined
          break
        }
        case 'subagent':
          detail = toolArg(args, 'description', 'prompt', 'label')
          break
        case 'workflow':
          detail = toolArg(args, 'name', 'description')
          break
        case 'todo_write': {
          const todos = toolArg(args, 'todos')
          detail = Array.isArray(todos) ? `${todos.length} item${todos.length === 1 ? '' : 's'}` : undefined
          break
        }
        case 'create_goal':
        case 'update_goal':
          detail = toolArg(args, 'objective')
          break
        case 'schedule_create':
        case 'schedule_update':
          detail = toolArg(args, 'title', 'prompt')
          break
        case 'present': {
          const files = toolArg(args, 'files')
          detail = Array.isArray(files) ? `${files.length} file${files.length === 1 ? '' : 's'}` : undefined
          break
        }
        case 'send_message':
          detail = toolArg(args, 'message', 'text')
          break
        case 'working_directory':
          detail = toolArg(args, 'path')
          break
        default:
          detail = Object.entries(args).slice(0, 3).map(([key, value]) => `${key}=${compactToolValue(value)}`).join(' · ')
      }
    }
    if (detail === undefined || detail === null || String(detail).trim().length === 0) {
      const raw = String(tool.args ?? '').replace(/[{}\[\]"]/gu, '').replace(/\s+/gu, ' ').trim()
      detail = raw
    }
    if (detail === undefined || String(detail).trim().length === 0) return `${toolEmoji(name)} <b>${escapeHtml(name)}</b>`
    const compact = String(detail)
      .replace(/\s+/gu, ' ')
      .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?=&&|;|\|\||$)/u, '[workspace] ')
      .trim()
    // Three mobile lines: command text starts on the header line, then two
    // continuation lines. Extra detail is cut to keep the phone layout compact.
    const first = compact.slice(0, 25)
    const second = compact.slice(25, 58)
    const third = compact.slice(58, 91)
    return `${toolEmoji(name)} <b>${escapeHtml(name)}:</b> <code>${escapeHtml(first)}</code>${second.length === 0 ? '' : `\n<code>${escapeHtml(second)}</code>`}${third.length === 0 ? '' : `\n<code>${escapeHtml(third)}</code>`}`
  }

  /**
   * Persist the selected model/effort and permission on the session record.
   * @param chat - chat bridge state.
   */
  async function persistPreferences(chat) {
    if (typeof chat.sessionId !== 'string') return
    const record = state.sessions[chat.sessionId]
    if (record === undefined) return
    const current = chat.selection?.current
    if (current !== undefined) {
      record.provider = current.provider
      record.model = current.model
      record.effort = current.reasoningEffort
    }
    if (chat.permission !== undefined) record.permission = chat.permission
    await persistState()
  }

  /** @returns the current permission preset for one chat. */
  function currentPermission(chat) {
    const service = ctx.get('permissionPresets')
    if (service !== undefined && typeof chat.sessionId === 'string') {
      const agent = ctx.get('agents')?.get(chat.sessionId)
      if (agent !== undefined) {
        try {
          return service.current(agent.session)
        } catch {
          // Fall through to the stored value.
        }
      }
    }
    return chat.permission ?? service?.defaultPreset ?? 'workspace-write'
  }

  /**
   * Append permission knob events when the preset service is remote-only.
   * @param chat - chat bridge state.
   * @param agent - live agent.
   * @param name - preset name.
   * @returns whether the fallback applied.
   */
  function applyPermissionFallback(chat, agent, name) {
    const specs = {
      'workspace-write': ['workspace-write', 'ask'],
      'danger-full-access': ['danger-full-access', 'never'],
      'read-only': ['read-only', 'ask'],
    }
    const spec = specs[name]
    if (spec === undefined) return false
    try {
      agent.session.append('permission/preset', { preset: name })
      agent.session.append('sandbox/mode', { mode: spec[0] })
      agent.session.append('approval/policy', { policy: spec[1] })
      chat.permission = name
      return true
    } catch (error) {
      warn(`permission fallback failed: ${messageOf(error)}`)
      return false
    }
  }

  /**
   * Record the session's own permission preset for the topic menu. The session
   * owns its access mode: a Telegram change writes it directly, and changes
   * made in the Web UI must never be overwritten by a cached copy here.
   */
  async function syncPermission(chat, agent) {
    const service = ctx.get('permissionPresets')
    if (service === undefined) return
    try {
      const current = typeof service.current === 'function'
        ? service.current(agent.session)
        : chat.permission ?? service.defaultPreset
      if (current === undefined || current === chat.permission) return
      chat.permission = current
      await persistPreferences(chat)
    } catch (error) {
      warn(`permission read failed: ${messageOf(error)}`)
    }
  }

  /** @returns the live agent for a chat, when there is one. */
  function liveAgentFor(chat) {
    if (typeof chat.sessionId !== 'string') return undefined
    try {
      return ctx.get('agents')?.get(chat.sessionId)
    } catch {
      return undefined
    }
  }

  /** Read the live agent's model/effort so Web-side changes reach the topic menu. */
  async function syncSelection(chat, agent = liveAgentFor(chat)) {
    const current = agent?.model?.current?.()
    if (current === undefined || typeof current.provider !== 'string' || typeof current.model !== 'string') return
    const selection = selectionForChat(chat)
    const next = {
      provider: current.provider,
      model: current.model,
      reasoningEffort: current.reasoningEffort,
    }
    const old = selection.current
    if (old.provider === next.provider && old.model === next.model && old.reasoningEffort === next.reasoningEffort) return
    selection.current = next
    selection.assembled = undefined
    await persistPreferences(chat)
  }

  /** @returns a compact token count, e.g. 1M or 12.3k. */
  function formatTokens(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '?'
    if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`
    if (value >= 1000) return `${Math.round(value / 100) / 10}k`
    return String(value)
  }

  /**
   * Read context capacity and last request usage for one chat.
   * @param chat - chat bridge state.
   * @returns display summary.
   */
  async function contextSummary(chat) {
    const current = selectionForChat(chat).current
    let windowSize
    try {
      const info = await ctx.get('llm')?.resolveModel(current.provider, current.model)
      windowSize = info?.context?.contextWindow
    } catch {
      // Capacity is optional.
    }
    if (windowSize === undefined) windowSize = 1_000_000
    let used
    let inputTokens
    let cacheRead
    if (typeof chat.sessionId === 'string') {
      try {
        const surface = await ctx.get('sessionQuery')?.readSurface(chat.sessionId)
        const events = surface?.events ?? []
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index]
          if (event?.type !== 'assistant/message') continue
          const usage = event.data?.usage ?? event.data?.message?.usage
          if (usage !== undefined) {
            inputTokens = usage.inputTokens
            cacheRead = usage.cacheReadTokens
            used = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
            break
          }
        }
      } catch {
        // Usage is optional.
      }
    }
    return { windowSize, used, inputTokens, cacheRead }
  }

  const modelCatalog = createModelCatalog(ctx)
  const logger = ctx.logger
  const info = (message) => logger?.info?.(`[telegram] ${message}`)
  const warn = (message) => logger?.warn?.(`[telegram] ${message}`)

  /**
   * Record one background failure. Diagnostics must never take the runtime down.
   * @param scope - short operation label.
   * @param error - failure.
   */
  function reportError(scope, error) {
    const detail = messageOf(error)
    const kind = classifyError(error)
    warn(`${scope} [${kind}]: ${detail}`)
    void publishStatus({
      lastError: { scope, kind, detail, at: new Date().toISOString() },
      lastErrorKind: kind,
      lastErrorScope: scope,
    })
  }

  /**
   * Run a fire-and-forget task with a rejection boundary.
   * @param scope - short operation label.
   * @param task - task factory.
   */
  function fireAndForget(scope, task) {
    Promise.resolve().then(task).catch((error) => reportError(scope, error))
  }

  /** @returns the configured bot language, defaulting to English. */
  function botLanguage() {
    return readLive(config.language, 'en') === 'ru' ? 'ru' : 'en'
  }

  /**
   * Pick a string for the configured bot language.
   * @param en - English text.
   * @param ru - Russian text.
   * @returns the selected text.
   */
  function tr(en, ru) {
    return botLanguage() === 'ru' ? ru : en
  }

  /**
   * Resolve the token from the credential seam, then the process environment.
   * @returns the current token, or undefined when none is configured.
   */
  async function resolveToken() {
    const ref = tokenRefOf(config)
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      const resolved = await credentials.resolve(ref)
      if (resolved !== undefined && resolved.value.length > 0) return resolved.value
    }
    const ambient = process.env[ref]
    return ambient !== undefined && ambient.length > 0 ? ambient : undefined
  }

  /**
   * Per-chat adaptive token bucket. Four quick writes are allowed as a burst;
   * sustained traffic is paced, and a 429 tightens the bucket further.
   * @param chatId - target chat.
   * @param signal - request lifetime.
   */
  async function paceOutbound(chatId, signal) {
    const key = String(chatId)
    let state = outboundStates.get(key)
    if (state === undefined) {
      state = { tokens: 10, capacity: 10, intervalMs: 50, minDelayMs: 20, updatedAt: Date.now(), tail: Promise.resolve(), successes: 0 }
      outboundStates.set(key, state)
    }
    const previous = state.tail
    let release
    state.tail = new Promise((resolve) => { release = resolve })
    await previous
    try {
      const now = Date.now()
      state.tokens = Math.min(state.capacity, state.tokens + (now - state.updatedAt) / state.intervalMs)
      state.updatedAt = now
      let wait = state.minDelayMs
      if (state.tokens < 1) {
        wait = Math.max(state.minDelayMs, Math.ceil((1 - state.tokens) * state.intervalMs))
        state.tokens = 0
      } else {
        state.tokens -= 1
      }
      await sleep(wait, signal)
      state.updatedAt = Date.now()
    } finally {
      release()
    }
  }

  /**
   * Tighten one chat's bucket after Telegram asks us to slow down.
   * @param chatId - target chat.
   * @param retryAfter - Telegram retry_after seconds, when present.
   */
  function noteRateLimit(chatId, retryAfter) {
    const key = String(chatId)
    const state = outboundStates.get(key)
    if (state === undefined) return
    state.tokens = 0
    state.updatedAt = Date.now()
    state.intervalMs = Math.min(5000, Math.max(20, Math.ceil((retryAfter ?? 1) * 1000)))
    state.capacity = Math.min(state.capacity, 2)
    state.successes = 0
    void publishStatus({ lastRateLimit: { chatId, retryAfter: retryAfter ?? 1, at: Date.now() } })
  }

  /**
   * Recover a chat's bucket after successful calls. A single 429 must slow the
   * topic down temporarily, not leave every later edit at retry_after spacing.
   * @param chatId - chat that answered successfully.
   */
  function noteOutboundSuccess(chatId) {
    const state = outboundStates.get(String(chatId))
    if (state === undefined) return
    if (state.intervalMs <= 50 && state.capacity >= 10) return
    state.successes = (state.successes ?? 0) + 1
    if (state.successes < 2) return
    state.successes = 0
    state.intervalMs = Math.max(50, Math.floor(state.intervalMs / 2))
    state.capacity = Math.min(10, state.capacity + 2)
  }

  /**
   * Call one Bot API method. A call into a chat passes the outbound
   * extensions first, which may send something else instead or refuse it.
   * @param method - Bot API method.
   * @param payload - JSON body.
   * @param signal - runtime lifetime.
   * @param timeoutMs - socket inactivity bound.
   * @param encoded - a prepared upload body from `encodeUpload`.
   * @returns the method result.
   */
  async function call(method, payload, signal, timeoutMs = 30_000, encoded) {
    const chatId = method !== 'getUpdates' && payload !== null && typeof payload === 'object' ? payload.chat_id : undefined
    if (chatId === undefined || !extensions.outbound) return callTelegram(method, payload, signal, timeoutMs, encoded)
    const request = encoded === undefined ? { method, payload } : { method, payload: encoded.fields, file: encoded.file }
    const sent = await extensions.send(request, extensionContext(chatId, request.payload.message_thread_id ?? request.payload.direct_messages_topic_id, signal))
    if (sent === request) return callTelegram(method, payload, signal, timeoutMs, encoded)
    return sendRequest(sent, signal, timeoutMs)
  }

  /**
   * Send one request as it is, past the outbound extensions.
   * @param request - `{ method, payload, file }`; with `file` (`{ field, name,
   *   data, contentType }`) the payload's fields go as form fields of the upload.
   * @returns the method result.
   */
  async function sendRequest({ method, payload, file }, signal, timeoutMs = 30_000) {
    if (file === undefined) return callTelegram(method, payload, signal, timeoutMs)
    return callTelegram(method, { chat_id: payload.chat_id }, signal, Math.max(timeoutMs, 120_000), encodeUpload(payload, file))
  }

  /**
   * Call one Bot API method, past the extensions. Errors carry Telegram's
   * description, never the token or the request URL.
   * @param method - Bot API method.
   * @param payload - JSON body.
   * @param signal - runtime lifetime.
   * @returns the method result.
   */
  async function callTelegram(method, payload, signal, timeoutMs = 30_000, encoded) {
    const token = await resolveToken()
    if (token === undefined) throw new Error('TELEGRAM_BOT_TOKEN is not configured')
    if (process.env.NODE_ENV !== 'test' && payload !== null && typeof payload === 'object' && payload.chat_id !== undefined && method !== 'getUpdates') {
      await paceOutbound(payload.chat_id, signal)
    }
    // `encoded` carries a prepared body (a file upload); `payload` then only
    // names the chat for pacing.
    let body = encoded?.body ?? JSON.stringify(payload)
    const contentType = encoded?.contentType ?? 'application/json'
    // Mirror Hermes' Telegram fallback: try the normal IPv4 path first, then
    // the Bot API seed IPv4 literals with Host/SNI kept on api.telegram.org.
    // Some networks blackhole one family or one anycast path for long polls
    // while short requests still succeed.
    const targets = [undefined, '149.154.166.110', '149.154.167.220']
    let lastError
    let rateLimitRetries = 0
    // Creating a topic is not idempotent: a timeout after Telegram committed
    // the topic must not be retried on another IP (that creates duplicates).
    const singleShot = method === 'createForumTopic'
    for (let attempt = 0; attempt < targets.length + 4; attempt += 1) {
      const target = targets[attempt % targets.length]
      try {
        const result = await requestOnce(target, token, method, body, signal, timeoutMs, contentType)
        if (method !== 'getUpdates' && payload !== null && typeof payload === 'object' && payload.chat_id !== undefined) {
          noteOutboundSuccess(payload.chat_id)
        }
        return result
      } catch (error) {
        lastError = error
        if (signal.aborted) throw error
        if (error?.telegram === true) {
          // Edits are addressed by message id; a rejected thread id must not
          // hide the answer. Retry the same edit without the topic field.
          if (!encoded && /message thread not found/i.test(messageOf(error))
            && payload !== null && typeof payload === 'object'
            && typeof payload.message_thread_id === 'number'
            && ['editMessageText', 'editMessageCaption', 'editMessageReplyMarkup'].includes(method)) {
            const { message_thread_id: _thread, ...rest } = payload
            payload = rest
            body = JSON.stringify(payload)
            continue
          }
          // Bot API 10.0 moved private-chat topics from message_thread_id to
          // direct_messages_topic_id. Retry once with the direct-message field
          // when Telegram reports a missing thread.
          if (!encoded && /message thread not found/i.test(messageOf(error))
            && payload !== null && typeof payload === 'object'
            && typeof payload.message_thread_id === 'number'
            && typeof payload.direct_messages_topic_id !== 'number'
            && ['sendMessage', 'sendPhoto', 'sendDocument'].includes(method)) {
            payload = {
              ...payload,
              direct_messages_topic_id: payload.message_thread_id,
            }
            delete payload.message_thread_id
            body = JSON.stringify(payload)
            continue
          }
          if (payload !== null && typeof payload === 'object' && payload.chat_id !== undefined) {
            noteRateLimit(payload.chat_id, error.retryAfter)
          }
          // Telegram asks the caller to back off explicitly. Retrying a few
          // times keeps a final answer from being lost during bursts of edits.
          if (Number.isFinite(error.retryAfter) && error.retryAfter <= 60 && rateLimitRetries < 3) {
            rateLimitRetries += 1
            await sleep((Math.max(1, error.retryAfter) + 1) * 1000, signal)
            continue
          }
          throw error
        }
        if (singleShot) throw error
      }
    }
    throw lastError ?? new Error(`Telegram ${method} failed`)
  }

  /**
   * One HTTPS Bot API request, optionally pinned to an IPv4 literal.
   * @param target - IPv4 literal, or undefined for the normal hostname.
   * @param token - bot token.
   * @param method - Bot API method.
   * @param body - serialized JSON body.
   * @param signal - runtime lifetime.
   * @param timeoutMs - socket inactivity bound.
   * @returns the Bot API result.
   */
  function requestOnce(target, token, method, body, signal, timeoutMs, contentType = 'application/json') {
    return new Promise((resolve, reject) => {
      const options = {
        host: target ?? 'api.telegram.org',
        port: 443,
        path: `/bot${token}/${method}`,
        method: 'POST',
        family: 4,
        servername: 'api.telegram.org',
        headers: {
          host: 'api.telegram.org',
          'content-type': contentType,
          'content-length': Buffer.byteLength(body),
        },
        timeout: timeoutMs,
        agent: false,
      }
      const request = https.request(options, (response) => {
        let data = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          data += chunk
          if (data.length > 2_000_000) request.destroy(new Error('Telegram response too large'))
        })
        response.on('end', () => {
          let parsed
          try {
            parsed = JSON.parse(data)
          } catch {
            reject(new Error(`Telegram ${method} returned non-JSON HTTP ${response.statusCode}`))
            return
          }
          if (parsed?.ok !== true) {
            const error = new Error(parsed?.description ?? `Telegram API HTTP ${response.statusCode}`)
            error.telegram = true
            if (typeof parsed?.parameters?.retry_after === 'number') {
              error.retryAfter = parsed.parameters.retry_after
            }
            reject(error)
            return
          }
          resolve(parsed.result)
        })
      })
      const abort = () => request.destroy(new Error('Telegram request aborted'))
      signal.addEventListener('abort', abort, { once: true })
      const finish = (fn) => (value) => {
        signal.removeEventListener('abort', abort)
        fn(value)
      }
      request.on('timeout', () => request.destroy(new Error(`Telegram ${method} timed out`)))
      request.on('error', finish(reject))
      request.on('close', () => signal.removeEventListener('abort', abort))
      request.end(body)
    })
  }

  /**
   * Publish the command menu so Telegram clients show hints while typing `/`.
   * @param signal - runtime lifetime.
   */
  async function publishCommands(signal) {
    commandsSignal = signal
    const language = botLanguage()
    const commands = [
      ...(language === 'ru' ? BOT_COMMANDS_RU : BOT_COMMANDS),
      ...extensions.commands().map((entry) => ({ command: entry.command, description: describeCommand(entry, language) })),
    ]
    try {
      await call('setMyCommands', { commands, scope: { type: 'default' } }, signal, 15_000)
      if (language === 'ru') {
        await call('setMyCommands', { commands, scope: { type: 'default' }, language_code: 'ru' }, signal, 15_000)
      } else {
        await call('deleteMyCommands', { scope: { type: 'default' }, language_code: 'ru' }, signal, 15_000).catch(() => {})
      }
      await publishStatus({ commands: 'published', commandsLanguage: language })
    } catch (error) {
      if (!signal.aborted) warn(`setMyCommands failed: ${messageOf(error)}`)
      await publishStatus({ commands: 'failed', detail: messageOf(error) })
    }
  }

  /** Publish the menu again once extensions stop changing, while the bot runs. */
  function republishCommands() {
    clearTimeout(commandsTimer)
    commandsTimer = setTimeout(() => {
      if (commandsSignal !== undefined && !commandsSignal.aborted) void publishCommands(commandsSignal)
    }, 1000)
    commandsTimer.unref?.()
  }

  /** Remember that a private chat uses Bot API 10 direct-message topics. */
  function rememberDirectChat(chatId) {
    state.directChats ??= {}
    if (state.directChats[String(chatId)] === true) return
    state.directChats[String(chatId)] = true
    void persistState()
  }

  /**
   * Remember a direct-message topic id for a chat that is not a private bot
   * chat (for example a channel direct-messages chat). Private-chat topics are
   * always addressed by their thread id.
   */
  function rememberDirectTopic(chatId, threadId, directTopicId) {
    if (typeof threadId !== 'number' || typeof directTopicId !== 'number') return
    if (state.directChats?.[String(chatId)] === true) return
    state.directTopics ??= {}
    const key = `${String(chatId)}:${threadId}`
    if (state.directTopics[key] === directTopicId) return
    state.directTopics[key] = directTopicId
    void persistState()
  }

  /** Learn the canonical direct-message topic id from a sent message. */
  function rememberDeliveredTopic(chatId, threadId, delivered) {
    const directTopicId = delivered?.direct_messages_topic?.topic_id
    if (typeof directTopicId === 'number') rememberDirectTopic(chatId, threadId, directTopicId)
  }

  /** Infer a thread id when an update omits message_thread_id. */
  function inferredTopicId(message) {
    const direct = message?.direct_messages_topic?.topic_id
    if (typeof direct === 'number') return direct
    // The topic-creation service message carries the real thread id. Its plain
    // message_id is the service message id, not a topic id, and must not be
    // used: doing so used to route replies into All.
    const root = message?.reply_to_message
    if (root?.forum_topic_created !== undefined && Number.isSafeInteger(root.message_thread_id)) {
      return root.message_thread_id
    }
    return undefined
  }

  /** Outbound topic fields for send methods (DM topics vs forum topics). */
  function topicTarget(chatId, threadId) {
    return topicTargetFor(state.directChats, state.directTopics, chatId, threadId)
  }

  /**
   * Topic fields for sendChatAction. The Bot API accepts only
   * `message_thread_id` here, so direct-message topics fall back to a
   * chat-level action when Telegram rejects the thread.
   */
  function actionTarget(threadId) {
    return threadId === undefined || threadId === null || threadId === 0 || threadId === 1
      ? {}
      : { message_thread_id: threadId }
  }

  /**
   * Send a plain-text message.
   * @param chatId - target chat.
   * @param text - body.
   * @param signal - request lifetime.
   * @param threadId - topic thread.
   * @returns the Bot API result, or undefined.
   */
  async function sendPlain(chatId, text, signal, threadId) {
    try {
      return await call('sendMessage', {
        chat_id: chatId,
        ...topicTarget(chatId, threadId),
        text,
      }, signal)
    } catch (error) {
      if (!signal.aborted) warn(`sendMessage failed: ${messageOf(error)}`)
      return undefined
    }
  }

  /**
   * Send one HTML message without a keyboard.
   * @param chatId - target chat.
   * @param text - HTML body.
   * @param signal - request lifetime.
   * @param threadId - topic thread.
   * @returns the Bot API result, or undefined.
   */
  async function send(chatId, text, signal, threadId) {
    return sendKeyboard(chatId, threadId, text, [], signal)
  }

  /**
   * Edit one plain-text message.
   * @param chatId - target chat.
   * @param messageId - message to edit.
   * @param text - new body.
   * @param signal - request lifetime.
   * @param threadId - topic thread.
   * @returns true when the edit succeeded.
   */
  async function editPlain(chatId, messageId, text, signal, threadId) {
    try {
      await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        ...(threadId === undefined || threadId === 0 ? {} : { message_thread_id: threadId }),
        text,
      }, signal)
      return true
    } catch (error) {
      const message = messageOf(error)
      if (!signal.aborted && !/not modified/i.test(message)) warn(`editMessageText failed: ${message}`)
      return /not modified/i.test(message)
    }
  }

  /**
   * Download one Telegram file by id.
   * @param fileId - Telegram file id.
   * @param signal - request lifetime.
   * @returns exact bytes.
   */
  async function downloadTelegramFile(fileId, signal) {
    // A file an inbound extension made up (a decrypted one, say) is here already.
    const made = extensionFiles.get(fileId)
    if (made !== undefined && made.expires > Date.now()) return made.data
    const token = await resolveToken()
    if (token === undefined) throw new Error('TELEGRAM_BOT_TOKEN is not configured')
    const info = await call('getFile', { file_id: fileId }, signal)
    const filePath = info?.file_path
    if (typeof filePath !== 'string' || filePath.length === 0) throw new Error('Telegram returned no file path')
    if (typeof info.file_size === 'number' && info.file_size > 20 * 1024 * 1024) {
      throw new Error('Telegram file is larger than the 20 MB bot download limit')
    }
    return new Promise((resolve, reject) => {
      const request = https.request({
        host: 'api.telegram.org',
        port: 443,
        path: `/file/bot${token}/${filePath}`,
        method: 'GET',
        family: 4,
        timeout: 30_000,
      }, (response) => {
        if (response.statusCode !== 200) {
          response.resume()
          reject(new Error(`Telegram file download returned HTTP ${response.statusCode}`))
          return
        }
        const chunks = []
        let size = 0
        response.on('data', (chunk) => {
          size += chunk.length
          if (size > 20 * 1024 * 1024) {
            request.destroy(new Error('Telegram file is larger than the 20 MB bot download limit'))
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => resolve(Buffer.concat(chunks)))
        response.on('error', reject)
      })
      const abort = () => request.destroy(new Error('Telegram file download aborted'))
      signal.addEventListener('abort', abort, { once: true })
      request.on('timeout', () => request.destroy(new Error('Telegram file download timed out')))
      request.on('error', reject)
      request.on('close', () => signal.removeEventListener('abort', abort))
      request.end()
    })
  }

  /**
   * Save one Telegram attachment and return its DSH content block.
   * @param message - Telegram message carrying a photo or document.
   * @param signal - request lifetime.
   * @returns prompt content block and display name.
   */
  async function saveTelegramAttachment(message, signal) {
    const attachments = ctx.get('attachments')
    if (attachments === undefined) throw new Error('DSH attachment store is unavailable')
    const photo = Array.isArray(message.photo) ? message.photo.at(-1) : undefined
    const document = message.document
    const fileId = photo?.file_id ?? document?.file_id
    if (typeof fileId !== 'string') throw new Error('Telegram message has no downloadable file')
    const name = photo !== undefined
      ? `telegram-photo-${message.message_id ?? Date.now()}.jpg`
      : String(document?.file_name ?? `telegram-file-${message.message_id ?? Date.now()}`)
    const mediaType = photo !== undefined ? 'image/jpeg' : String(document?.mime_type ?? '')
    const bytes = await downloadTelegramFile(fileId, signal)
    if (mediaType === 'image/jpeg' || mediaType === 'image/png' || mediaType === 'image/webp' || mediaType === 'image/gif') {
      const attachment = await attachments.saveImage({ data: bytes, mediaType, name })
      return { block: { type: 'image', attachment }, name }
    }
    const attachment = await attachments.saveFile({ data: bytes, name })
    return { block: { type: 'file', attachment }, name }
  }

  /**
   * Send an assistant answer with Telegram MarkdownV2 formatting.
   * Falls back to plain text when Telegram rejects the entities.
   * @param chatId - target chat.
   * @param text - raw Markdown answer.
   * @param signal - request lifetime.
   * @param threadId - topic thread.
   * @returns the Bot API result, or undefined.
   */
  async function sendAnswer(chatId, text, signal, threadId) {
    const body = toTelegramMarkdown(text)
    try {
      return await call('sendMessage', {
        chat_id: chatId,
        ...topicTarget(chatId, threadId),
        text: body,
        parse_mode: 'MarkdownV2',
      }, signal)
    } catch (error) {
      const detail = messageOf(error)
      if (!isTelegramParseError(detail)) throw error
      if (!signal.aborted) warn(`MarkdownV2 send failed, falling back to plain text: ${detail}`)
      await publishStatus({ lastFormatFallback: detail })
      return sendPlain(chatId, text, signal, threadId)
    }
  }

  /**
   * Edit an assistant answer with Telegram MarkdownV2 formatting.
   * @param chatId - target chat.
   * @param messageId - message to edit.
   * @param text - raw Markdown answer.
   * @param signal - request lifetime.
   * @param threadId - topic thread.
   * @returns true when the message was edited.
   */
  async function editAnswer(chatId, messageId, text, signal, threadId) {
    const body = toTelegramMarkdown(text)
    try {
      await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        ...(threadId === undefined || threadId === 0 ? {} : { message_thread_id: threadId }),
        text: body,
        parse_mode: 'MarkdownV2',
      }, signal)
      return true
    } catch (error) {
      const detail = messageOf(error)
      if (/not modified/i.test(detail)) return true
      if (!isTelegramParseError(detail)) throw error
      if (!signal.aborted) {
        warn(`MarkdownV2 edit failed, falling back to plain text: ${detail}`)
        await publishStatus({ lastFormatFallback: detail })
      }
      return editPlain(chatId, messageId, text, signal, threadId)
    }
  }

  /**
   * Send one Markdown-formatted message with an inline keyboard.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param text - raw Markdown body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   * @returns the Bot API result, or undefined.
   */
  async function sendKeyboardMarkdown(chatId, threadId, text, keyboard, signal) {
    const body = toTelegramMarkdown(text)
    try {
      return await call('sendMessage', {
        chat_id: chatId,
        ...topicTarget(chatId, threadId),
        text: body,
        parse_mode: 'MarkdownV2',
        reply_markup: { inline_keyboard: keyboard },
      }, signal)
    } catch (error) {
      const detail = messageOf(error)
      if (!isTelegramParseError(detail)) throw error
      if (!signal.aborted) {
        warn(`MarkdownV2 keyboard send failed, falling back: ${detail}`)
        await publishStatus({ lastFormatFallback: detail })
      }
      return call('sendMessage', {
        chat_id: chatId,
        ...topicTarget(chatId, threadId),
        text,
        reply_markup: { inline_keyboard: keyboard },
      }, signal).catch(() => undefined)
    }
  }

  /**
   * Edit one Markdown-formatted message and replace its keyboard.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param messageId - message to edit.
   * @param text - raw Markdown body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   * @returns true when the edit succeeded.
   */
  async function editKeyboardMarkdown(chatId, threadId, messageId, text, keyboard, signal) {
    const body = toTelegramMarkdown(text)
    try {
      await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        ...(threadId === undefined || threadId === 0 ? {} : { message_thread_id: threadId }),
        text: body,
        parse_mode: 'MarkdownV2',
        reply_markup: { inline_keyboard: keyboard },
      }, signal)
      return true
    } catch (error) {
      const detail = messageOf(error)
      if (/not modified/i.test(detail)) return true
      if (!isTelegramParseError(detail)) throw error
      if (!signal.aborted) {
        warn(`MarkdownV2 keyboard edit failed, falling back: ${detail}`)
        await publishStatus({ lastFormatFallback: detail })
      }
      try {
        await call('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          ...(threadId === undefined || threadId === 0 ? {} : { message_thread_id: threadId }),
          text,
          reply_markup: { inline_keyboard: keyboard },
        }, signal)
        return true
      } catch {
        return false
      }
    }
  }

  /**
   * Render a Markdown main menu, editing the previous one when possible.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param messageId - panel message to edit.
   * @param text - raw Markdown body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   * @returns resolves after the send/edit.
   */
  async function renderMenuMarkdown(chatId, threadId, messageId, text, keyboard, signal) {
    if (messageId !== undefined && await editKeyboardMarkdown(chatId, threadId, messageId, text, keyboard, signal)) return
    await sendKeyboardMarkdown(chatId, threadId, text, keyboard, signal)
  }

  /**
   * Render the streaming buffer for Telegram.
   * @param chat - chat bridge state.
   * @returns a bounded message body.
   */
  function renderChat(chat) {
    const text = withoutSilentMarker(chat.text.trim(), true)
    if (text.length === 0) return ''
    return fitAnswerText(text)
  }

  /**
   * Cut the silence marker from the end of an answer, so a session that has
   * already said what it wanted (a topic send, a file) can end its turn
   * without a second message.
   * @param text - trimmed answer text.
   * @param streaming - also hold back a trailing part that may still become the marker.
   * @returns the text to show.
   */
  function withoutSilentMarker(text, streaming = false) {
    if (text.endsWith(SILENT_REPLY)) return text.slice(0, -SILENT_REPLY.length).trim()
    if (streaming) {
      const start = text.lastIndexOf('[')
      if (start !== -1 && SILENT_REPLY.startsWith(text.slice(start))) return text.slice(0, start).trim()
    }
    return text
  }

  /** Pending inline approval prompts keyed by short callback id. */
  const pendingApprovals = new Map()
  /** Pending structured user questions keyed by short callback id. */
  const pendingQuestions = new Map()
  /** In-flight topic opens keyed by chat and DSH session. */
  const openingTopics = new Map()
  /** Short workspace codes for callback_data (Telegram limit is 64 bytes). */
  const workspaceCodes = new Map()
  let workspaceCodeSeq = 0

  /**
   * Resolve one pending approval and update its prompt in place.
   * @param id - short approval id.
   * @param outcome - approval outcome.
   * @returns whether a pending request was settled.
   */
  function settleApproval(id, outcome) {
    const pending = pendingApprovals.get(id)
    if (pending === undefined) return false
    pendingApprovals.delete(id)
    pending.signal?.removeEventListener('abort', pending.onAbort)
    pending.resolve(outcome)
    const label = outcome === 'allowed-once'
      ? tr('✅ Allowed', '✅ Разрешено')
      : outcome === 'rejected'
        ? tr('❌ Denied', '❌ Отклонено')
        : tr('⏹ Request cancelled', '⏹ Запрос отменён')
    void editKeyboard(
      pending.chatId,
      pending.threadId,
      pending.messageId,
      `${label}\n\n<b>${escapeHtml(pending.toolName)}</b>`,
      [],
      bridgeAbort.signal,
    )
    return true
  }

  /**
   * Ask the Telegram user to approve one tool call.
   * @param agent - requesting agent.
   * @param chat - chat bridge state.
   * @param req - approval request.
   * @param next - downstream answerer chain.
   * @returns approval outcome.
   */
  async function requestApproval(agent, chat, req, next) {
    if (chat.boundAgent !== agent) return next()
    if (req.signal?.aborted) return 'cancelled'
    const id = randomUUID().replaceAll('-', '').slice(0, 10)
    const reason = req.displayReason?.ru
      ?? req.displayReason?.en
      ?? req.reason
      ?? tr('The tool requested approval.', 'Инструмент запросил разрешение.')
    const text =
      `🔐 <b>${tr('Approval required', 'Требуется разрешение')}</b>\n\n` +
      `<b>${tr('Tool', 'Инструмент')}:</b> <code>${escapeHtml(req.toolName)}</code>\n` +
      `<b>${tr('Session', 'Сессия')}:</b> <code>${escapeHtml(String(chat.sessionId))}</code>\n\n` +
      `<blockquote>${escapeHtml(reason)}</blockquote>`
    const result = await sendKeyboard(
      chat.chatId,
      chat.threadId,
      text,
      [[
        { text: tr('❌ Deny', '❌ Отклонить'), callback_data: `a:n:${id}` },
        { text: tr('✅ Allow', '✅ Разрешить'), callback_data: `a:y:${id}` },
      ]],
      bridgeAbort.signal,
    )
    if (result?.message_id === undefined) return 'unavailable'
    const messageId = result.message_id
    return new Promise((resolve) => {
      const onAbort = () => {
        settleApproval(id, 'cancelled')
      }
      const pending = {
        resolve,
        chatId: chat.chatId,
        threadId: chat.threadId,
        messageId,
        toolName: req.toolName,
        signal: req.signal,
        onAbort,
      }
      pendingApprovals.set(id, pending)
      if (req.signal !== undefined) req.signal.addEventListener('abort', onAbort, { once: true })
      if (req.signal?.aborted) onAbort()
    })
  }

  /**
   * Find a pending question batch for one Telegram topic.
   * @param chatId - Telegram chat id.
   * @param threadId - topic thread.
   * @returns the pending batch, if any.
   */
  function pendingQuestionFor(chatId, threadId) {
    for (const pending of pendingQuestions.values()) {
      if (pending.chatId === chatId && pending.threadId === threadId) return pending
    }
    return undefined
  }

  /**
   * Render the current question prompt as raw Markdown.
   * @param pending - in-flight question batch.
   * @returns Markdown body.
   */
  function questionText(pending) {
    const question = pending.questions[pending.index]
    const lines = []
    if (question.header !== undefined) lines.push(`**${question.header}**`)
    if (question.intent?.kind === 'plan-review') lines.push(`**${tr('Plan review', 'Проверка плана')}**`)
    lines.push(question.question)
    if (question.detail !== undefined) {
      const detail = question.detail.length > 3000 ? `${question.detail.slice(0, 2999)}…` : question.detail
      lines.push('', detail)
    }
    lines.push('', `_${tr('Question', 'Вопрос')} ${pending.index + 1}/${pending.questions.length}_`)
    if (pending.awaitingCustom) lines.push(`**${tr('Reply to this message with your answer.', 'Ответь на это сообщение своим вариантом.')}**`)
    else if ((question.options ?? []).length === 0) lines.push(`**${tr('Reply to this message with your answer.', 'Ответь на это сообщение своим вариантом.')}**`)
    return lines.join('\n')
  }

  /**
   * Build the inline keyboard for the current question.
   * @param pending - in-flight question batch.
   * @returns keyboard rows.
   */
  function questionKeyboard(pending) {
    const question = pending.questions[pending.index]
    const rows = []
    for (const [index, option] of (question.options ?? []).slice(0, 8).entries()) {
      const mark = pending.selected.has(option.label) ? '✅ ' : ''
      rows.push([{ text: `${mark}${shortLabel(option.label, 50)}`, callback_data: `q:${pending.id}:${index}` }])
    }
    if (question.multiSelect === true) {
      rows.push([{ text: tr('✅ Done', '✅ Готово'), callback_data: `q:${pending.id}:done` }])
    }
    if ((question.options ?? []).length > 0) {
      rows.push([{ text: tr('✍️ Custom answer', '✍️ Свой ответ'), callback_data: `q:${pending.id}:custom` }])
    }
    return rows
  }

  /**
   * Send or update the current question prompt in its topic.
   * @param pending - in-flight question batch.
   * @returns true when Telegram accepted the prompt.
   */
  async function sendQuestionPrompt(pending) {
    const question = pending.questions[pending.index]
    pending.awaitingCustom = (question.options ?? []).length === 0
    const keyboard = pending.awaitingCustom ? [] : questionKeyboard(pending)
    const result = await sendKeyboardMarkdown(
      pending.chatId,
      pending.threadId,
      questionText(pending),
      keyboard,
      pending.signal,
    )
    if (result?.message_id === undefined) return false
    pending.messageId = result.message_id
    return true
  }

  /**
   * Finish a question batch and resolve the DSH request.
   * @param pending - completed batch.
   */
  function finishQuestions(pending) {
    if (!pendingQuestions.delete(pending.id)) return
    pending.signal?.removeEventListener('abort', pending.onAbort)
    pending.resolve({ answers: pending.answers })
    fireAndForget('question-ui', () => editKeyboardMarkdown(
      pending.chatId,
      pending.threadId,
      pending.messageId,
      `✅ **${tr('Answer recorded', 'Ответ принят')}**`,
      [],
      bridgeAbort.signal,
    ))
  }

  /**
   * Record one answer and advance to the next question.
   * @param pending - in-flight batch.
   * @param selected - selected option labels.
   * @param custom - optional free-text answer.
   * @param signal - request lifetime.
   */
  async function completeQuestion(pending, selected, custom, signal) {
    if (pending.busy) return
    pending.busy = true
    try {
      const question = pending.questions[pending.index]
      pending.answers.push({
        id: question.id,
        selected,
        ...(custom === undefined || custom.length === 0 ? {} : { custom }),
      })
      const summary = [
        `✅ **${tr('Answer recorded', 'Ответ принят')}**`,
        '',
        question.question,
        ...(selected.length > 0 ? [`${tr('Selected', 'Выбрано')}: ${selected.join(', ')}`] : []),
        ...(custom !== undefined && custom.length > 0 ? [`${tr('Custom', 'Свой ответ')}: ${custom}`] : []),
      ].join('\n')
      await editKeyboardMarkdown(pending.chatId, pending.threadId, pending.messageId, summary, [], signal)
      pending.selected = new Set()
      pending.awaitingCustom = false
      pending.index += 1
      if (pending.index < pending.questions.length) {
        if (!await sendQuestionPrompt(pending)) {
          pendingQuestions.delete(pending.id)
          pending.signal?.removeEventListener('abort', pending.onAbort)
          pending.reject(new Error('Telegram could not display the next question'))
        }
      } else {
        finishQuestions(pending)
      }
    } finally {
      pending.busy = false
    }
  }

  /**
   * Ask the Telegram user one structured question batch.
   * @param agent - requesting agent.
   * @param chat - chat bridge state.
   * @param req - user-questions request.
   * @param next - downstream answerer chain.
   * @returns the structured answer.
   */
  async function requestUserQuestions(agent, chat, req, next) {
    if (chat.boundAgent !== agent || typeof chat.sessionId !== 'string') return next()
    if (pendingQuestionFor(chat.chatId, chat.threadId) !== undefined) return next()
    const signal = req.signal ?? bridgeAbort.signal
    if (signal.aborted) return next()
    const id = randomUUID().replaceAll('-', '').slice(0, 10)
    let resolvePromise
    let rejectPromise
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    const pending = {
      id,
      chatId: chat.chatId,
      threadId: chat.threadId,
      signal,
      questions: Array.isArray(req.questions) ? req.questions : [],
      index: 0,
      answers: [],
      selected: new Set(),
      awaitingCustom: false,
      busy: false,
      messageId: undefined,
      resolve: resolvePromise,
      reject: rejectPromise,
      onAbort: undefined,
    }
    if (pending.questions.length === 0) return next()
    pending.onAbort = () => {
      if (!pendingQuestions.delete(id)) return
      signal.removeEventListener('abort', pending.onAbort)
      rejectPromise(signal.reason ?? new Error('User question cancelled'))
      if (pending.messageId !== undefined) {
        fireAndForget('question-ui', () => editKeyboardMarkdown(
          pending.chatId,
          pending.threadId,
          pending.messageId,
          `⏹ **${tr('Question cancelled', 'Вопрос отменён')}**`,
          [],
          bridgeAbort.signal,
        ))
      }
    }
    signal.addEventListener('abort', pending.onAbort, { once: true })
    pendingQuestions.set(id, pending)
    let sent = false
    try {
      sent = await sendQuestionPrompt(pending)
    } catch (error) {
      if (!signal.aborted) warn(`user question prompt failed: ${messageOf(error)}`)
    }
    if (!sent) {
      pendingQuestions.delete(id)
      signal.removeEventListener('abort', pending.onAbort)
      return next()
    }
    return promise
  }

  /**
   * Handle one callback belonging to a pending user question.
   * @param ref - callback payload after `q:`.
   * @param chatId - Telegram chat id.
   * @param threadId - topic thread.
   * @param signal - request lifetime.
   * @returns true when the callback belonged to a question.
   */
  async function handleQuestionCallback(ref, chatId, threadId, signal) {
    const colon = ref.indexOf(':')
    const id = colon === -1 ? ref : ref.slice(0, colon)
    const action = colon === -1 ? '' : ref.slice(colon + 1)
    const pending = pendingQuestions.get(id)
    if (pending === undefined || pending.chatId !== chatId || pending.threadId !== threadId) {
      await send(chatId, tr('This question is already closed.', 'Этот вопрос уже закрыт.'), signal, threadId)
      return true
    }
    if (pending.busy) return true
    const question = pending.questions[pending.index]
    if (action === 'custom') {
      pending.awaitingCustom = true
      await editKeyboardMarkdown(pending.chatId, pending.threadId, pending.messageId, questionText(pending), [], signal)
      return true
    }
    if (action === 'done') {
      await completeQuestion(pending, [...pending.selected], undefined, signal)
      return true
    }
    const optionIndex = Number.parseInt(action, 10)
    if (!Number.isFinite(optionIndex) || question.options?.[optionIndex] === undefined) return true
    const label = question.options[optionIndex].label
    if (question.multiSelect === true) {
      if (pending.selected.has(label)) pending.selected.delete(label)
      else pending.selected.add(label)
      await editKeyboardMarkdown(pending.chatId, pending.threadId, pending.messageId, questionText(pending), questionKeyboard(pending), signal)
      return true
    }
    await completeQuestion(pending, [label], undefined, signal)
    return true
  }

  /**
   * Consume a free-text answer for the active question in this topic.
   * @param chat - chat bridge state.
   * @param text - user message.
   * @param signal - request lifetime.
   * @returns true when the message was an answer.
   */
  async function consumeQuestionReply(chat, text, signal) {
    const command = normalizeCommand(text.trim().split(/\s+/u)[0])
    if (BOT_COMMANDS.some((entry) => `/${entry.command}` === command) || extensions.command(command) !== undefined) return false
    const pending = pendingQuestionFor(chat.chatId, chat.threadId)
    if (pending === undefined || !pending.awaitingCustom) return false
    const question = pending.questions[pending.index]
    const selected = question.multiSelect === true ? [...pending.selected] : []
    await completeQuestion(pending, selected, text.trim(), signal)
    return true
  }

  /**
   * Cancel any pending questions in one topic.
   * @param chat - chat bridge state.
   */
  function cancelQuestionsForChat(chat) {
    for (const pending of [...pendingQuestions.values()]) {
      if (pending.chatId !== chat.chatId || pending.threadId !== chat.threadId) continue
      pendingQuestions.delete(pending.id)
      pending.signal?.removeEventListener('abort', pending.onAbort)
      pending.reject(new Error('Question cancelled by /stop'))
      if (pending.messageId !== undefined) {
        fireAndForget('question-ui', () => editKeyboardMarkdown(
          pending.chatId,
          pending.threadId,
          pending.messageId,
          `⏹ **${tr('Question cancelled', 'Вопрос отменён')}**`,
          [],
          bridgeAbort.signal,
        ))
      }
    }
  }

  /**
   * Register stream/error listeners on one live agent.
   * @param agent - agent to observe.
   * @param chat - chat bridge state.
   */
  function attachAgent(agent, chat) {
    if (chat.boundAgent === agent) return
    chat.boundAgent = agent
    agent.ctx.on('session/event', (session, event) => {
      try {
        if (chat.boundAgent !== agent || session?.id !== chat.sessionId) return
        if (event.type === 'turn/start') {
          chat.pendingTurn = event.data?.turn
          if (chat.turnSource === 'telegram' && chat.awaitingTurn) {
            chat.activeTurn = chat.pendingTurn
            chat.awaitingTurn = false
          }
          return
        }
        if (event.type === 'user/message' && event.data?.source?.kind === 'goal') {
          adoptGoalTurn(chat, event.data.source)
          return
        }
        if (event.type === 'turn/end') {
          const queued = chat.queuedGoalTurn
          if (queued !== undefined && queued.turn === event.data?.turn && chat.turnSource !== 'goal') {
            queued.ended = true
          }
          if ((chat.turnSource === 'telegram' || chat.turnSource === 'goal')
            && event.data?.turn === chat.activeTurn) {
            chat.activeTurn = undefined
            finalizeSafely(chat)
          }
        }
        if (event.type === 'goal/change') {
          // The panel must follow the goal phase immediately, without waiting
          // for the next turn.
          fireAndForget('goal-panel-change', async () => {
            const goals = ctx.get('goals')
            if (goals === undefined) return
            try {
              const view = goals.get(agent)
              const webPanel = readLive(config.mirrorTurns, false) === true && state.goalPanels?.[chat.key] !== undefined
              if (view === undefined || (!goalIsTelegram(chat, view.id) && !webPanel)) await clearGoalPanel(chat, bridgeAbort.signal)
              else await renderGoalPanel(chat, view, bridgeAbort.signal, 'update-only')
            } catch (error) {
              reportError('goal-panel-change', error)
            }
          })
          return
        }
        if (event.type === 'session/title' && typeof event.data?.title === 'string') {
          fireAndForget('title-event', () => applyTopicTitle(chat, event.data.title))
        }
      } catch (error) {
        reportError('session-event', error)
      }
    })
    agent.ctx.on('agent/assistant-stream', (payload) => {
      try {
        // Mirrored turns get their frames from the Host-wide listener.
        if (chat.boundAgent !== agent || chat.turnSource === 'mirror') return
        onFrame(chat, payload?.frame)
      } catch (error) {
        reportError('assistant-stream', error)
      }
    })
    agent.ctx.on('agent/error', (payload) => {
      if (chat.boundAgent !== agent || (chat.turnSource !== 'telegram' && chat.turnSource !== 'goal')) return
      fireAndForget('agent-error', () => failChat(chat, payload?.error))
    })
    if (chat.approvalAgent !== agent) {
      chat.approvalAgent = agent
      agent.ctx.on('approval/request', (req, next) => {
        if (chat.boundAgent !== agent || (chat.turnSource !== 'telegram' && chat.turnSource !== 'goal')) return next()
        return Promise.resolve(requestApproval(agent, chat, req, next)).catch((error) => {
          reportError('approval', error)
          return next()
        })
      }, { prepend: true })
    }
    if (chat.questionAgent !== agent) {
      chat.questionAgent = agent
      agent.ctx.on('user-questions/request', (req, next) => {
        if (chat.boundAgent !== agent || (chat.turnSource !== 'telegram' && chat.turnSource !== 'goal')) return next()
        return Promise.resolve(requestUserQuestions(agent, chat, req, next)).catch((error) => {
          reportError('user-questions', error)
          return next()
        })
      }, { prepend: true })
    }
  }

  /**
   * Install the selected provider/model on one agent, mirroring the Web session
   * controller. Without this the loop can assemble a request without the
   * caller's model selection.
   * @param agentCtx - unpublished agent scope.
   * @param selection - mutable selection state.
   */
  function installAgentSelection(agentCtx, selection) {
    agentCtx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const selected = selection.current
      const assembled = await next()
      if (selected === undefined) return assembled
      return {
        ...assembled,
        variables: {
          ...assembled.variables,
          provider: selected.provider,
          model: selected.model,
        },
      }
    })
    agentCtx.on('agent/request', async (_payload, next) => {
      const resolved = await next()
      const selected = selection.assembled
      if (selected === undefined) return resolved
      const { reasoningEffort: _inherited, ...rest } = resolved
      return {
        ...rest,
        provider: selected.provider,
        model: selected.model,
        ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
      }
    })
  }

  /**
   * Compose one agent's scoped world and attach the Telegram stream.
   * @param agentCtx - unpublished agent scope.
   * @param agent - unpublished agent.
   * @param chat - chat bridge state.
   */
  async function setupAgent(agentCtx, agent, chat) {
    const selection = selectionForChat(chat)
    installAgentSelection(agentCtx, selection)
    const preset = presetOf()
    const presets = ctx.get('agentPresets')
    if (preset !== undefined && presets !== undefined) {
      try {
        await presets.mount(agentCtx, preset)
      } catch (error) {
        warn(`preset ${preset} not mounted: ${messageOf(error)}`)
      }
    }
    attachAgent(agent, chat)
  }

  /**
   * Attach a Telegram-created session to the matching DSH workspace.
   * @param sessionId - session id.
   * @param cwd - session directory.
   */
  async function attachToWorkspace(sessionId, cwd) {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined) return
    try {
      let workspace = registry.list().find((entry) => entry.path === cwd)
      if (workspace === undefined) workspace = await registry.create(cwd)
      await workspace.attachSession(sessionId)
    } catch (error) {
      warn(`workspace attach failed for ${sessionId}: ${messageOf(error)}`)
    }
  }

  /**
   * Create or resume the DSH agent for one Telegram chat.
   * @param chat - chat bridge state.
   * @returns the live agent.
   */
  async function ensureAgent(chat) {
    const agents = ctx.get('agents')
    if (agents === undefined) throw new Error('dsh-agent is not mounted in this profile')
    const controllerService = ctx.get('sessionController')
    const controller = controllerService !== null && typeof controllerService?.createSession === 'function' ? controllerService : undefined
    await hydrateSelection(chat)
    const selection = selectionForChat(chat)
    const chosen = selection.current
    const agentOptions = {
      agentOptions: {
        provider: chosen.provider,
        model: chosen.model,
        ...(chosen.reasoningEffort === undefined ? {} : { reasoningEffort: chosen.reasoningEffort }),
      },
    }
    const setup = (agentCtx, agent) => setupAgent(agentCtx, agent, chat)
    const targetCwd = chat.cwd
      ?? (typeof chat.sessionId === 'string' ? state.sessions[chat.sessionId]?.cwd : undefined)
      ?? cwdOf()

    if (typeof chat.sessionId === 'string' && chat.sessionId.length > 0) {
      const live = agents.get(chat.sessionId)
      if (live !== undefined) {
        if (typeof live.session?.header?.cwd === 'string') chat.cwd = live.session.header.cwd
        attachAgent(live, chat)
        await syncPermission(chat, live)
        await syncSelection(chat, live)
        return live
      }
      try {
        // The Web session controller composes the same scoped services the GUI
        // uses (model selection, preset, provider connection). Prefer it when
        // present; the raw registry path is the headless fallback.
        const resumed = controller === undefined
          ? await agents.resume({ resumeSessionId: chat.sessionId, ...agentOptions, setup })
          : await controller.resume(chat.sessionId)
        const agent = resumed?.agent ?? resumed
        if (typeof agent?.session?.header?.cwd === 'string') chat.cwd = agent.session.header.cwd
        attachAgent(agent, chat)
        await syncPermission(chat, agent)
        await syncSelection(chat, agent)
        info(`resumed Telegram session ${chat.sessionId}`)
        return agent
      } catch (error) {
        warn(`resume failed for ${chat.sessionId}: ${messageOf(error)}`)
        const failed = chat.sessionId
        chat.sessionId = undefined
        delete state.threads[chat.key]
        if (typeof failed === 'string') delete state.sessions[failed]
        await persistState()
      }
    }

    const preset = presetOf()
    if (controller !== undefined) {
      try {
        const created = await controller.createSession({
          cwd: targetCwd,
          ...(preset === undefined ? {} : { agentPreset: preset }),
        })
        const agent = created?.agent ?? created
        const sessionId = agent.session?.id ?? agent.id
        await bindSession(chat, sessionId, '', targetCwd)
        await attachToWorkspace(sessionId, targetCwd)
        attachAgent(agent, chat)
        await syncPermission(chat, agent)
        await syncSelection(chat, agent)
        info(`created Telegram session ${sessionId} via sessionController`)
        return agent
      } catch (error) {
        warn(`sessionController create failed, using raw agent: ${messageOf(error)}`)
      }
    }

    const sessionId = `session-${randomUUID()}`
    const meta = { cwd: targetCwd }
    if (preset !== undefined && ctx.get('agentPresets') !== undefined) meta.agentPreset = preset
    const handle = await agents.create({ sessionId, meta, ...agentOptions, setup })
    await bindSession(chat, sessionId, '', targetCwd)
    await attachToWorkspace(sessionId, meta.cwd)
    attachAgent(handle.agent, chat)
    await syncPermission(chat, handle.agent)
    await syncSelection(chat, handle.agent)
    info(`created Telegram session ${sessionId}`)
    return handle.agent
  }

  /** Stop a pending stream edit timer. */
  function clearEditTimer(chat) {
    if (chat.editTimer !== null) {
      clearTimeout(chat.editTimer)
      chat.editTimer = null
    }
  }

  /**
   * Throttle one streaming edit.
   * @param chat - chat bridge state.
   */
  function scheduleFlush(chat) {
    if (chat.editTimer !== null || chat.done) return
    const delay = Math.max(0, STREAM_EDIT_MS - (Date.now() - (chat.lastEdit ?? 0)))
    chat.editTimer = setTimeout(() => {
      chat.editTimer = null
      fireAndForget('stream-flush', () => flushChat(chat))
    }, delay)
  }

  /**
   * Publish the current streaming buffer.
   * @param chat - chat bridge state.
   */
  async function flushChat(chat) {
    if (chat.done || chat.adopting || chat.messageId === null) return
    const raw = renderChat(chat)
    if (raw.length === 0) return
    const next = toTelegramMarkdown(raw)
    if (next === chat.lastText) return
    chat.lastText = next
    chat.lastEdit = Date.now()
    chat.answerFlushing = true
    chat.answerEdit = (chat.answerEdit ?? Promise.resolve()).then(async () => {
      if (chat.done || chat.messageId === null) return
      await editAnswer(chat.chatId, chat.messageId, raw, bridgeAbort.signal, chat.threadId)
    }).catch((error) => {
      if (!bridgeAbort.signal.aborted) reportError('stream-edit', error)
    }).finally(() => {
      chat.answerFlushing = false
    })
    await chat.answerEdit
  }

  /** How often "typing…" is renewed; Telegram shows it for about 5 seconds. */
  const TYPING_REFRESH_MS = process.env.NODE_ENV === 'test' ? 100 : 4000
  /** Minimum gap between streaming edits of one answer message. */
  const STREAM_EDIT_MS = 200

  /**
   * Show "typing…" in the topic while its turn runs. Each topic has its own
   * timer; it stops itself as soon as the topic is no longer busy.
   */
  function startTyping(chat) {
    if (chat.typingTimer !== null && chat.typingTimer !== undefined) return
    const tick = () => {
      if (!chat.busy || chat.done || lifetime === undefined || bridgeAbort.signal.aborted) {
        stopTyping(chat)
        return
      }
      if (chat.typingInFlight === true) return
      chat.typingInFlight = true
      const payload = {
        chat_id: chat.chatId,
        ...actionTarget(chat.threadId),
        action: 'typing',
      }
      call('sendChatAction', payload, bridgeAbort.signal, 10_000)
        .catch(async (error) => {
          if (bridgeAbort.signal.aborted) return
          // Bot API 10 may reject message_thread_id for private-chat topics.
          // Typing is cosmetic; retry at chat level instead of failing the turn.
          if (payload.message_thread_id !== undefined && isTopicGone(messageOf(error))) {
            await call('sendChatAction', { chat_id: chat.chatId, action: 'typing' }, bridgeAbort.signal, 10_000)
              .catch((fallbackError) => {
                if (!bridgeAbort.signal.aborted) warn(`sendChatAction failed: ${messageOf(fallbackError)}`)
              })
            return
          }
          warn(`sendChatAction failed: ${messageOf(error)}`)
        })
        .finally(() => { chat.typingInFlight = false })
    }
    chat.typingTimer = setInterval(tick, TYPING_REFRESH_MS)
    chat.typingTimer.unref?.()
    tick()
  }

  /** Stop renewing "typing…" for one topic. */
  function stopTyping(chat) {
    if (chat.typingTimer !== null && chat.typingTimer !== undefined) clearInterval(chat.typingTimer)
    chat.typingTimer = null
  }

  /** Stop the thinking/tool display timers. */
  function clearAuxTimers(chat) {
    if (chat.thinkingTimer !== null) {
      clearTimeout(chat.thinkingTimer)
      chat.thinkingTimer = null
    }
    if (chat.toolTimer !== null) {
      clearTimeout(chat.toolTimer)
      chat.toolTimer = null
    }
  }

  /** Reset the per-turn reasoning and tool display buffers. */
  function resetAux(chat) {
    clearAuxTimers(chat)
    chat.textSeparator = false
    chat.thinkingText = ''
    chat.thinkingShown = 0
    chat.thinkingLastText = ''
    chat.thinkingMessageId = null
    chat.tools = []
    chat.toolLastText = ''
    chat.toolMessageId = null
  }

  /**
   * Delete one auxiliary message without failing the turn.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param messageId - message to delete.
   */
  async function deleteMessage(chatId, threadId, messageId) {
    if (messageId === null || messageId === undefined) return
    await call('deleteMessage', {
      chat_id: chatId,
      message_id: messageId,
    }, bridgeAbort.signal).catch(() => {})
  }

  /**
   * Publish the current reasoning block as the first message.
   * @param chat - chat bridge state.
   */
  async function flushThinking(chat) {
    return queueAuxEdit(chat, 'thinkingEdit', 'thinking-edit', async () => {
      if (chat.adopting || !extensions.liveDrafts(chat.chatId)) return
      // The answer message is the important stream. Do not put reasoning edits
      // in front of an answer edit that is waiting on Telegram.
      if (chat.answerFlushing || (chat.editTimer !== null && chat.text.length > 0)) return
      const full = chat.thinkingText.replace(/\r/gu, '')
      if (full.trim().length === 0) return
      if (chat.done) chat.thinkingShown = full.length
      else chat.thinkingShown = Math.min(full.length, chat.thinkingShown + 40)
      const text = full.slice(0, chat.thinkingShown).trim()
      if (text.length === 0) return
      // Header counts as one line; keep at most nine wrapped content lines.
      const bounded = wrapThinkingLines(text, 36, 9).trimEnd()
      const body = `💭 Thinking\n${bounded}`
      if (body === chat.thinkingLastText) return
      chat.thinkingLastText = body
      if (chat.thinkingMessageId === null) {
        const result = await sendPlain(chat.chatId, body, bridgeAbort.signal, chat.threadId)
        if (chat.done) {
          if (result?.message_id !== undefined) await deleteMessage(chat.chatId, chat.threadId, result.message_id)
          return
        }
        chat.thinkingMessageId = result?.message_id ?? null
      } else {
        await editPlain(chat.chatId, chat.thinkingMessageId, body, bridgeAbort.signal, chat.threadId)
      }
      if (!chat.done && chat.thinkingShown < full.length) scheduleThinking(chat)
    })
  }

  /**
   * Add one streamed tool call to the rolling list.
   * @param chat - chat bridge state.
   * @param chunk - tool-call delta or completed block.
   * @returns the tool entry.
   */
  function upsertTool(chat, chunk) {
    const id = String(chunk.id ?? '')
    let tool = chat.tools.find((entry) => entry.id === id)
    if (tool === undefined) {
      tool = { id: id.length > 0 ? id : `tool-${chat.tools.length}`, name: '', args: '' }
      chat.tools.push(tool)
    }
    if (typeof chunk.name === 'string' && chunk.name.length > 0) tool.name = chunk.name
    if (typeof chunk.argumentsDelta === 'string') tool.args += chunk.argumentsDelta
    if (typeof chunk.arguments === 'string') tool.args = chunk.arguments
    if (chat.tools.length > 5) chat.tools = chat.tools.slice(-5)
    return tool
  }

  /**
   * Publish the rolling tool-call list as the second message.
   * @param chat - chat bridge state.
   */
  function queueAuxEdit(chat, field, label, task) {
    chat[field] = chat[field].then(task).catch((error) => reportError(label, error))
    return chat[field]
  }

  async function flushTool(chat) {
    return queueAuxEdit(chat, 'toolEdit', 'tool-edit', async () => {
      if (chat.done || chat.adopting || chat.tools.length === 0 || !extensions.liveDrafts(chat.chatId)) return
      // Same priority rule as reasoning: a live answer must not queue behind
      // tool display edits.
      if (chat.answerFlushing || (chat.editTimer !== null && chat.text.length > 0)) return
      const epoch = chat.toolEpoch ?? 0
      // Keep every formatted line intact: slicing the last line here can cut
      // an opening <code> tag from its closing tag and make Telegram reject
      // the whole tool message as malformed HTML.
      const body = chat.tools.slice(-5).map(formatToolCall).join('\n')
      if (body === chat.toolLastText) return
      chat.toolLastText = body
      if (chat.toolMessageId === null) {
        const result = await sendKeyboard(chat.chatId, chat.threadId, body, [], bridgeAbort.signal)
        if (chat.done || (chat.toolEpoch ?? 0) !== epoch) {
          if (result?.message_id !== undefined) await deleteMessage(chat.chatId, chat.threadId, result.message_id)
          return
        }
        chat.toolMessageId = result?.message_id ?? null
      } else {
        await editKeyboard(chat.chatId, chat.threadId, chat.toolMessageId, body, [], bridgeAbort.signal)
      }
    })
  }

  /**
   * Throttle the thinking display.
   * @param chat - chat bridge state.
   */
  function scheduleThinking(chat) {
    if (chat.thinkingTimer !== null || chat.done) return
    chat.thinkingTimer = setTimeout(() => {
      chat.thinkingTimer = null
      fireAndForget('thinking-flush', () => flushThinking(chat))
    }, 650)
  }

  /** Coalesce bursts of completed tool calls into one display edit. */
  function scheduleTool(chat) {
    if (chat.toolTimer !== null || chat.done) return
    chat.toolTimer = setTimeout(() => {
      chat.toolTimer = null
      fireAndForget('tool-flush', () => flushTool(chat))
    }, 250)
  }

  /**
   * Consume one assistant stream frame.
   * @param chat - chat bridge state.
   * @param frame - stream frame.
   */
  function onFrame(chat, frame) {
    if (frame === undefined || chat.done || (chat.turnSource !== 'telegram' && chat.turnSource !== 'goal' && chat.turnSource !== 'mirror')) return
    if (frame.type === 'chunk' && frame.chunk?.type === 'block-start' && frame.chunk.blockType === 'reasoning') {
      if (chat.thinkingText.length > 0 && !chat.thinkingText.endsWith('\n')) chat.thinkingText += '\n'
      return
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'block-start' && frame.chunk.blockType === 'text') {
      chat.textSeparator = chat.text.length > 0
      return
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') {
      const nextText = frame.chunk.text
      chat.lastTextDeltaAt = Date.now()
      // The first text delta starts the edit throttle, so the first visible
      // edit contains a readable chunk instead of a single character.
      if (chat.text.length === 0) chat.lastEdit = Date.now()
      if (chat.textSeparator && chat.text.length > 0 && !/\s$/u.test(chat.text) && !/^\s/u.test(nextText)) {
        chat.text += '\n\n'
      } else if (chat.text.length > 0 && !/\s$/u.test(chat.text) && /[.!?…]$/u.test(chat.text) && /^[A-ZА-ЯЁ]/u.test(nextText)) {
        chat.text += ' '
      }
      chat.textSeparator = false
      chat.text += nextText
      scheduleFlush(chat)
      return
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'reasoning-delta') {
      if (readLive(config.showThinking, true) !== true) return
      chat.thinkingText += frame.chunk.text
      scheduleThinking(chat)
      return
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'tool-call-delta') {
      if (readLive(config.showToolCalls, true) !== true) return
      // Tool arguments are only useful once complete; wait for block-end.
      chat.textSeparator = chat.text.length > 0
      return
    }
    if (frame.type === 'chunk' && frame.chunk?.type === 'block-end' && frame.chunk.block?.type === 'tool-call') {
      if (readLive(config.showToolCalls, true) !== true) return
      chat.textSeparator = chat.text.length > 0
      upsertTool(chat, frame.chunk.block)
      scheduleTool(chat)
    }
  }

  /**
   * Rename the session topic to the latest DSH session title.
   * @param chat - chat bridge state.
   */
  async function applyTopicTitle(chat, title) {
    if (typeof title !== 'string' || title.trim().length === 0) return
    if (typeof chat.sessionId !== 'string' || chat.threadId === undefined) return
    const record = state.sessions[chat.sessionId]
    if (record?.titleLocked === true) return
    const clean = title.trim()
    if (record !== undefined && record.title === clean) return
    try {
      await publishStatus({ lastTopicRename: { threadId: chat.threadId, name: shortLabel(clean, 120), source: 'title' } })
      await call('editForumTopic', {
        chat_id: chat.chatId,
        message_thread_id: chat.threadId,
        name: shortLabel(clean, 120),
      }, bridgeAbort.signal)
      rememberTopicName(chat.chatId, chat.threadId, clean, true)
      if (record !== undefined) {
        record.title = clean
        await persistState()
      }
    } catch (error) {
      if (!bridgeAbort.signal.aborted) warn(`editForumTopic failed: ${messageOf(error)}`)
    }
  }

  async function refreshTopicTitle(chat) {
    if (typeof chat.sessionId !== 'string' || chat.threadId === undefined) return
    const record = state.sessions[chat.sessionId]
    if (record?.titleLocked === true) return
    // Read the current title once. The title provider's later session/title
    // event updates the topic without timers or retry loops.
    await applyTopicTitle(chat, await sessionTitle(chat.sessionId))
  }

  /** Finalize one turn and surface a finalization failure instead of hanging. */
  function finalizeSafely(chat) {
    fireAndForget('finalize', async () => {
      try {
        await finalizeChat(chat)
      } catch (error) {
        reportError('finalize', error)
        await failChat(chat, error, true)
      }
    })
  }

  /**
   * Flush the final assistant text into the first answer message and split it.
   * @param chat - chat bridge state.
   */
  async function finalizeChat(chat) {
    if (chat.done) return
    chat.done = true
    chat.busy = false
    chat.finalizing = true
    chat.adopting = false
    stopTyping(chat)
    chat.turnSource = undefined
    chat.awaitingTurn = false
    chat.activeTurn = undefined
    clearEditTimer(chat)
    clearAuxTimers(chat)
    if (chat.answerEdit !== undefined) await chat.answerEdit.catch(() => {})
    // The final text is already available: remove auxiliary messages now,
    // before spending time on answer edits and sends.
    const thinkingId = chat.thinkingMessageId
    const toolId = chat.toolMessageId
    chat.thinkingMessageId = null
    chat.toolMessageId = null
    if (thinkingId !== null) await deleteMessage(chat.chatId, chat.threadId, thinkingId)
    if (toolId !== null) await deleteMessage(chat.chatId, chat.threadId, toolId)
    const answer = chat.text.trim()
    const text = withoutSilentMarker(answer)
    if (text.length === 0 && answer.length > 0) {
      if (chat.messageId !== null) await deleteMessage(chat.chatId, chat.threadId, chat.messageId)
    } else {
      const chunks = splitAnswerText(text.length > 0 ? text : tr('✅ Done.', '✅ Готово.'))
      if (chat.messageId !== null) {
        const edited = await editAnswer(chat.chatId, chat.messageId, chunks[0], bridgeAbort.signal, chat.threadId)
        if (!edited) await sendAnswer(chat.chatId, chunks[0], bridgeAbort.signal, chat.threadId)
      } else {
        await sendAnswer(chat.chatId, chunks[0], bridgeAbort.signal, chat.threadId)
      }
      for (const chunk of chunks.slice(1)) {
        await sendAnswer(chat.chatId, chunk, bridgeAbort.signal, chat.threadId)
      }
    }
    chat.text = ''
    chat.lastText = ''
    chat.answerFlushing = false
    chat.lastTextDeltaAt = 0
    chat.messageId = null
    resetAux(chat)
    const next = chat.pendingPrompts?.shift()
    if (next !== undefined) {
      await runAgent(chat, next.text, bridgeAbort.signal, next.attachments ?? [], next.messageId)
    }
    fireAndForget('topic-title', () => refreshTopicTitle(chat))
    await publishStatus({ lastOutcome: 'agent-replied' })
    chat.finalizing = false
    const queued = chat.queuedGoalTurn
    chat.queuedGoalTurn = undefined
    if (queued !== undefined && !queued.ended) adoptGoalTurn(chat, queued.source, queued.turn)
  }

  /**
   * Report one agent failure into the chat.
   * @param chat - chat bridge state.
   * @param error - failure.
   */
  async function failChat(chat, error, force = false) {
    if (chat.done && !force) return
    chat.done = true
    chat.busy = false
    chat.finalizing = false
    chat.adopting = false
    chat.queuedGoalTurn = undefined
    stopTyping(chat)
    chat.turnSource = undefined
    chat.awaitingTurn = false
    chat.activeTurn = undefined
    chat.pendingPrompts = []
    clearEditTimer(chat)
    clearAuxTimers(chat)
    if (chat.answerEdit !== undefined) await chat.answerEdit.catch(() => {})
    const detail = error?.cause === undefined ? messageOf(error) : `${messageOf(error)}: ${messageOf(error.cause)}`
    const message = `❌ ${detail}`.slice(0, MAX_TELEGRAM_TEXT)
    if (chat.messageId !== null) {
      await editPlain(chat.chatId, chat.messageId, message, bridgeAbort.signal, chat.threadId)
    } else {
      await sendPlain(chat.chatId, message, bridgeAbort.signal, chat.threadId)
    }
    if (chat.thinkingMessageId !== null) await deleteMessage(chat.chatId, chat.threadId, chat.thinkingMessageId)
    if (chat.toolMessageId !== null) await deleteMessage(chat.chatId, chat.threadId, chat.toolMessageId)
    chat.text = ''
    chat.lastText = ''
    chat.answerFlushing = false
    chat.lastTextDeltaAt = 0
    chat.messageId = null
    resetAux(chat)
    await publishStatus({
      lastOutcome: 'agent-error',
      detail,
      lastError: { scope: 'agent', kind: classifyError(error), detail, at: new Date().toISOString() },
      lastErrorKind: classifyError(error),
      lastErrorScope: 'agent',
    })
  }

  /**
   * Send one user prompt to the chat's agent.
   * @param chat - chat bridge state.
   * @param text - prompt text.
   * @param signal - runtime lifetime.
   */
  async function runAgent(chat, text, signal, attachments = [], messageId) {
    const nativeText = attachments.length === 0 && Number.isSafeInteger(messageId)
    if (chat.busy) {
      chat.pendingPrompts ??= []
      chat.pendingPrompts.push({ text, attachments, messageId })
      await sendPlain(chat.chatId, tr('📥 Accepted into the session queue. Send /clear to cancel.', '📥 Принято в очередь сессии. Отправь /clear, чтобы отменить.'), signal, chat.threadId)
      return
    }
    chat.busy = true
    chat.done = false
    startTyping(chat)
    chat.turnSource = 'telegram'
    chat.awaitingTurn = true
    chat.activeTurn = undefined
    chat.turnEpoch = (chat.turnEpoch ?? 0) + 1
    chat.toolEpoch = (chat.toolEpoch ?? 0) + 1
    const epoch = chat.turnEpoch
    chat.text = ''
    chat.lastText = ''
    chat.answerFlushing = false
    chat.lastTextDeltaAt = 0
    chat.messageId = null
    clearEditTimer(chat)
    resetAux(chat)
    chat.answerEdit = Promise.resolve()
    // The goal panel is a normal per-topic message placed immediately before
    // the generation placeholder; it is not pinned.
    await showGoalBeforeTurn(chat)
    // A chat an extension keeps without live drafts shows "typing…" and then the answer.
    const live = extensions.liveDrafts(chat.chatId)
    const answer = live ? await sendPlain(chat.chatId, tr('⏳ Generating…', '⏳ Генерирую…'), bridgeAbort.signal, chat.threadId) : undefined
    chat.messageId = answer?.message_id ?? null
    if (live && readLive(config.showThinking, true) === true) {
      const thinking = await sendPlain(chat.chatId, '💭 Thinking…', bridgeAbort.signal, chat.threadId)
      chat.thinkingMessageId = thinking?.message_id ?? null
    }
    chat.lastEdit = Date.now()
    try {
      const agent = await ensureAgent(chat)
      const principal = promptPrincipal(chat, messageId)
      let admitted = false
      if (nativeText) {
        principals.remember(promptRequestId(chat.chatId, messageId), principal)
        admitted = admitText(ctx, { sessionId: chat.sessionId, chatId: chat.chatId, messageId, text }, signal)
        if (admitted !== false) await admitted
      }
      if (!admitted) {
        agent.followup({ id: randomUUID(), role: 'user', content: [...(text.trim().length === 0 ? [] : [{ type: 'text', text }]), ...attachments], source: { kind: 'user', ...(principal === undefined ? {} : { principal }) } })
      }
      // The turn/end listener finalizes the Telegram turn. whenIdle is only a
      // fallback for the turn that started this epoch, never a queued turn.
      void agent.whenIdle().then(() => {
        if (chat.turnSource === 'telegram' && chat.awaitingTurn && chat.turnEpoch === epoch) return finalizeChat(chat)
      }).catch((error) => fireAndForget('agent-idle', () => failChat(chat, error, true)))
    } catch (error) {
      fireAndForget('agent-start', () => failChat(chat, error))
    }
  }


  /**
   * Adopt an autonomous goal round for a Telegram-bound session so its
   * reasoning, tool calls and final answer appear in the topic like a normal
   * user-initiated turn. The goal-round driver queues these turns itself.
   */
  function adoptGoalTurn(chat, source, turn = chat.pendingTurn) {
    if (typeof source?.goalId !== 'string' || !goalIsTelegram(chat, source.goalId)) return false
    if (chat.busy || chat.turnSource !== undefined || chat.finalizing) {
      chat.queuedGoalTurn = { turn, source, ended: false }
      return false
    }
    chat.queuedGoalTurn = undefined
    const epoch = (chat.turnEpoch ?? 0) + 1
    chat.busy = true
    chat.done = false
    chat.turnSource = 'goal'
    chat.awaitingTurn = false
    chat.activeTurn = turn
    chat.turnEpoch = epoch
    chat.toolEpoch = (chat.toolEpoch ?? 0) + 1
    chat.text = ''
    chat.lastText = ''
    chat.answerFlushing = false
    chat.lastTextDeltaAt = 0
    chat.messageId = null
    chat.adopting = true
    clearEditTimer(chat)
    resetAux(chat)
    chat.answerEdit = Promise.resolve()
    startTyping(chat)
    void publishStatus({
      lastGoalRound: {
        threadId: chat.threadId,
        round: typeof source?.round === 'number' ? source.round : null,
        at: Date.now(),
      },
    })
    fireAndForget('goal-turn', async () => {
      await showGoalBeforeTurn(chat)
      if (chat.done || chat.turnSource !== 'goal' || chat.turnEpoch !== epoch) {
        chat.adopting = false
        return
      }
      const live = extensions.liveDrafts(chat.chatId)
      const answer = live ? await sendPlain(chat.chatId, tr('⏳ Generating…', '⏳ Генерирую…'), bridgeAbort.signal, chat.threadId) : undefined
      if (chat.done || chat.turnSource !== 'goal' || chat.turnEpoch !== epoch) {
        chat.adopting = false
        if (answer?.message_id !== undefined) await deleteMessage(chat.chatId, chat.threadId, answer.message_id)
        return
      }
      chat.messageId = answer?.message_id ?? null
      if (live && readLive(config.showThinking, true) === true) {
        const thinking = await sendPlain(chat.chatId, '💭 Thinking…', bridgeAbort.signal, chat.threadId)
        if (chat.done || chat.turnSource !== 'goal' || chat.turnEpoch !== epoch) {
          chat.adopting = false
          if (thinking?.message_id !== undefined) await deleteMessage(chat.chatId, chat.threadId, thinking.message_id)
          return
        }
        chat.thinkingMessageId = thinking?.message_id ?? null
      }
      chat.lastEdit = Date.now()
      chat.adopting = false
      scheduleFlush(chat)
      if (chat.thinkingText.length > 0) scheduleThinking(chat)
      if (chat.tools.length > 0) scheduleTool(chat)
    })
    return true
  }

  /**
   * The topic currently bound to a session, without waiting. Host events
   * arrive synchronously, so nothing is mirrored before the state is read.
   */
  function boundChat(sessionId) {
    if (!stateLoaded || typeof sessionId !== 'string') return undefined
    const record = state.sessions[sessionId]
    if (typeof record?.chatId !== 'number' || typeof record.threadId !== 'number') return undefined
    if (state.threads[`${record.chatId}:${record.threadId}`] !== sessionId) return undefined
    return loadedChat(record.chatId, record.threadId)
  }

  /**
   * Label for a prompt that came from outside Telegram, or undefined when the
   * message came from Telegram or is not something a person or a schedule sent.
   */
  function mirrorLabel(source) {
    if (source?.kind === 'schedule') return tr('⏰ Scheduled task', '⏰ Задача по расписанию')
    if (source?.kind !== 'user') return undefined
    if (typeof source.rpcId === 'string' && source.rpcId.startsWith('telegram')) return undefined
    if (source.principal?.kind === 'telegram-user') return undefined
    return tr('🖥 From Web', '🖥 Из Web')
  }

  /** Plain-text copy of a mirrored prompt: its label, text and file count. */
  function mirrorPromptText(label, message) {
    const content = Array.isArray(message?.content) ? message.content : []
    const text = content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n').trim()
    const files = content.filter((block) => block?.type === 'image' || block?.type === 'file').length
    if (text.length === 0 && files === 0) return undefined
    const clipped = clipPreview(text, 3500)
    return `${label}:\n${clipped}${clipped.length < text.length ? '…' : ''}${files === 0 ? '' : `\n📎 ${files}`}`
  }

  /**
   * Show a turn that started outside Telegram in its topic: the prompt, then
   * reasoning, tool calls and the answer, the same way as a goal round.
   */
  function adoptMirrorTurn(chat, turn, prompt, goal = false) {
    const epoch = (chat.turnEpoch ?? 0) + 1
    chat.busy = true
    chat.done = false
    chat.turnSource = 'mirror'
    chat.awaitingTurn = false
    chat.activeTurn = turn
    chat.turnEpoch = epoch
    chat.toolEpoch = (chat.toolEpoch ?? 0) + 1
    chat.text = ''
    chat.lastText = ''
    chat.answerFlushing = false
    chat.lastTextDeltaAt = 0
    chat.messageId = null
    chat.adopting = true
    clearEditTimer(chat)
    resetAux(chat)
    chat.answerEdit = Promise.resolve()
    startTyping(chat)
    const current = () => !chat.done && chat.turnSource === 'mirror' && chat.turnEpoch === epoch
    chat.mirrorStart = (async () => {
      if (goal) await showMirrorGoalPanel(chat)
      else if (prompt !== undefined) await sendPlain(chat.chatId, prompt, bridgeAbort.signal, chat.threadId)
      if (!current()) return
      const live = extensions.liveDrafts(chat.chatId)
      const answer = live ? await sendPlain(chat.chatId, tr('⏳ Generating…', '⏳ Генерирую…'), bridgeAbort.signal, chat.threadId) : undefined
      if (!current()) {
        if (answer?.message_id !== undefined) await deleteMessage(chat.chatId, chat.threadId, answer.message_id)
        return
      }
      chat.messageId = answer?.message_id ?? null
      if (live && readLive(config.showThinking, true) === true) {
        const thinking = await sendPlain(chat.chatId, '💭 Thinking…', bridgeAbort.signal, chat.threadId)
        if (!current()) {
          if (thinking?.message_id !== undefined) await deleteMessage(chat.chatId, chat.threadId, thinking.message_id)
          return
        }
        chat.thinkingMessageId = thinking?.message_id ?? null
      }
      chat.lastEdit = Date.now()
      chat.adopting = false
      scheduleFlush(chat)
      if (chat.thinkingText.length > 0) scheduleThinking(chat)
      if (chat.tools.length > 0) scheduleTool(chat)
    })().catch((error) => reportError('mirror-turn', error)).finally(() => {
      if (chat.turnEpoch === epoch) chat.adopting = false
    })
  }

  /**
   * Label for a mirrored prompt. Telegram-origin goal rounds keep their own
   * goal path; a goal created outside Telegram is mirrored when mirrorTurns is
   * on, with the round number.
   */
  function mirrorLabelFor(chat, source) {
    if (source?.kind !== 'goal') return mirrorLabel(source)
    if (goalIsTelegram(chat, source.goalId)) return undefined
    return tr('🎯 Goal', '🎯 Цель')
  }

  /**
   * Host-wide session events, for `mirrorTurns`. A turn is adopted only when
   * its topic is idle and its prompt did not come from Telegram, so Telegram
   * turns and Telegram-origin goal rounds never pass through here.
   */
  function onMirrorEvent(session, event) {
    if (readLive(config.mirrorTurns, false) !== true || lifetime === undefined) return
    const chat = boundChat(session?.id)
    if (chat === undefined) return
    if (event.type === 'turn/start') {
      const idle = !chat.busy && !chat.finalizing && chat.turnSource === undefined
      chat.mirrorCandidate = idle ? event.data?.turn : undefined
      return
    }
    if (event.type === 'user/message') {
      const source = event.data?.source
      const label = mirrorLabelFor(chat, source)
      if (label === undefined) {
        // A Telegram prompt or a Telegram-origin goal round owns this turn.
        if (source?.kind === 'goal' || source?.kind === 'user') chat.mirrorCandidate = undefined
        return
      }
      const isGoal = source?.kind === 'goal'
      const prompt = isGoal ? undefined : mirrorPromptText(label, event.data)
      if (chat.turnSource === 'mirror') {
        // Another message sent into the turn that is already shown.
        if (!isGoal && prompt !== undefined) fireAndForget('mirror-prompt', () => sendPlain(chat.chatId, prompt, bridgeAbort.signal, chat.threadId))
        return
      }
      const turn = chat.mirrorCandidate
      chat.mirrorCandidate = undefined
      if (turn === undefined || chat.busy || chat.finalizing || chat.turnSource !== undefined) return
      adoptMirrorTurn(chat, turn, prompt, isGoal)
      return
    }
    if (event.type === 'turn/end') {
      const turn = event.data?.turn
      if (chat.mirrorCandidate === turn) chat.mirrorCandidate = undefined
      if (chat.turnSource !== 'mirror' || turn !== chat.activeTurn) return
      const reason = event.data?.reason
      if (reason?.kind === 'error') {
        const failure = `❌ ${reason.error?.message ?? tr('The turn failed.', 'Ход завершился ошибкой.')}`
        chat.text = chat.text.trim().length > 0 ? `${chat.text}\n\n${failure}` : failure
      }
      // Finish after the prompt and placeholder went out, so the answer
      // lands below them; /stop may have ended the turn meanwhile.
      const epoch = chat.turnEpoch
      void (chat.mirrorStart ?? Promise.resolve()).then(() => {
        if (chat.turnSource === 'mirror' && chat.turnEpoch === epoch) finalizeSafely(chat)
      })
    }
  }

  /**
   * Escape text for Telegram HTML parse mode.
   * @param value - raw text.
   * @returns escaped text.
   */
  function escapeHtml(value) {
    return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  }

  /** @returns a short one-line label. */
  function shortLabel(value, max = 48) {
    const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
    return text.length > max ? `${text.slice(0, max - 1)}…` : text
  }

  /**
   * Send one message with an inline keyboard.
   * @param chatId - target chat.
   * @param threadId - topic thread, if any.
   * @param text - HTML body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   * @returns the Bot API result, or undefined.
   */
  async function sendKeyboard(chatId, threadId, text, keyboard, signal) {
    try {
      return await call('sendMessage', {
        chat_id: chatId,
        ...topicTarget(chatId, threadId),
        text,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: keyboard },
      }, signal)
    } catch (error) {
      if (!signal.aborted) reportError('keyboard-send', error)
      return undefined
    }
  }

  /**
   * Edit one message and replace its inline keyboard.
   * @param chatId - target chat.
   * @param threadId - topic thread, if any.
   * @param messageId - message to edit.
   * @param text - HTML body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   */
  async function editKeyboard(chatId, threadId, messageId, text, keyboard, signal) {
    try {
      await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        ...(threadId === undefined || threadId === 0 ? {} : { message_thread_id: threadId }),
        text,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: keyboard },
      }, signal)
      return true
    } catch (error) {
      const message = messageOf(error)
      if (!signal.aborted && !/not modified/i.test(message)) warn(`editKeyboard failed: ${message}`)
      return /not modified/i.test(message)
    }
  }

  /**
   * Edit a menu message in place, or send it when there is no message to edit.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param messageId - existing menu message, if any.
   * @param text - HTML body.
   * @param keyboard - inline keyboard rows.
   * @param signal - request lifetime.
   */
  async function renderMenu(chatId, threadId, messageId, text, keyboard, signal) {
    if (messageId !== undefined && messageId !== null) {
      if (await editKeyboard(chatId, threadId, messageId, text, keyboard, signal)) return
    }
    await sendKeyboard(chatId, threadId, text, keyboard, signal)
  }

  /**
   * Remember the chat that owns lifecycle notifications (All, thread 0).
   * @param chatId - control chat id.
   */
  async function rememberControlChat(chatId) {
    if (topics.chatId === chatId) return
    topics = { chatId }
    await mkdir(STATUS_DIR, { recursive: true })
    await writeFile(TOPICS_PATH, JSON.stringify(topics, null, 2) + '\n', { mode: 0o600 })
  }

  /**
   * Publish a global lifecycle notification to every allowed private chat and
   * group. Startup messages are easy to lose during a restart, so each target
   * gets a few attempts; one unreachable target must not hide the notice from
   * the others.
   * @param text - HTML-safe body.
   * @param signal - request lifetime.
   * @returns whether at least one target accepted the notice.
   */
  async function notifyAll(text, signal) {
    const recipients = new Set()
    for (const id of [...allowedUsersOf(config), ...allowedChatsOf(config)]) {
      const value = String(id ?? '').trim()
      if (/^-?\d+$/u.test(value)) recipients.add(value)
    }
    if (topics.chatId !== 0) recipients.add(String(topics.chatId))
    let sent = 0
    let lastError
    for (const chatId of recipients) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await call('sendMessage', {
            chat_id: Number(chatId),
            text,
            parse_mode: 'HTML',
          }, signal)
          sent += 1
          break
        } catch (error) {
          lastError = error
          if (signal.aborted) return sent > 0
          if (attempt < 2) await sleep(500 * (attempt + 1), signal)
        }
      }
    }
    if (sent === 0 && !signal.aborted) warn(`lifecycle notification failed: ${messageOf(lastError)}`)
    return sent > 0
  }

  /** @returns the display name for a permission preset. */
  function permissionLabel(value) {
    try {
      const service = ctx.get('permissionPresets')
      return service?.optionOf(value)?.name ?? value
    } catch {
      return value
    }
  }

  /**
   * Build the inline control panel for one session topic.
   * @param chat - chat bridge state.
   * @returns inline-keyboard rows.
   */
  async function controlKeyboard(chat) {
    await hydrateSelection(chat)
    const catalog = await modelCatalog.load()
    const current = await currentModel(chat)
    const permission = currentPermission(chat)
    const context = await contextSummary(chat)
    const contextLabel = context.used === undefined
      ? formatTokens(context.windowSize)
      : `${formatTokens(context.used)}/${formatTokens(context.windowSize)}`
    return [
      [
        { text: `🤖 ${modelName(catalog, current)}`, callback_data: 'o:model' },
        { text: `🧠 ${tr('Effort', 'Усилие')}: ${effortName(catalog, current, defaultEffortLabel())}`, callback_data: 'o:effort' },
      ],
      [
        { text: `🛡 ${permissionLabel(permission)}`, callback_data: 'o:mode' },
        { text: `📚 ${tr('Context', 'Контекст')}: ${contextLabel}`, callback_data: 'o:context' },
      ],
    ]
  }

  /**
   * Render the inline control panel, editing the previous panel when possible.
   * @param chatId - target chat.
   * @param threadId - topic thread.
   * @param chat - chat bridge state.
   * @param signal - request lifetime.
   * @param messageId - panel message to edit.
   */
  async function sendMenu(chatId, threadId, chat, signal, messageId, forceNew = false) {
    try {
      await hydrateSelection(chat)
      const keyboard = await controlKeyboard(chat)
      if (!forceNew) {
        const target = messageId ?? chat.panelMessageId
        if (target !== undefined && await editKeyboard(chatId, threadId, target, `<b>${tr('Session controls', 'Управление сессией')}</b>`, keyboard, signal)) {
          chat.panelMessageId = target
          return
        }
      } else if (typeof chat.panelMessageId === 'number') {
        // /menu asks for a visible panel, not a silent edit of an old one.
        await deleteMessage(chatId, threadId, chat.panelMessageId)
        chat.panelMessageId = undefined
      }
      const result = await sendKeyboard(chatId, threadId, `<b>${tr('Session controls', 'Управление сессией')}</b>`, keyboard, signal)
      if (typeof result?.message_id === 'number') chat.panelMessageId = result.message_id
      else throw new Error('session controls message was not sent')
    } catch (error) {
      if (!signal.aborted) reportError('menu', error)
    }
  }

  /**
   * Show the model picker.
   * @param chat - chat bridge state.
   * @param signal - request lifetime.
   */
  async function showModelMenu(chat, signal, messageId, page = 0) {
    const catalog = await modelCatalog.load()
    const target = messageId ?? chat.panelMessageId
    const back = [{ text: tr('⬅️ Back', '⬅️ Назад'), callback_data: 'b:menu' }]
    if (catalog === undefined || catalog.groups.length === 0) {
      await renderMenu(chat.chatId, chat.threadId, target, `<b>${tr('Model', 'Модель')}</b>\n\n${tr('No models are available right now.', 'Сейчас нет доступных моделей.')}`, [back], signal)
      return
    }
    const current = await currentModel(chat)
    const shown = pageOf(catalog.groups, page)
    const rows = shown.items.map((group) => [{
      text: `${group.id === current?.provider ? '✅ ' : ''}${group.name ?? group.id} (${group.models.length})`,
      callback_data: `mp:${catalogKey(group.id)}:0`,
    }])
    const nav = pagerRow(shown, (index) => `pp:${index}`)
    if (nav.length > 0) rows.push(nav)
    rows.push(back)
    const failed = catalog.failures.length === 0
      ? ''
      : `\n${tr('Unavailable', 'Недоступно')}: ${catalog.failures.map((failure) => escapeHtml(failure.name ?? failure.id)).join(', ')}`
    await renderMenu(
      chat.chatId,
      chat.threadId,
      target,
      `<b>${tr('Model', 'Модель')}</b>\n\n${tr('Now', 'Сейчас')}: ${escapeHtml(modelName(catalog, current))}\n${tr('Choose a provider.', 'Выбери провайдера.')}${failed}`,
      rows,
      signal,
    )
  }

  /**
   * Show one provider's models.
   * @param chat - chat bridge state.
   * @param providerKey - `catalogKey(provider)`.
   * @param page - model page.
   * @param signal - request lifetime.
   * @param messageId - panel message to edit.
   */
  async function showProviderModels(chat, providerKey, page, signal, messageId) {
    const catalog = await modelCatalog.load()
    const group = providerByKey(catalog, providerKey)
    if (group === undefined) {
      await showModelMenu(chat, signal, messageId)
      return
    }
    const current = await currentModel(chat)
    const shown = pageOf(group.models, page)
    const rows = shown.items.map((model) => [{
      text: `${group.id === current?.provider && model.id === current?.model ? '✅ ' : ''}${model.name ?? model.id}`,
      callback_data: `ms:${catalogKey(group.id, model.id)}`,
    }])
    const nav = pagerRow(shown, (index) => `mp:${providerKey}:${index}`)
    if (nav.length > 0) rows.push(nav)
    rows.push([{ text: tr('⬅️ Providers', '⬅️ Провайдеры'), callback_data: 'o:model' }])
    await renderMenu(
      chat.chatId,
      chat.threadId,
      messageId ?? chat.panelMessageId,
      `<b>${escapeHtml(group.name ?? group.id)}</b>\n\n${tr('Choose a model for this session.', 'Выбери модель для этой сессии.')}`,
      rows,
      signal,
    )
  }

  /**
   * Previous/next buttons for a paged picker.
   * @param shown - `pageOf` result.
   * @param callback - callback data for a page index.
   * @returns the row, empty for a single page.
   */
  function pagerRow(shown, callback) {
    if (shown.pages <= 1) return []
    const row = []
    if (shown.page > 0) row.push({ text: '◀️', callback_data: callback(shown.page - 1) })
    row.push({ text: `${shown.page + 1}/${shown.pages}`, callback_data: callback(shown.page) })
    if (shown.page < shown.pages - 1) row.push({ text: '▶️', callback_data: callback(shown.page + 1) })
    return row
  }

  /**
   * Show the reasoning-effort picker.
   * @param chat - chat bridge state.
   * @param signal - request lifetime.
   */
  async function showEffortMenu(chat, signal, messageId) {
    const catalog = await modelCatalog.load()
    const current = await currentModel(chat)
    const model = findModel(catalog, current)?.model
    const choices = effortChoices(model, defaultEffortLabel())
    const effective = current?.reasoningEffort ?? model?.reasoning?.defaultEffort
    const rows = choices.map((choice) => [{
      text: `${(choice.id ?? undefined) === effective ? '✅ ' : ''}${choice.name}`,
      callback_data: `e:${choice.id ?? '-'}`,
    }])
    rows.push([{ text: tr('⬅️ Back', '⬅️ Назад'), callback_data: 'b:menu' }])
    await renderMenu(
      chat.chatId,
      chat.threadId,
      messageId ?? chat.panelMessageId,
      `<b>${tr('Reasoning effort', 'Уровень effort')}</b>\n\n${tr('Model', 'Модель')}: ${escapeHtml(modelName(catalog, current))}\n${choices.length === 0 ? tr('This model has no reasoning effort.', 'У этой модели нет reasoning effort.') : tr('Choose the effort level.', 'Выбери уровень effort.')}`,
      rows,
      signal,
    )
  }

  /**
   * Show the permission preset picker.
   * @param chat - chat bridge state.
   * @param signal - request lifetime.
   */
  async function showModeMenu(chat, signal, messageId) {
    const service = ctx.get('permissionPresets')
    let options
    try {
      options = service?.catalog()?.options
    } catch {
      options = undefined
    }
    if (!Array.isArray(options) || options.length === 0) {
      options = [
        { value: 'workspace-write', name: 'workspace-write' },
        { value: 'danger-full-access', name: 'danger-full-access' },
      ]
    }
    const current = currentPermission(chat)
    const rows = options.slice(0, 8).map((option) => [{
      text: `${option.value === current ? '✅ ' : ''}${option.name ?? option.value}`,
      callback_data: `p:${option.value}`,
    }])
    rows.push([{ text: tr('⬅️ Back', '⬅️ Назад'), callback_data: 'b:menu' }])
    await renderMenu(
      chat.chatId,
      chat.threadId,
      messageId ?? chat.panelMessageId,
      `<b>${tr('Access mode', 'Режим доступа')}</b>\n\n${tr('Access level for this session.', 'Уровень доступа для этой сессии.')}`,
      rows,
      signal,
    )
  }

  /**
   * Show context capacity and last usage.
   * @param chat - chat bridge state.
   * @param signal - request lifetime.
   */
  async function showContext(chat, signal, messageId) {
    await hydrateSelection(chat)
    const catalog = await modelCatalog.load()
    const current = await currentModel(chat)
    const context = await contextSummary(chat)
    const cacheHit = context.cacheRead !== undefined && context.inputTokens !== undefined
      ? `${Math.round((context.cacheRead / Math.max(1, context.inputTokens + context.cacheRead)) * 1000) / 10}%`
      : 'n/a'
    const lines = [
      `<b>${tr('Context', 'Контекст')}</b>`,
      `${tr('Model', 'Модель')}: ${escapeHtml(modelName(catalog, current))} (<code>${escapeHtml(current.model)}</code>)`,
      `${tr('Window', 'Окно')}: ${formatTokens(context.windowSize)}`,
      `${tr('Last request', 'Последний запрос')}: ${context.used === undefined ? tr('unknown', 'неизвестно') : formatTokens(context.used)}`,
      `${tr('Cache hit', 'Попадание в кэш')}: ${cacheHit}`,
      `${tr('Effort', 'Effort')}: ${effortName(catalog, current, defaultEffortLabel())}`,
      `${tr('Mode', 'Режим')}: ${escapeHtml(permissionLabel(currentPermission(chat)))}`,
    ]
    await renderMenu(
      chat.chatId,
      chat.threadId,
      messageId ?? chat.panelMessageId,
      lines.join('\n'),
      [[{ text: tr('⬅️ Back', '⬅️ Назад'), callback_data: 'b:menu' }]],
      signal,
    )
  }

  /**
   * Apply one model/effort selection to a chat.
   * @param chat - chat bridge state.
   * @param next - partial selection.
   * @param signal - request lifetime.
   */
  async function applySelection(chat, next, signal) {
    const selection = selectionForChat(chat)
    const previous = { ...selection.current }
    selection.current = {
      ...selection.current,
      ...next,
    }
    selection.assembled = undefined
    await persistPreferences(chat)
    const chosen = selection.current
    const controller = ctx.get('sessionController')
    let applied = false
    if (typeof controller?.selectModel === 'function' && typeof chat.sessionId === 'string') {
      try {
        const result = await controller.selectModel({ sessionId: chat.sessionId, ...chosen })
        const selected = result?.selected
        if (selected !== undefined && typeof selected.provider === 'string' && typeof selected.model === 'string') {
          selection.current = {
            provider: selected.provider,
            model: selected.model,
            reasoningEffort: selected.reasoningEffort,
          }
        }
        applied = true
      } catch (error) {
        selection.current = previous
        await persistPreferences(chat)
        if (!signal.aborted) warn(`model selection apply failed: ${messageOf(error)}`)
        throw error
      }
    }
    if (!applied) {
      try {
        const agent = await ensureAgent(chat)
        if (typeof agent?.model?.select === 'function') agent.model.select(selection.current)
        else agent.session.append('model/selection', selection.current)
      } catch (error) {
        selection.current = previous
        await persistPreferences(chat)
        if (!signal.aborted) warn(`model selection apply failed: ${messageOf(error)}`)
        throw error
      }
    }
    await persistPreferences(chat)
  }

  /** Remove a topic's local binding after Telegram deleted it. */
  async function forgetTopicBinding(chatId, threadId) {
    const key = `${chatId}:${threadId}`
    chats.delete(key)
    delete state.threads[key]
    delete state.topicNames?.[key]
    delete state.directTopics?.[key]
    delete state.goalPanels?.[key]
    const removedSessions = new Set()
    for (const [sessionId, record] of Object.entries(state.sessions)) {
      if (record?.chatId === chatId && record?.threadId === threadId) {
        removedSessions.add(sessionId)
        delete state.sessions[sessionId]
      }
    }
    for (const [goalId, origin] of Object.entries(state.goalOrigins ?? {})) {
      if (removedSessions.has(origin?.sessionId)) delete state.goalOrigins[goalId]
    }
    await persistState()
  }

  /**
   * Remember a topic name so senders can address it by name.
   * @param chatId - chat holding the topic.
   * @param threadId - topic thread.
   * @param name - topic name.
   * @param authoritative - false fills only an unknown name.
   */
  function rememberTopicName(chatId, threadId, name, authoritative) {
    if (typeof threadId !== 'number' || isAllThread(threadId)) return
    const key = `${chatId}:${threadId}`
    state.topicNames ??= {}
    if (!authoritative && state.topicNames[key] !== undefined) return
    if (state.topicNames[key] === name) return
    state.topicNames[key] = name
    void persistState()
  }

  /**
   * Create a DM topic in the control chat.
   * @param chatId - chat with Topics enabled.
   * @param name - topic name.
   * @param signal - request lifetime.
   * @returns thread id, or undefined.
   */
  async function createTopic(chatId, name, signal) {
    createTopicSeq += 1
    await publishStatus({ lastCreateTopicCall: { chatId, name, seq: createTopicSeq, at: Date.now() } })
    const clean = shortLabel(name, 120) || 'DSH session'
    for (const candidate of [clean, `${clean} · ${randomUUID().slice(0, 4)}`]) {
      try {
        const topic = await call('createForumTopic', { chat_id: chatId, name: candidate }, signal)
        if (typeof topic?.message_thread_id === 'number') {
          rememberTopicName(chatId, topic.message_thread_id, candidate, true)
          const directTopicId = topic.direct_messages_topic?.topic_id ?? topic.direct_messages_topic_id
          if (typeof directTopicId === 'number') rememberDirectTopic(chatId, topic.message_thread_id, directTopicId)
          return topic.message_thread_id
        }
      } catch (error) {
        const detail = messageOf(error)
        await publishStatus({
          lastCreateTopicError: { chatId, name: clean, candidate, error: detail, at: Date.now() },
        })
        const lower = detail.toLowerCase()
        if (lower.includes('duplicate') || lower.includes('already')) continue
        // Do not mask a concrete Telegram error behind the Threaded-mode hint:
        // BOT_FORUM_CREATE_FORBIDDEN and permission errors need their real text.
        if (/chat is not a forum|forum.*disabled|threaded mode/iu.test(detail)) {
          throw new Error(tr('Enable Threaded mode in @BotFather → Bot Settings, then enable Topics in the bot chat (tap the bot name → Topics).', 'Включи Threaded mode в @BotFather → Bot Settings, затем включи Topics в чате с ботом (имя бота сверху → Topics).'))
        }
        throw new Error(tr(`Telegram could not create a topic: ${detail}`, `Telegram не смог создать topic: ${detail}`))
      }
    }
    return undefined
  }

  /**
   * Read a session title, falling back to a short id.
   * @param sessionId - session id.
   * @returns display title.
   */
  async function sessionTitle(sessionId, header) {
    try {
      const snapshot = await ctx.get('sessionQuery')?.readTitleSnapshot(sessionId)
      const title = snapshot?.title?.title
      if (typeof title === 'string' && title.trim().length > 0) return title.trim()
    } catch {
      // Missing title is fine.
    }
    const base = typeof header?.cwd === 'string' && header.cwd.length > 0 ? basename(header.cwd) : tr('Session', 'Сессия')
    const date = typeof header?.createdAt === 'number'
      ? new Date(header.createdAt).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })
      : ''
    return date.length > 0 ? `${base} · ${date}` : `${base} · ${String(sessionId).slice(-6)}`
  }

  /**
   * Read the last assistant text from a session surface.
   * @param sessionId - session id.
   * @returns preview text.
   */
  async function lastAssistantText(sessionId) {
    try {
      const surface = await ctx.get('sessionQuery')?.readSurface(sessionId)
      const events = surface?.events ?? []
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event?.type !== 'assistant/message') continue
        const message = event.data?.message ?? event.data
        const content = Array.isArray(message?.content) ? message.content : []
        const text = content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n').trim()
        if (text.length > 0) return text
      }
    } catch {
      // Empty preview is fine.
    }
    return ''
  }

  /**
   * Read the latest assistant messages from a session surface.
   * @param sessionId - session id.
   * @param limit - maximum number of messages.
   * @returns newest-first assistant texts.
   */
  async function recentAssistantTexts(sessionId, limit) {
    const texts = []
    try {
      const surface = await ctx.get('sessionQuery')?.readSurface(sessionId)
      const events = surface?.events ?? []
      for (let index = events.length - 1; index >= 0 && texts.length < limit; index -= 1) {
        const event = events[index]
        if (event?.type !== 'assistant/message') continue
        const message = event.data?.message ?? event.data
        const content = Array.isArray(message?.content) ? message.content : []
        const text = content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n').trim()
        if (text.length > 0) texts.push(text)
      }
    } catch {
      // Empty result is handled by the command.
    }
    return texts
  }

  /**
   * Deliver a session preview into its topic.
   * @param record - topic mapping.
   * @param chatId - control chat.
   * @param signal - request lifetime.
   * @returns true when the topic is usable.
   */
  async function deliverSessionTopic(record, chatId, signal) {
    try {
      const preview = await lastAssistantText(record.sessionId)
      const title = record.title || await sessionTitle(record.sessionId)
      const delivered = await sendKeyboardMarkdown(
        chatId,
        record.threadId,
        `📂 **${title}**\n\n${preview.length > 0 ? clipPreview(preview) : tr('No assistant messages yet.', 'Пока нет ответов ассистента.')}\n\n${tr('Send a message to continue this session.', 'Напиши сообщение, чтобы продолжить эту сессию.')}`,
        [],
        signal,
      )
      if (delivered === undefined) {
        await publishStatus({ lastTopicDelivery: { threadId: record.threadId, ok: false, reason: 'no result' } })
        return false
      }
      // A direct-message-topic response may carry only direct_messages_topic;
      // learn that id so later sends can use the canonical target.
      rememberDeliveredTopic(chatId, record.threadId, delivered)
      // If Telegram accepted the message but put it in General instead of the
      // stored thread, the topic is gone. A DM-topic response may omit thread
      // fields entirely, so those are accepted when the send used a direct id.
      if (!deliveredToTopic(state.directChats, state.directTopics, chatId, record.threadId, delivered)) {
        await publishStatus({
          lastTopicDelivery: {
            threadId: record.threadId,
            deliveredThreadId: delivered.message_thread_id ?? null,
            deliveredDirectTopicId: delivered.direct_messages_topic?.topic_id ?? null,
            ok: false,
            reason: 'wrong thread',
          },
        })
        return false
      }
      const fieldsMissing = delivered.message_thread_id === undefined && delivered.direct_messages_topic === undefined
      await publishStatus({
        lastTopicDelivery: {
          threadId: record.threadId,
          deliveredThreadId: delivered.message_thread_id ?? null,
          deliveredDirectTopicId: delivered.direct_messages_topic?.topic_id ?? null,
          ...(fieldsMissing ? { fieldsMissing: true } : {}),
          ok: true,
        },
      })
      try {
        await sendMenu(chatId, record.threadId, await chatFor(chatId, record.threadId), signal)
      } catch (error) {
        // The preview already reached the topic; a menu failure is not a
        // reason to create a second topic.
        if (!signal.aborted) reportError('topic-menu', error)
      }
      return true
    } catch (error) {
      if (!signal.aborted) reportError('topic-delivery', error)
      await publishStatus({ lastTopicDelivery: { threadId: record.threadId, ok: false, reason: messageOf(error) } })
      return false
    }
  }

  /**
   * Continue an existing session in the topic where the callback was pressed.
   * This avoids creating another topic (and avoids BOT_FORUM_CREATE_FORBIDDEN)
   * when the user is already inside a topic.
   */
  async function continueInCurrentTopic(sessionId, chatId, threadId, signal) {
    const chat = await chatFor(chatId, threadId)
    const previous = state.sessions[sessionId]
    if (previous !== undefined && (previous.chatId !== chatId || previous.threadId !== threadId)) {
      delete state.threads[`${previous.chatId}:${previous.threadId}`]
      delete state.goalPanels?.[`${previous.chatId}:${previous.threadId}`]
      forgetChatState(previous.chatId, previous.threadId)
    }
    const currentSession = state.threads[chat.key]
    if (currentSession !== undefined && currentSession !== sessionId) {
      delete state.sessions[currentSession]
    }
    const title = previous?.title ?? await sessionTitle(sessionId)
    chat.sessionId = sessionId
    chat.cwd = previous?.cwd ?? chat.cwd
    state.threads[chat.key] = sessionId
    state.sessions[sessionId] = {
      ...(previous ?? {}),
      sessionId,
      chatId,
      threadId,
      title,
      updatedAt: Date.now(),
    }
    await persistState()
    await ensureAgent(chat)
    const record = state.sessions[sessionId]
    await deliverSessionTopic(record, chatId, signal)
    return record
  }

  /** Create a fresh topic for an existing session, even if an old mapping remains. */
  async function openNewTopicForSession(sessionId, chatId, signal) {
    const key = `${chatId}:${sessionId}`
    const inFlight = openingTopics.get(key)
    if (inFlight !== undefined) return inFlight
    const opening = (async () => {
      const records = await ctx.get('sessionQuery')?.listSessions(signal)
      const header = records?.find((entry) => entry.header.id === sessionId)?.header
      const title = await sessionTitle(sessionId)
      const previous = state.sessions[sessionId]
      const threadId = await createTopic(chatId, title, signal)
      if (threadId === undefined) return undefined
      if (previous?.chatId === chatId && typeof previous.threadId === 'number' && previous.threadId !== threadId) {
        delete state.threads[`${chatId}:${previous.threadId}`]
        delete state.topicNames?.[`${chatId}:${previous.threadId}`]
        delete state.goalPanels?.[`${chatId}:${previous.threadId}`]
        forgetChatState(chatId, previous.threadId)
      }
      const record = {
        sessionId,
        chatId,
        threadId,
        title,
        ...(header?.cwd === undefined ? {} : { cwd: header.cwd }),
        updatedAt: Date.now(),
      }
      state.sessions[sessionId] = record
      state.threads[`${chatId}:${threadId}`] = sessionId
      await persistState()
      await deliverSessionTopic(record, chatId, signal)
      return record
    })()
    openingTopics.set(key, opening)
    try {
      return await opening
    } finally {
      if (openingTopics.get(key) === opening) openingTopics.delete(key)
    }
  }

  /**
   * Create a fresh Telegram topic for a forked DSH session.
   * @param sessionId - forked session id.
   * @param chatId - control chat.
   * @param title - topic title.
   * @param signal - request lifetime.
   * @returns the new mapping, or undefined.
   */
  async function createForkTopic(sessionId, chatId, title, signal) {
    const records = await ctx.get('sessionQuery')?.listSessions(signal)
    const header = records?.find((entry) => entry.header.id === sessionId)?.header
    const threadId = await createTopic(chatId, title, signal)
    if (threadId === undefined) return undefined
    const record = {
      sessionId,
      chatId,
      threadId,
      title,
      titleLocked: true,
      ...(header?.cwd === undefined ? {} : { cwd: header.cwd }),
      updatedAt: Date.now(),
    }
    state.sessions[sessionId] = record
    state.threads[`${chatId}:${threadId}`] = sessionId
    await persistState()
    forgetChatState(chatId, threadId)
    await send(chatId, `📂 ${tr('Session opened', 'Открыта сессия')} <code>${escapeHtml(sessionId)}</code>`, signal, threadId)
    await deliverSessionTopic(record, chatId, signal)
    return record
  }

  /**
   * Drop any stale in-memory chat state for a newly created topic.
   * @param chatId - control chat.
   * @param threadId - new topic thread.
   */
  function forgetChatState(chatId, threadId) {
    const key = `${chatId}:${threadId}`
    const previous = chats.get(key)
    if (previous !== undefined) chats.delete(key)
  }

  /**
   * Build the next automatic fork title: "<source title> (N)".
   * @param sourceId - source session id.
   * @returns topic title.
   */
  async function nextForkTitle(sourceId) {
    const sourceTitle = state.sessions[sourceId]?.title || await sessionTitle(sourceId)
    const records = await ctx.get('sessionQuery')?.listSessions(bridgeAbort.signal)
    const branch = (records ?? []).filter((entry) => entry.header?.parentSession === sourceId).length + 1
    return shortLabel(`${sourceTitle} (${branch})`, 120)
  }

  /**
   * Fork one session from the /sessions picker into a fresh topic.
   * @param sourceId - source session id.
   * @param chatId - control chat.
   * @param controlThreadId - topic that owns the picker.
   * @param signal - request lifetime.
   * @returns the new topic mapping, or undefined.
   */
  async function forkSessionFromMenu(sourceId, chatId, signal) {
    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.fork !== 'function') {
      throw new Error(tr('Session forking is unavailable in this profile.', 'Форк сессий недоступен в этом профиле.'))
    }
    const result = await controller.fork({ sessionId: sourceId })
    const forkId = typeof result === 'string' ? result : result?.sessionId
    if (typeof forkId !== 'string' || forkId.length === 0) throw new Error(tr('Fork returned no session id.', 'Форк не вернул id сессии.'))
    return createForkTopic(forkId, chatId, await nextForkTitle(sourceId), signal)
  }

  /**
   * Show the workspace picker in the control topic.
   * @param chatId - control chat.
   * @param threadId - control topic thread.
   * @param signal - request lifetime.
   */
  async function showWorkspaces(chatId, threadId, signal, messageId) {
    const registry = ctx.get('workspaceRegistry')
    const workspaces = registry === undefined ? [] : registry.list()
    const rows = workspaces.slice(0, 10).map((workspace) => [{
      text: `📁 ${shortLabel(workspace.title || workspace.path, 44)}`,
      callback_data: `w:${workspace.id}`,
    }])
    rows.push([{ text: tr('🌐 All sessions', '🌐 Все сессии'), callback_data: 'w:all' }])
    await renderMenu(
      chatId,
      threadId,
      messageId,
      `<b>DSH sessions</b>\n\n${tr('Choose a workspace or open all sessions.', 'Выбери workspace или открой все сессии.')}`,
      rows,
      signal,
    )
  }

  /** Return a short, stable callback code for a workspace reference. */
  function workspaceCode(workspaceRef) {
    if (workspaceRef === undefined || workspaceRef === 'all') return 'a'
    for (const [code, value] of workspaceCodes) if (value === workspaceRef) return code
    workspaceCodeSeq += 1
    const code = `w${workspaceCodeSeq}`
    workspaceCodes.set(code, workspaceRef)
    return code
  }

  /** Resolve a callback workspace code back to a workspace id. */
  function workspaceFromCode(code) {
    return code === 'a' ? 'all' : (workspaceCodes.get(code) ?? 'all')
  }

  /**
   * Show sessions in one workspace (or all sessions).
   * @param chatId - control chat.
   * @param threadId - control topic thread.
   * @param workspaceRef - workspace id or `all`.
   * @param signal - request lifetime.
   */
  async function showSessions(chatId, threadId, workspaceRef, signal, messageId) {
    const query = ctx.get('sessionQuery')
    if (query === undefined) {
      await send(chatId, tr('sessionQuery is unavailable in this profile.', 'sessionQuery недоступен в этом профиле.'), signal, threadId)
      return
    }
    const registry = ctx.get('workspaceRegistry')
    const workspace = workspaceRef === 'all' || workspaceRef === undefined ? undefined : registry?.get(workspaceRef)
    const archived = new Set(registry?.archivedSessionIds ?? [])
    const records = await query.listSessions(signal)
    const matching = records
      .filter((record) => !archived.has(record.header.id))
      .filter((record) => record.header?.origin !== 'subagent')
      .filter((record) => workspace === undefined
        || workspace.sessionIds.includes(record.header.id)
        || record.header.cwd === workspace.path)
      .sort((left, right) => (right.header.createdAt ?? 0) - (left.header.createdAt ?? 0))
      .slice(0, 12)
    const rows = []
    if (workspace !== undefined) {
      rows.push([{ text: tr('➕ New session in this workspace', '➕ Новая сессия в этом workspace'), callback_data: `n:${workspace.id}` }])
    }
    for (const record of matching) {
      const title = await sessionTitle(record.header.id, record.header)
      rows.push([{
        text: `${record.live ? '🟢' : '⚪'} ${shortLabel(title, 44)}`,
        callback_data: `s:${workspaceCode(workspaceRef)}:${record.header.id}`,
      }])
    }
    rows.push([{ text: tr('⬅️ Back', '⬅️ Назад'), callback_data: 'w:root' }])
    const label = workspace === undefined ? tr('All sessions', 'Все сессии') : workspace.title
    await renderMenu(
      chatId,
      threadId,
      messageId,
      `<b>${escapeHtml(label)}</b>\n\n${matching.length === 0 ? tr('No sessions.', 'Сессий нет.') : `${tr('Found', 'Найдено')}: ${matching.length}`}`,
      rows,
      signal,
    )
  }

  /**
   * Show one session preview with a Continue button.
   * @param chatId - control chat.
   * @param threadId - control topic thread.
   * @param sessionId - selected session.
   * @param workspaceRef - workspace for the Back button.
   * @param signal - request lifetime.
   */
  async function showSessionPreview(chatId, threadId, sessionId, workspaceRef, signal, messageId) {
    const preview = await lastAssistantText(sessionId)
    const records = await ctx.get('sessionQuery')?.listSessions(signal)
    const record = records?.find((entry) => entry.header.id === sessionId)
    const title = await sessionTitle(sessionId, record?.header)
    const text =
      `**${title}**\n` +
      `${tr('Workspace', 'Workspace')}: \`${String(record?.header.cwd ?? 'unknown').replaceAll('`', '\\`')}\`\n` +
      `${tr('Status', 'Статус')}: ${record?.live ? tr('live', 'активна') : tr('persisted', 'сохранена')}\n\n` +
      `${preview.length > 0 ? clipPreview(preview) : tr('No assistant messages yet.', 'Пока нет ответов ассистента.')}`
    const workspace = ctx.get('workspaceRegistry')?.list()
      ?.find((entry) => entry.path === record?.header.cwd)
    const rows = []
    if (workspace !== undefined) {
      rows.push([{ text: tr('➕ New session in this workspace', '➕ Новая сессия в этом workspace'), callback_data: `n:${workspace.id}` }])
    }
    rows.push([{
      text: tr('▶️ Continue in Telegram', '▶️ Продолжить в Telegram'),
      callback_data: `c:${sessionId}`,
    }])
    rows.push([{
      text: tr('🔀 Continue in Telegram fork', '🔀 Продолжить в Telegram fork'),
      callback_data: `f:${sessionId}`,
    }])
    rows.push([{
      text: tr('⬅️ Back', '⬅️ Назад'),
      callback_data: `w:${workspaceRef}`,
    }])
    await renderMenuMarkdown(chatId, threadId, messageId, text, rows, signal)
  }

  /**
   * Handle one inline-keyboard callback from a control message.
   * @param query - callback query.
   * @param signal - runtime lifetime.
   */
  async function handleCallback(query, signal) {
    const chat = query.message?.chat
    const from = query.from
    const directTopicId = query.message?.direct_messages_topic?.topic_id
    const threadId = query.message?.message_thread_id ?? inferredTopicId(query.message)
    if (chat === undefined || from === undefined) return
    const data = String(query.data ?? '')
    await publishStatus({ lastCallback: data, lastCallbackAt: Date.now() })
    if (!userAllowed(from, allowedUsersOf(config))) {
      await call('answerCallbackQuery', { callback_query_id: query.id, text: tr('Access denied', 'Нет доступа'), show_alert: true }, signal, 5000).catch(() => {})
      return
    }
    if (chat.type === 'private') rememberDirectChat(chat.id)
    if (typeof directTopicId === 'number') rememberDirectTopic(chat.id, threadId, directTopicId)
    const colon = data.indexOf(':')
    const prefix = colon === -1 ? data : data.slice(0, colon)
    const ref = colon === -1 ? '' : data.slice(colon + 1)
    await call('answerCallbackQuery', { callback_query_id: query.id }, signal, 5000).catch(() => {})
    try {
      if (prefix === 'a') {
        const [action, id] = ref.split(':')
        const pending = pendingApprovals.get(id)
        if (pending === undefined) {
          await send(chat.id, tr('This approval request is already closed.', 'Этот запрос уже закрыт.'), signal, threadId)
          return
        }
        if (pending.chatId !== chat.id || pending.threadId !== threadId) {
          await send(chat.id, tr('This approval request belongs to another topic.', 'Этот запрос относится к другому topic.'), signal, threadId)
          return
        }
        settleApproval(id, action === 'y' ? 'allowed-once' : 'rejected')
        return
      }
      if (prefix === 'q') {
        await handleQuestionCallback(ref, chat.id, threadId, signal)
        return
      }
      if (prefix === 'o') {
        const chatState = await chatFor(chat.id, threadId)
        if (typeof chatState.sessionId !== 'string') {
          await send(chat.id, tr('This topic is not bound to a session.', 'Этот topic не привязан к сессии.'), signal, threadId)
          return
        }
        if (ref === 'model') await showModelMenu(chatState, signal, query.message.message_id)
        else if (ref === 'effort') await showEffortMenu(chatState, signal, query.message.message_id)
        else if (ref === 'mode') await showModeMenu(chatState, signal, query.message.message_id)
        else if (ref === 'context') await showContext(chatState, signal, query.message.message_id)
        return
      }
      if (prefix === 'b' && ref === 'menu') {
        const chatState = await chatFor(chat.id, threadId)
        await sendMenu(chat.id, threadId, chatState, signal, query.message.message_id)
        return
      }
      if (prefix === 'pp' || prefix === 'mp') {
        const chatState = await chatFor(chat.id, threadId)
        if (typeof chatState.sessionId !== 'string') {
          await send(chat.id, tr('This topic is not bound to a session.', 'Этот topic не привязан к сессии.'), signal, threadId)
          return
        }
        if (prefix === 'pp') {
          await showModelMenu(chatState, signal, query.message.message_id, Number(ref))
        } else {
          const [providerKey, page] = ref.split(':')
          await showProviderModels(chatState, providerKey, Number(page), signal, query.message.message_id)
        }
        return
      }
      if (prefix === 'ms' || prefix === 'e' || prefix === 'p' || prefix === 'm') {
        const chatState = await chatFor(chat.id, threadId)
        if (typeof chatState.sessionId !== 'string') {
          await send(chat.id, tr('This topic is not bound to a session.', 'Этот topic не привязан к сессии.'), signal, threadId)
          return
        }
        if (prefix === 'ms') {
          const found = modelByKey(await modelCatalog.load(true), ref)
          if (found === undefined) {
            await send(chat.id, tr('That model is no longer available. Open the model menu again.', 'Эта модель больше недоступна. Открой меню моделей заново.'), signal, threadId)
            return
          }
          await applySelection(chatState, pickedSelection(await currentModel(chatState), found.group.id, found.model), signal)
        } else if (prefix === 'e') {
          const catalog = await modelCatalog.load()
          const current = await currentModel(chatState)
          const model = findModel(catalog, current)?.model
          const choice = effortChoices(model, defaultEffortLabel()).find((entry) => (entry.id ?? '-') === ref)
          if (current === undefined || choice === undefined) {
            await send(chat.id, tr('Unknown effort.', 'Неизвестный effort.'), signal, threadId)
            return
          }
          await applySelection(chatState, {
            provider: current.provider,
            model: current.model,
            ...(choice.id === undefined ? { reasoningEffort: undefined } : { reasoningEffort: choice.id }),
          }, signal)
        } else if (prefix === 'm') {
          // Buttons from the previous hardcoded picker.
          await showModelMenu(chatState, signal, query.message.message_id)
          return
        } else {
          const service = ctx.get('permissionPresets')
          const agent = await ensureAgent(chatState)
          if (service !== undefined && typeof service.set === 'function') {
            service.set(agent.session, ref)
            chatState.permission = ref
          } else if (!applyPermissionFallback(chatState, agent, ref)) {
            await send(chat.id, tr('Failed to apply the access mode.', 'Не удалось применить режим доступа.'), signal, threadId)
            return
          }
          await persistPreferences(chatState)
        }
        await sendMenu(chat.id, threadId, chatState, signal, query.message.message_id)
        return
      }
      if (prefix === 'w') {
        if (ref === 'root') await showWorkspaces(chat.id, threadId, signal, query.message.message_id)
        else if (ref === 'all') await showSessions(chat.id, threadId, 'all', signal, query.message.message_id)
        else await showSessions(chat.id, threadId, ref, signal, query.message.message_id)
        return
      }
      if (prefix === 's') {
        const separator = ref.indexOf(':')
        const code = separator === -1 ? 'a' : ref.slice(0, separator)
        const sessionId = separator === -1 ? ref : ref.slice(separator + 1)
        await showSessionPreview(chat.id, threadId, sessionId, workspaceFromCode(code), signal, query.message.message_id)
        return
      }
      if (prefix === 'n') {
        const registry = ctx.get('workspaceRegistry')
        const target = registry?.get(ref)?.path
        if (typeof target !== 'string' || target.length === 0) {
          await send(chat.id, tr('Workspace not found. Open /sessions again.', 'Workspace не найден. Открой /sessions заново.'), signal, threadId)
          return
        }
        await createNewSessionTopic(chat.id, threadId, signal, target)
        return
      }
      if (prefix === 't') {
        const record = await openNewTopicForSession(ref, chat.id, signal)
        if (record === undefined) {
          await send(chat.id, tr('Failed to create a new topic. Check Topics in chat settings.', 'Не удалось создать новый topic. Проверь Topics в настройках чата.'), signal, threadId)
          return
        }
        await editKeyboard(
          chat.id,
          threadId,
          query.message.message_id,
          `✅ ${tr('New topic for session', 'Новый topic для сессии')} «${escapeHtml(record.title)}».`,
          [],
          signal,
        )
        return
      }
      if (prefix === 'f') {
        const record = await forkSessionFromMenu(ref, chat.id, signal)
        if (record === undefined) {
          await send(chat.id, tr('Failed to create a fork topic. Check Topics in chat settings.', 'Не удалось создать fork-topic. Проверь Topics в настройках чата.'), signal, threadId)
          return
        }
        await editKeyboard(
          chat.id,
          threadId,
          query.message.message_id,
          `✅ ${tr('Session forked in topic', 'Сессия форкнута в topic')} «${escapeHtml(record.title)}».`,
          [],
          signal,
        )
        return
      }
      if (prefix === 'c') {
        // Telegram may keep accepting messages for a topic deleted in the
        // client and even echo the thread id, so reusing it cannot be trusted.
        // Continue from All opens a fresh topic; from inside a topic it stays
        // in that topic. Exactly one creation attempt per Continue: an
        // ambiguous Telegram error after a committed create used to fall back
        // to another create path and leave two topics behind.
        const record = isAllThread(threadId)
          ? await openNewTopicForSession(ref, chat.id, signal)
          : await continueInCurrentTopic(ref, chat.id, threadId, signal)
        if (record === undefined) {
          await send(chat.id, tr('Failed to create a topic. Check Topics in chat settings.', 'Не удалось создать topic. Проверь Topics в настройках чата.'), signal, threadId)
          return
        }
        await editKeyboard(
          chat.id,
          threadId,
          query.message.message_id,
          `✅ ${tr('Session opened in topic', 'Сессия открыта в topic')} «${escapeHtml(record.title)}».`,
          [],
          signal,
        )
        return
      }
      await send(chat.id, tr('Unknown button. Open /sessions again.', 'Неизвестная кнопка. Открой /sessions заново.'), signal, threadId)
    } catch (error) {
      const detail = messageOf(error)
      await publishStatus({ lastCallbackError: detail, lastErrorKind: classifyError(error), lastErrorScope: 'callback' })
      // Replying into a deleted topic only produces a second identical error.
      if (!isTopicGone(detail)) {
        await send(chat.id, `❌ ${escapeHtml(detail)}`, signal, threadId)
      }
    }
  }

  /**
   * Create a fresh DSH session in a new topic.
   * @param chatId - control chat.
   * @param controlThreadId - thread that requested creation.
   * @param signal - request lifetime.
   */
  async function createNewSessionTopic(chatId, controlThreadId, signal, cwd, initialText = '', initialAttachments = [], messageId) {
    await publishStatus({ lastCreateTopic: { initialText: initialText.slice(0, 160), controlThreadId } })
    // A command must never be forwarded into a new session as a prompt.
    if (initialText.trim().startsWith('/')) {
      await send(chatId, tr('Unknown command. /help lists commands.', 'Неизвестная команда. /help — список.'), signal, controlThreadId)
      return
    }
    let threadId
    try {
      threadId = await createTopic(chatId, 'New session', signal)
    } catch (error) {
      await send(chatId, `❌ ${escapeHtml(messageOf(error))}`, signal, controlThreadId)
      return
    }
    if (threadId === undefined) {
      await send(chatId, tr('Failed to create a topic.', 'Не удалось создать topic.'), signal, controlThreadId)
      return
    }
    const chatState = await chatFor(chatId, threadId)
    if (typeof cwd === 'string' && cwd.length > 0) chatState.cwd = cwd
    try {
      await ensureAgent(chatState)
      await sendKeyboard(
        chatId,
        threadId,
        tr('🆕 New DSH session. Send the first message.', '🆕 Новая DSH-сессия. Напиши первое сообщение.'),
        [],
        signal,
      )
      await sendMenu(chatId, threadId, chatState, signal)
      if (initialText.trim().length > 0 || initialAttachments.length > 0) await runAgent(chatState, initialText, signal, initialAttachments, messageId)
    } catch (error) {
      await send(chatId, `❌ ${escapeHtml(messageOf(error))}`, signal, controlThreadId)
    }
  }

  /**
   * Bind a new DSH session to the current topic without creating another topic.
   * @param chatState - current topic state.
   * @param cwd - workspace path.
   * @param initialText - first prompt, if any.
   * @param signal - request lifetime.
   */
  async function createSessionInCurrentTopic(chatState, cwd, initialText, signal, initialAttachments = [], messageId) {
    if (typeof cwd === 'string' && cwd.length > 0) chatState.cwd = cwd
    await ensureAgent(chatState)
    await sendMenu(chatState.chatId, chatState.threadId, chatState, signal)
    if (initialText.trim().length > 0 || initialAttachments.length > 0) await runAgent(chatState, initialText, signal, initialAttachments, messageId)
  }

  /**
   * Bind a fresh DSH session to an existing topic. The previous session stays
   * in DSH as history; only the topic binding moves. The topic keeps its name.
   * @param chatState - current topic state.
   * @param signal - request lifetime.
   */
  async function startNewSessionInTopic(chatState, signal) {
    const previousId = chatState.sessionId
    const previous = typeof previousId === 'string' ? state.sessions[previousId] : undefined
    const cwd = chatState.cwd ?? previous?.cwd ?? defaultWorkspaceCwd()
    const title = previous?.title
    cancelQuestionsForChat(chatState)
    chatState.pendingPrompts = []
    // Old agent listeners check boundAgent and go quiet once it changes.
    chatState.boundAgent = undefined
    chatState.sessionId = undefined
    chatState.panelMessageId = undefined
    // Keep the topic's model choice, but not the object the old agent reads.
    if (chatState.selection !== undefined) {
      chatState.selection = { current: { ...chatState.selection.current }, assembled: undefined }
    }
    chatState.cwd = cwd
    delete state.threads[chatState.key]
    // The old record would otherwise still point at this topic, and
    // "Continue in Telegram" would reopen it here.
    if (typeof previousId === 'string') delete state.sessions[previousId]
    await persistState()
    await ensureAgent(chatState)
    const record = state.sessions[chatState.sessionId]
    if (record !== undefined && typeof title === 'string' && title.length > 0) {
      record.title = title
      record.titleLocked = true
      await persistState()
    }
    await send(
      chatState.chatId,
      `🆕 ${tr('New session started in this topic.', 'В этом топике начата новая сессия.')}` +
        (typeof previousId === 'string'
          ? `\n${tr('The previous session stays in DSH', 'Предыдущая сессия осталась в DSH')}: <code>${escapeHtml(previousId)}</code>`
          : ''),
      signal,
      chatState.threadId,
    )
    await sendMenu(chatState.chatId, chatState.threadId, chatState, signal)
  }

  /**
   * Handle one authorized Telegram message and dispatch its command or prompt.
   * @param message - Telegram message.
   * @param signal - runtime lifetime.
   * @param type - Telegram update key, for diagnostics.
   * @returns resolves after the reply attempt.
   */
  async function handleMessage(message, signal, type = 'message') {
    const text = message.text
    const from = message.from
    const chat = message.chat
    // Publish before every guard: if Telegram delivers an unusual update, the
    // status file must still show that it arrived and what kind it was.
    await publishStatus({
      lastMessageAt: Date.now(),
      lastChatId: chat?.id ?? null,
      lastFromId: from?.id ?? null,
      lastUpdateType: type,
      lastThreadId: message.message_thread_id ?? inferredTopicId(message) ?? null,
      lastOutcome: 'received',
      detail: '',
    })
    const directTopicId = message.direct_messages_topic?.topic_id
    const threadId = message.message_thread_id ?? inferredTopicId(message)
    const announced = topicNameOf(message)
    if (announced !== undefined && chat !== undefined && typeof threadId === 'number') {
      try {
        if (chatAllowed(chat, allowedChatsOf(config))) rememberTopicName(chat.id, threadId, announced.name, announced.authoritative)
      } catch {
        // A malformed allowlist is reported by the main check below.
      }
    }
    const hasAttachment = message.document !== undefined || (Array.isArray(message.photo) && message.photo.length > 0)
    // A forward is a prompt even when its media cannot be attached: the agent
    // still learns what was forwarded and from whom.
    const forwarded = isForwarded(message)
    if (((text === undefined || text.length === 0) && !hasAttachment && !forwarded) || from === undefined || chat === undefined) {
      await publishStatus({ lastOutcome: 'ignored' })
      return
    }

    const allowedUsers = allowedUsersOf(config)
    const allowedChats = allowedChatsOf(config)
    let allowedUser
    let allowedChat
    try {
      allowedUser = userAllowed(from, allowedUsers)
      allowedChat = chatAllowed(chat, allowedChats)
    } catch (error) {
      await publishStatus({ lastOutcome: 'handler-error', detail: messageOf(error) })
      throw error
    }
    await publishStatus({
      lastOutcome: allowedUser && allowedChat ? 'allowed' : 'denied',
    })
    if (allowedUser && allowedChat) {
      await rememberControlChat(chat.id)
      if (chat.type === 'private') rememberDirectChat(chat.id)
      if (typeof directTopicId === 'number') rememberDirectTopic(chat.id, threadId, directTopicId)
    }
    if (!allowedUser || !allowedChat) {
      // Setup hint: an empty user list is the first-run state. Tell a private
      // caller their ids once, so they can be pasted into Settings. Once the
      // list is non-empty, unauthorized callers get no response.
      if (allowedUsers.length === 0 && chat.type === 'private') {
        await send(
          chat.id,
          tr(
            `Setup mode.\nYour user id: <code>${from.id}</code>\nYour chat id: <code>${chat.id}</code>\n\nAdd the user id to <b>Settings → Telegram → Allowed users</b>, then press Restart.\n\nBefore opening sessions, enable <b>Threaded mode</b> in @BotFather → Bot Settings.`,
            `Режим настройки.\nТвой user id: <code>${from.id}</code>\nТвой chat id: <code>${chat.id}</code>\n\nДобавь user id в <b>Settings → Telegram → Allowed users</b> и нажми Restart.\n\nПеред открытием сессий включи <b>Threaded mode</b> в @BotFather → Bot Settings.`,
          ),
          signal,
          threadId,
        )
      }
      return
    }

    // Inbound extensions see the message first: they may answer it themselves
    // or hand on what it says (an opened encrypted message, say).
    if (extensions.inbound && !extended.has(message)) {
      let seen
      try {
        seen = await extensions.receive(message, { ...extensionContext(chat.id, threadId, signal), type })
      } catch (error) {
        // Nothing reaches the session that an extension could not read.
        reportError('extension', error)
        return
      }
      if (seen === null) return
      for (const [fileId, data] of seen.files) extensionFiles.set(fileId, { data, expires: Date.now() + 15 * 60_000 })
      for (const [fileId, file] of extensionFiles) if (file.expires < Date.now()) extensionFiles.delete(fileId)
      extended.set(seen.message, seen.marker)
      if (seen.message !== message) return handleMessage(seen.message, signal, type)
    }

    const chatState = await chatFor(chat.id, threadId)
    // Forwarded text is content, never an answer to a pending question or a command.
    if (!forwarded && await consumeQuestionReply(chatState, text ?? '', signal)) return
    const inSession = typeof chatState.sessionId === 'string'
    if (hasAttachment || forwarded) {
      if (hasAttachment && !inSession && !isAllThread(threadId)) {
        await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
        return
      }
      try {
        const prompt = await promptFrom(message, signal)
        if (forwarded) batchForward(chatState, chat.id, threadId, prompt, signal)
        else await dispatchPrompt(chatState, chat.id, threadId, prompt, signal)
      } catch (error) {
        await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
      }
      return
    }
    const parts = text.trim().split(/\s+/u)
    const command = normalizeCommand(parts[0])
    await publishStatus({
      lastCommand: command,
      lastMessageText: text.slice(0, 160),
      lastInSession: inSession,
      lastThreadId: threadId ?? null,
    })

    // Telegram may turn a chat-wide command sent in All into a topic named
    // after the command. Answer it in All and remove that auto-created topic.
    const topicName = topicNameOf(message)?.name ?? state.topicNames?.[chatState.key]
    const freshTopic = !isAllThread(threadId) && !inSession
    if (isAutoCommandTopic(command, text, topicName, freshTopic)) {
      await answerInAll(message, signal, type)
      return
    }

    if (text.startsWith('🤖 Model:')) {
      if (!inSession) await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
      else await showModelMenu(chatState, signal)
      return
    }
    if (text.startsWith('🧠 Effort:')) {
      if (!inSession) await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
      else await showEffortMenu(chatState, signal)
      return
    }
    if (text.startsWith('🛡 Mode:')) {
      if (!inSession) await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
      else await showModeMenu(chatState, signal)
      return
    }
    if (text.startsWith('📚 Context:')) {
      if (!inSession) await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
      else await showContext(chatState, signal)
      return
    }

    if (command === '/start' || command === '/help') {
      await rememberControlChat(chat.id)
      await send(
        chat.id,
        `<b>DeepSeek Harness Telegram bot</b>\n\n` +
          `✅ <b>${tr('Telegram bot enabled', 'Telegram-бот включён')}</b>\n` +
          `${tr('Connected as', 'Подключён как')} @${me?.username ?? 'unknown'}.\n` +
          `Your user id: <code>${from.id}</code>\n` +
          `This chat id: <code>${chat.id}</code>\n` +
          `${tr('Topic', 'Топик')}: <code>${threadId ?? 0}</code>\n\n` +
          (inSession
            ? `${tr('Current session', 'Текущая сессия')}: <code>${chatState.sessionId}</code>\n`
            : `${tr('Global topic. Choose a session or create a new one.', 'Глобальный чат. Выбери сессию или создай новую.')}\n`) +
          `\n<b>${tr('First run', 'Первый запуск')}:</b> @BotFather → Bot Settings → <b>Threaded mode</b> → ${tr('Enable', 'Включить')}.\n` +
          `${tr('Commands', 'Команды')}: /sessions, /new, /current, /menu, /rename, /topic, /fork, /last, /clear, /stop, /restart, /status, /id, /ping, /goal${extensions.commands().map((entry) => `, /${entry.command}`).join('')}.`,
        signal,
        threadId,
      )
      return
    }
    if (command === '/id') {
      await send(
        chat.id,
        `${tr('User', 'Пользователь')}: <code>${from.id}</code>\n${tr('Chat', 'Чат')}: <code>${chat.id}</code>\n${tr('Topic', 'Топик')}: <code>${threadId ?? 0}</code>`,
        signal,
        threadId,
      )
      return
    }
    if (command === '/topic') {
      const sub = (parts[1] ?? '').toLowerCase()
      if (sub === 'delete') {
        const target = parts.slice(2).join(' ').trim()
        if (target.length === 0) {
          await send(chat.id, tr('Usage: <code>/topic delete &lt;name|thread id&gt;</code>', 'Использование: <code>/topic delete &lt;имя|thread id&gt;</code>'), signal, threadId)
          return
        }
        let resolved
        try {
          resolved = resolveTopicTarget(state.topicNames, chat.id, target)
        } catch (error) {
          await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
          return
        }
        if (isAllThread(resolved.threadId)) {
          await send(chat.id, tr('The All topic cannot be deleted.', 'Топик All удалить нельзя.'), signal, threadId)
          return
        }
        const replyThread = resolved.threadId === threadId ? undefined : threadId
        try {
          await call('deleteForumTopic', { chat_id: chat.id, message_thread_id: resolved.threadId }, signal)
          await forgetTopicBinding(chat.id, resolved.threadId)
          await send(chat.id, `🗑 ${tr('Topic deleted', 'Topic удалён')}: <b>${escapeHtml(resolved.name ?? String(resolved.threadId))}</b>`, signal, replyThread)
        } catch (error) {
          const detail = messageOf(error)
          if (isTopicGone(detail)) {
            await forgetTopicBinding(chat.id, resolved.threadId)
            await send(
              chat.id,
              `🗑 ${tr('Topic was already deleted by Telegram', 'Telegram уже удалил topic')}: <b>${escapeHtml(resolved.name ?? String(resolved.threadId))}</b>\n` +
                tr(
                  'If it still shows in the Telegram client, clear the client cache or delete it from another official client. Bot API cannot remove a topic that reports TOPIC_ID_INVALID.',
                  'Если он всё ещё виден в клиенте — очисти кэш Telegram или удали его из другого официального клиента. Bot API не может удалить topic, который отвечает TOPIC_ID_INVALID.',
                ),
              signal,
              replyThread,
            )
          } else {
            await send(chat.id, `❌ ${escapeHtml(detail)}`, signal, threadId)
          }
        }
        return
      }
      if (sub === 'wipe') {
        const keys = new Set([...Object.keys(state.threads), ...Object.keys(state.topicNames ?? {})]
          .filter((key) => key.startsWith(`${chat.id}:`))
          .filter((key) => !isAllThread(Number(key.slice(String(chat.id).length + 1)))))
        if (keys.size === 0) {
          await send(chat.id, tr('No known topics to delete.', 'Известных topic для удаления нет.'), signal, threadId)
          return
        }
        if ((parts[2] ?? '').toLowerCase() !== 'confirm') {
          await send(
            chat.id,
            `⚠️ ${tr('This deletes', 'Это удалит')} <b>${keys.size}</b> ${tr('topics and all their messages.', 'topic и все сообщения в них.')}
` +
              tr('Send <code>/topic wipe confirm</code> to continue.', 'Отправь <code>/topic wipe confirm</code>, чтобы продолжить.'),
            signal,
            threadId,
          )
          return
        }
        // Answer in All: the command's own topic may be one of the deleted ones.
        await send(chat.id, `🧹 ${tr('Deleting', 'Удаляю')} ${keys.size} ${tr('topics…', 'topic…')}`, signal, undefined)
        let deleted = 0
        const failed = []
        for (const key of keys) {
          const targetThread = Number(key.slice(String(chat.id).length + 1))
          try {
            await call('deleteForumTopic', { chat_id: chat.id, message_thread_id: targetThread }, signal)
            await forgetTopicBinding(chat.id, targetThread)
            deleted += 1
          } catch (error) {
            failed.push(targetThread)
            warn(`topic wipe failed for ${targetThread}: ${messageOf(error)}`)
          }
        }
        await send(
          chat.id,
          `🗑 ${tr('Deleted', 'Удалено')}: ${deleted}` +
            (failed.length === 0 ? '' : `
⚠️ ${tr('Failed', 'Не удалось')}: ${failed.join(', ')}`),
          signal,
          undefined,
        )
        return
      }
      await send(chat.id, tr('Usage: <code>/topic delete &lt;name&gt;</code> or <code>/topic wipe</code>', 'Использование: <code>/topic delete &lt;имя&gt;</code> или <code>/topic wipe</code>'), signal, threadId)
      return
    }
    if (command === '/menu') {
      if (!inSession) await send(chat.id, tr('The menu is available in a session topic.', 'Меню доступно в topic сессии.'), signal, threadId)
      else await sendMenu(chat.id, threadId, chatState, signal, undefined, true)
      return
    }
    if (command === '/sessions') {
      await showWorkspaces(chat.id, threadId, signal)
      return
    }
    if (command === '/new') {
      if (isAllThread(threadId)) {
        await createNewSessionTopic(chat.id, threadId, signal, defaultWorkspaceCwd())
        return
      }
      if (chatState.busy) {
        await send(chat.id, tr('Stop the current task before starting a new session.', 'Останови текущую задачу перед новой сессией.'), signal, threadId)
        return
      }
      if (!inSession) {
        // No workspace to keep yet: ask for one like any new topic.
        await askTopicBinding(chatState, undefined, signal)
        return
      }
      try {
        await startNewSessionInTopic(chatState, signal)
      } catch (error) {
        await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
      }
      return
    }


    if (command === '/current') {
      if (!inSession) {
        await send(chat.id, tr('This topic is not bound to a session. /sessions.', 'Этот topic не привязан к сессии. /sessions.'), signal, threadId)
        return
      }
      const title = await sessionTitle(chatState.sessionId)
      await send(
        chat.id,
        `<b>${escapeHtml(title)}</b>\nSession: <code>${chatState.sessionId}</code>\nTopic: <code>${threadId ?? 0}</code>`,
        signal,
        threadId,
      )
      return
    }
    if (command === '/last') {
      if (!inSession) {
        await send(chat.id, tr('This topic is not bound to a session. /sessions.', 'Этот topic не привязан к сессии. /sessions.'), signal, threadId)
        return
      }
      const requested = Number.parseInt(parts[1] ?? '1', 10)
      const limit = Number.isFinite(requested) ? Math.min(5, Math.max(1, requested)) : 1
      const texts = (await recentAssistantTexts(chatState.sessionId, limit))
        .filter((text) => text.trim().length > 0)
      if (texts.length === 0) {
        await send(chat.id, tr('This session has no assistant messages yet.', 'В этой сессии пока нет ответов ассистента.'), signal, threadId)
        return
      }
      const title = await sessionTitle(chatState.sessionId)
      const total = texts.length
      for (const [index, text] of [...texts].reverse().entries()) {
        const chunks = splitAnswerText(text.trim())
        if (chunks.length === 0) continue
        const label = total === 1
          ? tr('Latest assistant answer', 'Последний ответ ассистента')
          : `${tr('Answer', 'Ответ')} ${index + 1}/${total}`
        try {
          for (const [chunkIndex, chunk] of chunks.entries()) {
            const body = chunkIndex === 0 ? `**${label}** · ${title}\n\n${chunk}` : chunk
            const sent = await sendAnswer(chat.id, body, signal, threadId)
            if (sent === undefined) throw new Error(`Telegram did not accept ${label} (${chunkIndex + 1}/${chunks.length})`)
          }
        } catch (error) {
          reportError('last-send', error)
          await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
          return
        }
      }
      return
    }

    if (command === '/fork') {
      if (!inSession) {
        await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
        return
      }
      if (chatState.busy) {
        await send(chat.id, tr('Stop the current task before forking.', 'Останови текущую задачу перед форком.'), signal, threadId)
        return
      }
      const controller = ctx.get('sessionController')
      if (controller === undefined || typeof controller.fork !== 'function') {
        await send(chat.id, tr('Session forking is unavailable in this profile.', 'Форк сессий недоступен в этом профиле.'), signal, threadId)
        return
      }
      let requested = parts.slice(1).join(' ').trim()
      if ((requested.startsWith('"') && requested.endsWith('"')) || (requested.startsWith("'") && requested.endsWith("'"))) {
        requested = requested.slice(1, -1).trim()
      }
      if (requested.length > 120) {
        await send(chat.id, tr('Fork name must be at most 120 characters.', 'Имя форка должно быть не длиннее 120 символов.'), signal, threadId)
        return
      }
      const sourceId = chatState.sessionId
      let forkId
      try {
        const result = await controller.fork({ sessionId: sourceId })
        forkId = typeof result === 'string' ? result : result?.sessionId
      } catch (error) {
        await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
        return
      }
      if (typeof forkId !== 'string' || forkId.length === 0) {
        await send(chat.id, tr('Fork returned no session id.', 'Форк не вернул id сессии.'), signal, threadId)
        return
      }
      const title = requested.length > 0 ? requested : await nextForkTitle(sourceId)
      const record = await createForkTopic(forkId, chat.id, title, signal)
      if (record === undefined) {
        await send(chat.id, `❌ ${tr('Session was forked but the topic could not be created.', 'Сессия форкнута, но topic создать не удалось.')}`, signal, threadId)
        return
      }
      await send(
        chat.id,
        `🔀 ${tr('Session forked', 'Сессия форкнута')}: <b>${escapeHtml(record.title || title)}</b>`,
        signal,
        threadId,
      )
      return
    }

    if (command === '/rename') {
      if (!inSession || threadId === undefined) {
        await send(chat.id, tr('Only a session topic can be renamed.', 'Переименовать можно только topic сессии.'), signal, threadId)
        return
      }
      const name = parts.slice(1).join(' ').trim()
      if (name.length === 0) {
        await send(chat.id, tr('Usage: <code>/rename New topic name</code>', 'Использование: <code>/rename Новое имя топика</code>'), signal, threadId)
        return
      }
      if (name.length > 128) {
        await send(chat.id, tr('Topic name must be at most 128 characters.', 'Имя топика не должно быть длиннее 128 символов.'), signal, threadId)
        return
      }
      const record = state.sessions[chatState.sessionId]
      const previous = record === undefined ? undefined : { title: record.title, titleLocked: record.titleLocked }
      if (record !== undefined) {
        // Lock before the API call so a concurrent provider title event cannot
        // rename the topic back while the request is in flight.
        record.title = name
        record.titleLocked = true
        await persistState()
      }
      try {
        await publishStatus({ lastTopicRename: { threadId, name, source: 'rename' } })
        // Telegram's private-topic editForumTopic is currently inconsistent:
        // it returns true while some clients keep the old title. Repeating the
        // same edit gives those clients another service update to consume.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          await call('editForumTopic', {
            chat_id: chat.id,
            message_thread_id: threadId,
            name,
          }, signal)
          if (attempt < 2) await sleep(200, signal)
        }
        rememberTopicName(chat.id, threadId, name, true)
        await send(chat.id, `✏️ ${tr('Topic renamed', 'Topic переименован')}: <b>${escapeHtml(name)}</b>`, signal, threadId)
      } catch (error) {
        if (record !== undefined) {
          record.title = previous?.title
          record.titleLocked = previous?.titleLocked
          await persistState()
        }
        await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
      }
      return
    }
    if (command === '/restart') {
      await send(chat.id, tr('♻️ Restarting the Telegram bot…', '♻️ Перезапускаю Telegram-бота…'), signal, threadId)
      scheduleRestart('command')
      return
    }
    if (command === '/goal') {
      if (!inSession) {
        await send(chat.id, tr('Open a session first: /sessions.', 'Сначала открой сессию: /sessions.'), signal, threadId)
        return
      }
      const goals = ctx.get('goals')
      if (goals === undefined) {
        await send(chat.id, tr('Goals are unavailable in this profile.', 'Цели недоступны в этом профиле.'), signal, threadId)
        return
      }
      try {
        const agent = await ensureAgent(chatState)
        const rest = parts.slice(1).join(' ').trim()
        const action = rest.split(/\s+/u)[0]?.toLowerCase()
        const objective = action === 'set' || action === 'edit'
          ? parts.slice(2).join(' ').trim()
          : rest
        let view = goals.get(agent)
        if (rest.length === 0) {
          if (view === undefined) await clearGoalPanel(chatState, signal)
          await send(chat.id, goalHelpText(view), signal, threadId)
          return
        }
        if (action === 'clear' || action === 'delete') {
          if (view === undefined) {
            await clearGoalPanel(chatState, signal)
            await send(chat.id, tr('🎯 No goal to clear.', '🎯 Нечего очищать.'), signal, threadId)
            return
          }
          goals.clear(agent, { id: view.id, revision: view.revision })
          await forgetGoalOrigin(view.id)
          await clearGoalPanel(chatState, signal)
          await send(
            chat.id,
            action === 'delete'
              ? tr('🎯 Goal deleted.', '🎯 Цель удалена.')
              : tr('🎯 Goal cleared.', '🎯 Цель очищена.'),
            signal,
            threadId,
          )
          return
        }
        if (action === 'pause') {
          if (view === undefined) {
            await send(chat.id, tr('🎯 No goal to pause.', '🎯 Нечего ставить на паузу.'), signal, threadId)
            return
          }
          view = goals.pause(agent, { id: view.id, revision: view.revision })
          await markTelegramGoal(chatState, view)
          await renderGoalPanel(chatState, view, signal)
          return
        }
        if (action === 'resume') {
          if (view === undefined) {
            await send(chat.id, tr('🎯 No goal is set.', '🎯 Цель не задана.'), signal, threadId)
            return
          }
          if (view.phase === 'complete') {
            await send(chat.id, tr('🎯 The goal is already complete.', '🎯 Цель уже завершена.'), signal, threadId)
            return
          }
          if (view.phase === 'active' && view.activation === 'armed') {
            await markTelegramGoal(chatState, view)
            await renderGoalPanel(chatState, view, signal)
            return
          }
          view = goals.resume(agent, { id: view.id, revision: view.revision })
          await markTelegramGoal(chatState, view)
          await renderGoalPanel(chatState, view, signal)
          return
        }
        if (action === 'edit') {
          if (objective.length === 0) {
            await send(chat.id, `🎯 ${tr('Usage: /goal edit &lt;objective&gt;', 'Использование: /goal edit &lt;цель&gt;')}`, signal, threadId)
            return
          }
          if (view === undefined || view.phase === 'complete') {
            if (view !== undefined) {
              goals.clear(agent, { id: view.id, revision: view.revision })
              await forgetGoalOrigin(view.id)
            }
            view = goals.create(agent, { objective })
            await markTelegramGoal(chatState, view)
            await renderGoalPanel(chatState, view, signal, 'fresh')
            return
          }
          view = goals.edit(agent, { id: view.id, revision: view.revision }, { objective })
          // Editing is also a request to keep working: rearm paused, blocked
          // or disarmed goals so the goal-round driver starts a new round.
          if (view.phase !== 'active' || view.activation !== 'armed') {
            try {
              view = goals.resume(agent, { id: view.id, revision: view.revision })
            } catch (error) {
              warn(`goal resume after edit failed: ${messageOf(error)}`)
            }
          }
          await markTelegramGoal(chatState, view)
          await renderGoalPanel(chatState, view, signal, 'fresh')
          return
        }
        if (action === 'set' && objective.length === 0) {
          await send(chat.id, `🎯 ${tr('Usage: /goal &lt;objective&gt;', 'Использование: /goal &lt;цель&gt;')}`, signal, threadId)
          return
        }
        // Reuse the same goal when it is not complete: edit it and rearm it.
        // Clearing first would delete the existing Telegram panel and create a
        // second one, which is exactly what we want to avoid.
        if (view !== undefined && view.phase !== 'complete') {
          view = goals.edit(agent, { id: view.id, revision: view.revision }, { objective })
          if (view.phase !== 'active' || view.activation !== 'armed') {
            try {
              view = goals.resume(agent, { id: view.id, revision: view.revision })
            } catch (error) {
              warn(`goal resume after replace failed: ${messageOf(error)}`)
            }
          }
          await markTelegramGoal(chatState, view)
          await renderGoalPanel(chatState, view, signal, 'fresh')
          return
        }
        view = goals.create(agent, { objective })
        await markTelegramGoal(chatState, view)
        await renderGoalPanel(chatState, view, signal, 'fresh')
      } catch (error) {
        await send(chat.id, `❌ ${escapeHtml(messageOf(error))}`, signal, threadId)
      }
      return
    }
    if (command === '/clear') {
      if (!inSession) {
        await send(chat.id, tr('There is no active session in this topic.', 'В этом topic нет активной сессии.'), signal, threadId)
        return
      }
      const queued = chatState.pendingPrompts?.length ?? 0
      chatState.pendingPrompts = []
      await send(
        chat.id,
        queued === 0
          ? tr('🧹 Queue is already empty.', '🧹 Очередь уже пуста.')
          : `${tr('🧹 Cleared queued messages', '🧹 Очищена очередь')}: ${queued}`,
        signal,
        threadId,
      )
      return
    }
    if (command === '/stop') {
      if (!inSession) {
        await send(chat.id, tr('There is no active session in this topic.', 'В этом topic нет активной сессии.'), signal, threadId)
        return
      }
      // Telegram may deliver /stop twice (double tap or retry). The first
      // invocation owns cleanup; the duplicate must not enqueue more work.
      if (chatState.stopping === true || (!chatState.busy && chatState.done)) return
      chatState.stopping = true
      try {
        chatState.busy = false
        stopTyping(chatState)
        chatState.done = true
        chatState.turnSource = undefined
        chatState.awaitingTurn = false
        chatState.activeTurn = undefined
        chatState.pendingPrompts = []
        chatState.turnEpoch = (chatState.turnEpoch ?? 0) + 1
        try {
          ctx.get('agents')?.get(chatState.sessionId)?.inbox?.clear()
        } catch {
          // Already idle or inbox unavailable.
        }
        clearEditTimer(chatState)
        clearAuxTimers(chatState)
        cancelQuestionsForChat(chatState)
        try {
          ctx.get('agents')?.get(chatState.sessionId)?.cancel({ kind: 'user' })
        } catch {
          // Already idle or disposed.
        }
        // Do not wait for a pending network edit; the outbound bucket keeps
        // the stop marker ordered after any in-flight edit.
        // Delete auxiliary messages without blocking the stop acknowledgement.
        if (chatState.thinkingMessageId !== null) {
          const id = chatState.thinkingMessageId
          chatState.thinkingMessageId = null
          fireAndForget('stop-thinking-delete', () => deleteMessage(chat.id, threadId, id))
        }
        if (chatState.toolMessageId !== null) {
          const id = chatState.toolMessageId
          chatState.toolMessageId = null
          fireAndForget('stop-tool-delete', () => deleteMessage(chat.id, threadId, id))
        }
        // The streamed partial answer stays in the first message. Send the
        // marker separately and do not spend time re-editing that message.
        await send(chat.id, `⏹ ${tr('Stopped.', 'Остановлено.')}`, signal, threadId)
        chatState.text = ''
        chatState.lastText = ''
        chatState.messageId = null
        resetAux(chatState)
        await publishStatus({ lastOutcome: 'stopped', lastStopAt: Date.now() })
      } finally {
        chatState.stopping = false
      }
      return
    }
    if (command === '/status') {
      const uptime = startedAt === 0 ? 0 : Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
      const live = inSession ? ctx.get('agents')?.get(chatState.sessionId) : undefined
      const title = inSession ? await sessionTitle(chatState.sessionId) : undefined
      await send(
        chat.id,
        `<b>Telegram bot status</b>\n` +
          `${tr('Bot', 'Бот')}: @${me?.username ?? 'unknown'}\n` +
          `${tr('Enabled', 'Включён')}: ${isEnabled(config) ? tr('yes', 'да') : tr('no', 'нет')}\n` +
          `${tr('Uptime', 'Аптайм')}: ${uptime}s\n` +
          `${tr('Allowed users', 'Разрешённые пользователи')}: ${allowedUsers.length}\n` +
          `${tr('Allowed chats', 'Разрешённые чаты')}: ${allowedChats.length}\n` +
          `${tr('Session', 'Сессия')}: <code>${chatState.sessionId ?? 'none'}</code>\n` +
          (title === undefined ? '' : `${tr('Title', 'Название')}: ${escapeHtml(title)}\n`) +
          `${tr('Agent', 'Агент')}: ${chatState.busy ? tr('running', 'работает') : (live?.status === 'running' ? tr('running', 'работает') : tr('idle', 'ожидает'))}`,
        signal,
        threadId,
      )
      return
    }
    if (command === '/ping') {
      await send(chat.id, 'pong', signal, threadId)
      return
    }
    const added = extensions.command(command)
    if (added !== undefined) {
      try {
        await added.run(parts.slice(1), { ...extensionContext(chat.id, threadId, signal), message })
      } catch (error) {
        reportError(`/${added.command}`, error)
        await send(chat.id, `❌ /${added.command}: ${escapeHtml(messageOf(error))}`, signal, threadId)
      }
      return
    }
    if (command !== undefined && command.startsWith('/')) {
      await send(chat.id, tr('Unknown command. /help lists commands.', 'Неизвестная команда. /help — список.'), signal, threadId)
      return
    }

    // Ordinary text becomes a prompt, with what it replies to or quotes.
    await dispatchPrompt(chatState, chat.id, threadId, await promptFrom(message, signal), signal)
  }

  /**
   * Answer a chat-wide command that Telegram moved into a topic created for
   * it: run it as if sent in All, then delete that topic.
   */
  async function answerInAll(message, signal, type) {
    const chatId = message.chat.id
    const threadId = message.message_thread_id ?? inferredTopicId(message)
    const key = `${chatId}:${threadId}`
    const { message_thread_id: _thread, direct_messages_topic: _directTopic, is_topic_message: _topic, ...rest } = message
    const inAll = { ...rest }
    if (inAll.reply_to_message?.forum_topic_created !== undefined) delete inAll.reply_to_message
    await handleMessage(inAll, signal, type)
    chats.delete(key)
    delete state.threads[key]
    delete state.topicNames?.[key]
    await persistState()
    try {
      await call('deleteForumTopic', { chat_id: chatId, message_thread_id: threadId }, signal)
      await publishStatus({ lastAutoTopicDeleted: { threadId, at: Date.now() } })
    } catch (error) {
      reportError('auto-topic-delete', error)
      await send(
        chatId,
        tr(
          'Telegram made this topic from a command sent in All. The answer is in All; this topic can be deleted.',
          'Telegram создал этот топик из команды, отправленной в All. Ответ — в All; этот topic можно удалить.',
        ),
        signal,
        threadId,
      )
    }
  }

  /**
   * Build the agent prompt for one message: its text, what it replies to,
   * quotes or forwards, its own photo or document and a replied-to one.
   * Ordinary messages stay untouched; context is only added for replies,
   * quotes and forwards.
   */
  async function promptFrom(message, signal) {
    const attachments = []
    const forwarded = isForwarded(message)
    let ownFile = false
    if (downloadableFile(message) !== undefined) {
      attachments.push((await saveTelegramAttachment(message, signal)).block)
      ownFile = true
    }
    // A replied-to photo or document is attached too; a failure only changes
    // the note, the message itself still goes through.
    let replyFile
    const target = forwarded ? undefined : (repliedMessage(message) ?? message.external_reply ?? undefined)
    const file = downloadableFile(target)
    if (file !== undefined) {
      if (file.size !== undefined && file.size > DOWNLOAD_LIMIT_BYTES) {
        replyFile = 'too-large'
      } else {
        try {
          attachments.push((await saveTelegramAttachment(target, signal)).block)
          replyFile = 'attached'
        } catch (error) {
          replyFile = 'failed'
          warn(`replied-to file not attached: ${messageOf(error)}`)
        }
      }
    }
    let text = composePrompt(message, { botId: me?.id, ownFile, replyFile })
    if (ownFile && !forwarded && messageBody(message).trim().length === 0) {
      const ask = tr('Analyze the attached file.', 'Проанализируй приложенный файл.')
      text = text.length === 0 ? ask : `${text}\n\n${ask}`
    }
    // The line an inbound extension put on the message (how it arrived, say).
    const marker = extended.get(message)
    if (marker !== undefined) text = text.length > 0 ? `${marker}\n${text}` : marker
    return { text, attachments, messageId: message.message_id, from: message.from }
  }

  /**
   * What an extension gets with a message, a request or a command (see
   * `telegramTopics.extend`).
   * @param chatId - Telegram chat.
   * @param threadId - topic thread, when known.
   * @param signal - request lifetime.
   */
  function extensionContext(chatId, threadId, signal) {
    return {
      chatId,
      threadId,
      botId: me?.id,
      language: botLanguage(),
      signal,
      /** Topic fields for a request into this topic. */
      target: topicTarget(chatId, threadId),
      /** Send a request as it is, past the outbound extensions. */
      send: (request) => sendRequest(request, signal),
      /** Send a text into this topic the usual way, outbound extensions included. */
      reply: (text) => sendPlain(chatId, text, signal, threadId),
      /** The bytes of a Telegram file id. */
      download: (fileId) => downloadTelegramFile(fileId, signal),
    }
  }

  /**
   * Keep who wrote a Telegram message until its prompt reaches DSH; a new
   * topic, a session choice or the queue may come in between.
   */
  function rememberSender(chatId, messageId, from) {
    if (!Number.isSafeInteger(messageId) || from === undefined || from === null) return
    const key = `${chatId}:${messageId}`
    promptSenders.delete(key)
    promptSenders.set(key, from)
    if (promptSenders.size > MAX_PENDING_PRINCIPALS) promptSenders.delete(promptSenders.keys().next().value)
  }

  /** The sender of a Telegram message as the principal for its prompt. */
  function promptPrincipal(chat, messageId) {
    const from = promptSenders.get(`${chat.chatId}:${messageId}`)
    if (from === undefined) return undefined
    return telegramUserPrincipal(from, {
      chatId: chat.chatId,
      threadId: chat.threadId,
      topic: typeof chat.threadId === 'number' ? state.topicNames?.[`${chat.chatId}:${chat.threadId}`] : undefined,
    })
  }

  /**
   * Route one prompt: a new topic from All, a session in the current topic,
   * or a turn in the bound session.
   */
  async function dispatchPrompt(chatState, chatId, threadId, prompt, signal) {
    rememberSender(chatId, prompt.messageId, prompt.from)
    const route = routeMessage({ threadId, inSession: typeof chatState.sessionId === 'string' })
    if (route === 'new-topic') {
      await createNewSessionTopic(chatId, threadId, signal, defaultWorkspaceCwd(), prompt.text, prompt.attachments, prompt.messageId)
      return
    }
    if (route === 'current-topic') {
      await createSessionInCurrentTopic(chatState, defaultWorkspaceCwd(), prompt.text, signal, prompt.attachments, prompt.messageId)
      return
    }
    await runAgent(chatState, prompt.text, signal, prompt.attachments, prompt.messageId)
  }

  /** Forwards waiting to be sent as one prompt, by topic key. */
  const forwardBatches = new Map()

  /**
   * Collect forwarded messages that arrive together in one topic and send
   * them as one prompt once no more arrive for FORWARD_BATCH_MS.
   */
  function batchForward(chatState, chatId, threadId, prompt, signal) {
    const key = `${chatId}:${threadId ?? 0}`
    let batch = forwardBatches.get(key)
    if (batch === undefined) {
      batch = { prompts: [], timer: undefined }
      forwardBatches.set(key, batch)
    }
    batch.prompts.push(prompt)
    clearTimeout(batch.timer)
    batch.timer = setTimeout(() => {
      forwardBatches.delete(key)
      if (signal.aborted) return
      const prompts = batch.prompts
      const merged = {
        text: prompts.map((item) => item.text).filter((text) => text.length > 0).join('\n\n'),
        attachments: prompts.flatMap((item) => item.attachments),
        messageId: prompts[0].messageId,
        from: prompts[0].from,
      }
      fireAndForget('forward-batch', () => dispatchPrompt(chatState, chatId, threadId, merged, signal))
    }, FORWARD_BATCH_MS)
  }

  /** Horizontal rule used to separate the goal objective from its metadata. */
  const GOAL_SEPARATOR = '----------------'

  /** Discoverable /goal subcommands. */
  function goalCommands() {
    return tr(
      '/goal &lt;objective&gt; · /goal edit &lt;objective&gt; · /goal pause · /goal resume · /goal clear',
      '/goal &lt;цель&gt; · /goal edit &lt;цель&gt; · /goal pause · /goal resume · /goal clear',
    )
  }

  /** Human label for one goal phase. */
  function goalPhaseLabel(view) {
    return view.phase === 'active'
      ? tr('active', 'активна')
      : view.phase === 'paused' ? tr('paused', 'на паузе') : view.phase === 'blocked' ? tr('blocked', 'заблокирована') : tr('complete', 'завершена')
  }

  /** Human label for process-local goal activation. */
  function goalActivationLabel(view) {
    return view.activation === 'armed' ? tr('armed', 'включена') : tr('disarmed', 'выключена')
  }

  /** Format the goal panel. */
  function goalPanelText(view) {
    return `🎯 <b>${tr('Goal', 'Цель')}</b>\n${escapeHtml(view.objective)}\n` +
      `${GOAL_SEPARATOR}\n` +
      `${tr('Status', 'Статус')}: ${goalPhaseLabel(view)} (${goalActivationLabel(view)}) ${view.roundsStarted}/${view.maxGoalRounds}\n` +
      `${tr('Commands', 'Команды')}: ${goalCommands()}`
  }

  /** Status first, then the discoverable goal hints for a bare /goal. */
  function goalHelpText(view) {
    const status = view === undefined
      ? `${tr('Status', 'Статус')}: ${tr('not set', 'не задана')}`
      : `${tr('Status', 'Статус')}: ${goalPhaseLabel(view)} (${goalActivationLabel(view)}) ${view.roundsStarted}/${view.maxGoalRounds}`
    const objective = view === undefined ? '' : `\n${escapeHtml(view.objective)}\n`
    return `🎯 <b>${tr('Goal', 'Цель')}</b>${objective}\n${status}\n\n` +
      `<b>${tr('Hints', 'Подсказки')}</b>\n` +
      `/goal &lt;objective&gt; — ${tr('create a goal', 'создать цель')}\n` +
      `/goal edit &lt;objective&gt; — ${tr('edit the current goal', 'изменить текущую цель')}\n` +
      `/goal pause — ${tr('pause automatic rounds', 'поставить авто-раунды на паузу')}\n` +
      `/goal resume — ${tr('resume the goal', 'продолжить цель')}\n` +
      `/goal clear — ${tr('clear the goal and panel', 'очистить цель и панель')}`
  }

  /**
   * Edit the goal panel in place. False means the tracked message is gone and
   * a fresh panel has to be sent.
   */
  async function editGoalPanel(chatState, messageId, text, signal) {
    try {
      await call('editMessageText', {
        chat_id: chatState.chatId,
        message_id: messageId,
        ...(chatState.threadId === undefined || chatState.threadId === 0 ? {} : { message_thread_id: chatState.threadId }),
        text,
        parse_mode: 'HTML',
      }, signal)
      return true
    } catch (error) {
      const detail = messageOf(error)
      if (/not modified/iu.test(detail)) return true
      if (/message to edit not found|message can't be edited|MESSAGE_ID_INVALID|message_id_invalid/iu.test(detail)) return false
      throw error
    }
  }

  /**
   * Render the single goal panel for a topic: create it once, then edit the
   * same message in place. Pinning is intentionally disabled; older pinned
   * panels are unpinned once after a restart.
   */
  async function renderGoalPanel(chatState, view, signal, mode = 'edit') {
    chatState.goalPanelEdit = (chatState.goalPanelEdit ?? Promise.resolve()).then(async () => {
      state.goalPanels ??= {}
      const key = chatState.key
      const text = goalPanelText(view)
      let messageId = state.goalPanels[key]
      if (mode === 'update-only') {
        // Goal events only update an existing panel. The /goal command owns
        // creating the fresh message, so an event can never race it into a
        // duplicate.
        if (typeof messageId !== 'number') return
        if (!await editGoalPanel(chatState, messageId, text, signal)) delete state.goalPanels[key]
        return
      }
      if (mode === 'fresh' && typeof messageId === 'number') {
        await call('unpinChatMessage', { chat_id: chatState.chatId, message_id: messageId }, signal).catch(() => {})
        chatState.goalPanelPinCleared = true
        await deleteMessage(chatState.chatId, chatState.threadId, messageId)
        delete state.goalPanels[key]
        messageId = undefined
      }
      let edited = false
      if (typeof messageId === 'number') {
        edited = await editGoalPanel(chatState, messageId, text, signal)
      }
      if (!edited) {
        // The tracked panel is gone; drop it and send exactly one new panel.
        if (typeof messageId === 'number') {
          await call('unpinChatMessage', { chat_id: chatState.chatId, message_id: messageId }, signal).catch(() => {})
          chatState.goalPanelPinCleared = true
          delete state.goalPanels[key]
        }
        messageId = undefined
        const result = await send(chatState.chatId, text, signal, chatState.threadId)
        if (typeof result?.message_id === 'number') {
          messageId = result.message_id
          state.goalPanels[key] = messageId
          await persistState()
        }
      }
      if (typeof messageId === 'number' && chatState.goalPanelPinCleared !== true) {
        // Clean up a pin left by an older plugin revision, once per process.
        await call('unpinChatMessage', { chat_id: chatState.chatId, message_id: messageId }, signal).catch(() => {})
        chatState.goalPanelPinCleared = true
      }
    }).catch((error) => {
      if (!signal.aborted) reportError('goal-panel', error)
    })
    return chatState.goalPanelEdit
  }

  /** Remove the topic's goal panel. */
  async function clearGoalPanel(chatState, signal) {
    chatState.goalPanelEdit = (chatState.goalPanelEdit ?? Promise.resolve()).then(async () => {
      state.goalPanels ??= {}
      const key = chatState.key
      const messageId = state.goalPanels[key]
      delete state.goalPanels[key]
      await persistState()
      if (typeof messageId === 'number') {
        await call('unpinChatMessage', { chat_id: chatState.chatId, message_id: messageId }, signal).catch(() => {})
        chatState.goalPanelPinCleared = true
        await deleteMessage(chatState.chatId, chatState.threadId, messageId)
      }
    }).catch((error) => {
      if (!signal.aborted) reportError('goal-panel', error)
    })
    return chatState.goalPanelEdit
  }

  /** Show the current goal before a new assistant generation starts. */
  /** @returns whether a goal was started or driven from this Telegram topic. */
  function goalIsTelegram(chatState, goalId) {
    const origin = typeof goalId === 'string' ? state.goalOrigins?.[goalId] : undefined
    return origin !== undefined && origin.sessionId === chatState.sessionId
  }

  /** Remember that work on this goal started in a Telegram topic. */
  async function markTelegramGoal(chatState, view) {
    if (typeof view?.id !== 'string' || typeof chatState.sessionId !== 'string') return
    state.goalOrigins ??= {}
    for (const [id, origin] of Object.entries(state.goalOrigins)) {
      if (origin?.sessionId === chatState.sessionId && id !== view.id) delete state.goalOrigins[id]
    }
    state.goalOrigins[view.id] = {
      sessionId: chatState.sessionId,
      chatId: chatState.chatId,
      threadId: chatState.threadId,
      at: Date.now(),
    }
    await persistState()
  }

  /** Drop the Telegram origin of a cleared goal. */
  async function forgetGoalOrigin(goalId) {
    if (typeof goalId !== 'string' || state.goalOrigins?.[goalId] === undefined) return
    delete state.goalOrigins[goalId]
    await persistState()
  }

  /** Show the goal panel for a Web-started goal that is being mirrored. */
  async function showMirrorGoalPanel(chatState) {
    const goals = ctx.get('goals')
    if (goals === undefined || typeof chatState.sessionId !== 'string') return
    try {
      const agent = ctx.get('agents')?.get(chatState.sessionId) ?? await ensureAgent(chatState)
      const view = goals.get(agent)
      if (view !== undefined) await renderGoalPanel(chatState, view, bridgeAbort.signal)
    } catch (error) {
      warn(`mirror goal panel failed: ${messageOf(error)}`)
    }
  }

  async function showGoalBeforeTurn(chatState) {
    const goals = ctx.get('goals')
    if (goals === undefined || typeof chatState.sessionId !== 'string') return
    try {
      const agent = ctx.get('agents')?.get(chatState.sessionId) ?? await ensureAgent(chatState)
      const view = goals.get(agent)
      const webPanel = readLive(config.mirrorTurns, false) === true && state.goalPanels?.[chatState.key] !== undefined
      if (view === undefined || (!goalIsTelegram(chatState, view.id) && !webPanel)) {
        await clearGoalPanel(chatState, bridgeAbort.signal)
        return
      }
      await renderGoalPanel(chatState, view, bridgeAbort.signal)
    } catch (error) {
      warn(`goal panel before turn failed: ${messageOf(error)}`)
    }
  }

  /** Remove pins left by older plugin revisions; pinning is no longer used. */
  async function unpinLegacyGoalPanels(signal) {
    await stateReady
    for (const [key, messageId] of Object.entries(state.goalPanels ?? {})) {
      if (typeof messageId !== 'number') continue
      const chatId = Number(key.split(':')[0])
      if (!Number.isSafeInteger(chatId)) continue
      await call('unpinChatMessage', { chat_id: chatId, message_id: messageId }, signal).catch(() => {})
    }
  }

  /**
   * Warn when BotFather forum settings would make Telegram create topics for
   * ordinary messages in All.
   * @param bot - getMe result.
   * @param signal - runtime lifetime.
   */
  async function checkForumConfiguration(bot, signal) {
    const topicsEnabled = bot?.has_topics_enabled
    const usersCanCreate = bot?.allows_users_to_create_topics
    await publishStatus({
      threadedMode: typeof topicsEnabled === 'boolean' ? topicsEnabled : null,
      usersCanCreateTopics: typeof usersCanCreate === 'boolean' ? usersCanCreate : null,
    })
    if (topicsEnabled === false) {
      await notifyAll(
        `⚠️ <b>${tr('Threaded mode is disabled', 'Threaded mode выключен')}</b>\n` +
          tr('Enable it in @BotFather → Bot Settings → Threaded mode.', 'Включи его в @BotFather → Bot Settings → Threaded mode.'),
        signal,
      )
      return
    }
    if (usersCanCreate === true) {
      await notifyAll(
        `⚠️ <b>${tr('Users can create new topics', 'Пользователи могут создавать новые топики')}</b>\n` +
          tr(
            'Every message in All creates a new topic. In @BotFather → Bot Settings → Threaded mode, enable “Disallow users to create new threads”.',
            'Каждое сообщение в All создаёт новый топик. В @BotFather → Bot Settings → Threaded mode включи «Disallow users to create new threads».',
          ),
        signal,
      )
    }
  }

  /**
   * Poll getUpdates until the runtime is stopped.
   * @param tokenLifetime - this runtime's lifetime.
   * @returns resolves when polling stops.
   */
  /** Dispatch one committed Telegram update without owning its cursor. */
  async function dispatchUpdate(update, signal) {
    const type = Object.keys(update).find((key) => key !== 'update_id') ?? 'unknown'
    await publishStatus({ lastUpdateKeys: Object.keys(update), lastUpdateType: type })
    if (update.callback_query !== undefined) {
      await handleCallback(update.callback_query, signal)
      return
    }
    const message = update.message ?? update.business_message ?? update.channel_post ?? update.edited_message
    if (message !== undefined) {
      await handleMessage(message, signal, type)
      return
    }
    await publishStatus({ lastUpdateAt: Date.now() })
  }

  async function poll(tokenLifetime) {
    await stateReady
    const admission = createUpdateAdmission({
      getState: () => state,
      persist: persistState,
      handle: dispatchUpdate,
      onError: async (error, update) => {
        await publishStatus({ state: 'error', detail: messageOf(error), lastUpdateKeys: Object.keys(update) })
      },
    })
    let healthy = false
    let connected = false
    while (!tokenLifetime.signal.aborted) {
      try {
        // A webhook left by another deployment silently disables getUpdates.
        // Hermes deletes it before starting polling; do the same, without
        // dropping updates that were queued while the bot was down.
        try {
          await call('deleteWebhook', { drop_pending_updates: false }, tokenLifetime.signal, 10_000)
        } catch (error) {
          if (!tokenLifetime.signal.aborted) warn(`deleteWebhook failed: ${messageOf(error)}`)
        }
        me = await call('getMe', {}, tokenLifetime.signal)
        startedAt = Date.now()
        healthy = true
        connected = true
        info(`connected as @${me.username ?? me.id}`)
        await publishStatus({ state: 'running', detail: '', username: me.username ?? String(me.id), startupStage: 'polling' })
        // Menu publication and the startup notice must never delay getUpdates.
        // Either request can be rate-limited or time out independently.
        void publishCommands(tokenLifetime.signal)
        void unpinLegacyGoalPanels(tokenLifetime.signal)
        void checkForumConfiguration(me, tokenLifetime.signal)
        void notifyAll(
          `🟢 <b>${tr('Telegram bot enabled', 'Telegram-бот включён')}</b>\n` +
            `@${escapeHtml(me.username ?? String(me.id))}\n` +
            tr('Polling started. Send /start to open the menu.', 'Polling запущен. Отправь /start, чтобы открыть меню.'),
          tokenLifetime.signal,
        ).then((sent) => publishStatus({ lastStartupNotice: { sent, at: Date.now() } })).catch(() => {})
        break
      } catch (error) {
        if (tokenLifetime.signal.aborted) return
        warn(`getMe failed: ${messageOf(error)}`)
        await publishStatus({ state: 'error', detail: messageOf(error) })
        await sleep(RETRY_DELAY_MS, tokenLifetime.signal)
      }
    }
    if (!connected || tokenLifetime.signal.aborted) return

    while (!tokenLifetime.signal.aborted) {
      let updates
      try {
        updates = await call(
          'getUpdates',
          {
            offset: state.updateOffset ?? 0,
            timeout: POLL_TIMEOUT_SECONDS,
            allowed_updates: ['message', 'edited_message', 'business_message', 'channel_post', 'callback_query'],
          },
          tokenLifetime.signal,
          35_000,
        )
      } catch (error) {
        if (tokenLifetime.signal.aborted) break
        healthy = false
        const detail = messageOf(error)
        warn(`getUpdates failed: ${detail}`)
        await publishStatus({ state: 'error', detail })
        if (detail.toLowerCase().includes('conflict')) break
        await sleep(RETRY_DELAY_MS, tokenLifetime.signal)
        continue
      }
      if (!healthy) {
        healthy = true
        await publishStatus({ state: 'running', detail: '', username: me?.username ?? String(me?.id ?? '') })
      }
      await publishStatus({ lastPollAt: Date.now() })
      if (!Array.isArray(updates)) continue
      for (const update of updates) {
        try {
          await admission.accept(update, tokenLifetime.signal)
        } catch (error) {
          if (!tokenLifetime.signal.aborted) reportError('update-handler', error)
        }
      }
    }
  }

  /** Retry startup after the credential store becomes ready. */
  function scheduleStartRetry() {
    if (startRetryTimer !== undefined || !isEnabled(config)) return
    startRetryTimer = setTimeout(() => {
      startRetryTimer = undefined
      fireAndForget('start-retry', () => start())
    }, 5000)
  }

  /** Stop the active runtime and wait for its loop to settle. */
  async function stop() {
    startEpoch += 1
    if (startRetryTimer !== undefined) {
      clearTimeout(startRetryTimer)
      startRetryTimer = undefined
    }
    const current = lifetime
    lifetime = undefined
    me = undefined
    startedAt = 0
    if (current === undefined) return
    for (const chat of chats.values()) stopTyping(chat)
    current.abort()
    await current.settled
    await publishStatus({ state: 'stopped', detail: '', username: '' })
  }

  /** Coalesce concurrent runtime starts. */
  async function start() {
    while (startInFlight !== undefined) await startInFlight.catch(() => {})
    if (lifetime !== undefined) return
    const epoch = startEpoch
    const task = startInternal(epoch)
    startInFlight = task
    try {
      return await task
    } finally {
      if (startInFlight === task) startInFlight = undefined
    }
  }

  /** Start the runtime if enabled and a token is available. */
  async function startInternal(epoch) {
    if (startRetryTimer !== undefined) {
      clearTimeout(startRetryTimer)
      startRetryTimer = undefined
    }
    await publishStatus({
      state: 'starting',
      detail: '',
      username: '',
      tokenRef: tokenRefOf(config),
      usersCount: allowedUsersOf(config).length,
      chatsCount: allowedChatsOf(config).length,
    })
    if (!isEnabled(config)) {
      info('runtime disabled')
      await publishStatus({ state: 'disabled', detail: 'Enable bot is off' })
      return
    }
    let token
    try {
      token = await resolveToken()
    } catch (error) {
      reportError('token', error)
      await publishStatus({ state: 'error', detail: messageOf(error) })
      scheduleStartRetry()
      return
    }
    if (token === undefined) {
      await publishStatus({ state: 'idle', detail: 'TELEGRAM_BOT_TOKEN is not configured' })
      scheduleStartRetry()
      return
    }
    if (epoch !== startEpoch) return
    const controller = new AbortController()
    const current = {
      controller,
      abort: () => controller.abort(),
    }
    current.settled = poll({ signal: controller.signal })
      .catch((error) => {
        if (!controller.signal.aborted) reportError('poll', error)
      })
      .finally(() => {
        if (lifetime === current) {
          lifetime = undefined
          me = undefined
          startedAt = 0
        }
      })
    lifetime = current
  }

  /** Stop and start the runtime, coalescing overlapping requests. */
  async function restart(reason) {
    if (restarting) {
      restartQueued = true
      return
    }
    restarting = true
    try {
      info(
        `restart (${reason}): enabled=${isEnabled(config)}, users=${allowedUsersOf(config).length}, chats=${allowedChatsOf(config).length}`,
      )
      await stop()
      await start()
    } catch (error) {
      warn(`restart failed: ${messageOf(error)}`)
    } finally {
      restarting = false
      if (restartQueued) {
        restartQueued = false
        scheduleRestart('queued')
      }
    }
  }

  /**
   * Debounce restart requests so a settings write and a token write that arrive
   * together produce one restart.
   * @param reason - short diagnostic label.
   */
  function scheduleRestart(reason) {
    if (restartTimer !== undefined) clearTimeout(restartTimer)
    restartTimer = setTimeout(() => {
      restartTimer = undefined
      fireAndForget('restart', () => restart(reason))
    }, RESTART_DEBOUNCE_MS)
  }

  /** File types Telegram shows inline as photos. */
  const PHOTO_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }

  /**
   * Prepare a file upload body.
   * @param fields - form fields: the chat, the topic and any more (objects go as JSON).
   * @param file - `{ field, name, data, contentType }`.
   * @returns what `call` takes as `encoded`, with the fields and file the outbound extensions see.
   */
  function encodeUpload(fields, file) {
    const boundary = `----dsh-telegram-${randomUUID()}`
    const safeName = file.name.replace(/["\r\n]/gu, '_')
    const parts = Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${typeof value === 'object' ? JSON.stringify(value) : value}\r\n`)
    parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${safeName}"\r\nContent-Type: ${file.contentType ?? 'application/octet-stream'}\r\n\r\n`)
    return {
      body: Buffer.concat([
        Buffer.from(parts.join(''), 'utf8'),
        file.data,
        Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
      ]),
      contentType: `multipart/form-data; boundary=${boundary}`,
      fields,
      file,
    }
  }

  /** Upload one local file into a topic. */
  async function uploadFile(chatId, threadId, file, signal) {
    const photo = PHOTO_TYPES[extname(file.name).toLowerCase()] !== undefined && file.data.length <= 10 * 1024 * 1024
    const method = photo ? 'sendPhoto' : 'sendDocument'
    const part = { field: photo ? 'photo' : 'document', name: file.name, data: file.data, contentType: 'application/octet-stream' }
    const target = topicTarget(chatId, threadId)
    if (typeof target.direct_messages_topic_id === 'number') {
      return call(method, { chat_id: chatId }, signal, 120_000, encodeUpload({ chat_id: chatId, direct_messages_topic_id: target.direct_messages_topic_id }, part))
    }
    try {
      return await call(method, { chat_id: chatId }, signal, 120_000, encodeUpload({ chat_id: chatId, message_thread_id: threadId }, part))
    } catch (error) {
      // Bot API 10 may reject message_thread_id for private-chat topics.
      if (!/message thread not found/i.test(messageOf(error))) throw error
      return call(method, { chat_id: chatId }, signal, 120_000, encodeUpload({ chat_id: chatId, direct_messages_topic_id: threadId }, part))
    }
  }

  /**
   * Send text and files into a topic, addressed by name or thread id, and
   * record them in the bound session without starting a turn.
   */
  async function sendToTopic(request, signal = bridgeAbort.signal) {
    await stateReady
    if (lifetime === undefined) throw new Error('The Telegram bot is not running.')
    const text = typeof request?.text === 'string' ? request.text : ''
    const paths = Array.isArray(request?.files) ? request.files.map(String) : []
    if (text.trim().length === 0 && paths.length === 0) throw new Error('Nothing to send: give text or files.')
    const keys = new Set([...Object.keys(state.threads), ...Object.keys(state.topicNames ?? {})])
    const target = resolveSendTarget([...keys], state.topicNames, request?.chat, request?.topic)
    const { chatId, threadId } = target
    const files = []
    for (const path of paths) {
      if (!isAbsolute(path)) throw new Error(`File paths must be absolute: ${path}`)
      const data = await readFile(path)
      if (data.length > 50 * 1024 * 1024) throw new Error(`${path} is larger than the 50 MB bot upload limit.`)
      files.push({ path, name: basename(path), data })
    }
    const messageIds = []
    try {
      if (text.trim().length > 0) {
        for (const chunk of splitAnswerText(text.trim())) {
          const result = await sendAnswer(chatId, chunk, signal, threadId)
          if (result?.message_id === undefined) throw new Error('Telegram did not accept the message.')
          messageIds.push(result.message_id)
        }
      }
      for (const file of files) {
        const result = await uploadFile(chatId, threadId, file, signal)
        if (result?.message_id !== undefined) messageIds.push(result.message_id)
      }
    } catch (error) {
      if (isTopicGone(messageOf(error))) {
        // Do not drop the session binding here: Telegram also reports this for
        // a live topic during Bot API 10's sporadic private-topic failures.
        delete state.topicNames?.[`${chatId}:${threadId}`]
        await persistState()
        throw new Error(`Telegram topic ${target.name === undefined ? threadId : `"${target.name}"`} no longer exists.`)
      }
      throw error
    }
    let sessionId = state.threads[`${chatId}:${threadId}`]
    let recorded = false
    let recordError
    let note
    if (typeof sessionId !== 'string') {
      // A known topic without a session gets one, as /new would make, so the
      // message is recorded. The caller already resolved a known topic.
      const chat = await chatFor(chatId, threadId)
      try {
        chat.cwd = defaultWorkspaceCwd()
        await ensureAgent(chat)
        sessionId = chat.sessionId
        if (typeof sessionId === 'string' && target.name !== undefined) {
          const record = state.sessions[sessionId]
          if (record !== undefined) record.title = target.name
          await persistState()
        }
      } catch (error) {
        recordError = `no session could be opened for the topic: ${messageOf(error)}`
        reportError('topic-send-open', error)
      }
    }
    if (typeof sessionId === 'string' && sessionId !== request?.from?.sessionId) {
      try {
        const chat = await chatFor(chatId, threadId)
        const agent = ctx.get('agents')?.get(sessionId) ?? await ensureAgent(chat)
        const label = typeof request?.from?.label === 'string' && request.from.label.trim().length > 0 ? ` by ${request.from.label.trim()}` : ''
        const where = target.name === undefined ? `topic ${threadId}` : `topic "${target.name}"`
        const content = [{ type: 'text', text: `[Sent to the Telegram ${where}${label}]${text.trim().length > 0 ? `\n${text.trim()}` : ''}` }]
        const store = ctx.get('attachments')
        for (const file of files) {
          if (store === undefined) break
          const mediaType = PHOTO_TYPES[extname(file.name).toLowerCase()]
          const attachment = mediaType === undefined
            ? await store.saveFile({ data: file.data, name: file.name })
            : await store.saveImage({ data: file.data, mediaType, name: file.name })
          content.push({ type: mediaType === undefined ? 'file' : 'image', attachment })
        }
        const id = randomUUID()
        const message = { id, role: 'user', content, source: { kind: 'user', rpcId: `telegram-post:${id}` } }
        if (typeof agent?.inject === 'function') agent.inject(message)
        else if (typeof agent?.send === 'function') agent.send(message, 'next-step', false)
        else throw new Error('The bound session cannot record messages.')
        recorded = true
      } catch (error) {
        recordError = `the message was sent but not recorded: ${messageOf(error)}`
        reportError('topic-send-record', error)
      }
    }
    await publishStatus({ lastTopicSend: { threadId, topic: target.name ?? null, at: new Date().toISOString(), recorded } })
    return { chatId, threadId, topic: target.name ?? null, sessionId: sessionId ?? null, recorded, messageIds, ...(recordError === undefined ? {} : { recordError }), ...(note === undefined ? {} : { note }) }
  }

  /** Topic sending for other plugins: `ctx.get('telegramTopics').send(...)`. */
  const topicService = {
    send: (topic, text, files = [], options = {}) => sendToTopic({ topic, chat: options.chat, text, files, from: options.from }),
    topics: () => [...new Set([...Object.keys(state.threads), ...Object.keys(state.topicNames ?? {})])]
      .map((key) => {
        const split = key.lastIndexOf(':')
        return {
          chatId: Number(key.slice(0, split)),
          threadId: Number(key.slice(split + 1)),
          name: state.topicNames?.[key] ?? null,
          sessionId: state.threads[key] ?? null,
        }
      })
      .sort((left, right) => left.chatId - right.chatId || left.threadId - right.threadId),
    /**
     * Add an extension to the bridge (README, "Extensions"); call it inside
     * `ctx.effect()` so it goes with the plugin that added it.
     * @param extension - `{ name, inbound, outbound, liveDrafts, commands }`.
     * @returns the function that removes it.
     */
    extend: (extension) => extensions.add(extension),
  }
  if (typeof ctx.provide === 'function') ctx.provide('telegramTopics', topicService)

  /** Model-facing tool for sending into a topic. */
  const sendTool = {
    name: 'telegram_send',
    description: 'Send a message, and optionally files, into a Telegram topic of the DSH Telegram bot, addressed by topic name or thread id. The message appears in the topic and is recorded in the session bound to that topic, which sees it on its next turn; no turn is started. Use it to notify the user on Telegram. Fails on an unknown or ambiguous topic name.',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Topic name (case does not matter) or numeric thread id.' },
        chat: { type: 'string', description: 'Numeric chat id; only needed when several chats have a topic with this name or thread id.' },
        text: { type: 'string', description: 'Message text; Markdown is converted for Telegram.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of files to attach.' },
      },
      required: ['topic'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      if (typeof args?.topic !== 'string' && typeof args?.topic !== 'number') throw new Error('topic is required')
      const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id
      return sendToTopic({
        topic: args.topic,
        chat: args.chat,
        text: typeof args.text === 'string' ? args.text : '',
        files: Array.isArray(args.files) ? args.files : [],
        from: typeof sessionId === 'string' ? { label: `session ${sessionId}`, sessionId } : undefined,
      }, exec?.signal ?? bridgeAbort.signal)
    },
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scoped) => { scoped.tools.register(sendTool) })
  } else if (typeof ctx.get('tools')?.register === 'function') {
    ctx.effect(() => ctx.get('tools').register(sendTool), 'dsh-telegram-bot: telegram_send tool')
  }

  /** Requests written by dsh-telegram-send or any process with DSH home access. */
  const outbox = createOutbox({
    handle: (request) => sendToTopic(request),
    ready: () => lifetime !== undefined && !bridgeAbort.signal.aborted,
    onError: (error) => reportError('outbox', error),
  })
  ctx.effect(() => {
    void stateReady.then(() => outbox.start()).catch((error) => reportError('outbox', error))
    return () => outbox.stop()
  }, 'dsh-telegram-bot: outbox')

  // Record each Telegram sender on the prompt the session controller built for it.
  ctx.on('agent/pre-step', (payload, next) => principals.preStep(payload, next), { global: true })
  // Turns started outside Telegram, when `mirrorTurns` is on. These listen on
  // every session because a session resumed by the Web UI has no per-agent
  // listener from this plugin.
  ctx.on('session/event', (session, event) => {
    try {
      onMirrorEvent(session, event)
    } catch (error) {
      reportError('mirror-event', error)
    }
  }, { global: true })
  ctx.on('agent/assistant-stream', (payload) => {
    try {
      if (readLive(config.mirrorTurns, false) !== true) return
      const chat = boundChat(payload?.agent?.session?.id)
      if (chat !== undefined && chat.turnSource === 'mirror') onFrame(chat, payload.frame)
    } catch (error) {
      reportError('mirror-stream', error)
    }
  }, { global: true })
  ctx.on('settings/document-updated', (ns) => {
    if (ns === name) scheduleRestart('settings')
  })
  ctx.on('credentials/reference-updated', (ref) => {
    if (ref === tokenRefOf(config)) scheduleRestart('token')
  })

  ctx.effect(
    () => {
      void start().catch((error) => reportError('start', error))
      return () => {
        if (restartTimer !== undefined) {
          clearTimeout(restartTimer)
          restartTimer = undefined
        }
        if (startRetryTimer !== undefined) {
          clearTimeout(startRetryTimer)
          startRetryTimer = undefined
        }
        bridgeAbort.abort()
        void stop().catch((error) => reportError('stop', error))
      }
    },
    'dsh-telegram-bot: runtime',
  )
}

