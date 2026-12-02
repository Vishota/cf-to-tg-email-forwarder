/**
 * Cloudflare Email Worker → Telegram
 * ----------------------------------
 * Ловит входящее письмо (Email Routing → Worker), разбирает MIME и доставляет в Telegram
 * ОДНИМ сообщением-альбомом (sendMediaGroup).
 *
 * Вид сообщения в Telegram (caption альбома — только краткая сводка):
 *   #email
 *   from: ...
 *   to: ...
 *   theme: ...
 *   timestamp: <unix> (<дата-время UTC+3>)
 *   files (N):
 *   1. metadata.txt
 *   2. ...
 *
 * Всё остальное — вложениями в этом же альбоме:
 *   metadata.txt — ВСЕ метаданные письма (envelope, все заголовки, manifest, примечания)
 *   body.html    — html-тело письма (если есть)
 *   <вложения>   — все вложения письма с оригинальными именами
 *   body.txt     — текст письма (текст всегда уходит файлом, не в сообщение)
 *   original.eml — полный оригинал письма (ничего не теряется)
 *
 * Если файлов больше 10 (лимит альбома Telegram) — уходят дополнительными альбомами
 * с маркером #attachments_continuation и привязкой к письму (from/theme/timestamp,
 * part N/M — files X-Y of Z).
 *
 * Секреты/переменные воркера:
 *   tg_bot_token        — токен Telegram-бота
 *   tg_bot_target_uids  — получатели через запятую: 123123,456456
 *   forward-email (или forward_email / FORWARD_EMAIL) — адрес, куда ОБЯЗАТЕЛЬНО
 *                         форвардится копия письма (адрес должен быть verified в Email Routing)
 *
 * Поведение при сбоях:
 *   - каждый запрос к Telegram повторяется до 4 раз (учитывает 429 + retry_after);
 *   - если форвардинг на реальный ящик провалился — в Telegram уходит #alert;
 *   - если уведомление в TG не дошло, но форвард сработал — тоже уходит #alert;
 *   - если не доставили ни в TG, ни форвардом — message.setReject() (bounce,
 *     письмо не пропадает молча).
 *
 * Зависимостей нет — можно вставить целиком в существующий воркер.
 */

/* ============================ НАСТРОЙКИ ============================ */

const TG_ATTEMPTS = 4;             // попыток на каждый запрос к Telegram API
const TG_RETRY_DELAY_MS = 1000;    // пауза между попытками (растёт: 1с, 2с, 3с)
const TG_SEND_GAP_MS = 250;        // пауза между альбомами одному чату (от флуд-лимита)
const TG_CAPTION_LIMIT = 1024;     // лимит Telegram на caption
const TG_CAPTION_SAFE = 950;       // берём с запасом (на строку «… +N more» и т.п.)
const TG_GROUP_SIZE = 10;          // максимум файлов в одном альбоме (sendMediaGroup)
const DISPLAY_TZ_OFFSET_MIN = 180; // часовой пояс для человекочитаемого времени (180 = UTC+3)
const DISPLAY_TZ_LABEL = 'UTC+3';

/* ============================ ТОЧКА ВХОДА ============================ */

export default {
  async email(message, env, ctx) {
    /* Краткая инфа о письме — для алертов (уточняется при разборе MIME) */
    const info = { from: '', theme: '', ts: String(Math.floor(Date.now() / 1000)) };
    try {
      info.from = message.headers.get('from') || message.from || '';
      info.theme = message.headers.get('subject') || '(без темы)';
    } catch (e) { /* ignore */ }

    /* 1. Доставка в Telegram (один альбом + продолжения при >10 файлах) */
    let tgOk = false;
    let tgErr = '';
    try {
      const r = await notifyTelegram(message, env, info);
      tgOk = r.ok;
      tgErr = r.error;
    } catch (e) {
      tgErr = (e && e.message) || String(e);
      console.error('email → telegram: FAILED', (e && e.stack) || e);
    }

    /* 2. Обязательная копия письма на реальный ящик */
    const fwdAddr =
      env.forward_email || env['forward-email'] || env.FORWARD_EMAIL || env.forwardEmail;
    let fwdOk = false;
    let fwdErr = '';
    if (fwdAddr) {
      try {
        await message.forward(fwdAddr);
        fwdOk = true;
      } catch (e) {
        fwdErr = (e && e.message) || String(e);
        console.error('forward failed:', (e && e.stack) || e);
      }
    }

    /* 3. Алерты в Telegram (best effort — не мешают основной обработке) */
    if (fwdAddr && !fwdOk) {
      await sendAlert(env, [
        '#alert',
        'forwarding failed — email copy NOT delivered to mailbox',
        'forward-to: ' + fwdAddr,
        'error: ' + clip(fwdErr, 300),
        '',
        'email from: ' + info.from,
        'email theme: ' + info.theme,
        'timestamp: ' + info.ts,
      ].join('\n'));
    } else if (!tgOk && fwdOk) {
      await sendAlert(env, [
        '#alert',
        'telegram notify failed — but the email copy WAS forwarded to mailbox',
        'forward-to: ' + fwdAddr,
        'error: ' + clip(tgErr, 300),
        '',
        'email from: ' + info.from,
        'email theme: ' + info.theme,
        'timestamp: ' + info.ts,
      ].join('\n'));
    }

    /* 4. Не доставили вообще никуда — отклоняем письмо (bounce), чтобы не потерять молча */
    if (!tgOk && !fwdOk) {
      try {
        message.setReject('delivery failed: telegram notify and forward both failed');
      } catch (e) {
        console.error('setReject failed:', e);
      }
    }
  },
};

