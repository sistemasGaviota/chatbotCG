// ═══════════════════════════════════════════════════════════════
// db/dinamicasFb.js
// Almacenamiento de las dinámicas de Facebook (Posts, En Vivo y Messenger).
//  - Con MONGO_URI: guarda en MongoDB Atlas (colecciones
//    `dinamicafacebooks` y `dinamicafblogs`).
//  - Sin MONGO_URI (pruebas locales): guarda en `dinamicas_fb.json`
//    para desarrollar sin tocar la base de datos de producción.
// ═══════════════════════════════════════════════════════════════
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MODOS_COINCIDENCIA = ['contiene', 'exacta', 'cualquiera'];
const TIPOS_ORIGEN = ['post', 'live', 'messenger'];
const MODOS_ENTREGA = ['directo', 'puente'];
const MAX_BOTONES = 3;

const normalizarPalabra = (s) => String(s || '')
  .toLowerCase()
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^\p{L}\p{N}\s]/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim();

function limpiarTexto(v, max = 1000) {
  return String(v ?? '').trim().slice(0, max);
}

function sanitizarSubMediaIds(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((x) => limpiarTexto(x, 120)).filter(Boolean))].slice(0, 50);
}

function sanitizarMediaInfo(info) {
  if (!info || typeof info !== 'object') return null;
  return {
    mediaType: limpiarTexto(info.mediaType, 30),
    etiquetaTipo: limpiarTexto(info.etiquetaTipo, 40),
    tituloCorto: limpiarTexto(info.tituloCorto, 120),
    caption: limpiarTexto(info.caption, 200),
    imagenUrl: '',
    fecha: limpiarTexto(info.fecha, 60),
    gradient: limpiarTexto(info.gradient, 160),
    permalink: limpiarTexto(info.permalink, 500),
    subMediaIds: sanitizarSubMediaIds(info.subMediaIds),
  };
}

function validarListaEnlaces(rawEnlaces, { max = MAX_BOTONES, etiqueta = 'mensaje' } = {}) {
  const lista = Array.isArray(rawEnlaces) ? rawEnlaces : [];
  const enlaces = [];
  for (const e of lista) {
    const texto = limpiarTexto(e?.texto, 20);
    const url = limpiarTexto(e?.url, 500);
    if (!texto && !url) continue;
    if (!texto) {
      return { ok: false, error: `Cada botón de enlace en ${etiqueta} necesita un texto (máx. 20 caracteres).` };
    }
    if (!/^https?:\/\/[^\s)]+$/i.test(url)) {
      return { ok: false, error: `El enlace de "${texto}" (${etiqueta}) debe empezar con http:// o https:// y no llevar espacios.` };
    }
    enlaces.push({ texto, url });
  }
  if (enlaces.length > max) {
    return { ok: false, error: `En ${etiqueta} puedes agregar como máximo ${max} botón(es) con enlace.` };
  }
  return { ok: true, enlaces };
}

