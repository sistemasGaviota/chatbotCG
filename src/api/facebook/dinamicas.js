// ═══════════════════════════════════════════════════════════════
// api/facebook/dinamicas.js
// Motor aislado de dinámicas de Facebook (Posts, En Vivo y Messenger).
//  - Escucha comentarios de publicaciones/álbumes/Live (entry.changes: feed)
//  - Ignora comentarios de la propia Página y respuestas anidadas
//  - Resuelve fotos hijas dentro de álbumes (subMediaIds + fallback comment->post)
//  - Idempotencia persistente en MongoDB (dinamicafblogs)
//  - Respuesta pública rotativa (opcional) + 1 Private Reply por Messenger
//  - Botón puente postback (prefijo "FB_DINAMICA:") que abre ventana 24 h
//    y envía secuencialmente Paso 6 -> Paso 7 (Podcast) -> Paso 8 (Extra)
//  - Palabras clave en Messenger Inbox respetando SIEMPRE crisis y flujos activos de Gavi
//  - NUNCA modifica las sesiones ni los flujos del chatbot Gavi
// ═══════════════════════════════════════════════════════════════
const { almacenDinamicasFb, normalizarPalabra } = require('../../db/dinamicasFb');
const { esRiesgoInmediato } = require('../../utils/validators');
const { DATOS } = require('../../config/datos');
const { getAllSessions } = require('../../db/sessions');

const GRAPH_VERSION = 'v23.0';
const PREFIJO_POSTBACK = 'FB_DINAMICA:';
const PAUSA_COLA_MS = Number(process.env.FB_DINAMICAS_PAUSA_MS ?? 400);
const PAUSA_ENTRE_DMS_MS = Number(process.env.FB_DINAMICAS_PAUSA_DMS_MS ?? 250);
const CACHE_PAGINA_MS = 60 * 60 * 1000;

let cachePagina = { exp: 0, id: '', name: '', link: 'https://www.facebook.com' };
let colaPromesa = Promise.resolve();

const esperar = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

function encolar(tarea) {
  const siguiente = colaPromesa.then(async () => {
    try {
      return await tarea();
    } finally {
      await esperar(PAUSA_COLA_MS);
    }
  });
  colaPromesa = siguiente.catch(() => {});
  return siguiente;
}