/* ============================ ОТПРАВКА В TELEGRAM ============================ */

async function notifyTelegram(message, env, info) {
  const token = env.tg_bot_token;
  const chatIds = String(env.tg_bot_target_uids || '')
    .split(/[,\s;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (!token || chatIds.length === 0) {
    console.error('Не заданы tg_bot_token / tg_bot_target_uids');
    return { ok: false, error: 'tg_bot_token / tg_bot_target_uids not configured' };
  }

  // Читаем сырое письмо (стрим читается только один раз)
  const rawBytes = new Uint8Array(await new Response(message.raw).arrayBuffer());

  // Разбираем MIME
  let parsed = null;
  let parseError = null;
  try {
    parsed = parseEmail(rawBytes);
  } catch (e) {
    parseError = (e && e.message) || String(e);
    console.error('MIME parse error:', parseError);
  }

  // Собираем файлы (metadata.txt, body.html, вложения, body.txt, original.eml)
  const pkg = buildPackage(message, parsed, rawBytes, parseError, info);

  // Режем на альбомы по TG_GROUP_SIZE и заранее готовим подписи
  const groups = [];
  for (let i = 0; i < pkg.files.length; i += TG_GROUP_SIZE) {
    groups.push({ files: pkg.files.slice(i, i + TG_GROUP_SIZE) });
  }
  groups.forEach((g, gi) => {
    g.caption = gi === 0 ? buildMainCaption(pkg, groups.length) : buildContinuationCaption(pkg, gi);
  });

  // Рассылаем каждому получателю
  let anyOk = false;
  let lastErr = null;
  for (const chatId of chatIds) {
    try {
      if (!pkg.files.length) {
        // теоретически невозможно (original.eml есть всегда) — страховка
        await tgApi(token, 'sendMessage', {
          chat_id: chatId,
          text: buildMainCaption(pkg, 0),
          disable_web_page_preview: true,
        });
      } else {
        for (const g of groups) {
          if (g.files.length === 1) {
            await sendDocumentTg(token, chatId, g.files[0], g.caption);
          } else {
            await sendMediaGroupTg(token, chatId, g.files, g.caption);
          }
          await sleep(TG_SEND_GAP_MS);
        }
      }
      anyOk = true;
    } catch (e) {
      lastErr = e;
      console.error('TG chat ' + chatId + ' failed:', (e && e.stack) || e);
    }
  }
  return { ok: anyOk, error: lastErr ? String((lastErr && lastErr.message) || lastErr) : '' };
}

/* Альбом документов (2–10 файлов) с общей подписью — в Telegram приходит одним сообщением */
async function sendMediaGroupTg(token, chatId, files, caption) {
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  const media = files.map((f, i) => {
    const item = { type: 'document', media: 'attach://f' + i };
    if (i === 0 && caption) item.caption = caption; // подпись альбома — у первого элемента
    return item;
  });
  fd.append('media', JSON.stringify(media));
  files.forEach((f, i) => fd.append('f' + i, f.blob, f.name));
  return tgApi(token, 'sendMediaGroup', fd, true);
}

/* Одиночный файл с подписью (хвост альбома из 1 файла) */
async function sendDocumentTg(token, chatId, f, caption) {
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('document', f.blob, f.name);
  if (caption) fd.append('caption', caption);
  return tgApi(token, 'sendDocument', fd, true);
}

/* Алерт (best effort — любые ошибки глотаем, чтобы не мешать обработке письма) */
async function sendAlert(env, text) {
  try {
    const token = env.tg_bot_token;
    const chatIds = String(env.tg_bot_target_uids || '')
      .split(/[,\s;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!token || chatIds.length === 0) return;
    for (const chatId of chatIds) {
      try {
        await tgApi(token, 'sendMessage', {
          chat_id: chatId,
          text: String(text).slice(0, 4000),
          disable_web_page_preview: true,
        });
        await sleep(TG_SEND_GAP_MS);
      } catch (e) {
        console.error('alert to ' + chatId + ' failed:', e);
      }
    }
  } catch (e) {
    console.error('sendAlert failed:', e);
  }
}

/* Запрос к Bot API с ретраями (сетевые ошибки, 5xx, 429 + retry_after) */
async function tgApi(token, method, payload, isForm) {
  let lastErr = null;
  for (let attempt = 1; attempt <= TG_ATTEMPTS; attempt++) {
    try {
      const res = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
        method: 'POST',
        ...(isForm
          ? { body: payload }
          : { body: JSON.stringify(payload), headers: { 'content-type': 'application/json' } }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.ok) return data.result;
      if (data.error_code === 429) {
        const wait = Math.min(((data.parameters && data.parameters.retry_after) || 3) * 1000, 15000);
        lastErr = new Error('TG ' + method + ': 429 too many requests');
        await sleep(wait);
        continue;
      }
      throw new Error('TG ' + method + ' → ' + data.error_code + ': ' + (data.description || 'unknown'));
    } catch (e) {
      lastErr = e;
      if (attempt < TG_ATTEMPTS) await sleep(TG_RETRY_DELAY_MS * attempt);
    }
  }
  throw lastErr || new Error('TG ' + method + ' failed');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ============================ СБОРКА ПАКЕТА ============================ */

function buildPackage(message, parsed, rawBytes, parseError, info) {
  const p = parsed || {
    subject: '', from: null, to: [], cc: [], bcc: [], replyTo: null, date: '',
    messageId: '', inReplyTo: '', text: '', html: '', attachments: [], headers: [],
  };
  const mh = (n) => { try { return message.headers.get(n) || ''; } catch (e) { return ''; } };

  const fromLine = p.from ? fmtAddr(p.from) : mh('from') || message.from || '';
  const toLine = (p.to && p.to.length) ? p.to.map(fmtAddr).join(', ') : mh('to') || message.to || '';
  const subject = p.subject || mh('subject') || '(без темы)';
  const dateStr = p.date || mh('date');
  const ts = formatTimestamp(dateStr);

  /* инфа о письме — для алертов */
  info.from = fromLine;
  info.theme = subject;
  info.ts = ts.unix + ' (' + ts.local + ')';

  /* --- текстовое тело: всегда уходит файлом body.txt (в сообщение — никогда) --- */
  let bodyText = p.text || '';
  let textNote = '';
  if (!bodyText && p.html) {
    bodyText = htmlToText(p.html);
    textNote = 'текстовой text/plain-части не было — текст грубо сконвертирован из html, оригинал в body.html';
  }
  if (!bodyText && !p.html) {
    textNote = 'текстовая и html-части отсутствуют';
  }

  /* --- файлы --- */
  const files = [];
  // резервируем имена служебных файлов, чтобы вложения с такими же именами переименовались
  const usedNames = new Set(['metadata.txt', 'original.eml']);
  if (p.html) usedNames.add('body.html');
  if (bodyText) usedNames.add('body.txt');

  const pushFile = (name, blob, label) => { // вложение: имя может конфликтовать
    name = uniqueName(usedNames, sanitizeFilename(name) || 'file.bin');
    files.push({ name, blob, label: label || '', size: blob.size });
  };
  const pushFixed = (name, blob, label) => { // служебный файл: имя уже зарезервировано
    files.push({ name, blob, label: label || '', size: blob.size });
  };

  if (p.html) {
    pushFixed('body.html', new Blob([p.html], { type: 'text/html;charset=utf-8' }), 'html-тело письма');
  }

  (p.attachments || []).forEach((att, i) => {
    try {
      const name = att.filename || autoFilename(att.mimeType, i);
      pushFile(
        name,
        new Blob([att.content], { type: att.mimeType || 'application/octet-stream' }),
        att.related ? 'inline' : 'attachment'
      );
    } catch (e) {
      console.error('attachment skipped:', e);
    }
  });

  if (bodyText) {
    pushFixed('body.txt', new Blob([bodyText], { type: 'text/plain;charset=utf-8' }), 'текст письма');
  }

  /* --- оригинал письма целиком (страховка «ничего не теряется») --- */
  pushFixed('original.eml', new Blob([rawBytes], { type: 'message/rfc822' }), 'полный оригинал письма');

  /* --- metadata.txt: ВСЕ метаданные (первым файлом) --- */
  const metaFile = { name: 'metadata.txt', blob: null, label: 'все метаданные письма', size: 0 };
  files.unshift(metaFile); // вставляем первым — manifest в metadata уже его видит
  const metaText = buildMetadata({
    message, p, mh, rawBytes, parseError, files,
    fromLine, toLine, subject, dateStr, ts, bodyText, textNote,
  });
  metaFile.blob = new Blob([metaText], { type: 'text/plain;charset=utf-8' });
  metaFile.size = metaFile.blob.size;

  return {
    files,
    from: fromLine,
    to: toLine,
    theme: subject,
    ts: ts.unix + ' (' + ts.local + ')',
  };
}

/* Полный файл метаданных */
function buildMetadata(o) {
  const { message, p, mh, rawBytes, parseError, files,
    fromLine, toLine, subject, dateStr, ts, bodyText, textNote } = o;
  const L = [];
  const add = (k, v) => {
    if (v !== undefined && v !== null && String(v).length) L.push(k + ': ' + String(v).slice(0, 500));
  };

  L.push('#email — полные метаданные письма');
  L.push('(сгенерировано воркером; полный оригинал письма — в файле original.eml)');
  L.push('');
  L.push('── summary ──');
  L.push('from: ' + fromLine);
  L.push('to: ' + toLine);
  add('cc', (p.cc || []).map(fmtAddr).join(', ') || mh('cc'));
  add('bcc', (p.bcc || []).map(fmtAddr).join(', ') || mh('bcc'));
  L.push('theme: ' + subject);
  L.push('date: ' + (dateStr || '(нет)'));
  L.push('timestamp: ' + ts.unix + ' (' + ts.utc + ' / ' + ts.local + ')');
  add('message-id', p.messageId || mh('message-id'));
  add('reply-to', p.replyTo ? fmtAddr(p.replyTo) : mh('reply-to'));
  add('in-reply-to', p.inReplyTo || mh('in-reply-to'));
  L.push('');
  L.push('── envelope / тех.инфо ──');
  L.push('envelope-from (MAIL FROM): ' + (message.from || ''));
  L.push('envelope-to (RCPT TO): ' + (message.to || ''));
  L.push('raw-size: ' + rawBytes.length + ' bytes (' + humanSize(rawBytes.length) + ')');
  L.push('mime-parse: ' + (parseError ? 'ошибка (' + parseError + ') — всё в original.eml' : 'ok'));
  L.push('content: text=' + (p.text ? 'yes' : 'no') + ', html=' + (p.html ? 'yes' : 'no') +
    ', attachments=' + (p.attachments || []).length);
  L.push('');
  L.push('── файлы (доставлены в Telegram) ──');
  files.forEach((f, i) => L.push((i + 1) + '. ' + f.name + ' — ' +
    (f.size ? f.size + ' bytes' : 'этот файл') + (f.label ? ' [' + f.label + ']' : '')));
  L.push('');
  L.push('── все заголовки (как пришли) ──');
  let headersText = (p.headers || []).map((h) => h.key + ': ' + h.value).join('\n');
  if (parseError || !headersText) {
    const fb = [];
    try {
      for (const [k, v] of message.headers.entries()) fb.push(k + ': ' + v);
    } catch (e) { /* ignore */ }
    headersText = fb.join('\n') || '(заголовки недоступны)';
  }
  L.push(headersText);
  L.push('');
  L.push('── примечания ──');
  if (bodyText) L.push('- текст письма (' + bodyText.length + ' символов) — в body.txt');
  if (p.html) L.push('- html-тело письма — в body.html');
  if ((p.attachments || []).length) L.push('- все вложения пересланы с оригинальными именами');
  if (textNote) L.push('- ' + textNote);
  L.push('- полный оригинал письма (без потерь) — в original.eml');
  return L.join('\n') + '\n';
}

/* ============================ ПОДПИСИ АЛЬБОМОВ ============================ */

/* Подпись главного альбома: только from/to/theme/timestamp + имена файлов */
function buildMainCaption(pkg, partCount) {
  const total = pkg.files.length;
  const firstSize = Math.min(total, TG_GROUP_SIZE);
  const head = [
    '#email',
    'from: ' + clip(pkg.from, 250),
    'to: ' + clip(pkg.to, 250),
    'theme: ' + clip(pkg.theme, 250),
    'timestamp: ' + pkg.ts,
  ].join('\n');
  const filesHeader = partCount > 1
    ? 'files: ' + total + ' total — part 1/' + partCount +
      ' (this album: files 1-' + firstSize + ', rest in next message)'
    : 'files (' + total + '):';
  return appendFileList(head + '\n' + filesHeader, pkg.files.map((f) => f.name), 0);
}

/* Подпись альбома-продолжения: маркер + привязка к исходному письму */
function buildContinuationCaption(pkg, gi) {
  const total = pkg.files.length;
  const from = gi * TG_GROUP_SIZE;
  const to = Math.min(from + TG_GROUP_SIZE, total);
  const head = [
    '#attachments_continuation',
    'email from: ' + clip(pkg.from, 200),
    'email theme: ' + clip(pkg.theme, 200),
    'timestamp: ' + pkg.ts,
    'part ' + (gi + 1) + '/' + Math.ceil(total / TG_GROUP_SIZE) +
      ' — files ' + (from + 1) + '-' + to + ' of ' + total,
  ].join('\n');
  return appendFileList(head, pkg.files.slice(from, to).map((f) => f.name), from);
}

/* Дописывает нумерованный список имён, пока влезает в лимит подписи */
function appendFileList(text, names, startIndex) {
  let out = text;
  let added = 0;
  for (let i = 0; i < names.length; i++) {
    const line = (startIndex + i + 1) + '. ' + names[i];
    if (out.length + line.length + 2 > TG_CAPTION_SAFE) break;
    out += '\n' + line;
    added++;
  }
  if (added < names.length) {
    out += '\n… +' + (names.length - added) + ' more (full list in metadata.txt)';
  }
  if (out.length > TG_CAPTION_LIMIT) out = safeSlice(out, TG_CAPTION_LIMIT);
  return out;
}

/* ============================ УТИЛИТЫ ТЕКСТА ============================ */

/* Обрезка строки с многоточием */
function clip(s, n) {
  s = String(s == null ? '' : s);
  if (s.length <= n) return s;
  return safeSlice(s, n - 1) + '…';
}

/* Обрезка без разрыва суррогатных пар */
function safeSlice(s, n) {
  if (s.length <= n) return s;
  let cut = n;
  const c = s.charCodeAt(cut - 1);
  if (c >= 0xd800 && c <= 0xdbff) cut--;
  return s.slice(0, cut);
}

/* Дата письма → { unix, utc, local } */
function formatTimestamp(dateStr) {
  let t = dateStr ? new Date(dateStr) : new Date();
  if (isNaN(t.getTime())) t = new Date();
  const unix = Math.floor(t.getTime() / 1000);
  const pad = (x) => String(x).padStart(2, '0');
  const fmt = (d) => d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) +
    ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds());
  const utc = fmt(t) + ' UTC';
  const local = fmt(new Date(t.getTime() + DISPLAY_TZ_OFFSET_MIN * 60000)) + ' ' + DISPLAY_TZ_LABEL;
  return { unix, utc, local };
}

/* Грубая конвертация html → текст (только когда text/plain-части нет) */
function htmlToText(html) {
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|table|blockquote|pre|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(+n); } catch (e) { return ''; } })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => { try { return String.fromCodePoint(parseInt(n, 16)); } catch (e) { return ''; } })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ============================ MIME-ПАРСЕР (без зависимостей) ============================ */

