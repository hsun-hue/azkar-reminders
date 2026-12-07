# Azkar reminders

A small push server for the [azkar app](https://hsun-hue.github.io/azkar/): it delivers the prayer-time reminders
(10 minutes after each prayer, with the morning and evening adhkār) while the app is closed. A web app can't wake
itself at a set time, so each phone hands this server the times of its next reminders, worked out on the phone from
its own prayer times, and the server sends them when they come due.

It runs on Cloudflare's free plan: one Worker, one D1 database, a cron trigger every minute.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/hsun-hue/azkar/tree/main/push)

What it keeps, per phone: a random id, the push address the phone's browser gave it, the app language, and the
times of its next reminders. No names, no location, nothing recited.

- `GET /vapid`: the server's public push key (made on first use, kept in D1)
- `POST /sync`: `{ id, sub, lang, items: [[time, prayer], ...] }`: the phone's next reminders (the list replaces the old one)
- `POST /stop`: `{ id }`: forget this phone
- `POST /test`: `{ id }`: send a reminder now

Web Push as in RFC 8030/8291/8292 (VAPID, aes128gcm), with Web Crypto only: no dependencies.
