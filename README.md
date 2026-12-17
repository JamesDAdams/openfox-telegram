# openfox-telegram

OpenFox v2 plugin that forwards every pending user interaction (AI `ask_user` questions, script questions, path/command security confirmations, and paused workflow `user` steps) to Telegram using the Telegram Bot API over long polling (no public webhook URL required).

## Setup

1. Create a bot with `@BotFather` on Telegram and copy the bot token.
2. In OpenFox Settings -> Plugins -> **Telegram Bridge**, paste the **Bot Token**, enable the bridge, and send `/start` to your bot on Telegram to retrieve your **Chat ID**.
3. Add your Chat ID to **Allowed Chat IDs** and click **Send test message**.

## Commands

```bash
npm install
npm run typecheck
npm run build
npm test
```
