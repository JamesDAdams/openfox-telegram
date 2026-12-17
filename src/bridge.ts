import { parseSettings } from './settings.js'
import { createTelegramApiClient, escapeHtml, truncateText, type TelegramApiClient } from './telegram-api.js'
import type {
  PluginContext,
  PluginHookPayload,
  TelegramCallbackQuery,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
  TelegramMessage,
  TelegramSettings,
  TelegramUpdate,
  TelegramUser,
} from './types.js'

type CallbackAction =
  | { kind: 'answer'; callId: string; answer: string; skip: boolean; display: string }
  | { kind: 'free_text'; callId: string }
  | { kind: 'confirm'; callId: string; approved: boolean; alwaysAllow: boolean; display: string }
  | { kind: 'workflow'; sessionId: string; choiceId: string; display: string }

interface PendingInteraction {
  key: string
  kind: 'question' | 'confirmation' | 'workflow'
  sessionId: string
  callId: string
  executionId?: string
  questionText?: string
  renderHtml: (inThread: boolean) => string
  sentMessages: Array<{ chatId: string; messageId: number; baseHtml: string }>
  extraReplyMessages: Array<{ chatId: string; messageId: number }>
  callbackTokens: string[]
  resolved: boolean
  questionType?: 'text' | 'confirm' | 'choice'
}

interface ChoiceOption {
  value: string
  label: string
  description?: string
}

interface WorkflowChoice {
  id: string
  label: string
  nextStepName?: string
}

const CONFIRMATION_REASON_LABELS: Record<string, string> = {
  outside_workdir: 'Accès en dehors du répertoire de travail',
  sensitive_file: 'Accès à un fichier sensible',
  both: 'Fichier sensible en dehors du répertoire de travail',
  dangerous_command: 'Commande potentiellement dangereuse',
  git_no_verify: 'Commande git avec --no-verify',
}

export class TelegramBridge {
  private readonly interactionsMap = new Map<string, PendingInteraction>()
  private readonly callbackMap = new Map<string, { interactionKey: string; action: CallbackAction }>()
  private readonly messageReplyMap = new Map<string, string>()
  private readonly activeFreeTextByChat = new Map<string, string>()
  private readonly threadUnsupportedChats = new Set<string>()
  private sessionModesCache: Record<string, boolean> | null = null
  private threadMapCache: Record<string, number> | null = null
  private nextCallbackSeq = 1

  private activeToken = ''
  private api: TelegramApiClient | null = null
  private botUser: TelegramUser | null = null
  private pollingAbort: AbortController | null = null
  private pollingRunning = false
  private configWatcher: ReturnType<typeof setInterval> | null = null
  private updateOffset: number | undefined
  private lastError: string | null = null
  private lastUnauthorizedChatId: string | null = null
  private lastDetectedGroupId: string | null = null

  constructor(
    private readonly context: PluginContext,
    private readonly createClient: (token: string) => TelegramApiClient = createTelegramApiClient,
  ) {}

  start(): void {
    this.syncConfig()
    if (!this.configWatcher) {
      this.configWatcher = setInterval(() => {
        this.syncConfig()
        this.publishStatus()
      }, 3000)
      this.configWatcher.unref()
    }
  }

  stop(): void {
    if (this.configWatcher) {
      clearInterval(this.configWatcher)
      this.configWatcher = null
    }
    this.stopPolling()
    this.publishStatus()
  }

  getSettings(): TelegramSettings {
    return parseSettings(this.context.settings())
  }

