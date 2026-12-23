import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const {
  DATABASE_URL, DEV_USERNAME, DEV_PASSWORD,
  SESSION_SECRET = randomBytes(32).toString('hex'),
  PORT = 3000,
} = process.env;

const BOTS = { easy: 800, medium: 1200, hard: 1600 };

/* ---------------- Storage ---------------- */
async function neonStore(url) {
  const { neon } = await import('@neondatabase/serverless');
  const sql = neon(url);

  await sql`CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    rating INT NOT NULL DEFAULT 1200,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS games (
    id SERIAL PRIMARY KEY,
    player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    opponent TEXT NOT NULL,
    result TEXT NOT NULL CHECK (result IN ('win','loss','draw')),
    color TEXT NOT NULL,
    moves INT NOT NULL,
    notation TEXT NOT NULL,
    rating_after INT NOT NULL,
    rated BOOLEAN NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;

  return {
    kind: 'neon',
    async player(id, name) {
      const rows = await sql`INSERT INTO players (id, name) VALUES (${id}, ${name})
        ON CONFLICT (id) DO UPDATE SET name = ${name} RETURNING *`;
      return rows[0];
    },
    async find(id) {
      return (await sql`SELECT * FROM players WHERE id = ${id}`)[0];
    },
    async addGame(g, delta) {
      const rows = await sql`UPDATE players SET rating = GREATEST(100, rating + ${delta})
        WHERE id = ${g.player_id} RETURNING rating`;
      const rating = rows[0].rating;
      await sql`INSERT INTO games (player_id, opponent, result, color, moves, notation, rating_after, rated)
        VALUES (${g.player_id}, ${g.opponent}, ${g.result}, ${g.color}, ${g.moves}, ${g.notation}, ${rating}, ${g.rated})`;
      return rating;
    },
    games: (id) => sql`SELECT opponent, result, color, moves, notation, rating_after, rated, created_at
      FROM games WHERE player_id = ${id} ORDER BY id DESC LIMIT 100`,
    leaderboard: () => sql`SELECT name, rating FROM players ORDER BY rating DESC, name LIMIT 50`,
  };
}

function memoryStore() {
  const players = new Map();
  const games = [];
  return {
    kind: 'memory',
    async player(id, name) {
      const p = players.get(id) ?? { id, rating: 1200 };
      p.name = name;
      players.set(id, p);
      return p;
    },
    async find(id) { return players.get(id); },
    async addGame(g, delta) {
      const p = players.get(g.player_id);
      p.rating = Math.max(100, p.rating + delta);
      games.unshift({ ...g, rating_after: p.rating, created_at: new Date().toISOString() });
      return p.rating;
    },
    async games(id) { return games.filter((g) => g.player_id === id).slice(0, 100).map(({ player_id, ...g }) => g); },
    async leaderboard() {
      return [...players.values()].sort((a, b) => b.rating - a.rating).slice(0, 50)
        .map(({ name, rating }) => ({ name, rating }));
    },
  };
}

const db = DATABASE_URL ? await neonStore(DATABASE_URL) : memoryStore();

/* ---------------- Developer auth ---------------- */
const sign = (data) => createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
const safeEqual = (a, b) => timingSafeEqual(
  createHash('sha256').update(String(a)).digest(),
  createHash('sha256').update(String(b)).digest());

function makeToken() {
  const exp = String(Date.now() + 8 * 3600e3);
  return `${exp}.${sign(exp)}`;
}
function validToken(req) {
  const [exp, mac] = (req.headers.authorization || '').replace('Bearer ', '').split('.');
  return Boolean(exp && mac && safeEqual(mac, sign(exp)) && Number(exp) > Date.now());
}

const attempts = new Map();
function tooMany(ip) {
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || a.until < now) { attempts.set(ip, { n: 1, until: now + 15 * 60e3 }); return false; }
  return ++a.n > 10;
}

/* ---------------- Developer cheat tracking ---------------- */
const devPlayers = new Set();
const isDevById = (id) => devPlayers.has(id);
const cheatLog = [];
function logCheat(req, action, detail = {}) {
  const entry = { at: new Date().toISOString(), ip: req.socket.remoteAddress, action, ...detail };
  cheatLog.push(entry);
  if (cheatLog.length > 500) cheatLog.shift();
  console.log('[CHEAT]', JSON.stringify(entry));
}
const isDev = (req) => validToken(req);

/* ---------------- Engines: Chess at Dama ---------------- */
const htmlSrc = await readFile(new URL('./index.html', import.meta.url), 'utf8');
const chessCode = htmlSrc.match(/<script id="engine">([\s\S]*?)<\/script>/)[1];
const damaCode = htmlSrc.match(/<script id="damaEngine">([\s\S]*?)<\/script>/)[1];

const chess = new Function(chessCode + '; return { START, parseFEN, legalMoves, makeMove, inCheck, other, deadPosition, key, uci };')();
const dama = new Function(damaCode + '; return { DAMA_START, damaParseFEN, damaLegalMoves, damaMakeMove, damaOther, damaKey, damaUci };')();

const rooms = new Map(), tourneys = new Map();
const TIMES = [180, 300, 600];
const GAMES = ['chess', 'dama'];
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const newCode = () => randomBytes(4).toString('hex').slice(0, 6).toUpperCase();
const cleanName = (n) => String(n || 'Guest').trim().slice(0, 20) || 'Guest';

function startState(gameType) {
  if (gameType === 'dama') return dama.damaParseFEN(dama.DAMA_START);
  return chess.parseFEN(chess.START);
}
function stateKey(gameType, s) {
  return gameType === 'dama' ? dama.damaKey(s) : chess.key(s);
}
function moveList(gameType, s) {
  return gameType === 'dama' ? dama.damaLegalMoves(s) : chess.legalMoves(s);
}
function moveUci(gameType, m) {
  return gameType === 'dama' ? dama.damaUci(m) : chess.uci(m);
}
function applyMove(gameType, s, m) {
  if (gameType === 'dama') return dama.damaMakeMove(s, m);
  return chess.makeMove(s, m);
}
function otherColor(gameType, c) {
  return gameType === 'dama' ? dama.damaOther(c) : chess.other(c);
}

async function seat(id, name) {
  const p = await db.player(id, cleanName(name));
  return { id, name: p.name, rating: p.rating };
}
function createRoom({ host, secs, gameType = 'chess', isPrivate = false, tid = null }) {
  if (rooms.size >= 500) fail(503, 'Puno ang server. Subukan mamaya.');
  const code = newCode();
  const state = startState(gameType);
  const isDevHost = isDevById(host.id);
  const g = { code, gameType, seats: { w: host, b: null }, state, moves: [], seen: { [stateKey(gameType, state)]: 1 },
    time: { w: secs, b: secs }, secs, at: Date.now(), over: null, draw: null, private: isPrivate, tid,
    hostSeen: Date.now(), cheated: isDevHost, frozen: false };
  rooms.set(code, g);
  return g;
}
const colorIn = (g, id) => (g.seats.w?.id === id ? 'w' : g.seats.b?.id === id ? 'b' : null);
const activeRoom = (id) => [...rooms.values()].find((g) => !g.over && !g.tid && colorIn(g, id));

function timeLeft(g, color) {
  if (g.frozen) return g.time[color];
  const running = !g.over && g.seats.b && g.moves.length && g.state.turn === color;
  return Math.max(0, g.time[color] - (running ? (Date.now() - g.at) / 1000 : 0));
}
function view(g, id) {
  const color = colorIn(g, id) ?? fail(403, 'Hindi ka kasali sa larong ito');
  const pub = (p) => p && { name: p.name, rating: p.rating };
  const devView = isDevById(id);
  return { code: g.code, gameType: g.gameType, color, seats: { w: pub(g.seats.w), b: pub(g.seats.b) }, moves: g.moves,
    time: { w: timeLeft(g, 'w'), b: timeLeft(g, 'b') }, waiting: !g.seats.b, over: g.over, drawOffer: g.draw,
    private: g.private, tid: g.tid, frozen: !!g.frozen,
    ...(devView ? { cheated: !!g.cheated } : {}) };
}
function end(g, winner, reason, rated = true) {
  if (g.over) return;
  g.time = { w: timeLeft(g, 'w'), b: timeLeft(g, 'b') };
  g.over = winner ? `${reason} · panalo ang ${winner === 'w' ? 'White' : 'Black'}` : `Draw · ${reason}`;
  g.endedAt = Date.now();
  if (rated && !g.cheated && g.moves.length >= 2) record(g, winner).catch((e) => console.error('Hindi na-save:', e));
  if (g.tid) advance(g, winner);
}
async function record(g, winner) {
  if (g.cheated) return;
  const [w, b] = await Promise.all([db.find(g.seats.w.id), db.find(g.seats.b.id)]);
  const rating = { w: w.rating, b: b.rating };
  for (const c of ['w', 'b']) {
    const o = otherColor(g.gameType, c);
    const score = !winner ? 0.5 : winner === c ? 1 : 0;
    const expected = 1 / (1 + 10 ** ((rating[o] - rating[c]) / 400));
    await db.addGame({ player_id: g.seats[c].id, opponent: g.seats[o].name, color: c, rated: true,
      result: !winner ? 'draw' : winner === c ? 'win' : 'loss',
      moves: Math.ceil(g.moves.length / 2), notation: g.moves.join(' ') }, Math.round(32 * (score - expected)));
  }
}
function move(g, id, text) {
  const color = colorIn(g, id);
  settle(g);
  if (g.over || !g.seats.b) fail(409, 'Hindi tumatakbo ang laro');
  if (g.state.turn !== color) fail(409, 'Hindi mo pa turn');
  const m = moveList(g.gameType, g.state).find((x) => moveUci(g.gameType, x) === text) ?? fail(400, 'Bawal na tira');
  if (g.moves.length) g.time[color] = timeLeft(g, color);
  const applied = applyMove(g.gameType, g.state, m);
  if (g.gameType === 'dama') {
    g.state = applied.state;
    g.moves.push(text);
    g.at = Date.now();
    if (g.draw !== color) g.draw = null;
    if (!applied.multi && !dama.damaLegalMoves(g.state).length) {
      end(g, color, 'Walang galaw');
    }
    return;
  }
  g.state = applied;
  g.moves.push(text);
  g.at = Date.now();
  if (g.draw !== color) g.draw = null;
  const k = chess.key(g.state);
  g.seen[k] = (g.seen[k] || 0) + 1;
  if (!chess.legalMoves(g.state).length) {
    if (chess.inCheck(g.state)) end(g, color, 'Checkmate'); else end(g, null, 'Stalemate');
  } else if (g.state.half >= 100) end(g, null, '50-move rule');
  else if (g.seen[k] >= 3) end(g, null, 'Threefold repetition');
  else if (chess.deadPosition(g.state.b)) end(g, null, 'Insufficient material');
}
function settle(g) {
  if (g.over || !g.seats.b || g.frozen) return;
  const turn = g.state.turn;
  if (!g.moves.length) {
    if (Date.now() - g.at > 60e3) end(g, g.tid ? 'b' : null, 'Walang unang tira', false);
  } else if (timeLeft(g, turn) <= 0) {
    if (g.gameType === 'dama') {
      end(g, otherColor(g.gameType, turn), 'Ubos ang oras');
      return;
    }
    const bare = g.state.b.map((p) => (p !== '.' && (p === p.toUpperCase() ? 'w' : 'b') === turn && p.toUpperCase() !== 'K' ? '.' : p));
    end(g, chess.deadPosition(bare) ? null : chess.other(turn), 'Ubos ang oras');
  }
}

function startRound(t, players) {
  const round = [];
  t.rounds.push(round);
  for (let i = 0; i < players.length; i += 2) {
    const g = createRoom({ host: players[i], secs: t.time, gameType: t.gameType, tid: t.id });
    g.seats.b = players[i + 1];
    if (isDevById(players[i].id) || isDevById(players[i + 1].id)) g.cheated = true;
    round.push({ code: g.code, w: players[i], b: players[i + 1], winner: null });
  }
}
function advance(g, winner) {
  const t = tourneys.get(g.tid);
  const match = t?.rounds.at(-1).find((m) => m.code === g.code);
  if (!match) return;
  match.winner = winner === 'w' ? match.w : match.b;
  const round = t.rounds.at(-1);
  if (!round.every((m) => m.winner)) return;
  if (round.length === 1) { t.status = 'done'; t.champion = match.winner.name; t.endedAt = Date.now(); }
  else startRound(t, round.map((m) => m.winner));
}
const inOpenTourney = (id) => [...tourneys.values()].some((t) => t.status !== 'done' && t.players.some((p) => p.id === id)
  && !(t.status === 'live' && t.rounds.flat().some((m) => m.winner && m.winner.id !== id && (m.w.id === id || m.b.id === id))));
function addToTourney(t, player) {
  if (t.status !== 'open') fail(409, 'Nagsimula na ang tournament');
  if (inOpenTourney(player.id)) fail(409, 'Nasa isang tournament ka pa');
  t.players.push({ ...player, seen: Date.now() });
  if (t.players.length === t.size) {
    t.status = 'live';
    startRound(t, [...t.players].sort(() => Math.random() - 0.5));
  }
}
function tourneyView(t, id) {
  const mine = t.rounds.at(-1)?.find((m) => !m.winner && (m.w.id === id || m.b.id === id));
  return { id: t.id, title: t.title, gameType: t.gameType, size: t.size, time: t.time, status: t.status, champion: t.champion,
    players: t.players.map((p) => p.name), joined: t.players.some((p) => p.id === id), myCode: mine?.code ?? null,
    rounds: t.rounds.map((r) => r.map((m) => ({ w: m.w.name, b: m.b.name, winner: m.winner?.name ?? null }))) };
}

setInterval(() => {
  const now = Date.now();
  for (const [code, g] of rooms) {
    settle(g);
    const abandoned = !g.seats.b && now - g.hostSeen > 30e3;
    if (abandoned || (g.over && now - g.endedAt > 30 * 60e3)) rooms.delete(code);
  }
  for (const [id, t] of tourneys) {
    if (t.status === 'open') {
      t.players = t.players.filter((p) => now - p.seen < 60e3);
      if (!t.players.length && now - t.at > 60e3) tourneys.delete(id);
    } else if (t.status === 'done' && now - t.endedAt > 60 * 60e3) tourneys.delete(id);
  }
}, 1000).unref();

async function onlineApi(req, res, path) {
  const id = playerId(req) ?? fail(400, 'Walang player id');
  if (isDev(req)) devPlayers.add(id);
  const b = req.method === 'POST' ? await readJson(req) : {};
  const room = (code) => rooms.get(String(code)) ?? fail(404, 'Walang ganyang room');

  if (req.method === 'GET' && path === '/api/online/game') {
    const g = room(new URL(req.url, 'http://x').searchParams.get('code'));
    if (g.seats.w.id === id) g.hostSeen = Date.now();
    settle(g);
    return send(res, 200, view(g, id));
  }
  if (req.method === 'GET' && path === '/api/tournaments') {
    for (const t of tourneys.values()) for (const p of t.players) if (p.id === id) p.seen = Date.now();
    return send(res, 200, [...tourneys.values()].reverse().map((t) => tourneyView(t, id)));
  }
  if (req.method !== 'POST') fail(404, 'Not found');

  if (path === '/api/online/quick' || path === '/api/online/create') {
    if (!TIMES.includes(b.time)) fail(400, 'Maling oras');
    const gameType = GAMES.includes(b.gameType) ? b.gameType : 'chess';
    const me = await seat(id, b.name);
    if (isDevById(id)) devPlayers.add(id);
    const current = activeRoom(id);
    if (current) return send(res, 200, view(current, id));
    if (path.endsWith('quick')) {
      const open = [...rooms.values()].find((g) =>
        !g.over && !g.seats.b && !g.private && !g.tid && g.secs === b.time &&
        g.gameType === gameType && Date.now() - g.hostSeen < 10e3 && g.seats.w.id !== id);
      if (open) {
        open.seats.b = me;
        open.at = Date.now();
        if (isDevById(id)) open.cheated = true;
        return send(res, 200, view(open, id));
      }
    }
    return send(res, 201, view(createRoom({ host: me, secs: b.time, gameType, isPrivate: path.endsWith('create') }), id));
  }
  if (path === '/api/online/join') {
    const me = await seat(id, b.name);
    const g = room(b.code);
    if (g.seats.w.id === id) fail(409, 'Hindi ka pwedeng sumali sa sariling room mo');
    if (!colorIn(g, id)) {
      if (g.seats.b || g.over) fail(409, 'Puno o tapos na ang room');
      if (activeRoom(id)) fail(409, 'May tumatakbo ka pang laro');
      g.seats.b = me;
      g.at = Date.now();
      if (isDevById(id)) g.cheated = true;
    }
    return send(res, 200, view(g, id));
  }
  if (path.startsWith('/api/online/cheat')) {
    if (!isDev(req)) fail(403, 'Developer lang');
    const g = room(b.code);
    const color = colorIn(g, id) ?? fail(403, 'Hindi ka kasali sa larong ito');
    settle(g);
    if (g.over) fail(409, 'Tapos na ang laro');
    g.cheated = true; // kahit nag-login bilang dev sa gitna ng laro
    if (path.endsWith('/win')) { logCheat(req, 'force-win', { code: g.code, player: id }); end(g, color, 'Developer force win', false); }
    else if (path.endsWith('/lose')) { logCheat(req, 'force-lose', { code: g.code, player: id }); end(g, otherColor(g.gameType, color), 'Developer force lose', false); }
    else if (path.endsWith('/draw')) { logCheat(req, 'force-draw', { code: g.code, player: id }); end(g, null, 'Developer force draw', false); }
    else if (path.endsWith('/time')) {
      const secs = Math.min(3600, Math.max(1, Number(b.seconds) | 0));
      logCheat(req, 'add-time', { code: g.code, player: id, seconds: secs });
      g.time = { w: timeLeft(g, 'w'), b: timeLeft(g, 'b') };
      g.time[color] += secs;
      g.at = Date.now();
    } else if (path.endsWith('/freeze')) {
      logCheat(req, 'freeze', { code: g.code, player: id });
      g.time = { w: timeLeft(g, 'w'), b: timeLeft(g, 'b') }; // kunin BAGO i-toggle
      g.frozen = !g.frozen;
      g.at = Date.now();
    } else fail(404, 'Not found');
    return send(res, 200, view(g, id));
  }
  if (path.startsWith('/api/online/')) {
    const g = room(b.code);
    const color = colorIn(g, id) ?? fail(403, 'Hindi ka kasali sa larong ito');
    settle(g);
    if (path.endsWith('/move')) move(g, id, b.move);
    else if (path.endsWith('/resign') && g.seats.b) end(g, otherColor(g.gameType, color), 'Resign');
    else if (path.endsWith('/draw') && g.seats.b && !g.over) {
      if (g.draw && g.draw !== color) end(g, null, 'Kasunduan'); else g.draw = color;
    } else if (path.endsWith('/cancel') && !g.seats.b) {
      const out = view(g, id);
      rooms.delete(g.code);
      return send(res, 200, out);
    }
    return send(res, 200, view(g, id));
  }

  const me = await seat(id, b.name);
  if (path === '/api/tournaments/create') {
    const title = String(b.title || '').trim().slice(0, 30);
    const gameType = GAMES.includes(b.gameType) ? b.gameType : 'chess';
    if (!title || ![4, 8].includes(b.size) || !TIMES.includes(b.time)) fail(400, 'Maling data');
    if (tourneys.size >= 50) fail(503, 'Masyado nang maraming tournament');
    if (inOpenTourney(id)) fail(409, 'Nasa isang tournament ka pa');
    const t = { id: newCode(), title, gameType, size: b.size, time: b.time, status: 'open', players: [], rounds: [], champion: null, at: Date.now() };
    tourneys.set(t.id, t);
    addToTourney(t, me);
    return send(res, 201, tourneyView(t, id));
  }
  const t = tourneys.get(String(b.id)) ?? fail(404, 'Walang ganyang tournament');
  if (path === '/api/tournaments/join' && !t.players.some((p) => p.id === id)) addToTourney(t, me);
  else if (path === '/api/tournaments/leave' && t.status === 'open') t.players = t.players.filter((p) => p.id !== id);
  return send(res, 200, tourneyView(t, id));
}

/* ---------------- HTTP ---------------- */
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 20_000) throw Object.assign(new Error('Masyadong malaki ang request'), { status: 413 });
  }
  try { return JSON.parse(raw || '{}') ?? {}; }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}
const playerId = (req) => {
  const id = req.headers['x-player'];
  return typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) ? id : null;
};

async function api(req, res, path) {
  if (path.startsWith('/api/online/') || path.startsWith('/api/tournaments')) return onlineApi(req, res, path);
  if (req.method === 'GET' && path === '/api/health') return send(res, 200, { ok: true, db: db.kind });
  if (req.method === 'GET' && path === '/api/leaderboard') return send(res, 200, await db.leaderboard());

  if (req.method === 'GET' && path === '/api/profile') {
    const id = playerId(req);
    if (!id) return send(res, 400, { error: 'Walang player id' });
    const p = await db.find(id);
    return send(res, 200, { rating: p?.rating ?? 1200, games: p ? await db.games(id) : [] });
  }

  if (req.method === 'POST' && path === '/api/games') {
    const id = playerId(req);
    const b = await readJson(req);
    if (!id || !Object.hasOwn(BOTS, b.level) || !['win', 'loss', 'draw'].includes(b.result)) return send(res, 400, { error: 'Maling data' });
    const me = await db.player(id, String(b.name || 'Guest').trim().slice(0, 20) || 'Guest');
    const rated = !b.assisted;
    const score = { win: 1, draw: 0.5, loss: 0 }[b.result];
    const expected = 1 / (1 + 10 ** ((BOTS[b.level] - me.rating) / 400));
    const delta = rated ? Math.round(32 * (score - expected)) : 0;
    const rating = await db.addGame({
      player_id: id,
      opponent: `Computer (${b.level})`,
      result: b.result,
      color: b.color === 'b' ? 'b' : 'w',
      moves: Math.min(600, Math.max(0, Number(b.moves) | 0)),
      notation: String(b.notation || '').slice(0, 6000),
      rated,
    }, delta);
    return send(res, 201, { rating, delta, rated });
  }

  if (req.method === 'POST' && path === '/api/dev/login') {
    if (!DEV_USERNAME || !DEV_PASSWORD) return send(res, 503, { error: 'Walang DEV_USERNAME / DEV_PASSWORD sa .env' });
    if (tooMany(req.socket.remoteAddress)) return send(res, 429, { error: 'Sobrang daming subok. Maghintay ng 15 minuto.' });
    const b = await readJson(req);
    const okUser = safeEqual(b.username, DEV_USERNAME);
    const okPass = safeEqual(b.password, DEV_PASSWORD);
    if (!(okUser && okPass)) return send(res, 401, { error: 'Mali ang username o password' });
    return send(res, 200, { token: makeToken() });
  }

  if (req.method === 'GET' && path === '/api/dev/me') return send(res, validToken(req) ? 200 : 401, { dev: validToken(req) });

  if (req.method === 'GET' && path === '/api/dev/cheat-log') {
    if (!validToken(req)) return send(res, 403, { error: 'Developer lang' });
    return send(res, 200, cheatLog.slice().reverse());
  }

  send(res, 404, { error: 'Not found' });
}

export const server = http.createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0];
    if (path.startsWith('/api/')) return await api(req, res, path);
    if (path === '/' || path === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(await readFile(new URL('./index.html', import.meta.url)));
    }
    send(res, 404, { error: 'Not found' });
  } catch (err) {
    if (!err.status) console.error(err);
    send(res, err.status || 500, { error: err.status ? err.message : 'Server error' });
  }
});

server.listen(PORT, () => console.log(`Aurum Chess: http://localhost:${PORT}  (database: ${db.kind})`));