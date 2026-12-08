// ═══════════════════════════════════════════════════════════════
// api/facebook/posts.js
// Lee las publicaciones reales y Lives de la Página de Facebook
// usando MESSENGER_PAGE_ACCESS_TOKEN (Graph API v23.0).
//  - Caché en memoria de 5 min para no saturar Meta al refrescar
//  - Extrae también subMediaIds (fotos hijas en álbumes/galerías)
// ═══════════════════════════════════════════════════════════════
const GRAPH_VERSION = 'v23.0';
const CACHE_TTL_MS = 5 * 60 * 1000;

let cachePosts = { exp: 0, clave: '', data: null };

const GRADIENTES = [
  'linear-gradient(135deg, #1877F2 0%, #0F4791 100%)',
  'linear-gradient(135deg, #d63381 0%, #8f1d58 100%)',
  'linear-gradient(135deg, #16aab4 0%, #0d6e75 100%)',
  'linear-gradient(135deg, #E53935 0%, #9A1B32 100%)',
  'linear-gradient(135deg, #6B2D5C 0%, #3A2430 100%)',
];

function formatearFechaCorta(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString('es-MX', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return '';
  }
}

function crearTituloCorto(texto, mediaType) {
  const limpio = String(texto || '').replace(/\s+/g, ' ').trim();
  if (limpio) return limpio.length > 52 ? `${limpio.slice(0, 51)}…` : limpio;
  if (mediaType === 'LIVE') return 'Transmisión en vivo';
  if (mediaType === 'VIDEO') return 'Video / Reel de la Página';
  if (mediaType === 'ALBUM') return 'Álbum / Galería de fotos';
  if (mediaType === 'PHOTO') return 'Publicación con foto';
  return 'Publicación de Facebook';
}

function detectarTipoPost(post, liveVideoIds) {
  const att = post?.attachments?.data?.[0] || null;
  const attType = String(att?.type || '').toLowerCase();
  const attMediaType = String(att?.media_type || '').toLowerCase();
  const statusType = String(post?.status_type || '').toLowerCase();
  const targetId = String(att?.target?.id || '');

  if (
    attType.includes('live')
    || (targetId && liveVideoIds.has(targetId))
    || liveVideoIds.has(String(post.id || ''))
  ) {
    return { mediaType: 'LIVE', etiquetaTipo: '🔴 En vivo (Live)' };
  }
  if (attType === 'album' || (att?.subattachments?.data?.length || 0) > 1) {
    return { mediaType: 'ALBUM', etiquetaTipo: '🗂️ Álbum' };
  }
  if (attMediaType === 'video' || attType.includes('video') || statusType.includes('video')) {
    return { mediaType: 'VIDEO', etiquetaTipo: '🎬 Video / Reel' };
  }
  if (attMediaType === 'photo' || attType.includes('photo') || post.full_picture) {
    return { mediaType: 'PHOTO', etiquetaTipo: '🖼️ Foto' };
  }
  return { mediaType: 'STATUS', etiquetaTipo: '📝 Texto / Enlace' };
}

function extraerSubMediaIds(post) {
  const ids = new Set();
  for (const att of post?.attachments?.data || []) {
    if (att?.target?.id) ids.add(String(att.target.id));
    for (const sub of att?.subattachments?.data || []) {
      if (sub?.target?.id) ids.add(String(sub.target.id));
    }
  }
  return [...ids].slice(0, 50);
}

function normalizarPostFb(post, idx, liveVideoIds) {
  const { mediaType, etiquetaTipo } = detectarTipoPost(post, liveVideoIds);
  const att = post?.attachments?.data?.[0] || null;
  const imagenUrl = post.full_picture
    || att?.media?.image?.src
    || att?.subattachments?.data?.[0]?.media?.image?.src
    || '';
  const caption = String(post.message || post.story || att?.title || '').trim();

  return {
    id: String(post.id),
    mediaType,
    etiquetaTipo,
    tituloCorto: crearTituloCorto(caption, mediaType),
    caption: caption || '(Sin texto en la publicación)',
    imagenUrl,
    fecha: formatearFechaCorta(post.created_time),
    timestamp: post.created_time || '',
    permalink: post.permalink_url || '',
    subMediaIds: extraerSubMediaIds(post),
    gradient: GRADIENTES[idx % GRADIENTES.length],
  };
}