  private loadSessionModes(): Record<string, boolean> {
    if (this.sessionModesCache) return this.sessionModesCache
    const raw = this.context.storage.get('sessionModes')
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const clean: Record<string, boolean> = {}
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'boolean') clean[k] = v
          }
          this.sessionModesCache = clean
          return clean
        }
      } catch {
        // ignore invalid storage payload
      }
    }
    this.sessionModesCache = {}
    return this.sessionModesCache
  }

  private saveSessionModes(next: Record<string, boolean>): void {
    this.sessionModesCache = next
    this.context.storage.set('sessionModes', JSON.stringify(next))
  }

  isSessionEnabled(sessionId: string): boolean {
    const modes = this.loadSessionModes()
    const explicit = modes[sessionId]
    if (typeof explicit === 'boolean') return explicit
    return this.getSettings().defaultSessionMode === 'all'
  }

  setSessionEnabled(sessionId: string, enabled: boolean): boolean {
    const modes = { ...this.loadSessionModes(), [sessionId]: enabled }
    this.saveSessionModes(modes)
    this.context.publish('telegram-session-toggle', `${sessionId}:sessionTelegram`, enabled)
    return enabled
  }

  toggleSession(sessionId: string): boolean {
    return this.setSessionEnabled(sessionId, !this.isSessionEnabled(sessionId))
  }

  private loadThreadMap(): Record<string, number> {
    if (this.threadMapCache) return this.threadMapCache
    const raw = this.context.storage.get('threadMap')
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const clean: Record<string, number> = {}
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'number' && Number.isFinite(v)) clean[k] = v
          }
          this.threadMapCache = clean
          return clean
        }
      } catch {
        // ignore invalid storage payload
      }
    }
    this.threadMapCache = {}
    return this.threadMapCache
  }

  private saveThreadMap(next: Record<string, number>): void {
    this.threadMapCache = next
    this.context.storage.set('threadMap', JSON.stringify(next))
  }

  private findSessionIdByThread(chatId: string, threadId: number): string | undefined {
    const map = this.loadThreadMap()
    const prefix = `${chatId}:`
    for (const [key, tid] of Object.entries(map)) {
      if (tid === threadId && key.startsWith(prefix)) {
        return key.slice(prefix.length)
      }
    }
    return undefined
  }

  syncConfig(): void {
    const settings = this.getSettings()
    if (!settings.enabled || !settings.botToken) {
      if (this.pollingRunning || this.activeToken) {
        this.stopPolling()
        this.activeToken = ''
        this.api = null
        this.botUser = null
      }
      return
    }

    if (settings.botToken !== this.activeToken || !this.pollingRunning) {
      this.stopPolling()
      this.activeToken = settings.botToken
      this.api = this.createClient(settings.botToken)
      this.botUser = null
      this.lastError = null
      this.startPolling()
    }
  }

  getStatus() {
    const settings = this.getSettings()
    return {
      enabled: settings.enabled,
      configured: Boolean(settings.botToken) && settings.allowedChatIds.size > 0,
      hasToken: Boolean(settings.botToken),
      allowedChatCount: settings.allowedChatIds.size,
      polling: this.pollingRunning,
      botUsername: this.botUser?.username ?? null,
      pendingCount: this.unresolvedInteractions().length,
      lastError: this.lastError,
      lastUnauthorizedChatId: this.lastUnauthorizedChatId,
      lastDetectedGroupId: this.lastDetectedGroupId,
    }
  }

  async checkStatus(): Promise<{
    ok: boolean
    text: string
    statusText: string
    statusTone: 'success' | 'warning' | 'danger' | 'neutral'
    details: ReturnType<TelegramBridge['getStatus']>
  }> {
    this.syncConfig()
    const settings = this.getSettings()
    if (!settings.botToken) {
      const details = this.getStatus()
      return {
        ok: false,
        text: 'Bot Token manquant — collez le token puis cliquez sur Enregistrer',
        statusText: 'Bot Token manquant — collez le token puis cliquez sur Enregistrer',
        statusTone: 'warning',
        details,
      }
    }

    try {
      const api = this.api ?? this.createClient(settings.botToken)
      const me = await api.getMe(AbortSignal.timeout(5000))
      this.botUser = me
      this.lastError = null
      const details = this.getStatus()
      if (settings.allowedChatIds.size === 0) {
        const hint = this.lastUnauthorizedChatId
          ? `Bot @${me.username ?? me.first_name} connecté. ID détecté : ${this.lastUnauthorizedChatId}`
          : `Bot @${me.username ?? me.first_name} connecté. Envoyez /id dans votre groupe Topics et collez son ID (-100...).`
        return {
          ok: true,
          text: hint,
          statusText: hint,
          statusTone: 'warning',
          details,
        }
      }
      const hasNonGroupChat = [...settings.allowedChatIds].some((id) => Number(id) >= 0)
      if (settings.enabled && settings.useThreads && hasNonGroupChat) {
        const botName = me.username ? `@${me.username}` : (me.first_name ?? 'votre bot')
        const detectedHint = this.lastDetectedGroupId
          ? ` (groupe détecté : ${this.lastDetectedGroupId})`
          : ''
        const warnMsg = `Connecté (${botName}) · ⚠️ ID de chat privé détecté : remplacez-le par l’ID négatif (-100...) de votre Groupe avec Sujets${detectedHint}`
        return {
          ok: true,
          text: warnMsg,
          statusText: warnMsg,
          statusTone: 'warning',
          details,
        }
      }
      const msg = settings.enabled
        ? `Connecté (@${me.username ?? me.first_name}) · ${settings.allowedChatIds.size} groupe(s)`
        : `Bot @${me.username ?? me.first_name} prêt (pont désactivé)`
      return {
        ok: true,
        text: msg,
        statusText: msg,
        statusTone: settings.enabled ? 'success' : 'neutral',
        details,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastError = message
      return {
        ok: false,
        text: message,
        statusText: message,
        statusTone: 'danger',
        details: this.getStatus(),
      }
    }
  }

  async sendTestMessage(): Promise<{ success: boolean; sent: number; error?: string }> {
    this.syncConfig()
    const settings = this.getSettings()
    if (!settings.botToken) {
      return { success: false, sent: 0, error: 'Bot Token non configuré' }
    }
    if (settings.allowedChatIds.size === 0) {
      const hint = this.lastUnauthorizedChatId
        ? `Aucun Chat ID autorisé. Dernier /start reçu : ${this.lastUnauthorizedChatId}`
        : 'Aucun Chat ID autorisé. Envoyez /start à votre bot puis renseignez votre Chat ID.'
      return { success: false, sent: 0, error: hint }
    }
    const api = this.api ?? this.createClient(settings.botToken)
    let sent = 0
    for (const chatId of settings.allowedChatIds) {
      await api.sendMessage(
        chatId,
        '<b>OpenFox Telegram Bridge</b>\nConnexion opérationnelle. Vous recevrez ici les questions et demandes de confirmation.',
      )
      sent += 1
    }
    return { success: true, sent }
  }

  async handleHook(payload: PluginHookPayload): Promise<void> {
    this.syncConfig()
    const settings = this.getSettings()

    if (payload.event === 'user.question') {
      if (
        !settings.enabled ||
        !settings.notifyOnQuestions ||
        !this.api ||
        settings.allowedChatIds.size === 0 ||
        !this.isSessionEnabled(payload.sessionId)
      ) {
        return
      }
      await this.dispatchQuestion(payload, settings)
      return
    }

    if (payload.event === 'user.question.resolved') {
      const callId = typeof payload.data['callId'] === 'string' ? payload.data['callId'] : ''
      if (!callId) return
      const cancelled = payload.data['cancelled'] === true
      const statusText = cancelled ? '🚫 Question annulée dans OpenFox' : 'ℹ️ Répondu depuis OpenFox'
      await this.markResolvedExternal(`q:${callId}`, statusText)
      return
    }

    if (payload.event === 'user.confirmation') {
      if (
        !settings.enabled ||
        !settings.notifyOnConfirmations ||
        !this.api ||
        settings.allowedChatIds.size === 0 ||
        !this.isSessionEnabled(payload.sessionId)
      ) {
        return
      }
      await this.dispatchConfirmation(payload, settings)
      return
    }

    if (payload.event === 'user.confirmation.resolved') {
      const callId = typeof payload.data['callId'] === 'string' ? payload.data['callId'] : ''
      if (!callId) return
      const cancelled = payload.data['cancelled'] === true
      const approved = payload.data['approved'] === true
      const statusText = cancelled
        ? '🚫 Confirmation annulée dans OpenFox'
        : approved
          ? 'ℹ️ Autorisé depuis OpenFox'
          : 'ℹ️ Refusé depuis OpenFox'
      await this.markResolvedExternal(`c:${callId}`, statusText)
      return
    }

    if (payload.event === 'workflow.execution.changed') {
      const status = typeof payload.data['status'] === 'string' ? payload.data['status'] : ''
      const executionId = typeof payload.data['executionId'] === 'string' ? payload.data['executionId'] : ''
      const key = executionId ? `w:${executionId}` : `w:${payload.sessionId}`
      if (status === 'waiting') {
        if (
          !settings.enabled ||
          !settings.notifyOnWorkflowWait ||
          !this.api ||
          settings.allowedChatIds.size === 0 ||
          !this.isSessionEnabled(payload.sessionId)
        ) {
          return
        }
        await this.dispatchWorkflowWait(payload, key, settings)
      } else {
        await this.markResolvedExternal(key, 'ℹ️ Workflow repris depuis OpenFox')
      }
      return
    }

    if (payload.event === 'message.created') {
      if (
        !settings.enabled ||
        !settings.forwardAiMessages ||
        !this.api ||
        settings.allowedChatIds.size === 0 ||
        !this.isSessionEnabled(payload.sessionId)
      ) {
        return
      }
      await this.dispatchAiMessage(payload, settings)
    }
  }

  async processUpdate(update: TelegramUpdate): Promise<void> {
    if (update.my_chat_member) {
      const chatId = String(update.my_chat_member.chat.id)
      if (Number(chatId) < 0) {
        this.lastDetectedGroupId = chatId
      }
    }
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query)
      return
    }
    if (update.message) {
      await this.handleTextMessage(update.message)
    }
  }

  private async dispatchQuestion(payload: PluginHookPayload, settings: TelegramSettings): Promise<void> {
    const callId = typeof payload.data['callId'] === 'string' ? payload.data['callId'] : ''
    const question = typeof payload.data['question'] === 'string' ? payload.data['question'] : ''
    if (!callId || !question) return

    const key = `q:${callId}`
    if (this.interactionsMap.has(key)) return

    const rawType = payload.data['type']
    const qType: 'text' | 'confirm' | 'choice' =
      rawType === 'confirm' || rawType === 'choice' ? rawType : 'text'
    const options = normalizeOptions(payload.data['options'])
    const source = payload.data['source'] === 'script' ? 'Script' : 'Agent IA'

    const bodyLines = [escapeHtml(truncateText(question, 2800))]

    const keyboardRows: TelegramInlineKeyboardButton[][] = []
    const callbackTokens: string[] = []

    const addButton = (label: string, action: CallbackAction): TelegramInlineKeyboardButton => {
      const token = this.registerCallback(key, action)
      callbackTokens.push(token)
      return { text: truncateText(label, 48), callback_data: token }
    }

    if (qType === 'confirm') {
      keyboardRows.push([
        addButton('✅ Oui', { kind: 'answer', callId, answer: 'yes', skip: false, display: 'Oui' }),
        addButton('❌ Non', { kind: 'answer', callId, answer: 'no', skip: false, display: 'Non' }),
      ])
    } else if (qType === 'choice' && options.length > 0) {
      let hasFreeTextOption = false
      for (const opt of options) {
        const descSuffix = opt.description ? ` — ${opt.description}` : ''
        bodyLines.push(`• <b>${escapeHtml(opt.label)}</b>${escapeHtml(truncateText(descSuffix, 160))}`)
        if (isFreeTextChoiceOption(opt.label, opt.value)) {
          hasFreeTextOption = true
          keyboardRows.push([
            addButton(`✍️ ${opt.label}`, {
              kind: 'free_text',
              callId,
            }),
          ])
        } else {
          keyboardRows.push([
            addButton(opt.label, {
              kind: 'answer',
              callId,
              answer: opt.value,
              skip: false,
              display: opt.label,
            }),
          ])
        }
      }
      if (!hasFreeTextOption) {
        keyboardRows.push([
          addButton('✍️ Autre réponse', {
            kind: 'free_text',
            callId,
          }),
        ])
      }
      bodyLines.push('', '<i>Cliquez sur une option ou répondez directement par texte.</i>')
    } else {
      bodyLines.push('', '<i>Répondez à ce message sur Telegram pour envoyer votre réponse.</i>')
    }

    keyboardRows.push([
      addButton('⏭️ Ignorer', { kind: 'answer', callId, answer: '', skip: true, display: 'Ignoré' }),
    ])

    const renderHtml = (inThread: boolean) => {
      const headerLines = inThread
        ? [`❓ <b>Question (${escapeHtml(source)})</b>`, '']
        : [`❓ <b>Question (${escapeHtml(source)})</b>`, this.formatHeader(payload.sessionId), '']
      return [...headerLines, ...bodyLines].join('\n')
    }

    await this.broadcastInteraction(
      {
        key,
        kind: 'question',
        sessionId: payload.sessionId,
        callId,
        questionText: question,
        renderHtml,
        sentMessages: [],
        extraReplyMessages: [],
        callbackTokens,
        resolved: false,
        questionType: qType,
      },
      { inline_keyboard: keyboardRows },
      settings,
    )
  }

  private async dispatchConfirmation(payload: PluginHookPayload, settings: TelegramSettings): Promise<void> {
    const callId = typeof payload.data['callId'] === 'string' ? payload.data['callId'] : ''
    const tool = typeof payload.data['tool'] === 'string' ? payload.data['tool'] : 'outil'
    const reason = typeof payload.data['reason'] === 'string' ? payload.data['reason'] : 'outside_workdir'
    const paths = Array.isArray(payload.data['paths'])
      ? payload.data['paths'].filter((p): p is string => typeof p === 'string')
      : []
    if (!callId) return

    const key = `c:${callId}`
    if (this.interactionsMap.has(key)) return

    const reasonLabel = CONFIRMATION_REASON_LABELS[reason] ?? reason
    const pathPreview = paths.length > 0 ? paths.map((p) => `<code>${escapeHtml(truncateText(p, 400))}</code>`).join('\n') : '—'

    const renderHtml = (inThread: boolean) =>
      [
        '🔐 <b>Confirmation requise</b>',
        ...(inThread ? [] : [this.formatHeader(payload.sessionId)]),
        `<b>Outil :</b> <code>${escapeHtml(tool)}</code>`,
        `<b>Motif :</b> ${escapeHtml(reasonLabel)}`,
        `<b>Cible :</b>\n${pathPreview}`,
      ].join('\n')

    const callbackTokens: string[] = []
    const addButton = (label: string, action: CallbackAction): TelegramInlineKeyboardButton => {
      const token = this.registerCallback(key, action)
      callbackTokens.push(token)
      return { text: label, callback_data: token }
    }

    const row1: TelegramInlineKeyboardButton[] = [
      addButton('✅ Autoriser', {
        kind: 'confirm',
        callId,
        approved: true,
        alwaysAllow: false,
        display: 'Autorisé',
      }),
      addButton('❌ Refuser', {
        kind: 'confirm',
        callId,
        approved: false,
        alwaysAllow: false,
        display: 'Refusé',
      }),
    ]
    const rows: TelegramInlineKeyboardButton[][] = [row1]
    if (reason !== 'git_no_verify') {
      rows.push([
        addButton('🔓 Toujours autoriser (session)', {
          kind: 'confirm',
          callId,
          approved: true,
          alwaysAllow: true,
          display: 'Toujours autorisé (session)',
        }),
      ])
    }

    await this.broadcastInteraction(
      {
        key,
        kind: 'confirmation',
        sessionId: payload.sessionId,
        callId,
        renderHtml,
        sentMessages: [],
        extraReplyMessages: [],
        callbackTokens,
        resolved: false,
      },
      { inline_keyboard: rows },
      settings,
    )
  }

  private async dispatchWorkflowWait(
    payload: PluginHookPayload,
    key: string,
    settings: TelegramSettings,
  ): Promise<void> {
    const existing = this.interactionsMap.get(key)
    if (existing && !existing.resolved) return

    const executionId = typeof payload.data['executionId'] === 'string' ? payload.data['executionId'] : ''
    const workflowName = typeof payload.data['workflowName'] === 'string' ? payload.data['workflowName'] : 'Workflow'
    const stepName = typeof payload.data['currentStepName'] === 'string' ? payload.data['currentStepName'] : 'Étape utilisateur'
    const rawChoices = Array.isArray(payload.data['pendingChoices']) ? payload.data['pendingChoices'] : []
    const choices: WorkflowChoice[] = rawChoices
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
      .map((c) => ({
        id: typeof c['id'] === 'string' ? c['id'] : 'continue',
        label: typeof c['label'] === 'string' ? c['label'] : 'Continuer',
        ...(typeof c['nextStepName'] === 'string' ? { nextStepName: c['nextStepName'] } : {}),
      }))

    const effectiveChoices: WorkflowChoice[] =
      choices.length > 0 ? choices : [{ id: 'continue', label: 'Continuer' }]

    const renderHtml = (inThread: boolean) =>
      [
        '⏸️ <b>Workflow en attente de validation</b>',
        ...(inThread ? [] : [this.formatHeader(payload.sessionId)]),
        `<b>Workflow :</b> ${escapeHtml(workflowName)}`,
        `<b>Étape :</b> ${escapeHtml(stepName)}`,
      ].join('\n')

    const callbackTokens: string[] = []
    const keyboardRows: TelegramInlineKeyboardButton[][] = effectiveChoices.map((choice) => {
      const token = this.registerCallback(key, {
        kind: 'workflow',
        sessionId: payload.sessionId,
        choiceId: choice.id,
        display: choice.label,
      })
      callbackTokens.push(token)
      const label = choice.nextStepName ? `${choice.label} → ${choice.nextStepName}` : choice.label
      return [{ text: truncateText(label, 48), callback_data: token }]
    })

    await this.broadcastInteraction(
      {
        key,
        kind: 'workflow',
        sessionId: payload.sessionId,
        callId: executionId || payload.sessionId,
        ...(executionId ? { executionId } : {}),
        renderHtml,
        sentMessages: [],
        extraReplyMessages: [],
        callbackTokens,
        resolved: false,
      },
      { inline_keyboard: keyboardRows },
      settings,
    )
  }

  private async broadcastInteraction(
    entry: PendingInteraction,
    replyMarkup: TelegramInlineKeyboardMarkup,
    settings: TelegramSettings,
  ): Promise<void> {
    if (!this.api) return
    this.interactionsMap.set(entry.key, entry)

    for (const chatId of settings.allowedChatIds) {
      try {
        const sent = await this.sendToSessionChat(
          chatId,
          entry.sessionId,
          entry.renderHtml,
          { parseMode: 'HTML', replyMarkup },
          settings,
        )
        entry.sentMessages.push({ chatId, messageId: sent.message.message_id, baseHtml: sent.html })
        this.messageReplyMap.set(`${chatId}:${sent.message.message_id}`, entry.key)
      } catch (error) {
        this.context.logger.warn('Failed to send Telegram prompt', {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    this.publishStatus()
  }

  private async dispatchAiMessage(payload: PluginHookPayload, settings: TelegramSettings): Promise<void> {
    if (!this.api) return
    if (payload.data['role'] !== 'assistant') return
    if (payload.data['isSubAgent'] === true) return
    if (payload.data['isSystemGenerated'] === true) return

    const text = extractMessageText(payload.data)
    if (!text) return

    const chunks = splitMessageChunks(text, 3500)
    for (const chatId of settings.allowedChatIds) {
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]!
        try {
          await this.sendToSessionChat(
            chatId,
            payload.sessionId,
            (inThread) => {
              const prefix = i === 0 && !inThread ? `${this.formatHeader(payload.sessionId)}\n\n` : ''
              return `${prefix}${escapeHtml(chunk)}`
            },
            { parseMode: 'HTML' },
            settings,
          )
        } catch (error) {
          this.context.logger.warn('Failed to forward AI message to Telegram', {
            chatId,
            sessionId: payload.sessionId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
  }

  private async ensureThreadId(
    chatId: string,
    sessionId: string,
    settings: TelegramSettings,
  ): Promise<number | undefined> {
    if (!this.api || !settings.useThreads) return undefined
    const mapKey = `${chatId}:${sessionId}`
    const map = this.loadThreadMap()
    const existing = map[mapKey]
    if (existing !== undefined) return existing
    if (this.threadUnsupportedChats.has(chatId)) return undefined

    const numericChatId = Number(chatId)
    const isGroup = Number.isFinite(numericChatId) && numericChatId < 0
    if (!isGroup) {
      return undefined
    }

    const topicName = this.formatTopicTitle(sessionId)
    try {
      const topic = await this.api.createForumTopic(chatId, topicName)
      const nextMap = { ...this.loadThreadMap(), [mapKey]: topic.message_thread_id }
      this.saveThreadMap(nextMap)
      return topic.message_thread_id
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (/not a forum|not enough rights|can't create|forbidden|chat not found|topics/i.test(msg)) {
        this.threadUnsupportedChats.add(chatId)
      }
      this.context.logger.debug('Telegram createForumTopic fallback to main chat', {
        chatId,
        sessionId,
        error: msg,
      })
      return undefined
    }
  }

  private async sendToSessionChat(
    chatId: string,
    sessionId: string,
    renderHtml: (inThread: boolean) => string,
    options: {
      parseMode?: 'HTML'
      replyMarkup?: TelegramInlineKeyboardMarkup
      replyToMessageId?: number
    },
    settings: TelegramSettings,
  ): Promise<{ message: TelegramMessage; threadId?: number; html: string }> {
    const api = this.api!
    const threadId = await this.ensureThreadId(chatId, sessionId, settings)
    const html = renderHtml(threadId !== undefined)
    try {
      const message = await api.sendMessage(chatId, html, {
        ...options,
        ...(threadId !== undefined ? { messageThreadId: threadId } : {}),
      })
      return { message, html, ...(threadId !== undefined ? { threadId } : {}) }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error)
      if (threadId !== undefined && /thread not found|TOPIC_DELETED|TOPIC_ID_INVALID/i.test(errMsg)) {
        const nextMap = { ...this.loadThreadMap() }
        delete nextMap[`${chatId}:${sessionId}`]
        this.saveThreadMap(nextMap)
        const fallbackHtml = renderHtml(false)
        const fallbackMessage = await api.sendMessage(chatId, fallbackHtml, options)
        return { message: fallbackMessage, html: fallbackHtml }
      }
      throw error
    }
  }

  private async handleCallbackQuery(query: TelegramCallbackQuery): Promise<void> {
    const api = this.api
    if (!api) return

    const chatId = query.message ? String(query.message.chat.id) : String(query.from.id)
    const settings = this.getSettings()
    if (!settings.allowedChatIds.has(chatId)) {
      await api.answerCallbackQuery(query.id, 'Chat non autorisé').catch(() => {})
      return
    }

    const token = query.data ?? ''
    const mapped = this.callbackMap.get(token)
    if (!mapped) {
      await api.answerCallbackQuery(query.id, 'Demande expirée ou déjà traitée').catch(() => {})
      return
    }

    const entry = this.interactionsMap.get(mapped.interactionKey)
    if (!entry || entry.resolved) {
      await api.answerCallbackQuery(query.id, 'Déjà résolu').catch(() => {})
      return
    }

    if (mapped.action.kind === 'free_text') {
      this.activeFreeTextByChat.set(chatId, entry.key)
      await api.answerCallbackQuery(query.id, 'Écrivez votre réponse').catch(() => {})
      const preview = entry.questionText ? `\n<i>${escapeHtml(truncateText(entry.questionText, 160))}</i>` : ''
      try {
        const promptMsg = await api.sendMessage(
          chatId,
          `✍️ <b>Écrivez votre réponse</b> ci-dessous :${preview}`,
          {
            parseMode: 'HTML',
            replyMarkup: {
              force_reply: true,
              selective: true,
              input_field_placeholder: 'Votre réponse…',
            },
            ...(query.message ? { replyToMessageId: query.message.message_id } : {}),
            ...(query.message?.message_thread_id !== undefined
              ? { messageThreadId: query.message.message_thread_id }
              : {}),
          },
        )
        entry.extraReplyMessages.push({ chatId, messageId: promptMsg.message_id })
        this.messageReplyMap.set(`${chatId}:${promptMsg.message_id}`, entry.key)
      } catch (error) {
        this.context.logger.warn('Failed to send ForceReply prompt', {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    const interactions = this.context.interactions
    if (!interactions) {
      await api.answerCallbackQuery(query.id, 'Pont interactions indisponible').catch(() => {})
      return
    }

    entry.resolved = true
    let ok = false
    if (mapped.action.kind === 'answer') {
      ok = interactions.answerQuestion(mapped.action.callId, mapped.action.answer, mapped.action.skip)
    } else if (mapped.action.kind === 'confirm') {
      ok = interactions.confirmPath(mapped.action.callId, mapped.action.approved, mapped.action.alwaysAllow)
    } else if (mapped.action.kind === 'workflow') {
      ok = interactions.resumeWorkflow(mapped.action.sessionId, mapped.action.choiceId)
    }

    if (!ok) {
      entry.resolved = false
      await api.answerCallbackQuery(query.id, 'Interaction introuvable ou déjà terminée').catch(() => {})
      await this.finalizeEntryMessages(entry, 'ℹ️ Interaction déjà terminée dans OpenFox')
      return
    }

    const statusLine =
      mapped.action.kind === 'confirm' && !mapped.action.approved
        ? `❌ ${mapped.action.display} via Telegram`
        : `✅ ${mapped.action.display} via Telegram`
    await api.answerCallbackQuery(query.id, mapped.action.display).catch(() => {})
    await this.finalizeEntryMessages(entry, statusLine)
  }

  private async sendSafeReply(
    chatId: string,
    html: string,
    replyToMessageId?: number,
    threadId?: number,
  ): Promise<void> {
    const api = this.api
    if (!api) return
    const effectiveThreadId = threadId !== undefined && threadId > 1 ? threadId : undefined
    try {
      await api.sendMessage(chatId, html, {
        parseMode: 'HTML',
        ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
        ...(effectiveThreadId !== undefined ? { messageThreadId: effectiveThreadId } : {}),
      })
    } catch {
      await api.sendMessage(chatId, html, { parseMode: 'HTML' }).catch((error) => {
        this.context.logger.warn('Failed to send Telegram reply', {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }
  }

  private async handleTextMessage(message: TelegramMessage): Promise<void> {
    const api = this.api
    if (!api) return

    if (message.migrate_to_chat_id !== undefined && Number(message.migrate_to_chat_id) < 0) {
      this.lastDetectedGroupId = String(message.migrate_to_chat_id)
    }
    const chatId = String(message.chat.id)
    if (Number(chatId) < 0) {
      this.lastDetectedGroupId = chatId
    }

    if (typeof message.text !== 'string') return

    const threadId = message.message_thread_id
    const text = message.text.trim()
    const command = (text.split(/\s+/)[0] ?? '').split('@')[0]!.toLowerCase()
    const settings = this.getSettings()

    if (command === '/start' || command === '/id') {
      if (!settings.allowedChatIds.has(chatId)) {
        this.lastUnauthorizedChatId = chatId
      }
      await this.sendSafeReply(
        chatId,
        `🆔 ID de ce chat : <code>${escapeHtml(chatId)}</code>\nAjoutez cet ID dans OpenFox → Plugins → Telegram Bridge → IDs des groupes autorisés.`,
        message.message_id,
        threadId,
      )
      return
    }

    if (!settings.allowedChatIds.has(chatId)) {
      this.lastUnauthorizedChatId = chatId
      return
    }

    if (command === '/pending') {
      const pending = this.unresolvedInteractions()
      const reply =
        pending.length === 0
          ? 'Aucune interaction en attente.'
          : `${pending.length} interaction(s) en attente. Utilisez les boutons ou répondez directement au message concerné.`
      await this.sendSafeReply(chatId, reply, message.message_id, threadId)
      return
    }

    let target: PendingInteraction | undefined
    if (message.reply_to_message) {
      const lookupKey = this.messageReplyMap.get(`${chatId}:${message.reply_to_message.message_id}`)
      if (lookupKey) {
        const found = this.interactionsMap.get(lookupKey)
        if (found && !found.resolved) target = found
      }
    }

    if (!target) {
      const activeKey = this.activeFreeTextByChat.get(chatId)
      if (activeKey) {
        const found = this.interactionsMap.get(activeKey)
        if (found && !found.resolved) target = found
      }
    }

    if (!target && threadId !== undefined) {
      const threadSessionId = this.findSessionIdByThread(chatId, threadId)
      if (threadSessionId) {
        const threadQuestions = this.unresolvedInteractions().filter(
          (item) => item.kind === 'question' && item.sessionId === threadSessionId,
        )
        if (threadQuestions.length === 1) {
          target = threadQuestions[0]
        }
      }
    }

    if (!target) {
      const openQuestions = this.unresolvedInteractions().filter((item) => item.kind === 'question')
      if (openQuestions.length === 1) {
        target = openQuestions[0]
      } else if (openQuestions.length > 1) {
        await this.sendSafeReply(
          chatId,
          '⚠️ Plusieurs questions sont en attente. Répondez directement (Reply) au message de la question ciblée.',
          message.message_id,
          threadId,
        )
        return
      } else {
        const hasButtonsOnly = this.unresolvedInteractions().length > 0
        await this.sendSafeReply(
          chatId,
          hasButtonsOnly
            ? 'Utilisez les boutons inline du message pour valider ou choisir une option.'
            : 'Aucune question en attente actuellement.',
          message.message_id,
          threadId,
        )
        return
      }
    }

    if (!target) return

    if (target.kind !== 'question') {
      await this.sendSafeReply(
        chatId,
        'Utilisez les boutons inline du message pour répondre à cette demande.',
        message.message_id,
        threadId,
      )
      return
    }

    const interactions = this.context.interactions
    if (!interactions) return

    target.resolved = true
    const ok = interactions.answerQuestion(target.callId, text, false)
    if (!ok) {
      target.resolved = false
      await this.sendSafeReply(chatId, 'ℹ️ Cette question est déjà clôturée dans OpenFox.', message.message_id, threadId)
      await this.finalizeEntryMessages(target, 'ℹ️ Question déjà clôturée')
      return
    }

    await this.sendSafeReply(chatId, '✅ Réponse transmise à OpenFox.', message.message_id, threadId)
    await this.finalizeEntryMessages(target, `✅ Répondu via Telegram : ${truncateText(text, 200)}`)
  }

  private async markResolvedExternal(key: string, statusLine: string): Promise<void> {
    const entry = this.interactionsMap.get(key)
    if (!entry || entry.resolved) return
    entry.resolved = true
    await this.finalizeEntryMessages(entry, statusLine)
  }

  private async finalizeEntryMessages(entry: PendingInteraction, statusLine: string): Promise<void> {
    for (const token of entry.callbackTokens) {
      this.callbackMap.delete(token)
    }
    for (const [chatId, activeKey] of this.activeFreeTextByChat.entries()) {
      if (activeKey === entry.key) {
        this.activeFreeTextByChat.delete(chatId)
      }
    }
    for (const extra of entry.extraReplyMessages) {
      this.messageReplyMap.delete(`${extra.chatId}:${extra.messageId}`)
    }
    if (this.api) {
      for (const msg of entry.sentMessages) {
        this.messageReplyMap.delete(`${msg.chatId}:${msg.messageId}`)
        const finalHtml = `${msg.baseHtml}\n\n<i>${escapeHtml(statusLine)}</i>`
        await this.api
          .editMessageText(msg.chatId, msg.messageId, truncateText(finalHtml, 4096), {
            parseMode: 'HTML',
            replyMarkup: { inline_keyboard: [] },
          })
          .catch((error) => {
            this.context.logger.debug('Telegram editMessageText skipped', {
              error: error instanceof Error ? error.message : String(error),
            })
          })
      }
    }
    this.interactionsMap.delete(entry.key)
    this.publishStatus()
  }

  private registerCallback(interactionKey: string, action: CallbackAction): string {
    const token = `cb:${(this.nextCallbackSeq++).toString(36)}`
    this.callbackMap.set(token, { interactionKey, action })
    return token
  }

  private unresolvedInteractions(): PendingInteraction[] {
    return [...this.interactionsMap.values()].filter((item) => !item.resolved)
  }

  private formatHeader(sessionId: string): string {
    const summary = this.context.interactions?.getSessionSummary(sessionId)
    if (!summary) return `<b>Session :</b> <code>${escapeHtml(sessionId.slice(0, 8))}</code>`
    const projectPart = summary.projectName ? `<b>Projet :</b> ${escapeHtml(summary.projectName)}\n` : ''
    return `${projectPart}<b>Session :</b> ${escapeHtml(summary.title)}`
  }

  private formatTopicTitle(sessionId: string): string {
    const summary = this.context.interactions?.getSessionSummary(sessionId)
    if (!summary) return `OpenFox ${sessionId.slice(0, 8)}`
    const base = summary.projectName ? `${summary.projectName} — ${summary.title}` : summary.title
    return truncateText(base, 128)
  }

  private startPolling(): void {
    if (this.pollingRunning || !this.api) return
    const controller = new AbortController()
    this.pollingAbort = controller
    this.pollingRunning = true
    const api = this.api

    void (async () => {
      try {
        this.botUser = await api.getMe(controller.signal)
        this.lastError = null
      } catch (error) {
        if (!controller.signal.aborted) {
          this.lastError = error instanceof Error ? error.message : String(error)
        }
      }
      this.publishStatus()

      let backoffMs = 1000
      while (!controller.signal.aborted) {
        try {
          const updates = await api.getUpdates(this.updateOffset, 25, controller.signal)
          backoffMs = 1000
          this.lastError = null
          for (const update of updates) {
            this.updateOffset = update.update_id + 1
            await this.processUpdate(update)
          }
          if (updates.length === 0) {
            await sleep(100, controller.signal)
          }
        } catch (error) {
          if (controller.signal.aborted) break
          this.lastError = error instanceof Error ? error.message : String(error)
          this.context.logger.warn('Telegram polling error', { error: this.lastError })
          await sleep(backoffMs, controller.signal)
          backoffMs = Math.min(30000, backoffMs * 2)
        }
      }
    })().finally(() => {
      if (this.pollingAbort === controller) {
        this.pollingRunning = false
        this.pollingAbort = null
      }
    })
  }

  private stopPolling(): void {
    if (this.pollingAbort) {
      this.pollingAbort.abort()
      this.pollingAbort = null
    }
    this.pollingRunning = false
  }

  private publishStatus(): void {
    const s = this.getStatus()
    this.context.publish(
      'telegram-panel',
      'stateText',
      s.enabled ? (s.polling ? 'Actif (polling)' : 'En attente de configuration') : 'Désactivé',
    )
    this.context.publish('telegram-panel', 'botText', s.botUsername ? `@${s.botUsername}` : 'Non connecté')
    this.context.publish('telegram-panel', 'pendingText', String(s.pendingCount))
  }
}

function extractMessageText(data: Record<string, unknown>): string {
  if (typeof data['text'] === 'string') {
    return data['text'].trim()
  }
  if (Array.isArray(data['segments'])) {
    return data['segments']
      .filter(
        (seg): seg is { type: string; content: string } =>
          Boolean(seg && typeof seg === 'object') &&
          (seg as { type?: unknown }).type === 'text' &&
          typeof (seg as { content?: unknown }).content === 'string',
      )
      .map((seg) => seg.content.trim())
      .filter((part) => part.length > 0)
      .join('\n\n')
  }
  return ''
}

function splitMessageChunks(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text]
  const chunks: string[] = []
  let remaining = text
  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf('\n', maxLen)
    if (splitIdx < Math.floor(maxLen * 0.5)) {
      splitIdx = remaining.lastIndexOf(' ', maxLen)
    }
    if (splitIdx <= 0) {
      splitIdx = maxLen
    }
    chunks.push(remaining.slice(0, splitIdx).trim())
    remaining = remaining.slice(splitIdx).trimStart()
  }
  if (remaining.length > 0) chunks.push(remaining)
  return chunks
}

function isFreeTextChoiceOption(label: string, value: string): boolean {
  const normalize = (s: string) =>
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ')

  const pattern = /^(autre(\s+chose)?|other(\s+option)?|something\s+else|custom(\s+answer|\s+response|\s+input)?|reponse\s+libre|saisir(\s+une\s+reponse)?|preciser)$/
  return pattern.test(normalize(label)) || pattern.test(normalize(value))
}

function normalizeOptions(raw: unknown): ChoiceOption[] {
  if (!Array.isArray(raw)) return []
  const result: ChoiceOption[] = []
  for (const entry of raw) {
    if (typeof entry === 'string') {
      result.push({ value: entry, label: entry })
    } else if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>
      const label = typeof obj['label'] === 'string' ? obj['label'] : typeof obj['value'] === 'string' ? obj['value'] : ''
      const value = typeof obj['value'] === 'string' ? obj['value'] : label
      if (label) {
        result.push({
          value,
          label,
          ...(typeof obj['description'] === 'string' ? { description: obj['description'] } : {}),
        })
      }
    }
  }
  return result
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })
}
