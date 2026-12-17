import type { PluginSettingValue, PluginSettingsSchema, TelegramSettings } from './types.js'

export const SETTINGS_SCHEMA: PluginSettingsSchema = {
  fields: [
    {
      key: 'setupGuide',
      type: 'info',
      label: { en: 'Setup guide — Telegram Group with Topics', fr: 'Guide complet — Groupe Telegram avec Sujets (Topics)' },
      description: {
        en: [
          '1. Create your bot with @BotFather in Telegram Web: https://web.telegram.org/k/#@BotFather',
          '   • Click Start, send /newbot, choose a display name and a username ending in "bot" (e.g. my_openfox_bot).',
          '   • Copy the HTTP API Token returned by @BotFather.',
          '2. Paste that token in "Bot Token" below, enable the bridge, and click Save.',
          '3. Create a Telegram Group, enable "Topics" in Group Settings, and add your bot as Administrator with the "Manage Topics" permission.',
          '4. Send /id in that group — the bot replies with the group ID (e.g. -1001234567890).',
          '5. Paste that group ID in "Allowed Group IDs" below, click Save, then click "Send test message".',
          '   Each OpenFox conversation will automatically get its own Topic thread inside the group.',
        ].join('\n'),
        fr: [
          '1. Créez votre bot avec @BotFather dans Telegram Web : https://web.telegram.org/k/#@BotFather',
          '   • Cliquez sur Démarrer, envoyez /newbot, choisissez un nom et un identifiant finissant par « bot » (ex: mon_openfox_bot).',
          '   • Copiez le HTTP API Token renvoyé par @BotFather.',
          '2. Collez ce token dans « Jeton du bot » ci-dessous, activez le pont et cliquez sur Enregistrer.',
          '3. Créez un Groupe Telegram, activez « Sujets / Topics » dans les paramètres du groupe, puis ajoutez votre bot en Administrateur avec le droit « Gérer les sujets ».',
          '4. Envoyez /id dans ce groupe — le bot vous répond avec l’ID du groupe (ex: -1001234567890).',
          '5. Collez cet ID de groupe dans « IDs des groupes autorisés » ci-dessous, cliquez sur Enregistrer puis sur « Envoyer un message test ».',
          '   Chaque conversation OpenFox aura automatiquement son propre sujet (thread) dans le groupe.',
        ].join('\n'),
      },
    },
    {
      key: 'enabled',
      type: 'boolean',
      label: { en: 'Enable Telegram Bridge', fr: 'Activer le pont Telegram' },
      description: {
        en: 'Forward user questions, security confirmations, workflow pauses, and AI messages to your Telegram group',
        fr: 'Transférer les questions, confirmations de sécurité, pauses de workflow et messages IA vers votre groupe Telegram',
      },
      default: false,
    },
    {
      key: 'botToken',
      type: 'password',
      secret: true,
      label: { en: 'Bot Token', fr: 'Jeton du bot (Bot Token)' },
      description: {
        en: 'Token obtained from @BotFather on Telegram',
        fr: 'Jeton obtenu auprès de @BotFather sur Telegram',
      },
      hint: {
        en: [
          'How to create a Telegram bot (Telegram Web):',
          '1. Open https://web.telegram.org/k/#@BotFather (or search @BotFather in https://web.telegram.org/).',
          '2. Click Start, send /newbot and follow the prompts (display name, then username ending in "bot").',
          '3. Copy the HTTP API token provided and paste it here.',
          '',
          'Official guide: https://core.telegram.org/bots/tutorial#obtain-your-bot-token',
        ].join('\n'),
        fr: [
          'Comment créer un bot Telegram (Telegram Web) :',
          '1. Ouvrez https://web.telegram.org/k/#@BotFather (ou cherchez @BotFather dans https://web.telegram.org/).',
          '2. Cliquez sur Démarrer, envoyez /newbot puis choisissez un nom et un identifiant finissant par « bot ».',
          '3. Copiez le jeton HTTP API fourni et collez-le ici.',
          '',
          'Guide officiel : https://core.telegram.org/bots/tutorial#obtain-your-bot-token',
        ].join('\n'),
      },
      linkButton: {
        label: { en: 'Open @BotFather (Web)', fr: 'Ouvrir @BotFather (Web)' },
        href: 'https://web.telegram.org/k/#@BotFather',
      },
      placeholder: '123456789:ABCdef...',
    },
    {
      key: 'allowedChatIds',
      type: 'text',
      label: { en: 'Allowed Group IDs', fr: 'IDs des groupes autorisés' },
      description: {
        en: 'Comma-separated Telegram Forum group IDs (starting with -100...). Send /id inside your group to retrieve its ID.',
        fr: 'Liste des IDs de groupes Telegram (commençant par -100..., séparés par des virgules). Envoyez /id dans le groupe pour obtenir son ID.',
      },
      hint: {
        en: [
          'How to configure a Telegram Group with Topics:',
          '1. Create a Telegram group and enable "Topics" in Group Settings.',
          '2. Add your bot as Administrator with "Manage Topics" permission.',
          '3. Save the Bot Token and enable the bridge above.',
          '4. Send /id in the group — the bot replies with the group ID (e.g. -1001234567890).',
          '5. Paste that negative ID here and click Save.',
        ].join('\n'),
        fr: [
          'Comment configurer un Groupe Telegram avec Sujets :',
          '1. Créez un groupe Telegram et activez « Sujets / Topics » dans ses paramètres.',
          '2. Ajoutez votre bot comme Administrateur avec le droit « Gérer les sujets ».',
          '3. Enregistrez le Bot Token et activez le pont ci-dessus.',
          '4. Envoyez /id dans le groupe — le bot répond avec l’ID du groupe (ex: -1001234567890).',
          '5. Collez cet ID négatif ici puis cliquez sur Enregistrer.',
        ].join('\n'),
      },
      placeholder: '-1001234567890',
      default: '',
    },
    {
      key: 'defaultSessionMode',
      type: 'select',
      label: { en: 'Conversation mode', fr: 'Mode par conversation' },
      description: {
        en: 'You can override this individually using the Telegram toggle above each conversation chat box.',
        fr: 'Vous pouvez activer ou désactiver Telegram pour chaque conversation grâce au bouton au-dessus de la zone de saisie.',
      },
      default: 'all',
      options: [
        {
          value: 'all',
          label: { en: 'Enabled for all conversations (unless disabled)', fr: 'Actif sur toutes les conversations (sauf désactivées)' },
        },
        {
          value: 'opt_in',
          label: { en: 'Only conversations where Telegram is enabled', fr: 'Uniquement les conversations activées' },
        },
      ],
    },
    {
      key: 'useThreads',
      type: 'boolean',
      label: { en: 'One Telegram topic per conversation', fr: 'Un sujet (Topic) par conversation' },
      description: {
        en: 'Automatically creates a dedicated Topic inside your Telegram group for each OpenFox conversation (requires Topics enabled and bot Admin with Manage Topics).',
        fr: 'Crée automatiquement un sujet dédié dans votre groupe Telegram pour chaque conversation OpenFox (nécessite Sujets activés et le bot Admin avec Gérer les sujets).',
      },
      hint: {
        en: [
          'Group Topic requirements:',
          '1. In your Telegram group settings, turn ON "Topics".',
          '2. Promote your bot to Administrator with the "Manage Topics" permission.',
          '3. Each OpenFox session opens its own Topic named "<Project> — <Session>".',
        ].join('\n'),
        fr: [
          'Prérequis pour un sujet par conversation :',
          '1. Dans les paramètres du groupe Telegram, activez « Sujets / Topics ».',
          '2. Nommez votre bot Administrateur avec le droit « Gérer les sujets ».',
          '3. Chaque conversation OpenFox ouvre son propre sujet « <Projet> — <Session> ».',
        ].join('\n'),
      },
      default: true,
    },
    {
      key: 'forwardAiMessages',
      type: 'boolean',
      label: { en: 'Forward AI text messages (exclude tool calls)', fr: 'Envoyer les messages texte de l’IA (hors appels d’outils)' },
      description: {
        en: 'Sends every assistant message written by the AI (excluding thinking blocks and tool calls/results).',
        fr: 'Envoie chaque message rédigé par l’IA dans Telegram, sans afficher les pensées ni les appels/résultats d’outils.',
      },
      default: true,
      width: 'half',
    },
    {
      key: 'notifyOnQuestions',
      type: 'boolean',
      label: { en: 'Forward AI & script questions', fr: 'Transférer les questions IA et scripts' },
      default: true,
      width: 'half',
    },
    {
      key: 'notifyOnConfirmations',
      type: 'boolean',
      label: { en: 'Forward security confirmations', fr: 'Transférer les confirmations de sécurité' },
      default: true,
      width: 'half',
    },
    {
      key: 'notifyOnWorkflowWait',
      type: 'boolean',
      label: { en: 'Forward workflow user steps', fr: 'Transférer les étapes utilisateur de workflow' },
      default: true,
      width: 'half',
    },
    {
      key: 'connectionStatus',
      type: 'status',
      label: { en: 'Bot Status', fr: 'Statut du bot' },
      rpcMethod: 'telegram.checkStatus',
    },
    {
      key: 'testConnection',
      type: 'button',
      label: { en: 'Test Telegram Notification', fr: 'Tester la notification Telegram' },
      buttonLabel: { en: 'Send test message', fr: 'Envoyer un message test' },
      buttonVariant: 'primary',
      rpcMethod: 'telegram.test',
    },
  ],
}

export function parseAllowedChatIds(raw: string): Set<string> {
  const result = new Set<string>()
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (/^-?\d+$/.test(trimmed)) {
      result.add(trimmed)
    }
  }
  return result
}

export function parseSettings(raw: Record<string, PluginSettingValue | undefined>): TelegramSettings {
  return {
    enabled: raw['enabled'] === true,
    botToken: typeof raw['botToken'] === 'string' ? raw['botToken'].trim() : '',
    allowedChatIds: parseAllowedChatIds(typeof raw['allowedChatIds'] === 'string' ? raw['allowedChatIds'] : ''),
    defaultSessionMode: raw['defaultSessionMode'] === 'opt_in' ? 'opt_in' : 'all',
    useThreads: raw['useThreads'] !== false,
    forwardAiMessages: raw['forwardAiMessages'] !== false,
    notifyOnQuestions: raw['notifyOnQuestions'] !== false,
    notifyOnConfirmations: raw['notifyOnConfirmations'] !== false,
    notifyOnWorkflowWait: raw['notifyOnWorkflowWait'] !== false,
  }
}