/**
 * Разбирает письмо из байтов.
 * Возвращает { headers, subject, from, to, cc, bcc, replyTo, date, messageId,
 *              inReplyTo, text, html, attachments: [{filename, mimeType, content, related}] }
 */
function parseEmail(bytes) {
  const { headers, bodyStart } = readHeaders(bytes, 0, bytes.length);
  const root = parsePart(bytes, bodyStart, bytes.length, headers);
  const top = (n) => getHeader(headers, n);
  return {
    headers,
    subject: decodeHeaderValue(top('subject')),
    from: parseAddresses(top('from'))[0] || null,
    to: parseAddresses(top('to')),
    cc: parseAddresses(top('cc')),
    bcc: parseAddresses(top('bcc')),
    replyTo: parseAddresses(top('reply-to'))[0] || null,
    date: top('date'),
    messageId: top('message-id'),
    inReplyTo: top('in-reply-to'),
    text: root.text || '',
    html: root.html || '',
    attachments: root.attachments || [],
  };
}

/* Читает заголовки региона [start, end), возвращает их и смещение тела */
function readHeaders(bytes, start, end) {
  const limit = Math.min(end, start + 262144); // 256KB на заголовки достаточно
  let headerEnd = end;
  let bodyStart = end;
  for (let i = start + 1; i < limit; i++) {
    if (bytes[i] !== 10) continue; // \n
    if (bytes[i + 1] === 10) {                       // \n\n
      headerEnd = bytes[i - 1] === 13 ? i - 1 : i;
      bodyStart = i + 2;
      break;
    }
    if (bytes[i + 1] === 13 && bytes[i + 2] === 10) { // \n\r\n (т.е. \r\n\r\n)
      headerEnd = bytes[i - 1] === 13 ? i - 1 : i;
      bodyStart = i + 3;
      break;
    }
  }
  return { headers: parseHeaderLines(latin1(bytes, start, headerEnd)), bodyStart };
}

