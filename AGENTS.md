# AGENTS.md — openfox-telegram

## Overview

OpenFox v2 plugin (`apiVersion: 2`) that bridges all OpenFox user-interaction prompts to Telegram via Bot API long polling (`fetch`, zero runtime dependencies).

## Structure

- `src/index.ts` — Plugin entry (`register`, `deactivate`), settings, UI menu/panel, RPCs (`telegram.checkStatus`, `telegram.status`, `telegram.sync`, `telegram.test`), and hook subscriptions.
- `src/bridge.ts` — `TelegramBridge` managing long polling (`getUpdates`), inline-keyboard callback tokens (under Telegram's 64-byte `callback_data` limit), text reply routing, and bidirectional resolution sync with OpenFox.
- `src/telegram-api.ts` — Lightweight Bot API HTTP client (`getMe`, `getUpdates`, `sendMessage`, `editMessageText`, `answerCallbackQuery`) and HTML/length helpers.
- `src/settings.ts` — `SETTINGS_SCHEMA` and `allowedChatIds` parser.
- `src/types.ts` — Local OpenFox plugin v2 and Telegram Bot API TypeScript types.

## Commands

```bash
npm run typecheck
npm run build
npm test
```
