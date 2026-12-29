/**
 * EG MÚSICA — Mini-app de streaming musical
 *
 * Patrón de egpayChannelRoutes: fábrica que recibe las primitivas de dinero
 * del libro mayor (index.js) para no duplicar contabilidad.
 *
 *   · Catálogo público: la app lo lee directo de Supabase (anon, RLS).
 *   · Escrituras y dinero: siempre por aquí, con la clave de servicio.
 *   · Suscripciones: débito wallet EGPay + PIN → asiento pago_servicio.
 *   · Regalías: 75% de la bolsa del período para los artistas, ponderado
 *     por reproducciones completas (×1) y descargas (×3); 25% plataforma.
 *   · Audio: bucket privado musica-audio, URLs firmadas de corta duración.
 *     El preview de 30 s para no suscriptores lo aplica el reproductor.
 */

const multer = require('multer');
const crypto = require('crypto');

const AUDIO_BUCKET = 'musica-audio';
const COVERS_BUCKET = 'musica-covers';
const SIGNED_URL_TTL = 3600;          // 1 h
const PREVIEW_SECONDS = 30;
const DOWNLOAD_WEIGHT = 3;            // una descarga pesa ×3 en el reparto
const ARTIST_POOL_PCT = 75;

const AUDIO_MIME = /^audio\/(mpeg|mp3|mp4|m4a|aac|wav|x-wav|ogg|flac|webm)$/i;
const IMAGE_MIME = /^image\/(jpeg|jpg|png|webp)$/i;