/* Строки заголовков → [{key, value}] с unfolding; ключ в оригинальном регистре */
function parseHeaderLines(text) {
  const headers = [];
  for (let raw of String(text).split('\n')) {
    raw = raw.replace(/\r$/, '');
    if (!raw) continue;
    if ((raw[0] === ' ' || raw[0] === '\t') && headers.length) {
      headers[headers.length - 1].value += ' ' + raw.replace(/^[\t ]+/, '');
    } else {
      const idx = raw.indexOf(':');
      if (idx <= 0) continue;
      headers.push({ key: raw.slice(0, idx).trim(), value: raw.slice(idx + 1).replace(/^[\t ]+/, '') });
    }
  }
  return headers;
}

function getHeader(headers, name) {
  const n = name.toLowerCase();
  for (const h of headers) if (h.key.toLowerCase() === n) return h.value;
  return '';
}

/* Разбор одной части письма (рекурсивно) */
function parsePart(bytes, start, end, headers) {
  const result = { text: '', html: '', attachments: [] };
  if (start >= end) return result;

  const ctRaw = getHeader(headers, 'content-type') || 'text/plain; charset=us-ascii';
  const { type, params } = parseContentType(ctRaw);
  const cte = (getHeader(headers, 'content-transfer-encoding') || '7bit').trim().toLowerCase();
  const cdRaw = getHeader(headers, 'content-disposition');
  const cd = cdRaw ? parseContentType(cdRaw) : { type: '', params: {} };
  const cid = getHeader(headers, 'content-id').trim();

  /* Вложенное письмо */
  if (type === 'message/rfc822' || type === 'message/global') {
    const asFileName = getFilename(cd.params, params);
    if (cd.type === 'attachment' || asFileName) {
      result.attachments.push({
        filename: asFileName || 'attached.eml',
        mimeType: 'message/rfc822',
        content: decodeBody(bytes, start, end, cte),
        related: false,
      });
    } else {
      const inner = parseEmail(decodeBody(bytes, start, end, cte));
      result.text = inner.text;
      result.html = inner.html;
      result.attachments = inner.attachments;
    }
    return result;
  }

  /* multipart — идём по вложенным частям */
  if (type.indexOf('multipart/') === 0 && params.boundary) {
    for (const seg of splitMultipart(bytes, start, end, params.boundary)) {
      try {
        const sub = readHeaders(bytes, seg.start, seg.end);
        const child = parsePart(bytes, sub.bodyStart, seg.end, sub.headers);
        if (!result.text && child.text) result.text = child.text;
        if (!result.html && child.html) result.html = child.html;
        result.attachments.push(...child.attachments);
      } catch (e) {
        console.error('part parse error:', e);
      }
    }
    return result;
  }

  /* Обычная (листовая) часть */
  const filename = getFilename(cd.params, params);
  const wantBody =
    (type === 'text/plain' || type === 'text/html') && cd.type !== 'attachment' && !filename;

  if (wantBody) {
    const str = decodeCharset(decodeBody(bytes, start, end, cte), params.charset);
    if (type === 'text/plain') { if (!result.text) result.text = str; }
    else if (!result.html) result.html = str;
  } else {
    result.attachments.push({
      filename: filename || '',
      mimeType: type || 'application/octet-stream',
      content: decodeBody(bytes, start, end, cte),
      related: !!cid,
    });
  }
  return result;
}

