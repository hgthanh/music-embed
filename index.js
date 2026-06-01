import express from 'express';
import cors from 'cors';
import axios from 'axios';
import * as cheerio from 'cheerio';
import NodeCache from 'node-cache';
import rateLimit from 'express-rate-limit';
import { createRequire } from 'module';

const app = express();
const cache = new NodeCache({ stdTTL: 3600 }); // cache 1 giờ

// Middleware
app.use(cors({
  origin: process.env.ALLOWED_ORIGINS?.split(',') || '*',
}));
app.use(express.json());

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 phút
  max: 100,
  message: { error: 'Quá nhiều yêu cầu, vui lòng thử lại sau.' },
});
app.use('/api/', limiter);

// Danh sách domain âm nhạc hỗ trợ
const MUSIC_DOMAINS = {
  spotify: {
    pattern: /^https?:\/\/(open\.)?spotify\.com\//,
    oembedUrl: 'https://open.spotify.com/oembed',
    name: 'Spotify',
  },
  soundcloud: {
    pattern: /^https?:\/\/(www\.)?soundcloud\.com\//,
    oembedUrl: 'https://soundcloud.com/oembed',
    name: 'SoundCloud',
  },
  youtube: {
    pattern: /^https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//,
    oembedUrl: 'https://www.youtube.com/oembed',
    name: 'YouTube',
  },
  apple_music: {
    pattern: /^https?:\/\/music\.apple\.com\//,
    name: 'Apple Music',
    custom: true,
  },
  deezer: {
    pattern: /^https?:\/\/(www\.)?deezer\.com\//,
    oembedUrl: 'https://api.deezer.com/oembed',
    name: 'Deezer',
  },
  mixcloud: {
    pattern: /^https?:\/\/(www\.)?mixcloud\.com\//,
    oembedUrl: 'https://www.mixcloud.com/oembed/',
    name: 'Mixcloud',
  },
  bandcamp: {
    pattern: /^https?:\/\/[^.]+\.bandcamp\.com\//,
    oembedUrl: 'https://bandcamp.com/api/oembed',
    name: 'Bandcamp',
  },
};

// Hàm detect domain
function detectDomain(url) {
  for (const [key, config] of Object.entries(MUSIC_DOMAINS)) {
    if (config.pattern.test(url)) return { key, ...config };
  }
  return null;
}

// Hàm lấy oEmbed data từ endpoint chuẩn
async function fetchOembed(oembedUrl, url, extraParams = {}) {
  const params = new URLSearchParams({ url, format: 'json', ...extraParams });
  const response = await axios.get(`${oembedUrl}?${params}`, {
    timeout: 8000,
    headers: { 'User-Agent': 'Iframely/MusicEmbed (+https://github.com/itteco/iframely)' },
  });
  return response.data;
}

// Xử lý Apple Music (không có oEmbed, dùng Open Graph)
async function fetchAppleMusicEmbed(url) {
  const response = await axios.get(url, {
    timeout: 8000,
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
  });

  const $ = cheerio.load(response.data);
  const title = $('meta[property="og:title"]').attr('content') || $('title').text();
  const thumbnail = $('meta[property="og:image"]').attr('content');
  const description = $('meta[property="og:description"]').attr('content');

  // Chuyển URL Apple Music sang embed URL
  const embedUrl = url
    .replace('music.apple.com', 'embed.music.apple.com')
    .replace('/album/', '/album/')
    .replace('/playlist/', '/playlist/');

  return {
    type: 'rich',
    provider_name: 'Apple Music',
    title,
    thumbnail_url: thumbnail,
    description,
    html: `<iframe src="${embedUrl}" width="100%" height="450" frameborder="0" allowfullscreen sandbox="allow-forms allow-popups allow-same-origin allow-scripts allow-top-navigation-by-user-activation"></iframe>`,
    embed_url: embedUrl,
  };
}

// Hàm normalize response thành format thống nhất
function normalizeEmbed(data, domain, originalUrl) {
  return {
    url: originalUrl,
    provider: domain.name,
    provider_key: domain.key,
    type: data.type || 'rich',
    title: data.title || 'Untitled',
    description: data.description || '',
    thumbnail_url: data.thumbnail_url || null,
    thumbnail_width: data.thumbnail_width || null,
    thumbnail_height: data.thumbnail_height || null,
    author_name: data.author_name || null,
    author_url: data.author_url || null,
    html: data.html || null,
    embed_url: data.embed_url || null,
    width: data.width || null,
    height: data.height || null,
    cached_at: new Date().toISOString(),
  };
}