module.exports = function musicaRoutes({
  express,
  supabase,
  auth,
  requireAdmin,
  walletLimiter,
  money,
  notifyMoney,
  log = console,
}) {
  const router = express.Router();
  const {
    debitWallet,
    creditWallet,
    checkPinForOperation,
    pinErrorResponse,
    walletQuotaError,
    roundAmount,
  } = money;

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (file.fieldname === 'audio') {
        if (AUDIO_MIME.test(file.mimetype)) return cb(null, true);
        return cb(new Error('Formato de audio no soportado (mp3, m4a, wav, ogg, flac)'));
      }
      if (IMAGE_MIME.test(file.mimetype)) return cb(null, true);
      return cb(new Error('Solo imágenes jpeg/png/webp'));
    },
  });

  const fail = (res, e, label) => {
    log.error(`[MUSICA] ${label}:`, e.message || e);
    res.status(500).json({ message: 'Error interno de EG Música' });
  };

  const activeSubscription = async (userId) => {
    const { data } = await supabase
      .from('musica_subscriptions')
      .select('*')
      .eq('user_id', userId)
      .eq('status', 'active')
      .gt('ends_at', new Date().toISOString())
      .order('ends_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    return data || null;
  };

  const myArtist = async (userId) => {
    const { data } = await supabase
      .from('musica_artists')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    return data || null;
  };

  const signedAudioUrl = async (path) => {
    const { data, error } = await supabase.storage
      .from(AUDIO_BUCKET)
      .createSignedUrl(path, SIGNED_URL_TTL);
    if (error) throw new Error(`No se pudo firmar el audio: ${error.message}`);
    return data.signedUrl;
  };

  const uploadBuffer = async (bucket, path, buffer, contentType) => {
    const { error } = await supabase.storage
      .from(bucket)
      .upload(path, buffer, { contentType, upsert: false });
    if (error) throw new Error(`Subida a storage falló: ${error.message}`);
  };

  const publicUrl = (bucket, path) =>
    supabase.storage.from(bucket).getPublicUrl(path).data.publicUrl;

  const extOf = (name, fallback) => {
    const m = /\.([a-z0-9]{2,5})$/i.exec(String(name || ''));
    return m ? m[1].toLowerCase() : fallback;
  };

  // ════════════════════════════════════════════════════════════════
  // ESTADO DEL USUARIO
  // ════════════════════════════════════════════════════════════════

  // GET /api/musica/me — suscripción activa, perfil de artista y cuota
  router.get('/me', auth, async (req, res) => {
    try {
      const [sub, artist] = await Promise.all([
        activeSubscription(req.user.id),
        myArtist(req.user.id),
      ]);
      res.json({
        subscription: sub,
        isArtist: !!artist,
        artist,
        previewSeconds: PREVIEW_SECONDS,
        downloads: sub
          ? {
              quota: sub.download_quota,
              used: sub.downloads_used,
              remaining: sub.download_quota < 0 ? null : Math.max(0, sub.download_quota - sub.downloads_used),
            }
          : { quota: 0, used: 0, remaining: 0 },
      });
    } catch (e) { fail(res, e, 'me'); }
  });

  // GET /api/musica/plans — catálogo de planes
  router.get('/plans', auth, async (req, res) => {
    try {
      const { data, error } = await supabase
        .from('musica_plans').select('*').eq('active', true).order('sort');
      if (error) throw error;
      res.json({ plans: data || [] });
    } catch (e) { fail(res, e, 'plans'); }
  });

  // ════════════════════════════════════════════════════════════════
  // SUSCRIPCIÓN (wallet EGPay + PIN)
  // ════════════════════════════════════════════════════════════════

  router.post('/subscribe', auth, walletLimiter, async (req, res) => {
    try {
      const { plan_id, pin, client_ref } = req.body || {};
      if (!plan_id) return res.status(400).json({ message: 'Plan requerido' });

      const { data: plan } = await supabase
        .from('musica_plans').select('*').eq('id', plan_id).eq('active', true).maybeSingle();
      if (!plan || plan.period_days <= 0) return res.status(404).json({ message: 'Plan no disponible' });

      const price = roundAmount(plan.price_xaf);
      const pinCheck = await checkPinForOperation(req.user.id, pin);
      if (!pinCheck.ok) return pinErrorResponse(res, pinCheck.code);

      const quotaError = await walletQuotaError(req.user.id, 'transfer', price);
      if (quotaError) return res.status(400).json({ message: quotaError, code: 'LIMIT_EXCEEDED' });

      const ref = String(client_ref || crypto.randomUUID());
      const debit = await debitWallet(req.user.id, price, {
        operation: 'pago_servicio',
        account: 'SYS-SUSPENSE',
        concept: `EG Música · ${plan.name}`,
        key: `MUSICA-SUB-${ref}`,
        reference: `plan:${plan.id}`,
      });
      if (!debit.ok) {
        if (debit.code === 'INSUFFICIENT_BALANCE') {
          return res.status(400).json({ message: 'Saldo insuficiente en tu wallet EGPay', code: debit.code });
        }
        return res.status(409).json({ message: 'No se pudo completar el pago', code: debit.code });
      }

      // Idempotencia: el libro ya conocía este client_ref → devolver la existente.
      if (debit.already_posted) {
        const { data: previa } = await supabase
          .from('musica_subscriptions').select('*')
          .eq('journal_id', debit.journal_id).maybeSingle();
        if (previa) return res.json({ subscription: previa, balance: debit.balance, already: true });
      }

      const endsAt = new Date(Date.now() + plan.period_days * 86400000).toISOString();
      const { data: sub, error: subErr } = await supabase
        .from('musica_subscriptions')
        .insert({
          user_id: req.user.id,
          plan_id: plan.id,
          price_xaf: price,
          ends_at: endsAt,
          download_quota: plan.download_quota,
          journal_id: debit.journal_id,
        })
        .select().single();

      if (subErr) {
        // El dinero salió pero la suscripción no se registró: devolver al usuario.
        await creditWallet(req.user.id, price, {
          operation: 'reembolso',
          account: 'SYS-SUSPENSE',
          concept: 'Devolución EG Música (registro fallido)',
          key: `MUSICA-REFUND-${ref}`,
        });
        throw subErr;
      }

      notifyMoney?.(
        req.user.id,
        'EG Música activado',
        `Plan ${plan.name} activo hasta ${new Date(endsAt).toLocaleDateString('es-ES')}. ¡Disfruta la música!`,
        { planId: plan.id },
      );

      res.json({ subscription: sub, balance: debit.balance });
    } catch (e) { fail(res, e, 'subscribe'); }
  });

  // ════════════════════════════════════════════════════════════════
  // ARTISTAS
  // ════════════════════════════════════════════════════════════════

  // POST /api/musica/artist — registro de artista (multipart: photo, cover)
  router.post('/artist', auth, upload.fields([{ name: 'photo', maxCount: 1 }, { name: 'cover', maxCount: 1 }]), async (req, res) => {
    try {
      const existing = await myArtist(req.user.id);
      if (existing) return res.status(409).json({ message: 'Ya tienes un perfil de artista', artist: existing });

      const artistName = String(req.body?.artist_name || '').trim();
      if (artistName.length < 2) return res.status(400).json({ message: 'Nombre artístico requerido' });

      let genres = [];
      try { genres = JSON.parse(req.body?.genres || '[]'); } catch {}
      if (!Array.isArray(genres)) genres = [];

      const id = crypto.randomUUID();
      let photoUrl = null;
      let coverUrl = null;
      const photo = req.files?.photo?.[0];
      const cover = req.files?.cover?.[0];
      if (photo) {
        const path = `artists/${id}/photo.${extOf(photo.originalname, 'jpg')}`;
        await uploadBuffer(COVERS_BUCKET, path, photo.buffer, photo.mimetype);
        photoUrl = publicUrl(COVERS_BUCKET, path);
      }
      if (cover) {
        const path = `artists/${id}/cover.${extOf(cover.originalname, 'jpg')}`;
        await uploadBuffer(COVERS_BUCKET, path, cover.buffer, cover.mimetype);
        coverUrl = publicUrl(COVERS_BUCKET, path);
      }

      const { data: artist, error } = await supabase
        .from('musica_artists')
        .insert({
          id,
          user_id: req.user.id,
          artist_name: artistName,
          bio: String(req.body?.bio || '').slice(0, 2000) || null,
          genres: genres.slice(0, 8).map((g) => String(g).slice(0, 40)),
          photo_url: photoUrl,
          cover_url: coverUrl,
        })
        .select().single();
      if (error) throw error;
      res.json({ artist });
    } catch (e) { fail(res, e, 'artist-register'); }
  });

  // GET /api/musica/artist/me — panel del artista: canciones, stats, regalías
  router.get('/artist/me', auth, async (req, res) => {
    try {
      const artist = await myArtist(req.user.id);
      if (!artist) return res.status(404).json({ message: 'No tienes perfil de artista' });

      const { data: tracks } = await supabase
        .from('musica_tracks').select('*')
        .eq('artist_id', artist.id).neq('status', 'removed')
        .order('created_at', { ascending: false });

      const { data: royalties } = await supabase
        .from('musica_royalties').select('*')
        .eq('artist_id', artist.id)
        .order('period', { ascending: false }).limit(24);

      const { count: followers } = await supabase
        .from('musica_follows').select('*', { count: 'exact', head: true })
        .eq('artist_id', artist.id);

      const t = tracks || [];
      res.json({
        artist,
        tracks: t,
        stats: {
          tracks: t.length,
          plays: t.reduce((a, x) => a + Number(x.play_count || 0), 0),
          downloads: t.reduce((a, x) => a + Number(x.download_count || 0), 0),
          followers: followers || 0,
        },
        royalties: royalties || [],
        earnings_paid: (royalties || [])
          .filter((r) => r.status === 'paid')
          .reduce((a, r) => a + Number(r.amount_xaf || 0), 0),
      });
    } catch (e) { fail(res, e, 'artist-me'); }
  });

  // GET /api/musica/artists/:id — ficha pública del artista + top canciones
  router.get('/artists/:id', auth, async (req, res) => {
    try {
      const { data: artist } = await supabase
        .from('musica_artists').select('*').eq('id', req.params.id).maybeSingle();
      if (!artist) return res.status(404).json({ message: 'Artista no encontrado' });

      const { data: tracks } = await supabase
        .from('musica_tracks').select('*')
        .eq('artist_id', artist.id).eq('status', 'published')
        .order('play_count', { ascending: false }).limit(50);

      const { data: follow } = await supabase
        .from('musica_follows').select('user_id')
        .eq('user_id', req.user.id).eq('artist_id', artist.id).maybeSingle();

      const { user_id, ...publicArtist } = artist;
      res.json({ artist: publicArtist, tracks: tracks || [], following: !!follow });
    } catch (e) { fail(res, e, 'artist-profile'); }
  });

  // POST/DELETE /api/musica/artists/:id/follow — seguir / dejar de seguir
  const setFollow = async (req, res, on) => {
    try {
      const artistId = req.params.id;
      const { data: artist } = await supabase
        .from('musica_artists').select('id').eq('id', artistId).maybeSingle();
      if (!artist) return res.status(404).json({ message: 'Artista no encontrado' });

      if (on) {
        await supabase.from('musica_follows')
          .upsert({ user_id: req.user.id, artist_id: artistId }, { onConflict: 'user_id,artist_id' });
      } else {
        await supabase.from('musica_follows').delete()
          .eq('user_id', req.user.id).eq('artist_id', artistId);
      }
      const { count } = await supabase
        .from('musica_follows').select('*', { count: 'exact', head: true })
        .eq('artist_id', artistId);
      await supabase.from('musica_artists').update({ follower_count: count || 0 }).eq('id', artistId);
      res.json({ following: on, follower_count: count || 0 });
    } catch (e) { fail(res, e, 'follow'); }
  };
  router.post('/artists/:id/follow', auth, (req, res) => setFollow(req, res, true));
  router.delete('/artists/:id/follow', auth, (req, res) => setFollow(req, res, false));

  // ════════════════════════════════════════════════════════════════
  // CANCIONES (subida por el artista)
  // ════════════════════════════════════════════════════════════════

  // POST /api/musica/tracks — multipart: audio (≤25MB), cover (≤5MB)
  router.post('/tracks', auth, upload.fields([{ name: 'audio', maxCount: 1 }, { name: 'cover', maxCount: 1 }]), async (req, res) => {
    try {
      const artist = await myArtist(req.user.id);
      if (!artist) return res.status(403).json({ message: 'Regístrate como artista para subir música' });

      const audio = req.files?.audio?.[0];
      if (!audio) return res.status(400).json({ message: 'Archivo de audio requerido' });
      const title = String(req.body?.title || '').trim();
      if (title.length < 1) return res.status(400).json({ message: 'Título requerido' });

      const id = crypto.randomUUID();
      const audioPath = `${artist.id}/${id}.${extOf(audio.originalname, 'mp3')}`;
      await uploadBuffer(AUDIO_BUCKET, audioPath, audio.buffer, audio.mimetype);

      let coverUrl = null;
      const cover = req.files?.cover?.[0];
      if (cover) {
        const path = `tracks/${id}.${extOf(cover.originalname, 'jpg')}`;
        await uploadBuffer(COVERS_BUCKET, path, cover.buffer, cover.mimetype);
        coverUrl = publicUrl(COVERS_BUCKET, path);
      }

      const duration = parseInt(req.body?.duration_seconds, 10);
      const { data: track, error } = await supabase
        .from('musica_tracks')
        .insert({
          id,
          artist_id: artist.id,
          title: title.slice(0, 160),
          album: String(req.body?.album || '').slice(0, 160) || null,
          genre: String(req.body?.genre || '').slice(0, 40) || null,
          duration_seconds: Number.isFinite(duration) && duration > 0 ? duration : null,
          cover_url: coverUrl,
          audio_path: audioPath,
          audio_mime: audio.mimetype,
          explicit: String(req.body?.explicit || '') === 'true',
        })
        .select().single();
      if (error) throw error;
      res.json({ track });
    } catch (e) { fail(res, e, 'track-upload'); }
  });

  // DELETE /api/musica/tracks/:id — el artista retira su canción (soft)
  router.delete('/tracks/:id', auth, async (req, res) => {
    try {
      const artist = await myArtist(req.user.id);
      if (!artist) return res.status(403).json({ message: 'Solo artistas' });
      const { data: track } = await supabase
        .from('musica_tracks').select('id, artist_id').eq('id', req.params.id).maybeSingle();
      if (!track || track.artist_id !== artist.id) {
        return res.status(404).json({ message: 'Canción no encontrada' });
      }
      await supabase.from('musica_tracks').update({ status: 'removed' }).eq('id', track.id);
      res.json({ ok: true });
    } catch (e) { fail(res, e, 'track-remove'); }
  });

  // GET /api/musica/tracks/:id/stream — URL firmada; full solo suscriptores
  router.get('/tracks/:id/stream', auth, async (req, res) => {
    try {
      const { data: track } = await supabase
        .from('musica_tracks').select('*, artist: musica_artists(id, artist_name, photo_url, user_id)')
        .eq('id', req.params.id).eq('status', 'published').maybeSingle();
      if (!track) return res.status(404).json({ message: 'Canción no disponible' });

      const sub = await activeSubscription(req.user.id);
      const isOwner = track.artist?.user_id === req.user.id;
      const url = await signedAudioUrl(track.audio_path);
      res.json({
        url,
        full: !!sub || isOwner,
        previewSeconds: PREVIEW_SECONDS,
        track,
      });
    } catch (e) { fail(res, e, 'stream'); }
  });

  // POST /api/musica/tracks/:id/play — registrar reproducción
  router.post('/tracks/:id/play', auth, async (req, res) => {
    try {
      const { data: track } = await supabase
        .from('musica_tracks').select('id, artist_id, play_count')
        .eq('id', req.params.id).eq('status', 'published').maybeSingle();
      if (!track) return res.status(404).json({ message: 'Canción no disponible' });

      const seconds = Math.max(0, Math.min(86400, parseInt(req.body?.seconds, 10) || 0));
      const completed = req.body?.completed === true;
      await supabase.from('musica_plays').insert({
        user_id: req.user.id,
        track_id: track.id,
        artist_id: track.artist_id,
        seconds,
        completed,
      });
      if (completed) {
        await supabase.from('musica_tracks')
          .update({ play_count: Number(track.play_count || 0) + 1 })
          .eq('id', track.id);
      }
      res.json({ ok: true });
    } catch (e) { fail(res, e, 'play'); }
  });

  // GET /api/musica/tracks/:id/download — cuota + URL firmada de descarga
  router.get('/tracks/:id/download', auth, async (req, res) => {
    try {
      const sub = await activeSubscription(req.user.id);
      if (!sub) {
        return res.status(402).json({ message: 'Suscríbete para descargar música', code: 'SUBSCRIPTION_REQUIRED' });
      }
      const { data: track } = await supabase
        .from('musica_tracks').select('*, artist: musica_artists(id, artist_name)')
        .eq('id', req.params.id).eq('status', 'published').maybeSingle();
      if (!track) return res.status(404).json({ message: 'Canción no disponible' });

      // Ya descargada antes: no consume cuota otra vez.
      const { data: prev } = await supabase
        .from('musica_downloads').select('id')
        .eq('user_id', req.user.id).eq('track_id', track.id).maybeSingle();

      if (!prev) {
        if (sub.download_quota >= 0 && sub.downloads_used >= sub.download_quota) {
          return res.status(402).json({
            message: 'Has usado todas las descargas de tu plan. Mejora tu plan para más.',
            code: 'QUOTA_EXCEEDED',
          });
        }
        const { error: dlErr } = await supabase.from('musica_downloads').insert({
          user_id: req.user.id,
          track_id: track.id,
          artist_id: track.artist_id,
          subscription_id: sub.id,
        });
        if (dlErr) throw dlErr;
        await supabase.from('musica_subscriptions')
          .update({ downloads_used: sub.downloads_used + 1 }).eq('id', sub.id);
        await supabase.from('musica_tracks')
          .update({ download_count: Number(track.download_count || 0) + 1 }).eq('id', track.id);
      }

      const url = await signedAudioUrl(track.audio_path);
      const remaining = sub.download_quota < 0
        ? null
        : Math.max(0, sub.download_quota - (sub.downloads_used + (prev ? 0 : 1)));
      res.json({ url, track, remaining, alreadyOwned: !!prev });
    } catch (e) { fail(res, e, 'download'); }
  });

  // GET /api/musica/downloads — biblioteca offline del usuario
  router.get('/downloads', auth, async (req, res) => {
    try {
      const { data } = await supabase
        .from('musica_downloads')
        .select('id, created_at, track: musica_tracks(id, title, cover_url, duration_seconds, audio_mime, artist: musica_artists(id, artist_name, photo_url))')
        .eq('user_id', req.user.id)
        .order('created_at', { ascending: false });
      res.json({ downloads: data || [] });
    } catch (e) { fail(res, e, 'downloads-list'); }
  });

  // ════════════════════════════════════════════════════════════════
  // PLAYLISTS
  // ════════════════════════════════════════════════════════════════

  router.get('/playlists', auth, async (req, res) => {
    try {
      const { data: playlists } = await supabase
        .from('musica_playlists').select('*')
        .eq('user_id', req.user.id).order('created_at', { ascending: false });
      const ids = (playlists || []).map((p) => p.id);
      let counts = {};
      if (ids.length) {
        const { data: rows } = await supabase
          .from('musica_playlist_tracks').select('playlist_id').in('playlist_id', ids);
        (rows || []).forEach((r) => { counts[r.playlist_id] = (counts[r.playlist_id] || 0) + 1; });
      }
      res.json({ playlists: (playlists || []).map((p) => ({ ...p, track_count: counts[p.id] || 0 })) });
    } catch (e) { fail(res, e, 'playlists'); }
  });

  router.post('/playlists', auth, async (req, res) => {
    try {
      const name = String(req.body?.name || '').trim();
      if (!name) return res.status(400).json({ message: 'Nombre requerido' });
      const { data, error } = await supabase
        .from('musica_playlists')
        .insert({ user_id: req.user.id, name: name.slice(0, 80) })
        .select().single();
      if (error) throw error;
      res.json({ playlist: data });
    } catch (e) { fail(res, e, 'playlist-create'); }
  });

  const ownedPlaylist = async (userId, id) => {
    const { data } = await supabase
      .from('musica_playlists').select('*').eq('id', id).eq('user_id', userId).maybeSingle();
    return data || null;
  };

  router.get('/playlists/:id', auth, async (req, res) => {
    try {
      const playlist = await ownedPlaylist(req.user.id, req.params.id);
      if (!playlist) return res.status(404).json({ message: 'Playlist no encontrada' });
      const { data: rows } = await supabase
        .from('musica_playlist_tracks')
        .select('position, added_at, track: musica_tracks(id, title, cover_url, duration_seconds, play_count, artist: musica_artists(id, artist_name, photo_url))')
        .eq('playlist_id', playlist.id)
        .order('position');
      res.json({ playlist, tracks: (rows || []).map((r) => r.track).filter(Boolean) });
    } catch (e) { fail(res, e, 'playlist-get'); }
  });

  router.post('/playlists/:id/tracks', auth, async (req, res) => {
    try {
      const playlist = await ownedPlaylist(req.user.id, req.params.id);
      if (!playlist) return res.status(404).json({ message: 'Playlist no encontrada' });
      const trackId = String(req.body?.track_id || '');
      const { data: track } = await supabase
        .from('musica_tracks').select('id').eq('id', trackId).eq('status', 'published').maybeSingle();
      if (!track) return res.status(404).json({ message: 'Canción no disponible' });
      const { count } = await supabase
        .from('musica_playlist_tracks').select('*', { count: 'exact', head: true })
        .eq('playlist_id', playlist.id);
      const { error } = await supabase.from('musica_playlist_tracks').upsert({
        playlist_id: playlist.id,
        track_id: track.id,
        position: count || 0,
      }, { onConflict: 'playlist_id,track_id' });
      if (error) throw error;
      res.json({ ok: true });
    } catch (e) { fail(res, e, 'playlist-add'); }
  });

  router.delete('/playlists/:id/tracks/:trackId', auth, async (req, res) => {
    try {
      const playlist = await ownedPlaylist(req.user.id, req.params.id);
      if (!playlist) return res.status(404).json({ message: 'Playlist no encontrada' });
      await supabase.from('musica_playlist_tracks').delete()
        .eq('playlist_id', playlist.id).eq('track_id', req.params.trackId);
      res.json({ ok: true });
    } catch (e) { fail(res, e, 'playlist-remove-track'); }
  });

  router.delete('/playlists/:id', auth, async (req, res) => {
    try {
      const playlist = await ownedPlaylist(req.user.id, req.params.id);
      if (!playlist) return res.status(404).json({ message: 'Playlist no encontrada' });
      await supabase.from('musica_playlists').delete().eq('id', playlist.id);
      res.json({ ok: true });
    } catch (e) { fail(res, e, 'playlist-delete'); }
  });

  // ════════════════════════════════════════════════════════════════
  // REGALÍAS (admin): 75% artistas / 25% plataforma
  // ════════════════════════════════════════════════════════════════

  // POST /api/musica/admin/royalties/run { period: '2027-01' }
  router.post('/admin/royalties/run', auth, requireAdmin, async (req, res) => {
    try {
      const period = String(req.body?.period || '').trim();
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
        return res.status(400).json({ message: "period debe ser 'YYYY-MM'" });
      }
      const start = new Date(`${period}-01T00:00:00Z`);
      const end = new Date(start);
      end.setUTCMonth(end.getUTCMonth() + 1);
      const startIso = start.toISOString();
      const endIso = end.toISOString();

      // Bolsa del período: suscripciones cobradas (no reembolsadas).
      const { data: subs } = await supabase
        .from('musica_subscriptions').select('price_xaf')
        .gte('created_at', startIso).lt('created_at', endIso)
        .neq('status', 'refunded');
      const gross = (subs || []).reduce((a, s) => a + Number(s.price_xaf || 0), 0);
      const pool = Math.floor(gross * ARTIST_POOL_PCT / 100);

      // Peso por artista: reproducciones completas ×1 + descargas ×3.
      const { data: plays } = await supabase
        .from('musica_plays').select('artist_id')
        .eq('completed', true)
        .gte('created_at', startIso).lt('created_at', endIso);
      const { data: dls } = await supabase
        .from('musica_downloads').select('artist_id')
        .gte('created_at', startIso).lt('created_at', endIso);

      const weights = {};
      (plays || []).forEach((p) => {
        weights[p.artist_id] = weights[p.artist_id] || { plays: 0, downloads: 0 };
        weights[p.artist_id].plays += 1;
      });
      (dls || []).forEach((d) => {
        weights[d.artist_id] = weights[d.artist_id] || { plays: 0, downloads: 0 };
        weights[d.artist_id].downloads += 1;
      });
      const totalWeight = Object.values(weights)
        .reduce((a, w) => a + w.plays + w.downloads * DOWNLOAD_WEIGHT, 0);

      const results = [];
      if (pool > 0 && totalWeight > 0) {
        const { data: artists } = await supabase
          .from('musica_artists').select('id, user_id, artist_name')
          .in('id', Object.keys(weights));
        const byId = Object.fromEntries((artists || []).map((a) => [a.id, a]));

        for (const [artistId, w] of Object.entries(weights)) {
          const artist = byId[artistId];
          if (!artist) continue;
          const weight = w.plays + w.downloads * DOWNLOAD_WEIGHT;
          const amount = Math.floor(pool * weight / totalWeight);
          if (amount <= 0) continue;

          const { data: royalty, error: royErr } = await supabase
            .from('musica_royalties')
            .upsert({
              period, artist_id: artistId,
              plays: w.plays, downloads: w.downloads,
              weight, share_pct: Number((100 * weight / totalWeight).toFixed(4)),
              amount_xaf: amount,
            }, { onConflict: 'period,artist_id' })
            .select().single();
          if (royErr) throw royErr;

          if (royalty.status !== 'paid') {
            const credit = await creditWallet(artist.user_id, amount, {
              operation: 'pago_artista',
              account: 'SYS-SUSPENSE',
              concept: `Regalías EG Música ${period}`,
              key: `MUSICA-ROY-${period}-${artistId}`,
              reference: `${w.plays} plays · ${w.downloads} descargas`,
            });
            if (credit.ok) {
              await supabase.from('musica_royalties')
                .update({ status: 'paid', journal_id: credit.journal_id })
                .eq('id', royalty.id);
              notifyMoney?.(
                artist.user_id,
                'Regalías EG Música',
                `Has recibido ${amount.toLocaleString('es-ES')} XAF por tu música (${period}).`,
                { period, amount },
              );
              results.push({ artist: artist.artist_name, amount, status: 'paid' });
            } else {
              results.push({ artist: artist.artist_name, amount, status: 'pending', code: credit.code });
            }
          } else {
            results.push({ artist: artist.artist_name, amount, status: 'already_paid' });
          }
        }
      }

      res.json({
        period,
        gross_xaf: gross,
        artist_pool_xaf: pool,
        platform_xaf: gross - pool,
        total_weight: totalWeight,
        payouts: results,
      });
    } catch (e) { fail(res, e, 'royalties-run'); }
  });

  // GET /api/musica/admin/royalties?period=2027-01
  router.get('/admin/royalties', auth, requireAdmin, async (req, res) => {
    try {
      let q = supabase
        .from('musica_royalties')
        .select('*, artist: musica_artists(artist_name)')
        .order('period', { ascending: false }).limit(500);
      if (req.query.period) q = q.eq('period', String(req.query.period));
      const { data, error } = await q;
      if (error) throw error;
      res.json({ royalties: data || [] });
    } catch (e) { fail(res, e, 'royalties-list'); }
  });

  return router;
};