async function fetchJson(url) {
  const r = await fetch(url);
  const text = await r.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* sin JSON */ }
  return { ok: r.ok, status: r.status, json };
}

async function listarPublicacionesFacebook({ limit = 24, after = '', refresh = false } = {}) {
  const token = (process.env.MESSENGER_PAGE_ACCESS_TOKEN || '').trim();
  if (!token) {
    return {
      ok: false,
      codigo: 'FALTA_TOKEN',
      error: 'Falta MESSENGER_PAGE_ACCESS_TOKEN en las variables de entorno del servidor.',
    };
  }

  const lim = Math.min(Math.max(Number(limit) || 24, 1), 50);
  const claveCache = `${lim}:${after}`;
  if (!refresh && cachePosts.data && cachePosts.clave === claveCache && cachePosts.exp > Date.now()) {
    return { ok: true, ...cachePosts.data, desdeCache: true };
  }

  const base = `https://graph.facebook.com/${GRAPH_VERSION}`;
  const qsToken = `access_token=${encodeURIComponent(token)}`;

  try {
    // 1. Datos de la Página conectada
    const rMe = await fetchJson(`${base}/me?fields=id,name,link&${qsToken}`);
    if (!rMe.ok) {
      return {
        ok: false,
        codigo: rMe.status === 401 || rMe.json?.error?.code === 190 ? 'TOKEN_INVALIDO' : 'ERROR_META',
        error: rMe.json?.error?.message || 'No se pudo consultar la Página de Facebook.',
        detalleMeta: rMe.json?.error || null,
      };
    }
    const pagina = {
      id: String(rMe.json?.id || ''),
      name: String(rMe.json?.name || 'Página de Facebook'),
      link: String(rMe.json?.link || 'https://www.facebook.com'),
    };

    // 2. Detectar Live Videos recientes (best-effort; si no hay permiso, no rompe nada)
    const liveVideoIds = new Set();
    try {
      const rLive = await fetchJson(`${base}/me/live_videos?fields=id,status,video{id}&limit=15&${qsToken}`);
      if (rLive.ok && Array.isArray(rLive.json?.data)) {
        for (const lv of rLive.json.data) {
          if (lv?.id) liveVideoIds.add(String(lv.id));
          if (lv?.video?.id) liveVideoIds.add(String(lv.video.id));
        }
      }
    } catch { /* opcional */ }

    // 3. Publicaciones de la Página
    const fields = 'id,message,story,created_time,permalink_url,full_picture,status_type,attachments{media_type,type,title,url,media{image{src}},target{id},subattachments{target{id},media{image{src}}}}';
    const afterParam = after ? `&after=${encodeURIComponent(after)}` : '';
    const rPosts = await fetchJson(
      `${base}/me/published_posts?fields=${encodeURIComponent(fields)}&limit=${lim}${afterParam}&${qsToken}`
    );

    if (!rPosts.ok) {
      return {
        ok: false,
        codigo: rPosts.json?.error?.code === 190 ? 'TOKEN_INVALIDO' : 'ERROR_META',
        error: rPosts.json?.error?.message || 'Meta rechazó la consulta de publicaciones de la Página (revisa permiso pages_read_engagement).',
        detalleMeta: rPosts.json?.error || null,
      };
    }

    const raw = Array.isArray(rPosts.json?.data) ? rPosts.json.data : [];
    const posts = raw.map((p, i) => normalizarPostFb(p, i, liveVideoIds));
    const nextCursor = rPosts.json?.paging?.cursors?.after || '';

    const data = { pagina, posts, nextCursor };
    cachePosts = { exp: Date.now() + CACHE_TTL_MS, clave: claveCache, data };
    return { ok: true, ...data, desdeCache: false };
  } catch (err) {
    return {
      ok: false,
      codigo: 'ERROR_RED',
      error: `Error de red consultando Facebook: ${err.message}`,
    };
  }
}

module.exports = { listarPublicacionesFacebook };