/* Делит тело multipart по boundary, возвращает [{start, end}] частей */
function splitMultipart(bytes, start, end, boundary) {
  const marker = asciiBytes('--' + boundary);
  const segs = [];
  let cur = null;
  let lineStart = start;
  while (lineStart <= end) {
    let lineEnd = lineStart;
    while (lineEnd < end && bytes[lineEnd] !== 10) lineEnd++;

    if (matchesAt(bytes, lineStart, marker)) {
      let j = lineStart + marker.length;
      while (j < end && (bytes[j] === 32 || bytes[j] === 9)) j++; // transport padding
      let isFinal = false;
      if (j + 1 < end && bytes[j] === 45 && bytes[j + 1] === 45) { isFinal = true; j += 2; }

      if (cur) {
        let e = lineStart;
        if (e > start && bytes[e - 1] === 10) e--;
        if (e > start && bytes[e - 1] === 13) e--;
        cur.end = e;
        segs.push(cur);
        cur = null;
      }
      if (isFinal) break;
      cur = { start: Math.min(lineEnd + 1, end), end: end };
    }

    if (lineEnd >= end) break;
    lineStart = lineEnd + 1;
  }
  if (cur) { cur.end = end; segs.push(cur); } // нет закрывающего boundary — берём до конца
  return segs;
}