function validarDinamicaFb(body) {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Datos de la dinámica inválidos.' };
  }

  let tipoOrigen = TIPOS_ORIGEN.includes(body.tipoOrigen) ? body.tipoOrigen : 'post';
  let mediaId = limpiarTexto(body.mediaId, 120);
  if (tipoOrigen === 'messenger' || mediaId === '*messenger') {
    tipoOrigen = 'messenger';
    mediaId = '*messenger';
  } else if (mediaId === '*live') {
    tipoOrigen = 'live';
  }
  if (!mediaId) {
    return { ok: false, error: 'Debes seleccionar una publicación, un En Vivo o Messenger.' };
  }

  const nombre = limpiarTexto(body.nombre, 120);
  if (nombre.length < 2) {
    return { ok: false, error: 'Escribe un nombre para identificar la dinámica (mínimo 2 caracteres).' };
  }

  const modoCoincidencia = MODOS_COINCIDENCIA.includes(body.modoCoincidencia)
    ? body.modoCoincidencia
    : 'contiene';

  const requierePalabra = tipoOrigen === 'messenger' || mediaId === '*' || mediaId === '*live';
  if (requierePalabra && modoCoincidencia === 'cualquiera') {
    return {
      ok: false,
      error: 'En dinámicas globales (* / *live) o de Messenger Inbox debes definir al menos una palabra clave para no interferir con Gavi ni saturar comentarios.',
    };
  }

  const rawPalabras = Array.isArray(body.palabrasClave)
    ? body.palabrasClave
    : String(body.palabrasClave || '').split(',');
  const palabrasClave = modoCoincidencia === 'cualquiera'
    ? []
    : [...new Set(rawPalabras.map(normalizarPalabra).filter(Boolean))].slice(0, 20);

  if (modoCoincidencia !== 'cualquiera' && !palabrasClave.length) {
    return { ok: false, error: 'Agrega al menos una palabra clave.' };
  }

  const responderPublico = tipoOrigen === 'messenger' ? false : body.responderPublico !== false;
  const rawRespuestas = Array.isArray(body.respuestasComentario) ? body.respuestasComentario : [];
  const respuestasComentario = rawRespuestas
    .map((r) => limpiarTexto(r, 500))
    .filter(Boolean)
    .slice(0, 10);

  if (responderPublico && !respuestasComentario.length) {
    return { ok: false, error: 'Agrega al menos una respuesta pública al comentario (o apaga la opción de respuesta pública).' };
  }

  const modoEntrega = tipoOrigen === 'messenger'
    ? 'directo'
    : (MODOS_ENTREGA.includes(body.modoEntrega) ? body.modoEntrega : 'puente');

  const mensajeInicialDM = limpiarTexto(
    body.mensajeInicialDM || '¡Hola! 💙 Gracias por comentar en Casa Gaviota. Toca el botón de abajo para enviarte la información:',
    640
  );
  const textoBotonInicial = limpiarTexto(body.textoBotonInicial || 'Quiero la info 💙', 20);
  const invitarSeguir = Boolean(body.invitarSeguir);

  // Paso 6: mensaje principal (obligatorio, máximo 3 botones)
  const resEnlaces = validarListaEnlaces(body.enlaces, {
    max: MAX_BOTONES,
    etiqueta: 'el mensaje principal (Paso 6)',
  });
  if (!resEnlaces.ok) return resEnlaces;
  const enlaces = resEnlaces.enlaces;

  const mensajeEntregaRaw = String(body.mensajeEntrega ?? '').trim();
  if (!mensajeEntregaRaw) {
    return { ok: false, error: 'Escribe el mensaje principal (Paso 6) que se enviará por Messenger.' };
  }
  const limiteMensaje = enlaces.length > 0 ? 640 : 2000;
  if (mensajeEntregaRaw.length > limiteMensaje) {
    return {
      ok: false,
      error: `El mensaje principal (Paso 6) supera el límite de ${limiteMensaje} caracteres permitido por Messenger${enlaces.length > 0 ? ' en tarjetas con botones' : ''}.`,
    };
  }

  // Paso 7: mensaje opcional de Podcast (máximo 3 botones)
  const podcastActivo = Boolean(body.podcastActivo);
  const mensajePodcastRaw = String(body.mensajePodcast ?? '').trim();
  if (mensajePodcastRaw.length > 1000) {
    return { ok: false, error: 'El mensaje del podcast (Paso 7) supera los 1000 caracteres.' };
  }
  const resEnlacesPodcast = validarListaEnlaces(body.enlacesPodcast, {
    max: MAX_BOTONES,
    etiqueta: 'el mensaje del podcast (Paso 7)',
  });
  if (!resEnlacesPodcast.ok) return resEnlacesPodcast;

  // Paso 8: mensaje extra libre (máximo 3 botones; si queda vacío no envía nada)
  const mensajeExtraRaw = String(body.mensajeExtra ?? '').trim();
  if (mensajeExtraRaw.length > 1000) {
    return { ok: false, error: 'El mensaje extra (Paso 8) supera los 1000 caracteres.' };
  }
  const resEnlacesExtra = validarListaEnlaces(body.enlacesExtra, {
    max: MAX_BOTONES,
    etiqueta: 'el mensaje extra (Paso 8)',
  });
  if (!resEnlacesExtra.ok) return resEnlacesExtra;

  // Fecha y hora de pausa automática (CDMX, UTC-6)
  const expiraEn = limpiarTexto(body.expiraEn, 10);
  if (expiraEn && !/^\d{4}-\d{2}-\d{2}$/.test(expiraEn)) {
    return { ok: false, error: 'La fecha de pausa no tiene un formato válido (AAAA-MM-DD).' };
  }
  const expiraHora = expiraEn ? limpiarTexto(body.expiraHora, 5) : '';
  if (expiraHora && !/^([01]\d|2[0-3]):[0-5]\d$/.test(expiraHora)) {
    return { ok: false, error: 'La hora de pausa no tiene un formato válido (HH:MM).' };
  }

  const mediaInfo = sanitizarMediaInfo(body.mediaInfo);
  const subMediaIds = sanitizarSubMediaIds(
    Array.isArray(body.subMediaIds) && body.subMediaIds.length
      ? body.subMediaIds
      : mediaInfo?.subMediaIds
  );

  return {
    ok: true,
    valor: {
      tipoOrigen,
      mediaId,
      subMediaIds,
      mediaInfo,
      nombre,
      activa: body.activa !== false,
      expiraEn,
      expiraHora,
      modoCoincidencia,
      palabrasClave,
      responderPublico,
      respuestasComentario,
      modoEntrega,
      mensajeInicialDM,
      textoBotonInicial,
      invitarSeguir,
      mensajeEntrega: mensajeEntregaRaw,
      enlaces,
      podcastActivo,
      mensajePodcast: mensajePodcastRaw,
      enlacesPodcast: resEnlacesPodcast.enlaces,
      mensajeExtra: mensajeExtraRaw,
      enlacesExtra: resEnlacesExtra.enlaces,
    },
  };
}

