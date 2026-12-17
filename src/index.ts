import { TelegramBridge } from './bridge.js'
import { SETTINGS_SCHEMA } from './settings.js'
import type { PluginHookEvent, PluginRegistry } from './types.js'

export { TelegramBridge } from './bridge.js'
export { SETTINGS_SCHEMA, parseAllowedChatIds, parseSettings } from './settings.js'
export { createTelegramApiClient, escapeHtml, truncateText } from './telegram-api.js'
export type * from './types.js'

let activeBridge: TelegramBridge | null = null

const HOOK_EVENTS: PluginHookEvent[] = [
  'user.question',
  'user.question.resolved',
  'user.confirmation',
  'user.confirmation.resolved',
  'workflow.execution.changed',
  'message.created',
]

export function buildSessionControlNode(sessionEnabled: boolean, bridgeEnabled: boolean) {
  return {
    type: 'stack',
    direction: 'row',
    gap: 'xs',
    align: 'center',
    children: [
      {
        type: 'toggle',
        id: 'sessionTelegram',
        enabled: sessionEnabled,
        disabled: !bridgeEnabled,
        label: { en: 'Telegram', fr: 'Telegram' },
        onChange: { kind: 'rpc', method: 'telegram.toggleSession' },
      },
    ],
  }
}

export function register(registry: PluginRegistry): void {
  const { context } = registry
  const bridge = new TelegramBridge(context)
  activeBridge = bridge

  registry.registerSettings(SETTINGS_SCHEMA)

  for (const event of HOOK_EVENTS) {
    registry.registerHook(event, async (payload) => {
      await bridge.handleHook(payload)
    })
  }

  registry.registerUiAction({
    id: 'telegram-open-panel',
    slot: 'plugin.menu',
    label: { en: 'Telegram Bridge', fr: 'Telegram Bridge' },
    tooltip: {
      en: 'Manage Telegram notifications and remote replies',
      fr: 'Gérer les notifications Telegram et réponses à distance',
    },
    onActivate: { kind: 'openPanel', panelId: 'telegram-panel' },
  })

  registry.registerUiPanel({
    id: 'telegram-panel',
    title: { en: 'Telegram Bridge', fr: 'Pont Telegram' },
    size: 'md',
    kind: 'declarative',
    content: [
      {
        type: 'card',
        title: { en: 'Connection Status', fr: 'État de la connexion' },
        children: [
          {
            type: 'keyValue',
            items: [
              { key: { en: 'State', fr: 'État' }, value: '{{stateText}}' },
              { key: { en: 'Bot', fr: 'Bot' }, value: '{{botText}}' },
              { key: { en: 'Pending', fr: 'En attente' }, value: '{{pendingText}}' },
            ],
          },
        ],
      },
      {
        type: 'details',
        title: { en: 'Setup guide — Telegram Group with Topics', fr: 'Guide — Groupe Telegram avec Sujets (Topics)' },
        defaultOpen: true,
        className: 'mt-3',
        children: [
          {
            type: 'callout',
            tone: 'info',
            text: {
              en: '1. Create a bot via @BotFather in Telegram Web (/newbot) and copy the Bot Token.\n2. Paste it in Settings → Plugins → Telegram Bridge, enable the bridge, and click Save.\n3. Create a Telegram Group, enable Topics in Group Settings, and add your bot as Admin (Manage Topics).\n4. Send /id in the group, paste the -100... group ID into Allowed Group IDs and click Save.',
              fr: '1. Créez un bot via @BotFather dans Telegram Web (/newbot) et copiez le Bot Token.\n2. Collez-le dans Paramètres → Plugins → Telegram Bridge, activez le pont et cliquez sur Enregistrer.\n3. Créez un Groupe Telegram, activez Sujets (Topics) et ajoutez le bot en Administrateur (Gérer les sujets).\n4. Envoyez /id dans le groupe, collez l’ID -100... dans IDs des groupes autorisés et enregistrez.',
            },
          },
          {
            type: 'stack',
            direction: 'row',
            gap: 'sm',
            className: 'mt-2',
            children: [
              {
                type: 'button',
                label: { en: 'Open @BotFather (Web)', fr: 'Ouvrir @BotFather (Web)' },
                variant: 'default',
                onActivate: { kind: 'openUrl', url: 'https://web.telegram.org/k/#@BotFather' },
              },
              {
                type: 'button',
                label: { en: 'Official Telegram Guide', fr: 'Guide officiel Telegram' },
                variant: 'ghost',
                onActivate: { kind: 'openUrl', url: 'https://core.telegram.org/bots/tutorial#obtain-your-bot-token' },
              },
            ],
          },
        ],
      },
      {
        type: 'stack',
        direction: 'row',
        gap: 'sm',
        align: 'center',
        justify: 'between',
        className: 'mt-4',
        children: [
          {
            type: 'button',
            label: { en: 'Send test', fr: 'Tester l’envoi' },
            variant: 'primary',
            onActivate: { kind: 'rpc', method: 'telegram.test' },
          },
          {
            type: 'button',
            label: { en: 'Settings', fr: 'Paramètres' },
            variant: 'default',
            onActivate: { kind: 'openSettings', tab: 'plugins' },
          },
        ],
      },
    ],
  })

  registry.registerUiComponent({
    id: 'telegram-session-toggle',
    zone: 'composer.top',
    visibleWhen: { hasSession: true },
    component: buildSessionControlNode(true, false),
    contentSource: {
      kind: 'rpc',
      method: 'telegram.getSessionControl',
      refreshMs: 5000,
    },
  })

  registry.registerRpc('telegram.getSessionControl', async (_params, rpcCtx) => {
    const settings = bridge.getSettings()
    const enabled = rpcCtx.sessionId ? bridge.isSessionEnabled(rpcCtx.sessionId) : false
    return {
      content: buildSessionControlNode(enabled, settings.enabled),
    }
  })

  registry.registerRpc('telegram.toggleSession', async (_params, rpcCtx) => {
    const sessionId = rpcCtx.sessionId
    if (!sessionId) return { enabled: false }
    const enabled = bridge.toggleSession(sessionId)
    return {
      enabled,
      content: buildSessionControlNode(enabled, bridge.getSettings().enabled),
    }
  })

  registry.registerRpc('telegram.checkStatus', async () => bridge.checkStatus())

  registry.registerRpc('telegram.status', async () => {
    bridge.syncConfig()
    return bridge.getStatus()
  })

  registry.registerRpc('telegram.sync', async () => {
    bridge.syncConfig()
    return bridge.getStatus()
  })

  registry.registerRpc('telegram.test', async () => {
    const result = await bridge.sendTestMessage()
    context.notify(
      result.success
        ? {
            title: { en: 'Telegram Test Sent', fr: 'Message test envoyé' },
            body: {
              en: `Sent to ${result.sent} chat(s).`,
              fr: `Envoyé à ${result.sent} chat(s).`,
            },
            level: 'success',
          }
        : {
            title: { en: 'Telegram Test Failed', fr: 'Échec du test Telegram' },
            body: {
              en: result.error ?? 'Unknown error',
              fr: result.error ?? 'Erreur inconnue',
            },
            level: 'error',
          },
    )
    return result
  })

  bridge.start()
}

export function deactivate(): void {
  activeBridge?.stop()
  activeBridge = null
}
