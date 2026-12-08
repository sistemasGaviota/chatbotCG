const express = require('express');
const router = express.Router();
const { verifySignature } = require('../shared/verifySignature');
const { plantillaBoton } = require('../../utils/enlaces');
const { responder, yaProcesado, descargarImagen, enviarConBotones, clasificarAdjuntos } = require('../shared/canal');
const {
  manejarEventoFeed,
  manejarPostbackDinamicaFb,
  manejarMensajeMessenger,
  esPostbackDinamicaFb,
} = require('../facebook/dinamicas');

// Meta verifica el webhook con este GET (se configura en developers.facebook.com)
router.get('/', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.MESSENGER_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

async function enviarMensaje(destinatarioId, message) {
  try {
    const r = await fetch(`https://graph.facebook.com/v23.0/me/messages?access_token=${encodeURIComponent(process.env.MESSENGER_PAGE_ACCESS_TOKEN || '')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { id: destinatarioId }, messaging_type: 'RESPONSE', message }),
    });
    if (!r.ok) console.error('[MESSENGER] Error enviando mensaje:', await r.text());
    return r.ok;
  } catch (err) {
    console.error('[MESSENGER] Error enviando mensaje:', err.message);
    return false;
  }
}

// Messenger permite hasta 2000 caracteres por mensaje; los enlaces salen como botón
const enviarMessenger = (id, texto) => enviarConBotones(texto, {
  max: 1800,
  enviarTexto: (t) => enviarMensaje(id, { text: t }),
  enviarBoton: (e) => enviarMensaje(id, plantillaBoton(e)),
});

async function manejar(body) {
  if (body?.object !== 'page') return;
  for (const entry of body.entry || []) {
    // 1. Comentarios en publicaciones, álbumes y En Vivo de Facebook (feed)
    for (const ch of entry.changes || []) {
      if (ch?.field === 'feed' && ch.value) {
        try { await manejarEventoFeed(ch.value); }
        catch (err) { console.error('[FB DINAMICAS] Error en feed:', err.message); }
      }
    }

    for (const ev of entry.messaging || []) {
      const senderId = ev.sender?.id;
      if (!senderId) continue;

      // 2. Clic en botón puente de dinámicas FB (prefijo "FB_DINAMICA:"): no entra a Gavi
      if (ev.postback?.payload && esPostbackDinamicaFb(ev.postback.payload)) {
        try { await manejarPostbackDinamicaFb(senderId, ev.postback.payload); }
        catch (err) { console.error('[FB DINAMICAS] Error en postback:', err.message); }
        continue;
      }

      // Botón "Comenzar" de la página: se trata como un saludo
      if (ev.postback) {
        const r = await responder({ userId: `fb_${senderId}`, texto: ev.postback.title || 'hola' });
        if (r) await enviarMessenger(senderId, r);
        continue;
      }

      if (!ev.message || ev.message.is_echo) continue; // ignora lo que manda la propia página
      if (yaProcesado(ev.message.mid)) continue;

      const texto = ev.message.text || '';
      const { imagenUrl, audio } = clasificarAdjuntos(ev.message.attachments);

      // Menciones en historias, etiquetas, publicaciones compartidas, tarjetas de contacto, reels...
      // NO se contestan nada: solo se atienden textos, fotos de comprobante y notas de voz.
      if (!texto.trim() && !imagenUrl && !audio) {
        console.log('[MESSENGER] Ignorado: mención, etiqueta u otro adjunto que no se contesta.');
        continue;
      }

      // 3. Palabra clave en Messenger Inbox (solo si no es crisis ni flujo activo de Gavi)
      if (texto.trim()) {
        try {
          const rFb = await manejarMensajeMessenger({
            messageId: ev.message.mid,
            senderId,
            texto,
          });
          if (rFb?.atendido) continue;
        } catch (err) {
          console.error('[FB DINAMICAS] Error en Messenger Inbox:', err.message);
        }
      }

      // "fb_" separa las sesiones de Facebook de las de otros canales
      const respuesta = await responder({
        userId: `fb_${senderId}`,
        texto,
        imagen: imagenUrl ? () => descargarImagen(imagenUrl) : null,
        otro: audio && !texto.trim() && !imagenUrl,
      });
      if (respuesta) await enviarMessenger(senderId, respuesta);
    }
  }
}

router.post('/', verifySignature, (req, res) => {
  res.sendStatus(200); // responde rápido a Meta; el mensaje se procesa después
  manejar(req.body).catch((err) => console.error('[MESSENGER]', err));
});

module.exports = router;
module.exports.manejar = manejar;