function fechaLimiteExpiracion(dinamica) {
  if (!dinamica?.expiraEn) return null;
  const hora = dinamica.expiraHora && /^([01]\d|2[0-3]):[0-5]\d$/.test(dinamica.expiraHora)
    ? `${dinamica.expiraHora}:59`
    : '23:59:59';
  const limite = new Date(`${dinamica.expiraEn}T${hora}-06:00`);
  return Number.isNaN(limite.getTime()) ? null : limite;
}

function estaExpirada(dinamica, ahora = new Date()) {
  const limite = fechaLimiteExpiracion(dinamica);
  if (!limite) return false;
  return ahora > limite;
}

function estaVigente(dinamica, ahora = new Date()) {
  if (!dinamica?.activa) return false;
  return !estaExpirada(dinamica, ahora);
}

// ─── Almacén en archivo local (pruebas sin MONGO_URI) ────────────
function almacenArchivo() {
  const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..');
  const ARCHIVO = path.join(DATA_DIR, 'dinamicas_fb.json');

  const leer = () => {
    try {
      const d = JSON.parse(fs.readFileSync(ARCHIVO, 'utf8'));
      return {
        dinamicas: Array.isArray(d.dinamicas) ? d.dinamicas : [],
        logs: Array.isArray(d.logs) ? d.logs : [],
      };
    } catch {
      return { dinamicas: [], logs: [] };
    }
  };

  const escribir = (d) => {
    fs.writeFileSync(ARCHIVO + '.tmp', JSON.stringify(d, null, 2), 'utf8');
    fs.renameSync(ARCHIVO + '.tmp', ARCHIVO);
  };

  const clonar = (x) => (x ? JSON.parse(JSON.stringify(x)) : x);

  return {
    tipo: 'archivo',
    dinamicas: {
      async listar() {
        return clonar(leer().dinamicas).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      },
      async porId(id) {
        return clonar(leer().dinamicas.find((d) => d.id === id) || null);
      },
      async activasParaPost(idsCandidatos = [], { esLive = false } = {}) {
        const ids = new Set((Array.isArray(idsCandidatos) ? idsCandidatos : [idsCandidatos]).map((x) => String(x || '').trim()).filter(Boolean));
        const ahora = new Date();
        return clonar(leer().dinamicas).filter((d) => {
          if (!estaVigente(d, ahora)) return false;
          if (d.tipoOrigen === 'messenger') return false;
          if (d.mediaId === '*') return true;
          if (esLive && d.mediaId === '*live') return true;
          if (ids.has(d.mediaId)) return true;
          const subs = Array.isArray(d.subMediaIds) ? d.subMediaIds : [];
          return subs.some((s) => ids.has(s));
        });
      },
      async tieneDinamicasEspecificasActivas() {
        const ahora = new Date();
        return leer().dinamicas.some(
          (d) => d.tipoOrigen !== 'messenger' && d.mediaId !== '*' && d.mediaId !== '*live' && estaVigente(d, ahora)
        );
      },
      async activasParaMessenger() {
        const ahora = new Date();
        return clonar(leer().dinamicas).filter(
          (d) => (d.tipoOrigen === 'messenger' || d.mediaId === '*messenger') && estaVigente(d, ahora)
        );
      },
      async crear(doc) {
        const db = leer();
        const ahora = new Date().toISOString();
        const nuevo = {
          id: crypto.randomUUID(),
          ...doc,
          stats: { activaciones: 0, dmsEnviados: 0, entregas: 0 },
          createdAt: ahora,
          updatedAt: ahora,
        };
        db.dinamicas.unshift(nuevo);
        escribir(db);
        return clonar(nuevo);
      },
      async actualizar(id, cambios) {
        const db = leer();
        const d = db.dinamicas.find((x) => x.id === id);
        if (!d) return null;
        Object.assign(d, cambios, { updatedAt: new Date().toISOString() });
        escribir(db);
        return clonar(d);
      },
      async eliminar(id) {
        const db = leer();
        const antes = db.dinamicas.length;
        db.dinamicas = db.dinamicas.filter((x) => x.id !== id);
        if (db.dinamicas.length === antes) return false;
        escribir(db);
        return true;
      },
      async incrementarStat(id, campo) {
        if (!['activaciones', 'dmsEnviados', 'entregas'].includes(campo)) return;
        const db = leer();
        const d = db.dinamicas.find((x) => x.id === id);
        if (!d) return;
        d.stats = d.stats || { activaciones: 0, dmsEnviados: 0, entregas: 0 };
        d.stats[campo] = (d.stats[campo] || 0) + 1;
        escribir(db);
      },
    },
    logs: {
      async registrarUnico({ eventKey, dinamicaId, fbUserId, estado = 'iniciado' }) {
        const db = leer();
        if (db.logs.some((l) => l.eventKey === eventKey)) {
          return { duplicado: true };
        }
        const ahora = new Date().toISOString();
        const log = {
          id: crypto.randomUUID(),
          eventKey,
          dinamicaId,
          fbUserId,
          estado,
          createdAt: ahora,
          updatedAt: ahora,
        };
        db.logs.unshift(log);
        if (db.logs.length > 5000) db.logs.length = 5000;
        escribir(db);
        return { duplicado: false, log: clonar(log) };
      },
      async actualizarPorClave(eventKey, cambios) {
        const db = leer();
        const l = db.logs.find((x) => x.eventKey === eventKey);
        if (!l) return null;
        Object.assign(l, cambios, { updatedAt: new Date().toISOString() });
        escribir(db);
        return clonar(l);
      },
    },
  };
}

