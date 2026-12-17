import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TelegramBridge } from './bridge.js'
import { parseAllowedChatIds, parseSettings } from './settings.js'
import { escapeHtml, truncateText, type TelegramApiClient } from './telegram-api.js'
import { register, deactivate } from './index.js'
import type {
  PluginContext,
  PluginHookPayload,
  PluginRegistry,
  PluginRpcHandler,
  PluginSettingValue,
  TelegramInlineKeyboardMarkup,
  TelegramReplyMarkup,
  TelegramUpdate,
} from './types.js'

function createMockTelegramApi() {
  let msgSeq = 100
  let threadSeq = 500
  const sent: Array<{
    chatId: string
    messageId: number
    text: string
    replyMarkup?: TelegramReplyMarkup
    replyToMessageId?: number
    messageThreadId?: number
  }> = []
  const topics: Array<{ chatId: string; name: string; threadId: number }> = []
  const edits: Array<{
    chatId: string
    messageId: number
    text: string
    replyMarkup?: TelegramInlineKeyboardMarkup
  }> = []
  const callbackAnswers: Array<{ id: string; text?: string }> = []

  const api: TelegramApiClient = {
    getMe: vi.fn(async () => ({ id: 999, is_bot: true, username: 'openfox_test_bot', first_name: 'OpenFox' })),
    getUpdates: vi.fn(
      (_offset, _timeout, signal) =>
        new Promise<TelegramUpdate[]>((resolve) => {
          if (signal?.aborted) {
            resolve([])
            return
          }
          signal?.addEventListener('abort', () => resolve([]), { once: true })
        }),
    ),
    sendMessage: vi.fn(async (chatId, text, options) => {
      const messageId = msgSeq++
      sent.push({
        chatId,
        messageId,
        text,
        ...(options?.replyMarkup ? { replyMarkup: options.replyMarkup } : {}),
        ...(options?.replyToMessageId !== undefined ? { replyToMessageId: options.replyToMessageId } : {}),
        ...(options?.messageThreadId !== undefined ? { messageThreadId: options.messageThreadId } : {}),
      })
      return {
        message_id: messageId,
        ...(options?.messageThreadId !== undefined ? { message_thread_id: options.messageThreadId } : {}),
        chat: { id: Number(chatId), type: Number(chatId) < 0 ? 'supergroup' : 'private' },
        text,
      }
    }),
    createForumTopic: vi.fn(async (chatId, name) => {
      const threadId = threadSeq++
      topics.push({ chatId, name, threadId })
      return { message_thread_id: threadId, name }
    }),
    editMessageText: vi.fn(async (chatId, messageId, text, options) => {
      edits.push({
        chatId,
        messageId,
        text,
        ...(options?.replyMarkup ? { replyMarkup: options.replyMarkup } : {}),
      })
    }),
    answerCallbackQuery: vi.fn(async (id, text) => {
      callbackAnswers.push({ id, ...(text ? { text } : {}) })
    }),
  }

  return { api, sent, topics, edits, callbackAnswers }
}

function createMockContext(initialSettings: Record<string, PluginSettingValue> = {}) {
  let settings = { ...initialSettings }
  const storageMap = new Map<string, PluginSettingValue>()
  const answerQuestion = vi.fn(() => true)
  const confirmPath = vi.fn(() => true)
  const resumeWorkflow = vi.fn(() => true)
  const getSessionSummary = vi.fn((sessionId: string) => ({
    sessionId,
    title: `Session ${sessionId}`,
    workdir: '/repo',
    projectId: 'proj-1',
    projectName: 'MyApp',
  }))

  const context: PluginContext = {
    id: 'openfox-telegram',
    version: '1.0.0',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {
      get: (key) => storageMap.get(key),
      set: (key, value) => {
        storageMap.set(key, value)
      },
    },
    interactions: { answerQuestion, confirmPath, resumeWorkflow, getSessionSummary },
    settings: () => settings,
    notify: vi.fn(),
    publish: vi.fn(),
  }

  return {
    context,
    storageMap,
    answerQuestion,
    confirmPath,
    resumeWorkflow,
    setSettings(next: Record<string, PluginSettingValue>) {
      settings = { ...next }
    },
  }
}

