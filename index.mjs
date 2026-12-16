// ============================================================
//  BOT DE STICKERS CON SONIDO  (Baileys)
//  Comandos: !sticker  |  !ayuda
// ============================================================
import makeWASocket, {
  useMultiFileAuthState,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  downloadMediaMessage,
  normalizeMessageContent,
  DisconnectReason
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import os from 'os';
import path from 'path';

// ───────────────────────── AJUSTES ─────────────────────────
const CONFIG = {
  MAX_SEGUNDOS: 14,      // duración del sticker (se usan los primeros N segundos del video)
  MIN_SEGUNDOS: 1,       // si el video dura menos, se rechaza
  MAX_STICKER_KB: 800,   // peso objetivo del sticker (si pasa, el bot comprime más)
  COOLDOWN_SEG: 20,      // espera entre pedidos de la misma persona
  MAX_COLA: 5,           // pedidos máximos en espera
  AUTO_LINKS: false,     // true = reacciona a links de redes sin escribir !sticker
  RECORTAR_BORDES: true  // true = quita los bordes negros automáticamente
};

const DOMINIOS_AUTO = /(tiktok\.com|instagram\.com|youtube\.com|youtu\.be|facebook\.com|fb\.watch|twitter\.com|x\.com)/i;
const URL_RE = /https?:\/\/[^\s]+/i;

const logger = pino({ level: 'warn' });
const run = promisify(execFile);

class ErrorUsuario extends Error {}

// ───────────────────────── TEXTO DE AYUDA ─────────────────────────
const textoAyuda = () => `🎬 *Bot de stickers con sonido*

Convierto un video en un sticker animado que *suena* 🔊 (tiene un botón para activar o silenciar el audio).

*Cómo usarlo (elegí una forma):*
1️⃣ Pegá un link:
      !sticker <link de video>
2️⃣ Mandá un video con este texto:
      !sticker
3️⃣ Respondé a un video con:
      !sticker

Funciona con links de TikTok, Instagram, YouTube, X y muchos sitios más.

*Cosas para saber*
• Uso los primeros ${CONFIG.MAX_SEGUNDOS} segundos del video.
• Para empezar más adelante, agregá el segundo: !sticker <link> 30
• Tarda unos segundos. Si hay varios pedidos, hago fila.
• Esperá ${CONFIG.COOLDOWN_SEG} s entre un pedido y otro.
${CONFIG.RECORTAR_BORDES ? '• Quito los bordes negros solo. Si no querés eso, agregá *conborde*.' : '• Para quitar los bordes negros, agregá *sinborde*.'}
• Si no ves el botón de sonido, actualizá WhatsApp.

*Comandos:* !sticker · !ayuda`;

// ───────────────────────── UTILIDADES DE MEDIOS ─────────────────────────
async function duracionMedia(archivo) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', archivo
  ]);
  const n = Number(stdout.trim());
  return Number.isFinite(n) ? n : 0;
}

async function tieneAudio(archivo) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', archivo
  ]);
  return stdout.trim().length > 0;
}

async function dimensiones(archivo) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', archivo
  ]);
  const [w, h] = stdout.trim().split('x').map(Number);
  return { w, h };
}

