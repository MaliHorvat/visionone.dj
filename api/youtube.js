// GET /api/youtube?q=iskanje | ?id=VIDEO_ID | ?list=PLAYLIST_ID
// Ključ ostane na strežniku (okoljska spremenljivka YOUTUBE_API_KEY).
const API = 'https://www.googleapis.com/youtube/v3/';

class YtError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

async function yt(path, params) {
  const url = API + path + '?' + new URLSearchParams({ ...params, key: process.env.YOUTUBE_API_KEY });
  const r = await fetch(url);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new YtError(j?.error?.errors?.[0]?.reason || 'http_' + r.status);
  return j;
}

function seconds(iso) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso || '');
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
}

async function details(ids) {
  if (!ids.length) return [];
  const j = await yt('videos', { part: 'snippet,contentDetails,status', id: ids.join(','), maxResults: 50 });
  const byId = new Map((j.items || []).map(v => [v.id, v]));
  return ids.map(id => byId.get(id))
    .filter(v => v && v.status?.embeddable !== false && v.snippet.liveBroadcastContent !== 'live')
    .map(v => ({
      id: v.id, title: v.snippet.title, channel: v.snippet.channelTitle,
      duration: seconds(v.contentDetails?.duration),
      thumb: v.snippet.thumbnails?.medium?.url || v.snippet.thumbnails?.default?.url || ''
    }));
}

export default async function handler(req, res) {
  const p = new URL(req.url, 'http://x').searchParams;
  const send = (code, body, cache) => {
    res.statusCode = code;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', cache ? 'private, max-age=3600' : 'no-store');
    res.end(JSON.stringify(body));
  };
  if (req.method !== 'GET') return send(405, { error: 'method' });
  if (process.env.APP_PIN && req.headers['x-pin'] !== encodeURIComponent(process.env.APP_PIN)) return send(401, { error: 'pin' });

  const q = (p.get('q') || '').trim().slice(0, 120);
  const id = p.get('id') || '';
  const list = p.get('list') || '';
  try {
    if (id) {
      if (!/^[\w-]{11}$/.test(id)) return send(400, { error: 'bad_id' });
      if (process.env.YOUTUBE_API_KEY) return send(200, { items: await details([id]) }, true);
      // Brez ključa: vsaj naslov prek javnega oEmbed naslova.
      const r = await fetch('https://www.youtube.com/oembed?format=json&url=' +
        encodeURIComponent('https://www.youtube.com/watch?v=' + id));
      if (!r.ok) return send(200, { items: [] });
      const o = await r.json();
      return send(200, { items: [{ id, title: o.title, channel: o.author_name, duration: 0, thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` }] }, true);
    }
    if (!process.env.YOUTUBE_API_KEY) return send(503, { error: 'no_key' });
    if (list) {
      if (!/^[\w-]{10,64}$/.test(list)) return send(400, { error: 'bad_id' });
      const j = await yt('playlistItems', { part: 'contentDetails', playlistId: list, maxResults: 50 });
      return send(200, { items: await details((j.items || []).map(i => i.contentDetails.videoId)) }, true);
    }
    if (!q) return send(400, { error: 'empty' });
    const j = await yt('search', { part: 'id', type: 'video', videoEmbeddable: 'true', maxResults: 15, q });
    return send(200, { items: await details((j.items || []).map(i => i.id.videoId).filter(Boolean)) }, true);
  } catch (e) {
    const quota = /quota|rateLimit/i.test(e.reason || '');
    console.error('youtube api', e.reason || e.name);
    return send(quota ? 429 : 502, { error: quota ? 'quota' : 'youtube', reason: e.reason });
  }
}
