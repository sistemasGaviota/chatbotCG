// ═══════════════════════════════════════════════════════════════
// api/facebook/adminRoutes.js
// Endpoints del panel para consultar publicaciones reales de la Página
// de Facebook y administrar (CRUD) las dinámicas de Facebook + Messenger.
// ═══════════════════════════════════════════════════════════════
const express = require('express');
const { auth, registrarCambio } = require('../admin/auth');
const { listarPublicacionesFacebook } = require('./posts');
const { almacenDinamicasFb, validarDinamicaFb } = require('../../db/dinamicasFb');

const router = express.Router();

// GET /api/admin/facebook/posts — Publicaciones reales de la Página
router.get('/posts', auth(), async (req, res) => {
  const resultado = await listarPublicacionesFacebook({
    limit: req.query.limit,
    after: req.query.after || '',
    refresh: req.query.refresh === '1' || req.query.refresh === 'true',
  });
  if (!resultado.ok) {
    const status = resultado.codigo === 'FALTA_TOKEN' ? 503 : 502;
    return res.status(status).json({
      success: false,
      codigo: resultado.codigo,
      error: resultado.error,
      detalleMeta: resultado.detalleMeta || null,
    });
  }
  res.json({ success: true, ...resultado });
});

// GET /api/admin/facebook/dinamicas — Listar todas las dinámicas de Facebook
router.get('/dinamicas', auth(), async (req, res) => {
  try {
    const alm = almacenDinamicasFb();
    const dinamicas = await alm.dinamicas.listar();
    res.json({ success: true, almacen: alm.tipo, dinamicas });
  } catch (err) {
    console.error('[FB DINAMICAS] listar:', err.message);
    res.status(500).json({ success: false, error: 'No se pudieron cargar las dinámicas de Facebook.' });
  }
});

// POST /api/admin/facebook/dinamicas — Crear dinámica nueva
router.post('/dinamicas', auth(), async (req, res) => {
  try {
    const valid = validarDinamicaFb(req.body);
    if (!valid.ok) return res.status(400).json({ success: false, error: valid.error });

    const alm = almacenDinamicasFb();
    const dinamica = await alm.dinamicas.crear(valid.valor);
    await registrarCambio(req.usuario, {
      tipo: 'facebook',
      seccion: 'Dinámicas FB',
      resumen: `Creó la dinámica FB «${dinamica.nombre}» (${dinamica.activa ? 'activa' : 'pausada'})`,
    });
    res.status(201).json({ success: true, almacen: alm.tipo, dinamica });
  } catch (err) {
    console.error('[FB DINAMICAS] crear:', err.message);
    res.status(500).json({ success: false, error: 'No se pudo guardar la dinámica.' });
  }
});

// PUT /api/admin/facebook/dinamicas/:id — Editar dinámica existente
router.put('/dinamicas/:id', auth(), async (req, res) => {
  try {
    const valid = validarDinamicaFb(req.body);
    if (!valid.ok) return res.status(400).json({ success: false, error: valid.error });

    const alm = almacenDinamicasFb();
    const existente = await alm.dinamicas.porId(req.params.id);
    if (!existente) return res.status(404).json({ success: false, error: 'No se encontró esa dinámica.' });

    const dinamica = await alm.dinamicas.actualizar(req.params.id, valid.valor);
    await registrarCambio(req.usuario, {
      tipo: 'facebook',
      seccion: 'Dinámicas FB',
      resumen: `Editó la dinámica FB «${dinamica.nombre}»`,
    });
    res.json({ success: true, almacen: alm.tipo, dinamica });
  } catch (err) {
    console.error('[FB DINAMICAS] editar:', err.message);
    res.status(500).json({ success: false, error: 'No se pudo actualizar la dinámica.' });
  }
});

// PATCH /api/admin/facebook/dinamicas/:id/estado — Activar o pausar rápido
router.patch('/dinamicas/:id/estado', auth(), async (req, res) => {
  try {
    if (typeof req.body?.activa !== 'boolean') {
      return res.status(400).json({ success: false, error: 'Debes indicar el estado (activa: true/false).' });
    }
    const alm = almacenDinamicasFb();
    const existente = await alm.dinamicas.porId(req.params.id);
    if (!existente) return res.status(404).json({ success: false, error: 'No se encontró esa dinámica.' });

    const dinamica = await alm.dinamicas.actualizar(req.params.id, { activa: req.body.activa });
    await registrarCambio(req.usuario, {
      tipo: 'facebook',
      seccion: 'Dinámicas FB',
      resumen: `${req.body.activa ? 'Activó' : 'Pausó'} la dinámica FB «${dinamica.nombre}»`,
    });
    res.json({ success: true, almacen: alm.tipo, dinamica });
  } catch (err) {
    console.error('[FB DINAMICAS] estado:', err.message);
    res.status(500).json({ success: false, error: 'No se pudo cambiar el estado de la dinámica.' });
  }
});

// DELETE /api/admin/facebook/dinamicas/:id — Eliminar dinámica
router.delete('/dinamicas/:id', auth(), async (req, res) => {
  try {
    const alm = almacenDinamicasFb();
    const existente = await alm.dinamicas.porId(req.params.id);
    if (!existente) return res.status(404).json({ success: false, error: 'No se encontró esa dinámica.' });

    await alm.dinamicas.eliminar(req.params.id);
    await registrarCambio(req.usuario, {
      tipo: 'facebook',
      seccion: 'Dinámicas FB',
      resumen: `Eliminó la dinámica FB «${existente.nombre}»`,
    });
    res.json({ success: true });
  } catch (err) {
    console.error('[FB DINAMICAS] eliminar:', err.message);
    res.status(500).json({ success: false, error: 'No se pudo eliminar la dinámica.' });
  }
});

module.exports = router;