// Detecta bordes negros analizando hasta 8 s del tramo. Devuelve "w:h:x:y" o null.
async function detectarBorde(origen, inicio, dur) {
  try {
    const { w: W, h: H } = await dimensiones(origen);
    if (!W || !H) return null;

    const { stderr } = await run('ffmpeg', [
      '-hide_banner', '-ss', String(inicio), '-t', String(Math.min(dur, 8)), '-i', origen,
      '-an', '-vf', 'cropdetect=limit=24:round=2:reset=0', '-f', 'null', '-'
    ], { maxBuffer: 50 * 1024 * 1024 });

    const todas = [...stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
    if (!todas.length) return null;
    const [, w, h, x, y] = todas[todas.length - 1].map(Number);

    // Seguridad: si casi no hay borde, o recortaría demasiado (escena oscura), no se toca
    const quita = (W - w) + (H - h);
    if (quita < 8) return null;
    if (w * h < 0.4 * W * H) return null;

    console.log(`[borde] ${W}x${H} -> ${w}x${h} (x=${x}, y=${y})`);
    return `${w}:${h}:${x}:${y}`;
  } catch (e) {
    console.error('[borde] no se pudo detectar:', e.message);
    return null;
  }
}

// Suma la duración de cada cuadro de un WebP animado
function duracionWebp(archivo) {
  const b = fs.readFileSync(archivo);
  let pos = 12, ms = 0;
  while (pos + 8 <= b.length) {
    const id = b.toString('ascii', pos, pos + 4);
    const size = b.readUInt32LE(pos + 4);
    if (id === 'ANMF') ms += b.readUIntLE(pos + 8 + 12, 3);
    pos += 8 + size + (size % 2);
  }
  return ms / 1000;
}

async function descargarLink(url, carpeta) {
  const { stdout } = await run('yt-dlp', [
    '--no-playlist',
    '--max-filesize', '100M',
    '-f', 'bv*[height<=480]+ba/b[height<=480]/b',
    '--merge-output-format', 'mp4',
    '-o', path.join(carpeta, 'origen.%(ext)s'),
    '--print', 'after_move:filepath',
    '--no-simulate',
    url
  ], { timeout: 180000 });
  const ruta = stdout.trim().split('\n').pop();
  if (!ruta || !fs.existsSync(ruta)) throw new Error('yt-dlp no generó el archivo');
  return ruta;
}

async function descargarVideoWA(sock, mensaje, carpeta) {
  const buffer = await downloadMediaMessage(
    mensaje, 'buffer', {},
    { logger, reuploadRequest: sock.updateMediaMessage }
  );
  const ruta = path.join(carpeta, 'origen.mp4');
  fs.writeFileSync(ruta, buffer);
  return ruta;
}

// Genera sticker.webp y audio.ogg del MISMO tramo y con la MISMA duración
async function crearArchivos(origen, carpeta, inicio, recortar) {
  const total = await duracionMedia(origen);
  if (!total) throw new ErrorUsuario('No pude leer ese video.');
  if (inicio >= total) {
    throw new ErrorUsuario(`El video dura ${Math.floor(total)} s y pediste empezar en el segundo ${inicio}.`);
  }

  let dur = Math.min(CONFIG.MAX_SEGUNDOS, total - inicio);
  dur = Math.floor(dur * 20) / 20; // múltiplo de 50 ms (encaja con 20 y 10 fps)
  if (dur < CONFIG.MIN_SEGUNDOS) throw new ErrorUsuario('El video es demasiado corto.');

  const webp = path.join(carpeta, 'sticker.webp');
  const audio = path.join(carpeta, 'audio.ogg');
  const conAudio = await tieneAudio(origen);

  // Audio (si falta sonido al final, se rellena con silencio para igualar la duración)
  if (conAudio) {
    await run('ffmpeg', [
      '-y', '-ss', String(inicio), '-i', origen,
      '-vn', '-af', 'apad', '-t', String(dur),
      '-c:a', 'libopus', '-b:a', '48k', '-ac', '1', audio
    ]);
  }

  // Bordes negros (opcional)
  const crop = recortar ? await detectarBorde(origen, inicio, dur) : null;
  const filtroCrop = crop ? `crop=${crop},` : '';

  // Sticker: se prueba de mayor a menor calidad hasta entrar en el peso objetivo
  const PRESETS = [
    { fps: 20, q: 50 }, { fps: 20, q: 35 },
    { fps: 10, q: 45 }, { fps: 10, q: 30 }, { fps: 10, q: 20 }
  ];
  let kb = 0;
  for (const p of PRESETS) {
    await run('ffmpeg', [
      '-y', '-ss', String(inicio), '-i', origen, '-t', String(dur),
      '-vf', `${filtroCrop}fps=${p.fps},scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0`,
      '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(p.q),
      '-compression_level', '4', '-loop', '0', '-an', webp
    ], { maxBuffer: 20 * 1024 * 1024 });
    kb = fs.statSync(webp).size / 1024;
    if (kb <= CONFIG.MAX_STICKER_KB) break;
  }

  const durWebp = duracionWebp(webp);
  console.log(`[sticker] ${dur}s pedidos | webp ${durWebp.toFixed(2)}s, ${kb.toFixed(0)} KB | audio: ${conAudio ? 'sí' : 'no'}`);
  if (kb > CONFIG.MAX_STICKER_KB) {
    console.log(`[aviso] El sticker pesa ${kb.toFixed(0)} KB (objetivo ${CONFIG.MAX_STICKER_KB}). Si llega en blanco, bajá MAX_SEGUNDOS.`);
  }

  return { webp, audio: conAudio ? audio : null, dur };
}

// ───────────────────────── ENVÍO ─────────────────────────
async function enviarSticker(sock, jid, arch) {
  const bufWebp = fs.readFileSync(arch.webp);

  // Video sin pista de audio: sticker animado normal
  if (!arch.audio) {
    await sock.sendMessage(jid, { sticker: bufWebp, isAnimated: true });
    return;
  }

  const audio = await prepareWAMessageMedia(
    {
      audio: fs.readFileSync(arch.audio),
      mimetype: 'audio/ogg; codecs=opus',
      seconds: Math.round(arch.dur)
    },
    { upload: sock.waUploadToServer }
  );
  const sticker = await prepareWAMessageMedia(
    { sticker: bufWebp, isAnimated: true },
    { upload: sock.waUploadToServer }
  );

  const stickerMessage = {
    ...sticker.stickerMessage,
    isAnimated: true,
    audioMessage: {
      ...audio.audioMessage,
      contextInfo: {
        mediaDomainInfo: {
          mediaKeyDomain: 'MEDIA_KEY_DOMAIN_E2EE',
          e2EeMediaKey: audio.audioMessage.mediaKey
        }
      }
    }
  };

  const contenido = { audioStickerMessage: { message: { stickerMessage } } };
  const msg = generateWAMessageFromContent(jid, contenido, { userJid: sock.user.id });
  await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
}

// ───────────────────────── COLA DE PEDIDOS ─────────────────────────
const cola = [];
const ultimoPedido = new Map();
let procesando = false;

async function procesarCola() {
  if (procesando) return;
  procesando = true;
  while (cola.length) {
    const tarea = cola.shift();
    try { await tarea(); } catch (e) { console.error('Error en la cola:', e); }
  }
  procesando = false;
}

const responder = (sock, jid, m, text) => sock.sendMessage(jid, { text }, { quoted: m });

function mensajeError(e) {
  if (e instanceof ErrorUsuario) return `⚠️ ${e.message}`;
  return '😕 No pude armar el sticker. Puede ser un link privado o no compatible, o un video muy pesado. Probá con otro.';
}

async function hacerSticker(sock, jid, m, fuente, inicio, recortar) {
  const carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'stk-'));
  try {
    const origen = fuente.tipo === 'link'
      ? await descargarLink(fuente.url, carpeta)
      : await descargarVideoWA(sock, fuente.msg, carpeta);
    const arch = await crearArchivos(origen, carpeta, inicio, recortar);
    await enviarSticker(sock, jid, arch);
  } catch (e) {
    console.error(e);
    await responder(sock, jid, m, mensajeError(e));
  } finally {
    fs.rmSync(carpeta, { recursive: true, force: true });
  }
}