/* Content-Type / Content-Disposition → {type, params} */
function parseContentType(v) {
  const s = String(v || '');
  const semi = s.indexOf(';');
  const type = (semi === -1 ? s : s.slice(0, semi)).trim().toLowerCase();
  const params = {};
  if (semi !== -1) {
    // имя параметра может содержать '*' (RFC 2231: filename*, filename*0*)
    const re = /([a-zA-Z0-9_*-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;"\s]+))/g;
    let m;
    while ((m = re.exec(s.slice(semi + 1)))) {
      params[m[1].toLowerCase()] = (m[2] !== undefined ? m[2] : m[3]).trim();
    }
  }
  return { type, params };
}

/* Имя файла из Content-Disposition/Content-Type: plain, RFC 2047, RFC 2231 */
function getFilename(cdParams, ctParams) {
  let name = cdParams.filename || ctParams.name || '';

  let raw2231 = '';
  if (cdParams['filename*'] !== undefined) raw2231 = cdParams['filename*'];
  else {
    let s = '';
    let i = 0;
    while (cdParams['filename*' + i] !== undefined) { s += cdParams['filename*' + i]; i++; }
    if (s) raw2231 = s;
  }
  if (raw2231) {
    const m = /^([a-zA-Z0-9!#$%&+^_`{}~-]+)?'[a-zA-Z0-9-]*'([\s\S]*)$/.exec(raw2231);
    if (m) {
      const charset = m[1] || 'utf-8';
      const bts = [];
      for (let i = 0; i < m[2].length; i++) {
        if (m[2][i] === '%' && isHexStr(m[2][i + 1]) && isHexStr(m[2][i + 2])) {
          bts.push(parseInt(m[2].slice(i + 1, i + 3), 16));
          i += 2;
        } else bts.push(m[2].charCodeAt(i) & 0xff);
      }
      try { name = new TextDecoder(charset).decode(new Uint8Array(bts)); } catch (e) { name = m[2]; }
    }
  }
  if (name) name = decodeHeaderValue(name);
  return name || '';
}

/* Content-Transfer-Encoding → байты */
function decodeBody(bytes, start, end, cte) {
  if (start >= end) return new Uint8Array(0);
  if (cte === 'base64') return decodeBase64(bytes, start, end);
  if (cte === 'quoted-printable') return decodeQuotedPrintable(bytes, start, end);
  return bytes.subarray(start, end);
}

/* base64 → байты (без больших промежуточных строк, чтобы беречь память) */
const B64_REV = (() => {
  const t = new Int16Array(256).fill(-1);
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < A.length; i++) t[A.charCodeAt(i)] = i;
  return t;
})();

function decodeBase64(bytes, start, end) {
  const out = new Uint8Array(Math.max(0, Math.ceil((end - start) / 4) * 3));
  let o = 0, acc = 0, bits = 0;
  for (let i = start; i < end; i++) {
    const c = bytes[i];
    if (c === 61) continue; // '='
    const v = c < 256 ? B64_REV[c] : -1;
    if (v === -1) continue; // пробелы и мусор
    acc = ((acc << 6) | v) & 0xfffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, o);
}

/* quoted-printable → байты */
function decodeQuotedPrintable(bytes, start, end) {
  const out = new Uint8Array(end - start);
  let o = 0;
  const isHexB = (b) =>
    (b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102);
  for (let i = start; i < end; i++) {
    const b = bytes[i];
    if (b !== 61) { out[o++] = b; continue; } // не '='
    if (i + 1 >= end) continue;                // '=' в самом конце — soft break
    if (bytes[i + 1] === 10) { i += 1; continue; }               // =\n
    if (bytes[i + 1] === 13) {                                    // =\r или =\r\n
      i += (i + 2 < end && bytes[i + 2] === 10) ? 2 : 1;
      continue;
    }
    if (isHexB(bytes[i + 1]) && i + 2 < end && isHexB(bytes[i + 2])) {
      out[o++] = parseInt(String.fromCharCode(bytes[i + 1], bytes[i + 2]), 16);
      i += 2;
      continue;
    }
    out[o++] = b; // битый '=' — оставляем как есть
  }
  return out.subarray(0, o);
}

/* Байты → строка в указанной кодировке (с фолбэками) */
const CHARSET_ALIASES = {
  'ks_c_5601-1987': 'euc-kr', 'ks_c_5601': 'euc-kr', 'csksc56011987': 'euc-kr',
  'unknown-8bit': 'utf-8', 'x-unknown': 'utf-8', 'ansi_x3.110-1983': 'windows-1252',
  'iso-8859-1': 'windows-1252',
};

function decodeCharset(bytes, charset) {
  let cs = String(charset || 'utf-8').trim().toLowerCase();
  if (CHARSET_ALIASES[cs]) cs = CHARSET_ALIASES[cs];
  const candidates = cs === 'utf-8' ? ['utf-8'] : [cs, 'utf-8', 'windows-1252'];
  for (const c of candidates) {
    try { return new TextDecoder(c).decode(bytes); } catch (e) { /* пробуем следующую */ }
  }
  return latin1(bytes, 0, bytes.length);
}

/* RFC 2047: =?charset?B?...?= / =?charset?Q?...?= в значениях заголовков */
function decodeHeaderValue(v) {
  if (!v || v.indexOf('=?') === -1) return v || '';
  // пробел между соседними encoded-words игнорируется
  let s = v.replace(/\?=\s+=\?/g, '?==?');
  s = s.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (m, charset, enc, data) => {
    try {
      if (enc === 'b' || enc === 'B') {
        const ab = asciiBytes(data);
        return decodeCharset(decodeBase64(ab, 0, ab.length), charset);
      }
      const tmp = [];
      for (let i = 0; i < data.length; i++) {
        const ch = data[i];
        if (ch === '_') { tmp.push(32); continue; }
        if (ch === '=' && isHexStr(data[i + 1]) && isHexStr(data[i + 2])) {
          tmp.push(parseInt(data.slice(i + 1, i + 3), 16));
          i += 2;
          continue;
        }
        tmp.push(data.charCodeAt(i) & 0xff);
      }
      return decodeCharset(new Uint8Array(tmp), charset);
    } catch (e) {
      return m; // не смогли — оставляем как есть
    }
  });
  return s;
}

/* "Name" <a@b.c>, ... → [{name, address}] */
function parseAddresses(v) {
  if (!v) return [];
  const parts = [];
  let cur = '', inQ = false, inA = false;
  for (const ch of String(v)) {
    if (ch === '"' && !inA) inQ = !inQ;
    else if (ch === '<' && !inQ) inA = true;
    else if (ch === '>' && !inQ) inA = false;
    if (ch === ',' && !inQ && !inA) { parts.push(cur); cur = ''; }
    else cur += ch;
  }
  parts.push(cur);

  const out = [];
  for (let part of parts) {
    part = part.trim();
    if (!part) continue;
    const m = /<([^>]*)>/.exec(part);
    if (m) {
      let name = decodeHeaderValue(part.slice(0, m.index).trim().replace(/^"|"$/g, ''));
      out.push({ name: name, address: m[1].trim() });
    } else if (part.indexOf('@') !== -1 || part.indexOf(':') === -1) {
      out.push({ name: '', address: part });
    }
  }
  return out.filter((a) => a.address);
}

/* ============================ ПРОЧИЕ УТИЛИТЫ ============================ */

const isHexStr = (c) => !!c && /[0-9a-fA-F]/.test(c);

const fmtAddr = (a) => (a ? (a.name ? a.name + ' <' + a.address + '>' : a.address) : '');

function humanSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

/* Байты → строка 1:1 (latin1) — только для небольших кусков (заголовки) */
function latin1(bytes, start, end) {
  let s = '';
  const CHUNK = 8192;
  for (let i = start; i < end; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, end)));
  }
  return s;
}

