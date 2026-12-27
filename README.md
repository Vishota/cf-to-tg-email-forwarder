# cf-to-tg-email-forwarder

A single Cloudflare Email Worker that delivers incoming mail to Telegram: the letter is parsed and sent as one album (a short summary as the caption, the body, the attachments and the original `.eml` as files), and a copy is forwarded to a real inbox.

Worker secrets: `tg_bot_token`, `tg_bot_target_uids`, `forward_email`. Point a Cloudflare Email Routing rule at the worker.

Retries, the limit on files per album and the message format are described at the top of `email-worker.js` (in Russian). Written for my own mail in December 2026.

README written with AI assistance.
