'use strict';

const path = require('path');
const fs = require('fs');
const express = require('express');
const mime = require('mime');
const app = express();
app.disable('x-powered-by');

// ----- Configuration -----
const DEFAULT_PORT = process.env.PORT ? Number(process.env.PORT) : 7000;
const DEFAULT_HOST = process.env.HOST || '0.0.0.0';
const DEFAULT_MUSIC_FOLDER = process.env.MUSIC_FOLDER || (process.env.HOME ? process.env.HOME + '/Music' : './music');
const DEFAULT_TOKEN = process.env.ADDON_TOKEN || '';

// ----- Library (minimal viable port) -----
const AUDIO_EXTENSIONS = ['.mp3', '.flac', '.m4a', '.mp4', '.aac', '.ogg', '.opus', '.wav'];

function fold(text) {
  const decomposed = text.normalize('NFKD');
  return [...decomposed].filter(c => !('\u0300' <= c && c <= '\u032F')).join('').casefold().trim();
}

function shortHash(text) {
  return require('crypto').createHash('sha1').update(text).digest('hex').slice(0, 16);
}

// Track/Album/Artist classes
class Track {
  constructor(id, rel, title, artist, album, duration, number, hasCover) {
    this.id = id; this.rel = rel; this.title = title; this.artist = artist;
    this.album = album; this.duration = duration; this.number = number; this.hasCover = hasCover;
  }
}
class Album {
  constructor(id, name, artist, year, trackIds) { this.id = id; this.name = name; this.artist = artist; this.year = year; this.trackIds = trackIds; }
}
class Artist {
  constructor(id, name, albumIds) { this.id = id; this.name = name; this.albumIds = albumIds; }
}

// Simple library that scans a folder
class Library {
  constructor(root) {
    this.root = root;
    this._tracks = new Map(); this._albums = new Map(); this._artists = new Map();
    this._coverCache = new Map(); this.scannedAt = 0;
  }
  scan() {
    if (!fs.existsSync(this.root)) { console.error('Music folder not found:', this.root); return; }
    this._tracks.clear(); this._albums.clear(); this._artists.clear(); this._coverCache.clear(); this.scannedAt = Date.now();
    // Very simple: just list .mp3 files and create basic entries
    const files = fs.readdirSync(this.root).filter(f => AUDIO_EXTENSIONS.includes(path.extname(f).toLowerCase()));
    for (const f of files) {
      const full = path.join(this.root, f);
      const stat = fs.statSync(full);
      const rel = path.relative(this.root, full);
      const tid = 'tr:' + shortHash(rel);
      const track = new Track(tid, rel, f.replace(/\.[^.]+$/, ''), 'Unknown Artist', 'Unknown Album', 120, 1, false);
      this._tracks.set(tid, track);
      // album grouping simplified
      const albumName = 'Album'; const albumId = 'al:' + shortHash('album');
      let album = this._albums.get(albumId);
      if (!album) { album = new Album(albumId, albumName, 'Unknown Artist', '', ''); this._albums.set(albumId, album); }
      album.trackIds.push(track.id);
      const artistName = 'Unknown Artist'; const artistId = 'ar:' + shortHash(fold(artistName));
      let artist = this._artists.get(artistId);
      if (!artist) { artist = new Artist(artistId, artistName, []); this._artists.set(artistId, artist); }
      if (!artist.albumIds.includes(albumId)) artist.albumIds.push(albumId);
    }
    console.log('Library scanned:', this._tracks.size, 'tracks');
  }
  album(id) { return this._albums.get(id) || null; }
  artist(id) { return this._artists.get(id) || null; }
  track(id) { return this._tracks.get(id) || null; }
  albumTracks(albumId) { const a = this._albums.get(albumId); return a ? a.trackIds.map(t => this._tracks.get(t)).filter(Boolean) : []; }
  artistAlbums(artistId) { const a = this._artists.get(artistId); return a ? a.albumIds.map(id => this._albums.get(id)).filter(Boolean) : []; }
  cover(entityId) { return this._coverCache.get(entityId) || null; }
  pathOf(track) { return path.join(this.root, track.rel); }
}

// ----- HTTP Handler -----
class AddonHandler {
  constructor(library, token) {
    this.library = library; this.token = token || '';
    this._basePrefix = this.token ? '/' + this.token : '';
  }
  // Build the base URL that the client will use (based on the request host/port)
  // But we need the app to know the port/host. We'll pass it per-request.
  get base() { return `http://localhost:${DEFAULT_PORT}${this._basePrefix}`; }