// =============================================
// ROUTES
// =============================================

// GET /api/embed?url=...
app.get('/api/embed', async (req, res) => {
  const { url } = req.query;

  if (!url) {
    return res.status(400).json({ error: 'Thiếu tham số url' });
  }

  // Validate URL
  try {
    new URL(url);
  } catch {
    return res.status(400).json({ error: 'URL không hợp lệ' });
  }

  // Check cache
  const cacheKey = `embed:${url}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    return res.json({ ...cached, from_cache: true });
  }

  // Detect domain
  const domain = detectDomain(url);
  if (!domain) {
    return res.status(422).json({
      error: 'Domain không được hỗ trợ',
      supported: Object.values(MUSIC_DOMAINS).map(d => d.name),
    });
  }

  try {
    let embedData;

    if (domain.custom && domain.key === 'apple_music') {
      embedData = await fetchAppleMusicEmbed(url);
    } else {
      const rawData = await fetchOembed(domain.oembedUrl, url);
      embedData = normalizeEmbed(rawData, domain, url);
    }

    const result = normalizeEmbed(embedData, domain, url);
    cache.set(cacheKey, result);

    return res.json(result);
  } catch (err) {
    console.error(`[embed error] ${url}:`, err.message);

    if (err.response?.status === 404) {
      return res.status(404).json({ error: 'Không tìm thấy nội dung này' });
    }
    if (err.response?.status === 401 || err.response?.status === 403) {
      return res.status(403).json({ error: 'Nội dung bị giới hạn hoặc riêng tư' });
    }

    return res.status(502).json({ error: 'Không thể lấy dữ liệu embed từ provider' });
  }
});

// GET /api/oembed?url=...   (tương thích chuẩn oEmbed)
app.get('/api/oembed', async (req, res) => {
  const { url, maxwidth, maxheight } = req.query;

  if (!url) return res.status(400).json({ error: 'Thiếu tham số url' });

  const domain = detectDomain(url);
  if (!domain) {
    return res.status(422).json({ error: 'Domain không được hỗ trợ' });
  }

  try {
    const cacheKey = `oembed:${url}:${maxwidth}:${maxheight}`;
    const cached = cache.get(cacheKey);
    if (cached) return res.json(cached);

    const extra = {};
    if (maxwidth) extra.maxwidth = maxwidth;
    if (maxheight) extra.maxheight = maxheight;

    let data;
    if (domain.custom) {
      data = await fetchAppleMusicEmbed(url);
    } else {
      data = await fetchOembed(domain.oembedUrl, url, extra);
    }

    cache.set(cacheKey, data);
    return res.json(data);
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

// GET /api/providers  (danh sách provider hỗ trợ)
app.get('/api/providers', (req, res) => {
  const providers = Object.entries(MUSIC_DOMAINS).map(([key, config]) => ({
    key,
    name: config.name,
    example: getExampleUrl(key),
  }));
  res.json({ providers, total: providers.length });
});

// GET /api/cache/clear  (xóa cache — nên bảo vệ bằng API key trong production)
app.delete('/api/cache', (req, res) => {
  const apiKey = req.headers['x-api-key'];
  if (process.env.ADMIN_API_KEY && apiKey !== process.env.ADMIN_API_KEY) {
    return res.status(403).json({ error: 'Không có quyền' });
  }
  cache.flushAll();
  res.json({ message: 'Cache đã được xóa' });
});

// GET /  (health check)
app.get('/', (req, res) => {
  res.json({
    service: 'Music Embed API',
    version: '1.0.0',
    status: 'ok',
    endpoints: {
      embed: 'GET /api/embed?url=<music_url>',
      oembed: 'GET /api/oembed?url=<music_url>',
      providers: 'GET /api/providers',
    },
  });
});

function getExampleUrl(key) {
  const examples = {
    spotify: 'https://open.spotify.com/track/11dFghVXANMlKmJXsNCbNl',
    soundcloud: 'https://soundcloud.com/user/track-name',
    youtube: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    apple_music: 'https://music.apple.com/album/1234567890',
    deezer: 'https://www.deezer.com/track/123456',
    mixcloud: 'https://www.mixcloud.com/user/mix-name/',
    bandcamp: 'https://user.bandcamp.com/track/song-name',
  };
  return examples[key] || '';
}

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`🎵 Music Embed API chạy tại http://localhost:${PORT}`);
});
