# Бесплатный деплой Pulse Lyrics Hub на Cloudflare Workers + D1 (0 ₽/мес)

Бесплатный тариф Cloudflare включает:
- **100 000 запросов в день** (хватает на 1 000–5 000 активных пользователей)
- **5 ГБ SQLite-базы D1** (~1 000 000 песен с таймкодами)
- **Не засыпает**, автоматический HTTPS по всему миру

## Деплой за 4 команды

1. Зарегистрируй бесплатный аккаунт на [dash.cloudflare.com](https://dash.cloudflare.com) (карта не требуется).
2. Открой терминал в папке `lyrics_hub_cloudflare` и войди в Cloudflare:
   ```bash
   npx wrangler login
   ```
3. Создай базу D1 и скопируй выданный `database_id` в `wrangler.toml` (вместо `REPLACE_WITH_YOUR_D1_DATABASE_ID`):
   ```bash
   npx wrangler d1 create pulse-lyrics-db
   ```
4. Примени таблицу и опубликуй сервер:
   ```bash
   npx wrangler d1 execute pulse-lyrics-db --remote --file=schema.sql
   npx wrangler deploy
   ```

После `wrangler deploy` ты получишь постоянную бесплатную HTTPS-ссылку вида:
`https://pulse-lyrics-hub.<твой-логин>.workers.dev`

Вставь её в настройках Pulse (**Настройки → Pulse Community Lyrics Hub URL**) — готово!
