import type {
  TelegramForumTopic,
  TelegramInlineKeyboardMarkup,
  TelegramMessage,
  TelegramReplyMarkup,
  TelegramUpdate,
  TelegramUser,
} from './types.js'

export interface TelegramApiClient {
  getMe(signal?: AbortSignal): Promise<TelegramUser>
  getUpdates(offset?: number, timeoutSeconds?: number, signal?: AbortSignal): Promise<TelegramUpdate[]>
  sendMessage(
    chatId: string,
    text: string,
    options?: {
      parseMode?: 'HTML'
      replyMarkup?: TelegramReplyMarkup
      replyToMessageId?: number
      messageThreadId?: number
    },
  ): Promise<TelegramMessage>
  createForumTopic(chatId: string, name: string): Promise<TelegramForumTopic>
  editMessageText(
    chatId: string,
    messageId: number,
    text: string,
    options?: {
      parseMode?: 'HTML'
      replyMarkup?: TelegramInlineKeyboardMarkup
    },
  ): Promise<void>
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>
}

interface TelegramApiResponse<T> {
  ok: boolean
  result?: T
  description?: string
  error_code?: number
}

export function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

export function truncateText(input: string, maxLength: number): string {
  if (input.length <= maxLength) return input
  return `${input.slice(0, Math.max(0, maxLength - 1))}…`
}

export function createTelegramApiClient(botToken: string, baseUrl = 'https://api.telegram.org'): TelegramApiClient {
  const call = async <T>(method: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
    const response = await fetch(`${baseUrl}/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      ...(signal ? { signal } : {}),
    })
    const payload = (await response.json()) as TelegramApiResponse<T>
    if (!response.ok || !payload.ok || payload.result === undefined) {
      throw new Error(payload.description ?? `Telegram API ${method} failed (${response.status})`)
    }
    return payload.result
  }

  return {
    getMe: (signal) => call<TelegramUser>('getMe', {}, signal),
    getUpdates: (offset, timeoutSeconds = 25, signal) =>
      call<TelegramUpdate[]>(
        'getUpdates',
        {
          ...(offset !== undefined ? { offset } : {}),
          timeout: timeoutSeconds,
          allowed_updates: ['message', 'callback_query', 'my_chat_member'],
        },
        signal,
      ),
    sendMessage: (chatId, text, options) =>
      call<TelegramMessage>('sendMessage', {
        chat_id: chatId,
        text,
        parse_mode: options?.parseMode ?? 'HTML',
        ...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
        ...(options?.replyToMessageId !== undefined ? { reply_to_message_id: options.replyToMessageId } : {}),
        ...(options?.messageThreadId !== undefined ? { message_thread_id: options.messageThreadId } : {}),
      }),
    createForumTopic: (chatId, name) =>
      call<TelegramForumTopic>('createForumTopic', {
        chat_id: chatId,
        name: truncateText(name.trim() || 'OpenFox Session', 128),
      }),
    editMessageText: async (chatId, messageId, text, options) => {
      await call<unknown>('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: options?.parseMode ?? 'HTML',
        ...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
      })
    },
    answerCallbackQuery: async (callbackQueryId, text) => {
      await call<unknown>('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        ...(text ? { text: truncateText(text, 190) } : {}),
      })
    },
  }
}