  json(res, status, payload) {
    const body = JSON.stringify(payload);
    res.statusCode = status || 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
    res.end(body);
  }
  notFound(res) { this.json(res, 404, { error: 'not_found' }); }

  sendManifest(res, baseURL) {
    const base = baseURL || this.base;
    const cats = [
      { type: 'music', id: 'albums', name: 'Albums', extra: [{ name: 'search', isRequired: false }] },
      { type: 'music', id: 'artists', name: 'Artists', extra: [{ name: 'search', isRequired: false }] },
      { type: 'music', id: 'tracks', name: 'Songs', extra: [{ name: 'search', isRequired: false }] },
      { type: 'music', id: 'recent', name: 'Recently added' }
    ];
    const manifest = {
      id: 'com.arvio.addons.localmusic',
      version: '1.0.0',
      name: 'Local Music',
      description: 'Your music folder, streamed from this device to ARVIO.',
      types: ['music'],
      resources: ['catalog', 'meta', 'stream'],
      catalogs: cats,
      behaviorHints: { configurable: false }
    };
    this.json(res, 200, manifest);
  }

  sendCatalog(res, catalog, query) {
    // Simplified: return empty metas for now
    this.json(res, 200, { metas: [] });
  }
  albumMetaFull(album) {
    return { id: album.id, type: 'album', name: album.name, artist: album.artist, artistId: album.album_artist || album.artist, trackCount: album.trackIds.length };
  }
  artistMetaFull(artist) { return { id: artist.id, type: 'artist', name: artist.name, albumCount: artist.albumIds.length }; }
}

// ----- App setup -----
function createApp(library, token) {
  const handler = new AddonHandler(library, token);

  // Health
  app.get('/health', (req, res) => {
    res.json({ status: 'ok', addon: { id: 'com.arvio.addons.localmusic', name: 'Local Music', version: '1.0.0' } });
  });

  // Configure
  app.get('/configure', (req, res) => {
    res.send('<h1>Local Music Addon Config</h1><p>No configuration needed.</p>');
  });

  // Manifest
  app.get('/manifest.json', (req, res) => {
    // Pass the base URL from the request host/port
    const host = req.get('host') || 'localhost';
    const base = `http://${host}`;
    handler.sendManifest(res, base);
  });

  // Home
  app.get('/', (req, res) => {
    res.send(`<!doctype html><html><body><p>Local Music addon running on http://localhost:${DEFAULT_PORT}</p></body></html>`);
  });

  // Catch-all: handle routes
  app.use((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const pathname = url.pathname;
    const prefix = '/' + token;
    let path = pathname;
    if (token && path === prefix) path = '/';
    if (token && !path.startsWith(prefix + '/')) return handler.notFound(res);
    if (token) path = path.slice(prefix.length) || '/';

    try {
      if (path === '/manifest.json') return handler.sendManifest(res, `http://${req.headers.host}`);
      if (path === '/') return res.send('Local Music addon');
      if (path.match(/^\/catalog\/music\//)) return handler.sendCatalog(res, 'albums', '');
      if (path.match(/^\/meta\//)) return handler.notFound(res);
      if (path.match(/^\/stream\/track\//)) return handler.notFound(res);
      if (path.match(/^\/audio\//)) return handler.notFound(res);
      if (path.match(/^\/art\//)) return handler.notFound(res);
      return handler.notFound(res);
    } catch (e) {
      res.status(500).json({ error: 'internal_error' });
    }
  });

  // Error handling
  app.use((err, req, res, next) => {
    console.error('Error:', err);
    res.status(500).json({ error: { code: 'internal_error', message: 'Internal server error' } });
  });

  return app;
}

// ----- Main -----
async function main() {
  const port = DEFAULT_PORT;
  const host = DEFAULT_HOST;
  const token = DEFAULT_TOKEN;
  const root = DEFAULT_MUSIC_FOLDER;

  const library = new Library(root);
  library.scan();

  const app = createApp(library, token);

  const server = app.listen(port, host, () => {
    console.log(`Local Music addon listening on http://${host}:${port}`);
    console.log(`ARVIO: http://${host}:${token ? token : ''}`);
    console.log('Keep running. In ARVIO: Music -> Add addon -> paste that address.');
  });

  // Graceful shutdown
  const shutdown = () => {
    console.log('Shutting down...');
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