// ───────────────────────── MENSAJES ─────────────────────────
const textoDe = c =>
  c?.conversation ||
  c?.extendedTextMessage?.text ||
  c?.videoMessage?.caption ||
  c?.imageMessage?.caption ||
  '';

async function manejar(sock, m) {
  if (!m.message) return;
  const jid = m.key.remoteJid;
  if (!jid || jid === 'status@broadcast') return;

  const contenido = normalizeMessageContent(m.message);
  const texto = textoDe(contenido).trim();
  if (!texto) return;

  // ¿Es un comando?
  let cmd;
  if (texto.startsWith('!')) {
    cmd = texto.split(/\s+/)[0].slice(1).toLowerCase();
  } else if (CONFIG.AUTO_LINKS && DOMINIOS_AUTO.test(texto)) {
    cmd = 'sticker';
  } else {
    return;
  }

  if (['ayuda', 'help', 'comandos'].includes(cmd)) {
    await responder(sock, jid, m, textoAyuda());
    return;
  }
  if (!['sticker', 's'].includes(cmd)) return;

  // ¿De dónde sale el video?
  const ctx = contenido?.extendedTextMessage?.contextInfo || contenido?.videoMessage?.contextInfo;
  const citado = ctx?.quotedMessage ? normalizeMessageContent(ctx.quotedMessage) : null;

  let fuente = null;
  if (contenido?.videoMessage) {
    fuente = { tipo: 'wa', msg: m };
  } else if (citado?.videoMessage) {
    fuente = {
      tipo: 'wa',
      msg: {
        key: { remoteJid: jid, id: ctx.stanzaId, participant: ctx.participant, fromMe: false },
        message: ctx.quotedMessage
      }
    };
  } else {
    const url = (texto.match(URL_RE) || (citado ? textoDe(citado).match(URL_RE) : null) || [])[0];
    if (url) fuente = { tipo: 'link', url };
  }

  if (!fuente) {
    await responder(sock, jid, m, 'Pasame un link, mandame un video con *!sticker* o respondé a un video con *!sticker*.\nEscribí *!ayuda* para ver cómo funciona.');
    return;
  }

  // Segundo de inicio opcional: !sticker <link> 30
  const args = texto.split(/\s+/).slice(1);
  const inicio = args.map(Number).find(n => Number.isFinite(n) && n >= 0) ?? 0;

  // Bordes negros: 'sinborde' los quita, 'conborde' los deja; si no, manda CONFIG
  const palabras = args.map(a => a.toLowerCase());
  const recortar = palabras.includes('sinborde') ? true
    : palabras.includes('conborde') ? false
    : CONFIG.RECORTAR_BORDES;

  // Límites por persona y por cola
  const quien = m.key.participant || jid;
  const ahora = Date.now();
  const espera = CONFIG.COOLDOWN_SEG * 1000 - (ahora - (ultimoPedido.get(quien) || 0));
  if (espera > 0) {
    await responder(sock, jid, m, `⏱️ Esperá ${Math.ceil(espera / 1000)} s para pedir otro.`);
    return;
  }
  if (cola.length >= CONFIG.MAX_COLA) {
    await responder(sock, jid, m, '🚦 Hay muchos pedidos en espera. Probá en un rato.');
    return;
  }
  ultimoPedido.set(quien, ahora);

  const delante = cola.length + (procesando ? 1 : 0);
  await responder(sock, jid, m, delante > 0
    ? `⏳ Estás en la fila (puesto ${delante + 1}). Ya te lo armo…`
    : '⏳ Armando tu sticker…');

  cola.push(() => hacerSticker(sock, jid, m, fuente, inicio, recortar));
  procesarCola();
}

// ───────────────────────── CONEXIÓN ─────────────────────────
async function iniciar() {
  const { state, saveCreds } = await useMultiFileAuthState('sesion');
  const sock = makeWASocket({ auth: state, logger });
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('Escaneá este QR con el número del bot:');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') console.log('Bot listo ✅');
    if (connection === 'close') {
      const codigo = lastDisconnect?.error?.output?.statusCode;
      if (codigo === DisconnectReason.loggedOut) {
        console.log('Sesión cerrada desde el celular. Borrá la carpeta "sesion" y reiniciá.');
        process.exit(1);
      }
      if (codigo === DisconnectReason.connectionReplaced) {
        console.log('Otra conexión está usando esta sesión. Cerrala y reiniciá.');
        process.exit(1);
      }
      console.log('Conexión cerrada (código', codigo, '). Reconectando…');
      setTimeout(iniciar, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      try { await manejar(sock, m); } catch (e) { console.error('Error:', e); }
    }
  });
}

iniciar();