function hookPayload(
  event: PluginHookPayload['event'],
  data: Record<string, unknown>,
  sessionId = 'sess-1',
): PluginHookPayload {
  return {
    event,
    sessionId,
    timestamp: new Date().toISOString(),
    data,
  }
}

describe('TelegramBridge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('parses settings and allowed chat IDs safely', () => {
    const ids = parseAllowedChatIds(' 12345 , -987654 , invalid , 42 ')
    expect([...ids]).toEqual(['12345', '-987654', '42'])

    const parsed = parseSettings({
      enabled: true,
      botToken: ' 123:abc ',
      allowedChatIds: '12345',
      notifyOnQuestions: false,
    })
    expect(parsed.enabled).toBe(true)
    expect(parsed.botToken).toBe('123:abc')
    expect([...parsed.allowedChatIds]).toEqual(['12345'])
    expect(parsed.notifyOnQuestions).toBe(false)
    expect(parsed.notifyOnConfirmations).toBe(true)
    expect(parsed.notifyOnWorkflowWait).toBe(true)
  })

  it('escapes HTML and truncates long text cleanly', () => {
    expect(escapeHtml('<script>&"')).toBe('&lt;script&gt;&amp;"')
    expect(truncateText('abcdef', 4)).toBe('abc…')
  })

  it('forwards confirm and choice ask_user questions with compact callback_data and resolves on button click', async () => {
    const mockApi = createMockTelegramApi()
    const mockCtx = createMockContext({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '111',
    })
    const bridge = new TelegramBridge(mockCtx.context, () => mockApi.api)
    bridge.syncConfig()

    await bridge.handleHook(
      hookPayload('user.question', {
        callId: 'call-choice-1',
        question: 'Which DB <engine>?',
        type: 'choice',
        options: [
          { value: 'pg', label: 'PostgreSQL', description: 'Recommended' },
          { value: 'sqlite', label: 'SQLite' },
        ],
      }),
    )

    expect(mockApi.sent).toHaveLength(1)
    const msg = mockApi.sent[0]!
    expect(msg.text).toContain('MyApp')
    expect(msg.text).toContain('Session sess-1')
    expect(msg.text).toContain('Which DB &lt;engine&gt;?')

    const buttons = msg.replyMarkup && 'inline_keyboard' in msg.replyMarkup ? msg.replyMarkup.inline_keyboard.flat() : []
    expect(buttons.map((b) => b.text)).toEqual(['PostgreSQL', 'SQLite', '✍️ Autre réponse', '⏭️ Ignorer'])
    for (const b of buttons) {
      expect(Buffer.byteLength(b.callback_data ?? '', 'utf8')).toBeLessThanOrEqual(64)
    }

    await bridge.processUpdate({
      update_id: 1,
      callback_query: {
        id: 'cbq-1',
        from: { id: 111 },
        message: { message_id: msg.messageId, chat: { id: 111, type: 'private' } },
        data: buttons[0]!.callback_data!,
      },
    })

    expect(mockCtx.answerQuestion).toHaveBeenCalledWith('call-choice-1', 'pg', false)
    expect(mockApi.callbackAnswers).toEqual([{ id: 'cbq-1', text: 'PostgreSQL' }])
    expect(mockApi.edits).toHaveLength(1)
    expect(mockApi.edits[0]!.text).toContain('✅ PostgreSQL via Telegram')
    expect(mockApi.edits[0]!.replyMarkup).toEqual({ inline_keyboard: [] })

    bridge.stop()
  })

  it('prompts for free text instead of submitting "Autre chose" when clicking an "other/autre chose" choice option', async () => {
    const mockApi = createMockTelegramApi()
    const mockCtx = createMockContext({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '111',
    })
    const bridge = new TelegramBridge(mockCtx.context, () => mockApi.api)
    bridge.syncConfig()

    await bridge.handleHook(
      hookPayload('user.question', {
        callId: 'call-other-1',
        question: 'Quel framework ?',
        type: 'choice',
        options: [
          { value: 'react', label: 'React' },
          { value: 'Autre chose', label: 'Autre chose' },
        ],
      }),
    )

    const msg = mockApi.sent[0]!
    const buttons = msg.replyMarkup && 'inline_keyboard' in msg.replyMarkup ? msg.replyMarkup.inline_keyboard.flat() : []
    expect(buttons.map((b) => b.text)).toEqual(['React', '✍️ Autre chose', '⏭️ Ignorer'])

    const otherBtn = buttons.find((b) => b.text.includes('Autre chose'))!
    await bridge.processUpdate({
      update_id: 20,
      callback_query: {
        id: 'cbq-other',
        from: { id: 111 },
        message: { message_id: msg.messageId, chat: { id: 111, type: 'private' } },
        data: otherBtn.callback_data!,
      },
    })

    expect(mockCtx.answerQuestion).not.toHaveBeenCalled()
    expect(mockApi.edits).toHaveLength(0)
    expect(mockApi.sent).toHaveLength(2)
    const promptMsg = mockApi.sent[1]!
    expect(promptMsg.text).toContain('Écrivez votre réponse')
    expect(promptMsg.replyMarkup).toMatchObject({ force_reply: true, selective: true })

    await bridge.processUpdate({
      update_id: 21,
      message: {
        message_id: 50,
        chat: { id: 111, type: 'private' },
        text: 'SvelteKit',
      },
    })

    expect(mockCtx.answerQuestion).toHaveBeenCalledWith('call-other-1', 'SvelteKit', false)
    expect(mockApi.edits).toHaveLength(1)
    expect(mockApi.edits[0]!.text).toContain('✅ Répondu via Telegram : SvelteKit')

    bridge.stop()
  })

  it('forwards security confirmations, omits Always Allow for git_no_verify, and handles decisions', async () => {
    const mockApi = createMockTelegramApi()
    const mockCtx = createMockContext({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '111',
    })
    const bridge = new TelegramBridge(mockCtx.context, () => mockApi.api)
    bridge.syncConfig()

    await bridge.handleHook(
      hookPayload('user.confirmation', {
        callId: 'conf-outside',
        tool: 'read_file',
        paths: ['/etc/hosts'],
        reason: 'outside_workdir',
      }),
    )
    await bridge.handleHook(
      hookPayload('user.confirmation', {
        callId: 'conf-noverify',
        tool: 'bash',
        paths: ['git commit --no-verify'],
        reason: 'git_no_verify',
      }),
    )

    expect(mockApi.sent).toHaveLength(2)
    const outsideBtns =
      mockApi.sent[0]!.replyMarkup && 'inline_keyboard' in mockApi.sent[0]!.replyMarkup
        ? mockApi.sent[0]!.replyMarkup.inline_keyboard.flat()
        : []
    const noVerifyBtns =
      mockApi.sent[1]!.replyMarkup && 'inline_keyboard' in mockApi.sent[1]!.replyMarkup
        ? mockApi.sent[1]!.replyMarkup.inline_keyboard.flat()
        : []
    expect(outsideBtns.map((b) => b.text)).toContain('🔓 Toujours autoriser (session)')
    expect(noVerifyBtns.map((b) => b.text)).not.toContain('🔓 Toujours autoriser (session)')

    const alwaysBtn = outsideBtns.find((b) => b.text.includes('Toujours'))!
    await bridge.processUpdate({
      update_id: 2,
      callback_query: {
        id: 'cbq-2',
        from: { id: 111 },
        message: { message_id: mockApi.sent[0]!.messageId, chat: { id: 111, type: 'private' } },
        data: alwaysBtn.callback_data!,
      },
    })
    expect(mockCtx.confirmPath).toHaveBeenCalledWith('conf-outside', true, true)

    const denyBtn = noVerifyBtns.find((b) => b.text.includes('Refuser'))!
    await bridge.processUpdate({
      update_id: 3,
      callback_query: {
        id: 'cbq-3',
        from: { id: 111 },
        message: { message_id: mockApi.sent[1]!.messageId, chat: { id: 111, type: 'private' } },
        data: denyBtn.callback_data!,
      },
    })
    expect(mockCtx.confirmPath).toHaveBeenCalledWith('conf-noverify', false, false)
    expect(mockApi.edits[1]!.text).toContain('❌ Refusé via Telegram')

    bridge.stop()
  })

  it('forwards workflow waiting steps and resumes on choice selection', async () => {
    const mockApi = createMockTelegramApi()
    const mockCtx = createMockContext({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '111',
    })
    const bridge = new TelegramBridge(mockCtx.context, () => mockApi.api)
    bridge.syncConfig()

    await bridge.handleHook(
      hookPayload('workflow.execution.changed', {
        executionId: 'exec-1',
        workflowName: 'Release',
        currentStepName: 'Manual Approval',
        status: 'waiting',
        pendingChoices: [
          { id: 'ship', label: 'Ship it', nextStepName: 'Publish' },
          { id: 'abort', label: 'Abort' },
        ],
      }),
    )

    expect(mockApi.sent).toHaveLength(1)
    const btns =
      mockApi.sent[0]!.replyMarkup && 'inline_keyboard' in mockApi.sent[0]!.replyMarkup
        ? mockApi.sent[0]!.replyMarkup.inline_keyboard.flat()
        : []
    expect(btns.map((b) => b.text)).toEqual(['Ship it → Publish', 'Abort'])

    await bridge.processUpdate({
      update_id: 4,
      callback_query: {
        id: 'cbq-4',
        from: { id: 111 },
        message: { message_id: mockApi.sent[0]!.messageId, chat: { id: 111, type: 'private' } },
        data: btns[0]!.callback_data!,
      },
    })

    expect(mockCtx.resumeWorkflow).toHaveBeenCalledWith('sess-1', 'ship')
    bridge.stop()
  })

  it('routes text replies via single open question or reply_to_message, and rejects unauthorized chats', async () => {
    const mockApi = createMockTelegramApi()
    const mockCtx = createMockContext({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '111',
    })
    const bridge = new TelegramBridge(mockCtx.context, () => mockApi.api)
    bridge.syncConfig()

    await bridge.processUpdate({
      update_id: 10,
      message: { message_id: 1, chat: { id: 999999, type: 'private' }, text: 'hacked answer' },
    })
    expect(mockCtx.answerQuestion).not.toHaveBeenCalled()

    await bridge.processUpdate({
      update_id: 11,
      message: { message_id: 2, chat: { id: 999999, type: 'private' }, text: '/start' },
    })
    expect(mockApi.sent.at(-1)!.text).toContain('999999')
    expect(bridge.getStatus().lastUnauthorizedChatId).toBe('999999')

    await bridge.handleHook(
      hookPayload('user.question', { callId: 'q-text-1', question: 'First question?', type: 'text' }, 'sess-1'),
    )
    const firstMsgId = mockApi.sent.at(-1)!.messageId

    await bridge.processUpdate({
      update_id: 12,
      message: { message_id: 3, chat: { id: 111, type: 'private' }, text: 'Direct reply without quote' },
    })
    expect(mockCtx.answerQuestion).toHaveBeenCalledWith('q-text-1', 'Direct reply without quote', false)
    expect(mockApi.edits.at(-1)!.messageId).toBe(firstMsgId)

    await bridge.handleHook(
      hookPayload('user.question', { callId: 'q-a', question: 'Question A?', type: 'text' }, 'sess-1'),
    )
    const msgAId = mockApi.sent.at(-1)!.messageId
    await bridge.handleHook(
      hookPayload('user.question', { callId: 'q-b', question: 'Question B?', type: 'text' }, 'sess-2'),
    )

    await bridge.processUpdate({
      update_id: 13,
      message: { message_id: 4, chat: { id: 111, type: 'private' }, text: 'Ambiguous' },
    })
    expect(mockApi.sent.at(-1)!.text).toContain('Plusieurs questions')

    await bridge.processUpdate({
      update_id: 14,
      message: {
        message_id: 5,
        chat: { id: 111, type: 'private' },
        text: 'Answer for A',
        reply_to_message: { message_id: msgAId, chat: { id: 111, type: 'private' } },
      },
    })
    expect(mockCtx.answerQuestion).toHaveBeenCalledWith('q-a', 'Answer for A', false)

    bridge.stop()
  })

  it('updates Telegram messages when interactions are resolved from OpenFox Web UI', async () => {
    const mockApi = createMockTelegramApi()
    const mockCtx = createMockContext({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '111',
    })
    const bridge = new TelegramBridge(mockCtx.context, () => mockApi.api)
    bridge.syncConfig()

    await bridge.handleHook(
      hookPayload('user.question', { callId: 'q-web', question: 'Wait?', type: 'confirm' }),
    )
    await bridge.handleHook(
      hookPayload('user.question.resolved', { callId: 'q-web', answer: 'yes', skipped: false }),
    )

    expect(mockApi.edits).toHaveLength(1)
    expect(mockApi.edits[0]!.text).toContain('ℹ️ Répondu depuis OpenFox')
    expect(mockApi.edits[0]!.replyMarkup).toEqual({ inline_keyboard: [] })

    await bridge.handleHook(
      hookPayload('user.confirmation', {
        callId: 'c-web',
        tool: 'bash',
        paths: ['rm -rf /tmp/x'],
        reason: 'dangerous_command',
      }),
    )
    await bridge.handleHook(
      hookPayload('user.confirmation.resolved', { callId: 'c-web', approved: true }),
    )
    expect(mockApi.edits).toHaveLength(2)
    expect(mockApi.edits[1]!.text).toContain('ℹ️ Autorisé depuis OpenFox')

    bridge.stop()
  })

  it('aborts polling cleanly when stopped', async () => {
    let capturedSignal: AbortSignal | undefined
    const mockApi = createMockTelegramApi()
    mockApi.api.getUpdates = vi.fn((_offset, _timeout, signal) => {
      capturedSignal = signal
      return new Promise<TelegramUpdate[]>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    const mockCtx = createMockContext({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '111',
    })
    const bridge = new TelegramBridge(mockCtx.context, () => mockApi.api)
    bridge.start()

    await new Promise((r) => setTimeout(r, 15))
    expect(bridge.getStatus().polling).toBe(true)
    expect(capturedSignal?.aborted).toBe(false)

    bridge.stop()
    expect(capturedSignal?.aborted).toBe(true)
    expect(bridge.getStatus().polling).toBe(false)
  })

  it('registers plugin contributions, handles test/status RPCs, and deactivates cleanly', async () => {
    const mockCtx = createMockContext({
      enabled: false,
      botToken: '',
      allowedChatIds: '',
    })
    const rpcs = new Map<string, PluginRpcHandler>()
    const hooks: string[] = []
    const uiActions: unknown[] = []
    const uiPanels: unknown[] = []
    const uiComponents: unknown[] = []
    let settingsFields = 0

    const registry: PluginRegistry = {
      context: mockCtx.context,
      registerHook: (ev) => hooks.push(ev),
      registerSettings: (schema) => {
        settingsFields = schema.fields.length
      },
      registerUiAction: (action) => uiActions.push(action),
      registerUiPanel: (panel) => uiPanels.push(panel),
      registerUiComponent: (comp) => uiComponents.push(comp),
      registerRpc: (method, handler) => rpcs.set(method, handler),
    }

    register(registry)

    expect(settingsFields).toBeGreaterThanOrEqual(8)
    expect(hooks).toEqual([
      'user.question',
      'user.question.resolved',
      'user.confirmation',
      'user.confirmation.resolved',
      'workflow.execution.changed',
      'message.created',
    ])
    expect(uiActions).toHaveLength(1)
    expect(uiPanels).toHaveLength(1)
    expect(uiComponents).toHaveLength(1)
    expect([...rpcs.keys()]).toEqual([
      'telegram.getSessionControl',
      'telegram.toggleSession',
      'telegram.checkStatus',
      'telegram.status',
      'telegram.sync',
      'telegram.test',
    ])

    const toggleRes = (await rpcs.get('telegram.toggleSession')!({}, { sessionId: 'sess-x', workdir: '/tmp' })) as {
      enabled: boolean
    }
    expect(toggleRes.enabled).toBe(false)

    const checkRes = (await rpcs.get('telegram.checkStatus')!({}, { sessionId: 's', workdir: '/tmp' })) as {
      ok: boolean
    }
    expect(checkRes.ok).toBe(false)

    const testRes = (await rpcs.get('telegram.test')!({}, { sessionId: 's', workdir: '/tmp' })) as {
      success: boolean
    }
    expect(testRes.success).toBe(false)
    expect(mockCtx.context.notify).toHaveBeenCalled()

    deactivate()
  })

  it('creates one Telegram forum topic per session, forwards AI text only (no tool calls), and routes thread replies', async () => {
    const mockApi = createMockTelegramApi()
    const mockCtx = createMockContext({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '-100555666',
      defaultSessionMode: 'opt_in',
      useThreads: true,
      forwardAiMessages: true,
    })
    const bridge = new TelegramBridge(mockCtx.context, () => mockApi.api)
    bridge.syncConfig()

    // Session 1 is NOT enabled yet (opt_in mode) -> nothing sent
    await bridge.handleHook(
      hookPayload(
        'message.created',
        { role: 'assistant', isSubAgent: false, isSystemGenerated: false, text: 'Ignored msg' },
        'sess-1',
      ),
    )
    expect(mockApi.sent).toHaveLength(0)

    // Enable sess-1 and sess-2
    bridge.setSessionEnabled('sess-1', true)
    bridge.setSessionEnabled('sess-2', true)

    // Sub-agent, user, system-generated, or tool-only (empty text) messages must NOT be forwarded
    await bridge.handleHook(
      hookPayload(
        'message.created',
        { role: 'user', isSubAgent: false, isSystemGenerated: false, text: 'User prompt' },
        'sess-1',
      ),
    )
    await bridge.handleHook(
      hookPayload(
        'message.created',
        { role: 'assistant', isSubAgent: true, isSystemGenerated: false, text: 'Sub-agent text' },
        'sess-1',
      ),
    )
    await bridge.handleHook(
      hookPayload(
        'message.created',
        {
          role: 'assistant',
          isSubAgent: false,
          isSystemGenerated: false,
          segments: [
            { type: 'thinking', content: 'internal thoughts' },
            { type: 'tool_call', toolCallId: 'tc-1' },
          ],
        },
        'sess-1',
      ),
    )
    expect(mockApi.sent).toHaveLength(0)

    // Real AI text message in sess-1 -> creates topic 500 and sends there
    await bridge.handleHook(
      hookPayload(
        'message.created',
        {
          role: 'assistant',
          isSubAgent: false,
          isSystemGenerated: false,
          segments: [
            { type: 'thinking', content: 'hidden' },
            { type: 'text', content: 'Voici la correction proposée.' },
            { type: 'tool_call', toolCallId: 'tc-2' },
          ],
        },
        'sess-1',
      ),
    )
    expect(mockApi.topics).toEqual([{ chatId: '-100555666', name: 'MyApp — Session sess-1', threadId: 500 }])
    expect(mockApi.sent).toHaveLength(1)
    expect(mockApi.sent[0]!.messageThreadId).toBe(500)
    expect(mockApi.sent[0]!.text).toBe('Voici la correction proposée.')
    expect(mockApi.sent[0]!.text).not.toContain('Projet :')
    expect(mockApi.sent[0]!.text).not.toContain('Session :')
    expect(mockApi.sent[0]!.text).not.toContain('hidden')
    expect(mockApi.sent[0]!.text).not.toContain('tc-2')

    // Ask question in both sess-1 and sess-2 -> creates topic 501 for sess-2, reuses topic 500 for sess-1
    await bridge.handleHook(
      hookPayload('user.question', { callId: 'q-s1', question: 'Q1?', type: 'text' }, 'sess-1'),
    )
    await bridge.handleHook(
      hookPayload('user.question', { callId: 'q-s2', question: 'Q2?', type: 'text' }, 'sess-2'),
    )
    expect(mockApi.topics).toHaveLength(2)
    expect(mockApi.sent[1]!.messageThreadId).toBe(500)
    expect(mockApi.sent[1]!.text).not.toContain('Projet :')
    expect(mockApi.sent[1]!.text).not.toContain('Session :')
    expect(mockApi.sent[2]!.messageThreadId).toBe(501)

    // Text message inside thread 501 (without quote-reply!) routes directly to sess-2's question!
    await bridge.processUpdate({
      update_id: 99,
      message: {
        message_id: 800,
        message_thread_id: 501,
        is_topic_message: true,
        chat: { id: -100555666, type: 'supergroup' },
        text: 'Réponse dans le thread 2',
      },
    })
    expect(mockCtx.answerQuestion).toHaveBeenCalledWith('q-s2', 'Réponse dans le thread 2', false)

    bridge.stop()
  })

  it('falls back to main chat if Telegram rejects message_thread_id with message thread not found', async () => {
    const mockApi = createMockTelegramApi()
    const origSend = mockApi.api.sendMessage
    let failOnce = true
    mockApi.api.sendMessage = vi.fn(async (chatId, text, options) => {
      if (failOnce && options?.messageThreadId !== undefined) {
        failOnce = false
        throw new Error('Bad Request: message thread not found')
      }
      return origSend(chatId, text, options)
    })

    const mockCtx = createMockContext({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '-100555666',
      useThreads: true,
      forwardAiMessages: true,
    })
    const bridge = new TelegramBridge(mockCtx.context, () => mockApi.api)
    bridge.syncConfig()

    await bridge.handleHook(
      hookPayload(
        'message.created',
        { role: 'assistant', isSubAgent: false, isSystemGenerated: false, text: 'Hello fallback' },
        'sess-fb',
      ),
    )

    expect(mockApi.sent).toHaveLength(1)
    expect(mockApi.sent[0]!.messageThreadId).toBeUndefined()
    expect(mockApi.sent[0]!.text).toContain('Hello fallback')

    bridge.stop()
  })

  it('warns in checkStatus when a private chat ID is used instead of a Topics group and creates topics for groups', async () => {
    const mockApi = createMockTelegramApi()
    const mockCtx = createMockContext({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '5986010242',
      useThreads: true,
    })
    const bridge = new TelegramBridge(mockCtx.context, () => mockApi.api)
    bridge.syncConfig()

    const warnStatus = await bridge.checkStatus()
    expect(warnStatus.statusTone).toBe('warning')
    expect(warnStatus.statusText).toContain('Groupe avec Sujets')

    mockCtx.setSettings({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '-1001234567890',
      useThreads: true,
    })
    const okStatus = await bridge.checkStatus()
    expect(okStatus.statusTone).toBe('success')

    await bridge.handleHook(hookPayload('user.question', { callId: 'q-1', question: 'S1?', type: 'text' }, 's1'))
    await bridge.handleHook(hookPayload('user.question', { callId: 'q-2', question: 'S2?', type: 'text' }, 's2'))

    expect(mockApi.topics).toHaveLength(2)
    expect(mockApi.sent[0]!.messageThreadId).toBe(500)
    expect(mockApi.sent[1]!.messageThreadId).toBe(501)

    bridge.stop()
  })

  it('detects group ID on my_chat_member and replies to /id@bot in General topic (threadId=1) without passing threadId=1', async () => {
    const mockApi = createMockTelegramApi()
    const mockCtx = createMockContext({
      enabled: true,
      botToken: '123:token',
      allowedChatIds: '5986010242',
      useThreads: true,
    })
    const bridge = new TelegramBridge(mockCtx.context, () => mockApi.api)
    bridge.syncConfig()

    await bridge.processUpdate({
      update_id: 200,
      my_chat_member: {
        chat: { id: -100999888777, type: 'supergroup', title: 'OpenFox Group' },
        new_chat_member: { status: 'administrator' },
      },
    })

    const status = await bridge.checkStatus()
    expect(status.statusText).toContain('-100999888777')

    await bridge.processUpdate({
      update_id: 201,
      message: {
        message_id: 300,
        message_thread_id: 1,
        chat: { id: -100999888777, type: 'supergroup', title: 'OpenFox Group' },
        text: '/id@OpenfoxDevBot',
      },
    })

    expect(mockApi.sent).toHaveLength(1)
    expect(mockApi.sent[0]!.chatId).toBe('-100999888777')
    expect(mockApi.sent[0]!.messageThreadId).toBeUndefined()
    expect(mockApi.sent[0]!.text).toContain('-100999888777')

    bridge.stop()
  })
})