function esCrisisLocal(texto) {
  if (esRiesgoInmediato(texto)) return true;
  const norm = String(texto || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const frases = Array.isArray(DATOS?.palabrasEmergencia) ? DATOS.palabrasEmergencia : [];
  return frases.some((f) => f && norm.includes(f));
}

function usuarioEnFlujoGavi(senderId) {
  try {
    const sesiones = getAllSessions();
    const s = sesiones ? sesiones[`fb_${senderId}`] : null;
    return Boolean(s && s.flow);
  } catch {
    return false;
  }
}

function urlGraph(ruta) {
  const token = (process.env.MESSENGER_PAGE_ACCESS_TOKEN || '').trim();
  const sep = ruta.includes('?') ? '&' : '?';
  return `https://graph.facebook.com/${GRAPH_VERSION}${ruta}${sep}access_token=${encodeURIComponent(token)}`;
}

async function fetchMetaFb(ruta, opciones = {}) {
  const token = (process.env.MESSENGER_PAGE_ACCESS_TOKEN || '').trim();
  if (!token) return { ok: false, status: 0, json: {}, error: 'FALTA_TOKEN' };
  try {
    const r = await fetch(urlGraph(ruta), opciones);
    const text = await r.text();
    let json = {};
    try { json = JSON.parse(text); } catch { /* sin JSON */ }
    if (!r.ok) {
      console.error('[FB DINAMICAS] Meta respondió error:', r.status, text.slice(0, 300));
    }
    return { ok: r.ok, status: r.status, json };
  } catch (err) {
    console.error('[FB DINAMICAS] Error de red con Meta:', err.message);
    return { ok: false, status: 0, json: {}, error: err.message };
  }
}

async function obtenerPaginaPropia() {
  if (cachePagina.exp > Date.now() && cachePagina.id) {
    return cachePagina;
  }
  const r = await fetchMetaFb('/me?fields=id,name,link');
  if (r.ok && r.json?.id) {
    cachePagina = {
      exp: Date.now() + CACHE_PAGINA_MS,
      id: String(r.json.id),
      name: String(r.json.name || 'Casa Gaviota'),
      link: String(r.json.link || 'https://www.facebook.com'),
    };
  }
  return cachePagina;
}

// ─── Llamadas a Meta: comentario público y Messenger ───
async function responderComentarioPublicoFb(commentId, mensaje) {
  const r = await fetchMetaFb(`/${encodeURIComponent(commentId)}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: String(mensaje).slice(0, 500) }),
  });
  return r.ok;
}

async function enviarMessengerFb(recipient, message, { esPrivateReply = false } = {}) {
  const payload = esPrivateReply
    ? { recipient, message }
    : { recipient, messaging_type: 'RESPONSE', message };
  const r = await fetchMetaFb('/me/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return r.ok;
}

function plantillaBotones(texto, botones) {
  return {
    attachment: {
      type: 'template',
      payload: {
        template_type: 'button',
        text: String(texto || '').slice(0, 640),
        buttons: botones.slice(0, 3),
      },
    },
  };
}

function plantillaEnlaces(texto, enlaces) {
  return plantillaBotones(
    texto,
    enlaces.slice(0, 3).map((e) => ({
      type: 'web_url',
      url: e.url,
      title: String(e.texto || 'Abrir enlace').slice(0, 20),
    }))
  );
}

function enlacesComoTexto(texto, enlaces) {
  const lineas = (enlaces || []).map((e) => `${e.texto}: ${e.url}`);
  return [texto, ...lineas].filter(Boolean).join('\n\n').slice(0, 2000);
}

async function enviarBloqueMensaje(recipient, textoRaw, enlacesRaw, { esPrivateReply = false } = {}) {
  const texto = String(textoRaw || '').trim();
  const enlaces = Array.isArray(enlacesRaw) ? enlacesRaw.filter((e) => e?.texto && e?.url).slice(0, 3) : [];
  if (!texto && !enlaces.length) return false;

  if (!enlaces.length) {
    return enviarMessengerFb(recipient, { text: texto.slice(0, 2000) }, { esPrivateReply });
  }

  const textoTarjeta = texto || 'Toca el botón para abrir el enlace:';
  if (textoTarjeta.length <= 640) {
    const ok = await enviarMessengerFb(recipient, plantillaEnlaces(textoTarjeta, enlaces), { esPrivateReply });
    if (ok) return true;
  }
  return enviarMessengerFb(recipient, { text: enlacesComoTexto(texto, enlaces) }, { esPrivateReply });
}

// Entrega secuencial: Paso 6 (obligatorio) -> Paso 7 (Podcast) -> Paso 8 (Extra libre)
async function enviarEntregaFinal(recipient, dinamica, { esPrivateReplyUnico = false } = {}) {
  const okPrincipal = await enviarBloqueMensaje(recipient, dinamica.mensajeEntrega, dinamica.enlaces, {
    esPrivateReply: esPrivateReplyUnico,
  });
  if (!okPrincipal || esPrivateReplyUnico) return okPrincipal;

  const enlacesPodcast = Array.isArray(dinamica.enlacesPodcast)
    ? dinamica.enlacesPodcast.filter((e) => e?.texto && e?.url).slice(0, 3)
    : [];
  const tienePodcast = Boolean(dinamica.podcastActivo)
    && (Boolean(String(dinamica.mensajePodcast || '').trim()) || enlacesPodcast.length > 0);
  if (tienePodcast) {
    await esperar(PAUSA_ENTRE_DMS_MS);
    await enviarBloqueMensaje(recipient, dinamica.mensajePodcast, enlacesPodcast, { esPrivateReply: false });
  }

  const enlacesExtra = Array.isArray(dinamica.enlacesExtra)
    ? dinamica.enlacesExtra.filter((e) => e?.texto && e?.url).slice(0, 3)
    : [];
  const tieneExtra = Boolean(String(dinamica.mensajeExtra || '').trim()) || enlacesExtra.length > 0;
  if (tieneExtra) {
    await esperar(PAUSA_ENTRE_DMS_MS);
    await enviarBloqueMensaje(recipient, dinamica.mensajeExtra, enlacesExtra, { esPrivateReply: false });
  }

  return true;
}

// ─── Coincidencia de palabras clave ───
function coincideTexto(texto, dinamica) {
  const limpio = normalizarPalabra(texto);
  if (!limpio) return false;
  if (dinamica.modoCoincidencia === 'cualquiera') return true;

  const palabras = Array.isArray(dinamica.palabrasClave) ? dinamica.palabrasClave : [];
  if (!palabras.length) return false;

  if (dinamica.modoCoincidencia === 'exacta') {
    return palabras.includes(limpio);
  }
  const tokens = limpio.split(' ');
  return palabras.some((kw) => (kw.includes(' ') ? limpio.includes(kw) : tokens.includes(kw)));
}

function elegirRespuestaPublica(dinamica) {
  const lista = Array.isArray(dinamica.respuestasComentario)
    ? dinamica.respuestasComentario.filter(Boolean)
    : [];
  if (!lista.length) return '¡Listo! 💙 Te enviamos la información por Messenger.';
  return lista[Math.floor(Math.random() * lista.length)];
}

async function resolverPostPadrePorComentario(commentId) {
  const r = await fetchMetaFb(`/${encodeURIComponent(commentId)}?fields=post{id,status_type}`);
  if (!r.ok) return { postId: '', esLive: false };
  const postId = String(r.json?.post?.id || '').trim();
  const statusType = String(r.json?.post?.status_type || '').toLowerCase();
  return { postId, esLive: statusType.includes('live') };
}

// ─── 1. Entrada desde webhook: comentario en publicación, álbum o Facebook Live ───
async function manejarEventoFeed(value) {
  if (!value || typeof value !== 'object') return { atendido: false, motivo: 'vacio' };
  if (value.item !== 'comment' || value.verb !== 'add') {
    return { atendido: false, motivo: 'no_es_comentario_nuevo' };
  }

  const commentId = String(value.comment_id || '').trim();
  const postId = String(value.post_id || '').trim();
  const parentId = String(value.parent_id || '').trim();
  const videoId = String(value.video_id || '').trim();
  const fromId = String(value.from?.id || '').trim();
  const texto = String(value.message || '').trim();

  if (!commentId || !texto) return { atendido: false, motivo: 'incompleto' };

  // En Facebook, los comentarios de nivel superior suelen traer parent_id === post_id.
  // Solo ignoramos respuestas anidadas a otro comentario (parent_id distinto de post_id).
  if (parentId && postId && parentId !== postId) {
    return { atendido: false, motivo: 'respuesta_anidada' };
  }

  // Ignorar comentarios hechos por la propia Página
  const pagina = await obtenerPaginaPropia();
  if (fromId && pagina.id && fromId === pagina.id) {
    return { atendido: false, motivo: 'comentario_propio' };
  }

  const ids = [postId, videoId].filter(Boolean);
  let esLive = Boolean(videoId) || String(value.post?.status_type || '').toLowerCase().includes('live');

  const alm = almacenDinamicasFb();
  let candidatas = await alm.dinamicas.activasParaPost(ids, { esLive });

  // Respaldo para fotos individuales dentro de álbumes: resolver el post padre si no hubo match específico
  const tieneEspecifica = candidatas.some((d) => d.mediaId !== '*' && d.mediaId !== '*live');
  if (!tieneEspecifica && await alm.dinamicas.tieneDinamicasEspecificasActivas()) {
    const padre = await resolverPostPadrePorComentario(commentId);
    if (padre.postId && !ids.includes(padre.postId)) {
      ids.push(padre.postId);
      if (padre.esLive) esLive = true;
      candidatas = await alm.dinamicas.activasParaPost(ids, { esLive });
    }
  }

  if (!candidatas.length) return { atendido: false, motivo: 'sin_dinamica' };

  // Prioridad: 1) específica del post/álbum/live, 2) *live, 3) * (global)
  const prioridad = (d) => {
    if (d.mediaId !== '*' && d.mediaId !== '*live') return 0;
    if (d.mediaId === '*live') return 1;
    return 2;
  };
  candidatas.sort((a, b) => prioridad(a) - prioridad(b));

  const dinamica = candidatas.find((d) => coincideTexto(texto, d));
  if (!dinamica) return { atendido: false, motivo: 'sin_coincidencia' };

  // Idempotencia persistente por comment_id
  const eventKey = `fb_cmt:${commentId}`;
  const reg = await alm.logs.registrarUnico({
    eventKey,
    dinamicaId: dinamica.id,
    fbUserId: fromId || 'desconocido',
    estado: dinamica.modoEntrega === 'puente' ? 'pendiente_boton' : 'enviando_directo',
  });
  if (reg.duplicado) return { atendido: false, motivo: 'duplicado' };

  await alm.dinamicas.incrementarStat(dinamica.id, 'activaciones');

  await encolar(async () => {
    if (dinamica.responderPublico !== false && (dinamica.respuestasComentario || []).length) {
      await responderComentarioPublicoFb(commentId, elegirRespuestaPublica(dinamica));
    }

    const recipient = { comment_id: commentId };
    let dmOk = false;

    if (dinamica.modoEntrega === 'puente') {
      const botones = [
        {
          type: 'postback',
          title: String(dinamica.textoBotonInicial || 'Quiero la info 💙').slice(0, 20),
          payload: `${PREFIJO_POSTBACK}OPEN:${dinamica.id}`,
        },
      ];
      if (dinamica.invitarSeguir) {
        botones.push({
          type: 'web_url',
          url: pagina.link || 'https://www.facebook.com',
          title: 'Ver página 💙',
        });
      }
      const msgPuente = plantillaBotones(
        dinamica.mensajeInicialDM || '¡Hola! 💙 Gracias por comentar en Casa Gaviota. Toca el botón de abajo para enviarte la información:',
        botones
      );
      dmOk = await enviarMessengerFb(recipient, msgPuente, { esPrivateReply: true });
      if (dmOk) {
        await alm.dinamicas.incrementarStat(dinamica.id, 'dmsEnviados');
      } else {
        await alm.logs.actualizarPorClave(eventKey, { estado: 'error_dm' });
      }
    } else {
      dmOk = await enviarEntregaFinal(recipient, dinamica, { esPrivateReplyUnico: true });
      if (dmOk) {
        await alm.dinamicas.incrementarStat(dinamica.id, 'dmsEnviados');
        await alm.dinamicas.incrementarStat(dinamica.id, 'entregas');
        await alm.logs.actualizarPorClave(eventKey, { estado: 'entregado' });
      } else {
        await alm.logs.actualizarPorClave(eventKey, { estado: 'error_dm' });
      }
    }
  });

  return { atendido: true, dinamicaId: dinamica.id };
}

// ─── 2. Entrada desde webhook: clic en botón puente de Messenger ───
function esPostbackDinamicaFb(payload) {
  return typeof payload === 'string' && payload.startsWith(PREFIJO_POSTBACK);
}

async function manejarPostbackDinamicaFb(senderId, payload) {
  if (!senderId || !esPostbackDinamicaFb(payload)) return { atendido: false };

  const partes = payload.slice(PREFIJO_POSTBACK.length).split(':');
  const accion = partes[0]; // 'OPEN'
  const dinamicaId = partes.slice(1).join(':');
  if (accion !== 'OPEN' || !dinamicaId) return { atendido: false };

  const alm = almacenDinamicasFb();
  const dinamica = await alm.dinamicas.porId(dinamicaId);
  if (!dinamica) {
    await enviarMessengerFb(
      { id: senderId },
      { text: 'Esta dinámica ya no está activa. 💙 Si necesitas información de Casa Gaviota, escribe *menú*.' }
    );
    return { atendido: true, estado: 'no_encontrada' };
  }

  const ok = await enviarEntregaFinal({ id: senderId }, dinamica, { esPrivateReplyUnico: false });
  if (ok) {
    await alm.dinamicas.incrementarStat(dinamica.id, 'dmsEnviados');
    await alm.dinamicas.incrementarStat(dinamica.id, 'entregas');
  }
  return { atendido: true, dinamicaId: dinamica.id, estado: ok ? 'entregado' : 'error_dm' };
}

// ─── 3. Entrada desde webhook: palabra clave en Messenger Inbox directo ───
async function manejarMensajeMessenger({ messageId = '', senderId = '', texto = '' } = {}) {
  const uid = String(senderId || '').trim();
  const txt = String(texto || '').trim();
  if (!uid || !txt) return { atendido: false, motivo: 'incompleto' };

  // Seguridad 1: cualquier señal de crisis SIEMPRE pasa directo a Gavi
  if (esCrisisLocal(txt)) {
    return { atendido: false, motivo: 'crisis_para_gavi' };
  }

  // Seguridad 2: si la usuaria está a mitad de un cuestionario/flujo de Gavi, NO interrumpir
  if (usuarioEnFlujoGavi(uid)) {
    return { atendido: false, motivo: 'en_flujo_gavi' };
  }

  const alm = almacenDinamicasFb();
  const candidatas = await alm.dinamicas.activasParaMessenger();
  if (!candidatas.length) return { atendido: false, motivo: 'sin_dinamica' };

  // Seguridad 3: nunca permitir 'cualquiera' en Messenger Inbox
  const dinamica = candidatas.find((d) => d.modoCoincidencia !== 'cualquiera' && coincideTexto(txt, d));
  if (!dinamica) return { atendido: false, motivo: 'sin_coincidencia' };

  const eventKey = `fb_msg:${String(messageId || `${uid}:${Date.now()}`)}`;
  const reg = await alm.logs.registrarUnico({
    eventKey,
    dinamicaId: dinamica.id,
    fbUserId: uid,
    estado: 'enviando_messenger',
  });
  if (reg.duplicado) return { atendido: true, motivo: 'duplicado' };

  await alm.dinamicas.incrementarStat(dinamica.id, 'activaciones');
  const ok = await enviarEntregaFinal({ id: uid }, dinamica, { esPrivateReplyUnico: false });
  if (ok) {
    await alm.dinamicas.incrementarStat(dinamica.id, 'dmsEnviados');
    await alm.dinamicas.incrementarStat(dinamica.id, 'entregas');
    await alm.logs.actualizarPorClave(eventKey, { estado: 'entregado' });
  } else {
    await alm.logs.actualizarPorClave(eventKey, { estado: 'error_dm' });
  }
  return { atendido: true, dinamicaId: dinamica.id, estado: ok ? 'entregado' : 'error_dm' };
}

module.exports = {
  manejarEventoFeed,
  manejarPostbackDinamicaFb,
  manejarMensajeMessenger,
  esPostbackDinamicaFb,
  coincideTexto,
  PREFIJO_POSTBACK,
};