// ─── Almacén en MongoDB Atlas (producción) ───────────────────────
function almacenMongo() {
  const mongoose = require('mongoose');
  require('./mongo');

  const enlaceSchema = new mongoose.Schema({
    texto: { type: String, required: true },
    url: { type: String, required: true },
  }, { _id: false });

  const dinamicaFbSchema = new mongoose.Schema({
    tipoOrigen: { type: String, enum: TIPOS_ORIGEN, default: 'post', index: true },
    mediaId: { type: String, required: true, index: true },
    subMediaIds: { type: [String], default: [], index: true },
    mediaInfo: { type: mongoose.Schema.Types.Mixed, default: null },
    nombre: { type: String, required: true },
    activa: { type: Boolean, default: true, index: true },
    expiraEn: { type: String, default: '' },
    expiraHora: { type: String, default: '' },
    modoCoincidencia: { type: String, enum: MODOS_COINCIDENCIA, default: 'contiene' },
    palabrasClave: { type: [String], default: [] },
    responderPublico: { type: Boolean, default: true },
    respuestasComentario: { type: [String], default: [] },
    modoEntrega: { type: String, enum: MODOS_ENTREGA, default: 'puente' },
    mensajeInicialDM: { type: String, default: '' },
    textoBotonInicial: { type: String, default: 'Quiero la info 💙' },
    invitarSeguir: { type: Boolean, default: false },
    mensajeEntrega: { type: String, required: true },
    enlaces: { type: [enlaceSchema], default: [] },
    podcastActivo: { type: Boolean, default: false },
    mensajePodcast: { type: String, default: '' },
    enlacesPodcast: { type: [enlaceSchema], default: [] },
    mensajeExtra: { type: String, default: '' },
    enlacesExtra: { type: [enlaceSchema], default: [] },
    stats: {
      activaciones: { type: Number, default: 0 },
      dmsEnviados: { type: Number, default: 0 },
      entregas: { type: Number, default: 0 },
    },
  }, { timestamps: true });

  const logFbSchema = new mongoose.Schema({
    eventKey: { type: String, required: true, unique: true },
    dinamicaId: { type: String, required: true, index: true },
    fbUserId: { type: String, required: true, index: true },
    estado: { type: String, default: 'iniciado' },
  }, { timestamps: true });
  logFbSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

  const DinamicaFacebook = mongoose.models.DinamicaFacebook
    || mongoose.model('DinamicaFacebook', dinamicaFbSchema);
  const DinamicaFbLog = mongoose.models.DinamicaFbLog
    || mongoose.model('DinamicaFbLog', logFbSchema);

  const normDoc = (d) => (d ? { ...d, id: String(d._id) } : null);
  const esIdValido = (id) => (mongoose.isValidObjectId
    ? mongoose.isValidObjectId(id)
    : /^[a-f\d]{24}$/i.test(String(id)));

  return {
    tipo: 'mongo',
    dinamicas: {
      async listar() {
        return (await DinamicaFacebook.find({}).sort({ createdAt: -1 }).lean()).map(normDoc);
      },
      async porId(id) {
        return esIdValido(id) ? normDoc(await DinamicaFacebook.findById(id).lean()) : null;
      },
      async activasParaPost(idsCandidatos = [], { esLive = false } = {}) {
        const ids = [...new Set((Array.isArray(idsCandidatos) ? idsCandidatos : [idsCandidatos]).map((x) => String(x || '').trim()).filter(Boolean))];
        const mediaIds = [...ids, '*'];
        if (esLive) mediaIds.push('*live');

        const orConds = [{ mediaId: { $in: mediaIds } }];
        if (ids.length) orConds.push({ subMediaIds: { $in: ids } });

        const docs = await DinamicaFacebook.find({
          activa: true,
          tipoOrigen: { $ne: 'messenger' },
          $or: orConds,
        }).lean();
        const ahora = new Date();
        return docs.filter((d) => estaVigente(d, ahora)).map(normDoc);
      },
      async tieneDinamicasEspecificasActivas() {
        const count = await DinamicaFacebook.countDocuments({
          activa: true,
          tipoOrigen: { $ne: 'messenger' },
          mediaId: { $nin: ['*', '*live'] },
        });
        return count > 0;
      },
      async activasParaMessenger() {
        const docs = await DinamicaFacebook.find({
          activa: true,
          $or: [{ tipoOrigen: 'messenger' }, { mediaId: '*messenger' }],
        }).lean();
        const ahora = new Date();
        return docs.filter((d) => estaVigente(d, ahora)).map(normDoc);
      },
      async crear(doc) {
        const creado = await DinamicaFacebook.create(doc);
        return normDoc(creado.toObject());
      },
      async actualizar(id, cambios) {
        if (!esIdValido(id)) return null;
        await DinamicaFacebook.updateOne({ _id: id }, { $set: cambios });
        return normDoc(await DinamicaFacebook.findById(id).lean());
      },
      async eliminar(id) {
        if (!esIdValido(id)) return false;
        const r = await DinamicaFacebook.deleteOne({ _id: id });
        return r.deletedCount > 0;
      },
      async incrementarStat(id, campo) {
        if (!esIdValido(id) || !['activaciones', 'dmsEnviados', 'entregas'].includes(campo)) return;
        await DinamicaFacebook.updateOne({ _id: id }, { $inc: { [`stats.${campo}`]: 1 } });
      },
    },
    logs: {
      async registrarUnico({ eventKey, dinamicaId, fbUserId, estado = 'iniciado' }) {
        try {
          const doc = await DinamicaFbLog.create({
            eventKey,
            dinamicaId: String(dinamicaId),
            fbUserId: String(fbUserId),
            estado,
          });
          return { duplicado: false, log: normDoc(doc.toObject()) };
        } catch (err) {
          if (err && err.code === 11000) return { duplicado: true };
          throw err;
        }
      },
      async actualizarPorClave(eventKey, cambios) {
        await DinamicaFbLog.updateOne({ eventKey }, { $set: cambios });
        return normDoc(await DinamicaFbLog.findOne({ eventKey }).lean());
      },
    },
  };
}

let _almacen = null;
function almacenDinamicasFb() {
  if (!_almacen) {
    const uri = process.env.MONGO_URI || process.env.mongoURI;
    _almacen = uri ? almacenMongo() : almacenArchivo();
  }
  return _almacen;
}

module.exports = {
  almacenDinamicasFb,
  validarDinamicaFb,
  normalizarPalabra,
  estaVigente,
  estaExpirada,
  fechaLimiteExpiracion,
  MAX_BOTONES,
};