function asciiBytes(s) {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}

function matchesAt(bytes, pos, marker) {
  if (pos < 0 || pos + marker.length > bytes.length) return false;
  for (let i = 0; i < marker.length; i++) if (bytes[pos + i] !== marker[i]) return false;
  return true; 
}

const MIME_EXT = {
  'application/pdf': 'pdf', 'application/zip': 'zip', 'application/gzip': 'gz',
  'application/json': 'json', 'application/xml': 'xml',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/svg+xml': 'svg', 'audio/mpeg': 'mp3', 'video/mp4': 'mp4',
  'text/plain': 'txt', 'text/html': 'html', 'text/csv': 'csv',
};

function autoFilename(mimeType, idx) {
  let ext = MIME_EXT[mimeType];
  if (!ext && mimeType && mimeType.indexOf('/') > 0) {
    ext = mimeType.split('/')[1].replace(/[^a-z0-9]/gi, '').slice(0, 5);
  }
  return 'attachment-' + (idx + 1) + '.' + (ext || 'bin');
}

function sanitizeFilename(name) {
  return String(name || '')
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, '_')
    .replace(/^\.+/, '_')
    .trim()
    .slice(0, 120);
}

function uniqueName(used, name) {
  if (!used.has(name)) { used.add(name); return name; }
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let i = 2;
  while (used.has(base + '(' + i + ')' + ext)) i++;
  const n = base + '(' + i + ')' + ext;
  used.add(n);
  return n;
}
