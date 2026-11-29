'use strict';

const express = require('express');
const cors = require('cors');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { Chess } = require('chess.js');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.disable('x-powered-by');
const PORT = Number(process.env.PORT || 10000);
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'store.json');
const STOCKFISH_BIN = process.env.STOCKFISH_BIN || (fs.existsSync('/usr/games/stockfish') ? '/usr/games/stockfish' : 'stockfish');
const STOCKFISH_READY = fs.existsSync(STOCKFISH_BIN) || (process.env.PATH || '').split(path.delimiter).some(dir => fs.existsSync(path.join(dir, STOCKFISH_BIN))); 

const now = () => Date.now();
const id = (bytes = 12) => crypto.randomBytes(bytes).toString('hex');
const token = () => crypto.randomBytes(24).toString('base64url');
const cleanName = (s) => String(s || '').trim().replace(/[^a-zA-Z0-9_ -]/g, '').slice(0, 20);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, Number(n) || lo));
const defaultStats = () => ({ games: 0, wins: 0, losses: 0, draws: 0, puzzlesSolved: 0, puzzleAttempts: 0, streak: 0, bestStreak: 0, bullet: 1200, blitz: 1200, rapid: 1200, daily: 1200 });

let store = { users: [], sessions: [], archives: [], tournaments: [], clubs: [], messages: [], achievements: [], liveGames: [] };
try {
  if (fs.existsSync(DATA_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    store = { ...store, ...parsed };
  }
} catch (error) {
  console.error('Could not load data store:', error.message);
}
function saveStore() {
  try {
    if (typeof games !== 'undefined') store.liveGames = [...games.values()].filter(g => !g.archived).map(serializeLiveGame);
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const temp = DATA_FILE + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(store));
    fs.renameSync(temp, DATA_FILE);
  } catch (error) {
    console.error('Could not save data store:', error.message);
  }
}
setInterval(saveStore, 5000).unref();
process.on('SIGTERM', () => { saveStore(); process.exit(0); });
process.on('SIGINT', () => { saveStore(); process.exit(0); });

const users = new Map(store.users.map(u => [u.id, u]));
const sessions = new Map(store.sessions.map(s => [s.token, s]));
const games = new Map();
const rooms = new Map();
const queues = new Map();
const matchesByUser = new Map();
const puzzleSessions = new Map();
const rushSessions = new Map();

function persistUsers() { store.users = [...users.values()]; store.sessions = [...sessions.values()]; saveStore(); }
function getUser(authToken) {
  const s = sessions.get(String(authToken || ''));
  return s ? users.get(s.userId) || null : null;
}
function auth(req, res, next) {
  const t = req.body?.token || req.query?.token || req.headers['x-chess-token'];
  const user = getUser(t);
  if (!user) return res.status(401).json({ ok: false, error: 'Sign in or create a guest profile first.' });
  req.user = user;
  req.authToken = String(t);
  next();
}
function newUser(username, isGuest = false) {
  const name = cleanName(username) || `Player${crypto.randomInt(1000, 9999)}`;
  const user = { id: id(8), username: name, guest: isGuest, createdAt: now(), rating: 1200, stats: defaultStats(), friends: [], achievements: [] };
  users.set(user.id, user);
  const authToken = token();
  sessions.set(authToken, { token: authToken, userId: user.id, createdAt: now() });
  persistUsers();
  return { user, token: authToken };
}
function publicUser(user) {
  return { id: user.id, username: user.username, guest: !!user.guest, rating: user.rating || 1200, stats: user.stats || defaultStats(), achievements: user.achievements || [] };
}

// Stockfish is launched only for requests that need it. Each process is bounded by a timeout.
function runEngine(fen, depth = 12, movetime = 1200) {
  return new Promise((resolve, reject) => {
    let proc;
    try { proc = spawn(STOCKFISH_BIN, [], { stdio: ['pipe', 'pipe', 'ignore'] }); }
    catch (error) { reject(error); return; }
    let finished = false;
    let latestInfo = '';
    const timeout = setTimeout(() => finish(new Error('Stockfish timed out.')), Math.max(5000, movetime + 5000));
    const rl = readline.createInterface({ input: proc.stdout });
    function finish(error, output) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      try { rl.close(); } catch (_) {}
      try { proc.kill(); } catch (_) {}
      if (error) reject(error); else resolve(output);
    }
    rl.on('line', line => {
      if (line.startsWith('uciok')) proc.stdin.write('isready\n');
      else if (line.startsWith('readyok')) {
        proc.stdin.write(`position fen ${fen}\n`);
        proc.stdin.write(`go depth ${clamp(depth, 1, 18)} movetime ${clamp(movetime, 200, 4000)}\n`);
      } else if (line.startsWith('info ') && line.includes(' score ')) latestInfo = line;
      else if (line.startsWith('bestmove ')) {
        const best = line.split(/\s+/)[1];
        const info = latestInfo;
        let score = null, mate = null, pv = [];
        const scoreMatch = info.match(/score (cp|mate) (-?\d+)/);
        if (scoreMatch) {
          if (scoreMatch[1] === 'mate') mate = Number(scoreMatch[2]);
          else score = Number(scoreMatch[2]) / 100;
        }
        const pvMatch = info.match(/\spv (.+)$/);
        if (pvMatch) pv = pvMatch[1].trim().split(/\s+/).slice(0, 12);
        finish(null, { bestMove: best && best !== '(none)' ? best : null, score, mate, pv, info });
      }
    });
    proc.on('error', error => finish(error));
    proc.on('exit', code => { if (!finished && code !== 0) finish(new Error('Stockfish exited unexpectedly.')); });
    proc.stdin.write('uci\n');
  });
}

function uciToMove(uci) {
  const s = String(uci || '').toLowerCase();
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(s)) return null;
  return { from: s.slice(0, 2), to: s.slice(2, 4), ...(s[4] ? { promotion: s[4] } : {}) };
}
function moveToUci(m) { return `${m.from}${m.to}${m.promotion || ''}`; }
function serializeLiveGame(g) {
  return {
    id: g.id, mode: g.mode, variant: g.variant, threeChecks: g.threeChecks, kingOfHill: g.kingOfHill,
    checks: g.checks, whiteUser: g.whiteUser, blackUser: g.blackUser, ownerUser: g.ownerUser,
    whiteToken: g.whiteToken, blackToken: g.blackToken, soloToken: g.soloToken,
    difficulty: g.difficulty, rated: g.rated, timeControl: g.timeControl, clocks: g.clocks,
    lastTick: g.lastTick, dailyDeadlineAt: g.dailyDeadlineAt, waiting: g.waiting,
    revision: g.revision, createdAt: g.createdAt, updatedAt: g.updatedAt,
    tournamentId: g.tournamentId, roomCode: g.roomCode, drawOffer: g.drawOffer || null,
    forcedStatus: g.forcedStatus || null, flagged: g.flagged || null,
    moves: g.chess.history({ verbose: true }).map(moveToUci), botFallback: !!g.botFallback
  };
}
function restoreLiveGames() {
  for (const saved of store.liveGames || []) {
    try {
      const chess = new Chess();
      for (const uci of saved.moves || []) {
        const move = uciToMove(uci);
        if (!move || !chess.move(move)) throw new Error('Stored game contains an invalid move.');
      }
      // Pause live clocks while the service is offline; daily deadlines remain absolute.
      const game = { ...saved, chess, archived: false, lastTick: now() };
      games.set(game.id, game);
      if (game.mode === 'room' && game.roomCode) rooms.set(game.roomCode, game);
    } catch (error) {
      console.warn('Skipping an unrecoverable saved game:', saved.id, error.message);
    }
  }
}
restoreLiveGames();

function statusFor(g) {
  const c = g.chess;
  if (g.kingOfHill) {
    const center = new Set(['d4', 'e4', 'd5', 'e5']);
    for (const row of c.board()) for (const piece of row) {
      if (piece && piece.type === 'k' && center.has(piece.square)) {
        return { over: true, result: piece.color === 'w' ? '1-0' : '0-1', label: `${piece.color === 'w' ? 'White' : 'Black'} wins by reaching the center.` };
      }
    }
  }
  if (g.threeChecks && Math.max(g.checks.white, g.checks.black) >= 3) {
    const winner = g.checks.white >= 3 ? 'White' : 'Black';
    return { over: true, result: g.checks.white >= 3 ? '1-0' : '0-1', label: `${winner} wins by three checks.` };
  }
  if (c.isCheckmate()) return { over: true, result: c.turn() === 'w' ? '0-1' : '1-0', label: `Checkmate. ${c.turn() === 'w' ? 'Black' : 'White'} wins.` };
  if (c.isStalemate()) return { over: true, result: '1/2-1/2', label: 'Draw by stalemate.' };
  if (c.isThreefoldRepetition()) return { over: true, result: '1/2-1/2', label: 'Draw by threefold repetition.' };
  if (c.isInsufficientMaterial()) return { over: true, result: '1/2-1/2', label: 'Draw by insufficient material.' };
  if (c.isDraw()) return { over: true, result: '1/2-1/2', label: 'Draw.' };
  return { over: false, result: '*', label: `${c.turn() === 'w' ? 'White' : 'Black'} to move${c.isCheck() ? ' · Check' : ''}` };
}
function timeControl(input) {
  const initial = clamp(input?.initial, 0, 86400);
  const increment = clamp(input?.increment, 0, 60);
  return { initial: initial || 0, increment: increment || 0, daily: !!input?.daily || initial === 86400 };
}
function newGame({ mode = 'bot', whiteUser = null, blackUser = null, ownerUser = null, color = 'white', difficulty = 10, rated = false, tc = {}, variant = 'standard', waiting = false, tournamentId = null } = {}) {
  const idValue = id(10);
  const chess = new Chess();
  const controls = timeControl(tc);
  const whiteToken = token(), blackToken = token();
  const soloToken = token();
  const clocks = controls.initial > 0 && !controls.daily ? { white: controls.initial * 1000, black: controls.initial * 1000 } : null;
  const game = {
    id: idValue, chess, mode, variant, threeChecks: variant === 'threecheck', kingOfHill: variant === 'kingofthehill', checks: { white: 0, black: 0 },
    whiteUser, blackUser, ownerUser, whiteToken, blackToken, soloToken, difficulty: clamp(difficulty, 1, 20), rated: !!rated,
    timeControl: controls, clocks, lastTick: now(), waiting, revision: 1, createdAt: now(), updatedAt: now(),
    tournamentId, roomCode: null, archived: false, botFallback: false,
    dailyDeadlineAt: controls.daily ? now() + 86400000 : null
  };
  if (mode === 'bot') {
    if (color === 'black') game.blackUser = ownerUser;
    else game.whiteUser = ownerUser;
  }
  if (mode === 'local') game.whiteUser = game.blackUser = ownerUser;
  games.set(idValue, game);
  saveStore();
  return game;
}
function colorForToken(g, t) {
  if (t === g.soloToken) {
    if (g.mode === 'local') return 'both';
    return g.mode === 'bot' ? (g.whiteUser === g.ownerUser ? 'white' : 'black') : 'white';
  }
  if (t === g.whiteToken) return 'white';
  if (t === g.blackToken) return 'black';
  const user = getUser(t);
  if (user && user.id === g.whiteUser) return 'white';
  if (user && user.id === g.blackUser) return 'black';
  if (user && user.id === g.ownerUser && ['bot', 'local'].includes(g.mode)) return g.mode === 'local' ? 'both' : (g.whiteUser === user.id ? 'white' : 'black');
  return null;
}
function tickClock(g) {
  if (statusFor(g).over || g.waiting) return;
  if (g.timeControl?.daily) {
    if (g.dailyDeadlineAt && now() >= g.dailyDeadlineAt) {
      const side = g.chess.turn() === 'w' ? 'white' : 'black';
      g.forcedStatus = { over: true, result: side === 'white' ? '0-1' : '1-0', label: `${side === 'white' ? 'White' : 'Black'} ran out of daily move time.` };
    }
    return;
  }
  if (!g.clocks) return;
  const elapsed = Math.max(0, now() - g.lastTick);
  const side = g.chess.turn() === 'w' ? 'white' : 'black';
  g.clocks[side] = Math.max(0, g.clocks[side] - elapsed);
  g.lastTick = now();
  if (g.clocks[side] <= 0) {
    g.flagged = side;
    g.forcedStatus = { over: true, result: side === 'white' ? '0-1' : '1-0', label: `${side === 'white' ? 'White' : 'Black'} ran out of time.` };
  }
}
function moveHistory(g) {
  return g.chess.history({ verbose: true }).map(m => ({ san: m.san, uci: moveToUci(m), from: m.from, to: m.to, color: m.color, flags: m.flags }));
}
function currentStatus(g) { tickClock(g); return g.forcedStatus || statusFor(g); }
function stateFor(g, requesterToken) {
  tickClock(g);
  const color = colorForToken(g, requesterToken) || 'white';
  const status = currentStatus(g);
  const moves = status.over || g.waiting ? [] : g.chess.moves({ verbose: true }).map(m => ({ from: m.from, to: m.to, uci: moveToUci(m), san: m.san, promotion: m.promotion || null, flags: m.flags }));
  return {
    ok: true, id: g.id, token: requesterToken || g.soloToken, color, mode: g.mode, variant: g.variant,
    fen: g.chess.fen(), turn: g.chess.turn() === 'w' ? 'white' : 'black', legalMoves: moves,
    history: moveHistory(g), status, waiting: !!g.waiting, code: g.roomCode || undefined, revision: g.revision,
    clocks: g.clocks ? { ...g.clocks } : null, timeControl: g.timeControl,
    dailyDeadlineAt: g.dailyDeadlineAt || null, dailyRemainingMs: g.dailyDeadlineAt ? Math.max(0, g.dailyDeadlineAt - now()) : null,
    rated: g.rated, drawOffer: g.drawOffer || null,
    players: { white: g.whiteUser ? users.get(g.whiteUser)?.username || (g.whiteUser === 'stockfish' ? 'Stockfish' : 'Player') : (g.mode === 'bot' ? 'Stockfish' : 'Waiting'), black: g.blackUser ? users.get(g.blackUser)?.username || (g.blackUser === 'stockfish' ? 'Stockfish' : 'Player') : (g.mode === 'bot' ? 'Stockfish' : 'Waiting') },
    lastMove: moveHistory(g).slice(-1)[0] || null
  };
}
function finalizeGame(g) {
  if (g.archived) return;
  const st = currentStatus(g);
  if (!st.over) return;
  g.archived = true;
  g.updatedAt = now();
  const pgn = g.chess.pgn({ maxWidth: 80 });
  const record = {
    id: g.id, mode: g.mode, variant: g.variant, rated: g.rated, result: st.result, label: st.label,
    pgn, fen: g.chess.fen(), moves: moveHistory(g), whiteUser: g.whiteUser, blackUser: g.blackUser,
    whiteName: users.get(g.whiteUser)?.username || (g.whiteUser === 'stockfish' ? 'Stockfish' : 'Player'),
    blackName: users.get(g.blackUser)?.username || (g.blackUser === 'stockfish' ? 'Stockfish' : 'Player'),
    createdAt: g.createdAt, endedAt: now(), tournamentId: g.tournamentId
  };
  store.archives.unshift(record);
  store.archives = store.archives.slice(0, 1000);
  const white = users.get(g.whiteUser), black = users.get(g.blackUser);
  if (g.mode !== 'local' && white && black && g.rated) {
    const expectedW = 1 / (1 + Math.pow(10, ((black.rating || 1200) - (white.rating || 1200)) / 400));
    const actualW = st.result === '1-0' ? 1 : st.result === '0-1' ? 0 : 0.5;
    const delta = Math.round(24 * (actualW - expectedW));
    white.rating = Math.max(100, (white.rating || 1200) + delta);
    black.rating = Math.max(100, (black.rating || 1200) - delta);
  }
  for (const [user, result] of [[white, st.result === '1-0' ? 'win' : st.result === '0-1' ? 'loss' : 'draw'], [black, st.result === '0-1' ? 'win' : st.result === '1-0' ? 'loss' : 'draw']]) {
    if (!user || g.mode === 'local') continue;
    user.stats ||= defaultStats(); user.stats.games++;
    if (result === 'win') { user.stats.wins++; user.stats.streak++; user.stats.bestStreak = Math.max(user.stats.bestStreak, user.stats.streak); }
    else if (result === 'loss') { user.stats.losses++; user.stats.streak = 0; }
    else { user.stats.draws++; user.stats.streak = 0; }
  }
  if (g.tournamentId) {
    const tournament = store.tournaments.find(t => t.id === g.tournamentId);
    if (tournament) {
      const whiteEntry = tournament.players.find(p => p.userId === g.whiteUser);
      const blackEntry = tournament.players.find(p => p.userId === g.blackUser);
      if (whiteEntry && blackEntry && !g.tournamentScored) {
        if (st.result === '1-0') whiteEntry.points += 1;
        else if (st.result === '0-1') blackEntry.points += 1;
        else { whiteEntry.points += 0.5; blackEntry.points += 0.5; }
        g.tournamentScored = true;
      }
      for (const round of tournament.rounds) {
        const pairing = round.pairings.find(p => p.gameId === g.id);
        if (pairing) { pairing.result = st.result; pairing.label = st.label; pairing.finishedAt = now(); }
      }
    }
  }
  persistUsers();
}
async function makeBotMove(g) {
  let played = null;
  try {
    const engine = await runEngine(g.chess.fen(), Math.max(3, Math.round(g.difficulty * 0.7)), Math.min(2600, 250 + g.difficulty * 100));
    if (engine.bestMove) played = g.chess.move(uciToMove(engine.bestMove));
  } catch (error) {
    console.warn('Stockfish move unavailable:', error.message);
  }
  if (!played) {
    const options = g.chess.moves({ verbose: true });
    if (!options.length) return false;
    played = g.chess.move(options[crypto.randomInt(0, options.length)]);
    g.botFallback = true;
  }
  if (played.color === 'w' && g.chess.isCheck()) g.checks.white++;
  if (played.color === 'b' && g.chess.isCheck()) g.checks.black++;
  if (g.clocks && g.timeControl.increment) g.clocks[played.color === 'w' ? 'white' : 'black'] += g.timeControl.increment * 1000;
  g.revision++;
  g.lastTick = now();
  if (g.timeControl?.daily) g.dailyDeadlineAt = now() + 86400000;
  saveStore();
  return true;
}

async function applyMove(g, uci, requesterToken) {
  const st = currentStatus(g);
  if (st.over) throw new Error('This game has already ended.');
  if (g.waiting) throw new Error('Waiting for an opponent to join this room.');
  const color = colorForToken(g, requesterToken);
  if (!color) throw new Error('This game token is not valid.');
  const turn = g.chess.turn() === 'w' ? 'white' : 'black';
  if (color !== 'both' && color !== turn) throw new Error('It is not your turn.');
  const moveObj = uciToMove(uci);
  if (!moveObj) throw new Error('Invalid move notation.');
  let moved;
  try { moved = g.chess.move(moveObj); } catch (_) { moved = null; }
  if (!moved) throw new Error('Illegal move.');
  if (moved.color === 'w' && g.chess.isCheck()) g.checks.white++;
  if (moved.color === 'b' && g.chess.isCheck()) g.checks.black++;
  if (g.clocks && g.timeControl.increment) g.clocks[moved.color === 'w' ? 'white' : 'black'] += g.timeControl.increment * 1000;
  g.lastTick = now();
  if (g.timeControl?.daily) g.dailyDeadlineAt = now() + 86400000;
  g.revision++; g.updatedAt = now();
  if (g.mode === 'bot' && !currentStatus(g).over && g.chess.turn() !== (g.whiteUser === g.ownerUser ? 'w' : 'b')) {
    await makeBotMove(g);
  }
  g.drawOffer = null;
  if (currentStatus(g).over) finalizeGame(g);
  saveStore();
  return g;
}
function requireGame(req, res, next) {
  const g = games.get(req.params.id);
  if (!g) return res.status(404).json({ ok: false, error: 'Game not found.' });
  const t = req.body?.token || req.query?.token || req.headers['x-chess-token'];
  if (!colorForToken(g, t)) return res.status(403).json({ ok: false, error: 'You do not have access to this game.' });
  req.game = g; req.gameToken = String(t);
  next();
}

const PUZZLES = [
  { id: 'mate-corner-1', title: 'Corner mate', theme: 'mateIn1', rating: 650, fen: '7k/5Q2/6K1/8/8/8/8/8 w - - 0 1', solution: ['f7e8'], explanation: 'Move the queen to e8. The king covers the escape squares.' },
  { id: 'mate-corner-2', title: 'Protected queen mate', theme: 'mateIn1', rating: 700, fen: 'k7/8/1QK5/8/8/8/8/8 w - - 0 1', solution: ['b6b7'], explanation: 'The queen gives mate on b7, protected by the king.' },
  { id: 'mate-corner-3', title: 'Queen net', theme: 'mateIn1', rating: 720, fen: 'k7/2Q5/2K5/8/8/8/8/8 w - - 0 1', solution: ['c7b7'], explanation: 'Qb7 is mate. The queen checks along the diagonal and the king protects it.' },
  { id: 'mate-corner-4', title: 'Back-rank net', theme: 'mateIn1', rating: 740, fen: '8/8/8/8/8/6K1/5Q2/7k w - - 0 1', solution: ['f2e1'], explanation: 'Qe1 is mate. The queen controls the back rank while the king covers the escape squares.' },
  { id: 'mate-corner-5', title: 'King-supported mate', theme: 'mateIn1', rating: 760, fen: '8/8/8/8/8/1K6/2Q5/k7 w - - 0 1', solution: ['c2b2'], explanation: 'Qb2 is mate, protected by the white king.' }
];
function puzzleState(chess, puzzle, tokenValue, solved = false) {
  return { ok: true, puzzleId: puzzle.id, token: tokenValue, fen: chess.fen(), legalMoves: solved ? [] : chess.moves({ verbose: true }).map(m => ({ from: m.from, to: m.to, uci: moveToUci(m), san: m.san, promotion: m.promotion || null, flags: m.flags })), turn: chess.turn() === 'w' ? 'white' : 'black', history: chess.history({ verbose: true }).map(m => ({ san: m.san, uci: moveToUci(m), from: m.from, to: m.to })), status: { over: solved, label: solved ? 'Puzzle solved!' : 'Find the best move.' }, revision: chess.history().length + 1 };
}
function getPuzzle(idValue) { return PUZZLES.find(p => p.id === idValue) || PUZZLES[crypto.randomInt(0, PUZZLES.length)]; }

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'roblox-chess-platform', version: '6.0.0', stockfishReady: STOCKFISH_READY, features: ['bots', 'rooms', 'matchmaking', 'puzzles', 'analysis', 'archive', 'tournaments', 'clubs', 'chat', 'daily-games', 'threecheck', 'kingofthehill'] });
});

// Accounts and player identity. Guests are persistent profiles when a persistent disk is mounted.
app.post('/api/auth/guest', (req, res) => {
  let username = cleanName(req.body?.username) || `Guest${crypto.randomInt(1000, 9999)}`;
  if ([...users.values()].some(u => u.username.toLowerCase() === username.toLowerCase())) {
    username = `${username.slice(0, 14)}_${crypto.randomInt(1000, 9999)}`;
  }
  const created = newUser(username, true);
  res.json({ ok: true, token: created.token, user: publicUser(created.user) });
});
app.post('/api/auth/register', (req, res) => {
  const username = cleanName(req.body?.username), password = String(req.body?.password || '');
  if (username.length < 3 || password.length < 8) return res.status(400).json({ ok: false, error: 'Use a username of at least 3 characters and a password of at least 8 characters.' });
  if ([...users.values()].some(u => u.username.toLowerCase() === username.toLowerCase())) return res.status(409).json({ ok: false, error: 'That username is already taken.' });
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  const created = newUser(username, false);
  created.user.salt = salt; created.user.passwordHash = hash; persistUsers();
  res.json({ ok: true, token: created.token, user: publicUser(created.user) });
});
app.post('/api/auth/login', (req, res) => {
  const username = cleanName(req.body?.username), password = String(req.body?.password || '');
  const user = [...users.values()].find(u => u.username.toLowerCase() === username.toLowerCase() && !u.guest);
  if (!user || !user.salt || !crypto.timingSafeEqual(Buffer.from(user.passwordHash, 'hex'), crypto.scryptSync(password, user.salt, 64))) return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
  const t = token(); sessions.set(t, { token: t, userId: user.id, createdAt: now() }); persistUsers();
  res.json({ ok: true, token: t, user: publicUser(user) });
});
app.get('/api/me', auth, (req, res) => res.json({ ok: true, user: publicUser(req.user) }));
app.get('/api/leaderboard', (_req, res) => {
  const list = [...users.values()].sort((a, b) => (b.rating || 1200) - (a.rating || 1200)).slice(0, 50).map((u, i) => ({ rank: i + 1, ...publicUser(u) }));
  res.json({ ok: true, players: list });
});
app.get('/api/users/search', (req, res) => {
  const q = String(req.query.q || '').toLowerCase().slice(0, 20);
  res.json({ ok: true, users: [...users.values()].filter(u => q && u.username.toLowerCase().includes(q)).slice(0, 20).map(publicUser) });
});
app.post('/api/friends/request', auth, (req, res) => {
  const target = users.get(String(req.body.userId || ''));
  if (!target || target.id === req.user.id) return res.status(400).json({ ok: false, error: 'Invalid player.' });
  target.friendRequests ||= [];
  if (!target.friendRequests.includes(req.user.id)) target.friendRequests.push(req.user.id);
  persistUsers(); res.json({ ok: true });
});
app.post('/api/friends/accept', auth, (req, res) => {
  const from = String(req.body.userId || ''), other = users.get(from);
  if (!other || !(req.user.friendRequests || []).includes(from)) return res.status(400).json({ ok: false, error: 'Friend request not found.' });
  req.user.friendRequests = (req.user.friendRequests || []).filter(x => x !== from);
  req.user.friends ||= []; other.friends ||= [];
  if (!req.user.friends.includes(from)) req.user.friends.push(from);
  if (!other.friends.includes(req.user.id)) other.friends.push(req.user.id);
  persistUsers(); res.json({ ok: true, friends: req.user.friends.map(x => publicUser(users.get(x))).filter(Boolean) });
});
app.get('/api/friends', auth, (req, res) => res.json({ ok: true, friends: (req.user.friends || []).map(x => users.get(x)).filter(Boolean).map(publicUser), requests: (req.user.friendRequests || []).map(x => users.get(x)).filter(Boolean).map(publicUser) }));

// Standard, daily, local, Stockfish and three-check games.
app.post('/api/game/new', auth, async (req, res) => {
  const mode = ['bot', 'local', 'daily'].includes(req.body.mode) ? req.body.mode : 'bot';
  const color = req.body.color === 'black' ? 'black' : 'white';
  const variant = ['standard', 'threecheck', 'kingofthehill'].includes(req.body.variant) ? req.body.variant : 'standard';
  const g = newGame({ mode, ownerUser: req.user.id, color, difficulty: req.body.difficulty || 10, rated: !!req.body.rated && mode === 'daily', tc: req.body.timeControl || {}, variant });
  if (mode === 'daily') { g.timeControl = { daily: true, initial: 86400, increment: 0 }; g.dailyDeadlineAt = now() + 86400000; }
  // If the player chooses Black, let Stockfish make White's opening move before returning the board.
  if (mode === 'bot' && color === 'black') await makeBotMove(g);
  res.json(stateFor(g, g.soloToken));
});
app.get('/api/game/:id', requireGame, (req, res) => res.json(stateFor(req.game, req.gameToken)));
app.post('/api/game/:id/move', requireGame, async (req, res) => {
  try {
    await applyMove(req.game, req.body.move, req.gameToken);
    res.json(stateFor(req.game, req.gameToken));
  } catch (error) { res.status(400).json({ ok: false, error: error.message }); }
});
app.get('/api/game/:id/pgn', requireGame, (req, res) => res.json({ ok: true, pgn: req.game.chess.pgn({ maxWidth: 80 }), fen: req.game.chess.fen() }));
app.post('/api/game/:id/resign', requireGame, (req, res) => {
  const g = req.game, color = colorForToken(g, req.gameToken);
  if (color === 'both') return res.status(400).json({ ok: false, error: 'Resignation is not available in local two-player mode.' });
  if (currentStatus(g).over) return res.status(400).json({ ok: false, error: 'This game has already ended.' });
  g.forcedStatus = { over: true, result: color === 'white' ? '0-1' : '1-0', label: `${color === 'white' ? 'White' : 'Black'} resigned.` };
  g.revision++; g.updatedAt = now(); finalizeGame(g);
  res.json(stateFor(g, req.gameToken));
});
app.post('/api/game/:id/draw', requireGame, (req, res) => {
  const g = req.game, color = colorForToken(g, req.gameToken), action = req.body.action === 'accept' ? 'accept' : 'offer';
  if (color === 'both') return res.status(400).json({ ok: false, error: 'Draw offers are not available in local two-player mode.' });
  if (currentStatus(g).over) return res.status(400).json({ ok: false, error: 'This game has already ended.' });
  if (action === 'accept') {
    if (!g.drawOffer || g.drawOffer === color) return res.status(400).json({ ok: false, error: 'There is no draw offer from the other player.' });
    g.forcedStatus = { over: true, result: '1/2-1/2', label: 'Draw agreed.' };
    g.revision++; g.updatedAt = now(); finalizeGame(g);
  } else {
    if (g.drawOffer && g.drawOffer !== color) return res.status(400).json({ ok: false, error: 'The other player has already offered a draw. Accept it instead.' });
    g.drawOffer = color; g.revision++; g.updatedAt = now(); saveStore();
  }
  res.json(stateFor(g, req.gameToken));
});
app.get('/api/game/:id/review', requireGame, async (req, res) => {
  const g = req.game; const history = moveHistory(g);
  if (!history.length) return res.json({ ok: true, summary: 'Play a few moves before reviewing this game.', moves: [] });
  const positions = [];
  const replay = new Chess();
  positions.push(replay.fen());
  for (const m of history.slice(0, 80)) { replay.move(m.uci.slice(0, 2) === '' ? m.san : uciToMove(m.uci)); positions.push(replay.fen()); }
  const reviewed = [];
  const sampled = positions.length > 14 ? positions.filter((_, i) => i % 2 === 0 || i === positions.length - 1) : positions;
  for (let i = 0; i < sampled.length; i++) {
    try { const a = await runEngine(sampled[i], 9, 350); reviewed.push({ ply: i, bestMove: a.bestMove, score: a.score, mate: a.mate, pv: a.pv }); }
    catch (_) { reviewed.push({ ply: i, unavailable: true }); }
  }
  res.json({ ok: true, summary: 'Engine review completed. Evaluations are approximate and sampled to keep server load reasonable.', reviewed, moveCount: history.length });
});
app.get('/api/archive', auth, (req, res) => {
  const rows = store.archives.filter(g => g.whiteUser === req.user.id || g.blackUser === req.user.id).slice(0, 100).map(g => ({ id: g.id, mode: g.mode, variant: g.variant, rated: g.rated, result: g.result, label: g.label, whiteName: g.whiteName, blackName: g.blackName, createdAt: g.createdAt, endedAt: g.endedAt, moveCount: g.moves.length }));
  res.json({ ok: true, games: rows });
});
app.get('/api/archive/:id', auth, (req, res) => {
  const g = store.archives.find(x => x.id === req.params.id && (x.whiteUser === req.user.id || x.blackUser === req.user.id));
  if (!g) return res.status(404).json({ ok: false, error: 'Archived game not found.' });
  res.json({ ok: true, game: g });
});
app.get('/api/archive/:id/review', auth, async (req, res) => {
  const g = store.archives.find(x => x.id === req.params.id && (x.whiteUser === req.user.id || x.blackUser === req.user.id));
  if (!g) return res.status(404).json({ ok: false, error: 'Archived game not found.' });
  try {
    const replay = new Chess();
    const positions = [replay.fen()];
    for (const move of g.moves.slice(0, 80)) { replay.move(uciToMove(move.uci)); positions.push(replay.fen()); }
    const selected = positions.length > 14 ? positions.filter((_, i) => i % 2 === 0 || i === positions.length - 1) : positions;
    const reviewed = [];
    for (let i = 0; i < selected.length; i++) {
      try { const a = await runEngine(selected[i], 9, 350); reviewed.push({ ply: i, bestMove: a.bestMove, score: a.score, mate: a.mate, pv: a.pv }); }
      catch (_) { reviewed.push({ ply: i, unavailable: true }); }
    }
    res.json({ ok: true, summary: 'Engine review completed. Evaluations are approximate and sampled to limit server load.', reviewed, moveCount: g.moves.length });
  } catch (error) { res.status(400).json({ ok: false, error: error.message }); }
});

// Private rooms retain the V5 route names.
app.post('/api/room/create', auth, (req, res) => {
  const code = crypto.randomBytes(3).toString('hex').toUpperCase();
  const g = newGame({ mode: 'room', whiteUser: req.user.id, ownerUser: req.user.id, waiting: true, tc: req.body.timeControl || {}, variant: ['standard', 'threecheck', 'kingofthehill'].includes(req.body.variant) ? req.body.variant : 'standard' });
  g.roomCode = code; g.whiteUser = req.user.id; rooms.set(code, g); saveStore();
  res.json(stateFor(g, g.whiteToken));
});
app.post('/api/room/join', auth, (req, res) => {
  const code = String(req.body.code || '').toUpperCase(); const g = rooms.get(code);
  if (!g) return res.status(404).json({ ok: false, error: 'Room not found.' });
  if (!g.waiting) return res.status(409).json({ ok: false, error: 'Room already has two players.' });
  if (g.whiteUser === req.user.id) return res.status(400).json({ ok: false, error: 'You cannot join your own room as the opponent.' });
  g.blackUser = req.user.id; g.waiting = false; g.revision++; g.lastTick = now(); saveStore();
  res.json(stateFor(g, g.blackToken));
});
app.get('/api/room/:code', (req, res) => {
  const g = rooms.get(String(req.params.code).toUpperCase());
  if (!g) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const t = String(req.query.token || '');
  if (!colorForToken(g, t)) return res.status(403).json({ ok: false, error: 'Invalid room token.' });
  res.json(stateFor(g, t));
});
app.post('/api/room/:code/move', async (req, res) => {
  const g = rooms.get(String(req.params.code).toUpperCase());
  if (!g) return res.status(404).json({ ok: false, error: 'Room not found.' });
  const t = String(req.body.token || '');
  if (!colorForToken(g, t)) return res.status(403).json({ ok: false, error: 'Invalid room token.' });
  try { await applyMove(g, req.body.move, t); res.json(stateFor(g, t)); }
  catch (error) { res.status(400).json({ ok: false, error: error.message }); }
});

// Public matchmaking. Executor clients poll status because WebSocket support varies between executors.
app.post('/api/matchmaking/queue', auth, (req, res) => {
  const tc = timeControl(req.body.timeControl || { initial: 300, increment: 0 });
  const variant = ['standard', 'threecheck', 'kingofthehill'].includes(req.body.variant) ? req.body.variant : 'standard';
  const key = `${tc.initial}:${tc.increment}:${variant}`;
  matchesByUser.delete(req.user.id);
  const list = (queues.get(key) || []).filter(x => x.userId !== req.user.id);
  const otherIndex = list.findIndex(x => x.userId !== req.user.id);
  const entry = { userId: req.user.id, authToken: req.authToken, key, joinedAt: now() };
  if (otherIndex >= 0) {
    const opponent = list.splice(otherIndex, 1)[0];
    const g = newGame({ mode: 'online', whiteUser: opponent.userId, blackUser: req.user.id, ownerUser: opponent.userId, rated: !!req.body.rated, tc, variant });
    queues.set(key, list);
    const matchToken = token(); sessions.set(matchToken, { token: matchToken, userId: req.user.id, createdAt: now(), gameId: g.id, color: 'black' });
    const whiteMatch = token(); sessions.set(whiteMatch, { token: whiteMatch, userId: opponent.userId, createdAt: now(), gameId: g.id, color: 'white' });
    g.whiteToken = whiteMatch; g.blackToken = matchToken;
    matchesByUser.set(req.user.id, { gameId: g.id, token: matchToken, createdAt: now() });
    matchesByUser.set(opponent.userId, { gameId: g.id, token: whiteMatch, createdAt: now() });
    persistUsers();
    res.json({ ok: true, matched: true, state: stateFor(g, matchToken) });
  } else {
    list.push(entry); queues.set(key, list);
    res.json({ ok: true, matched: false, queued: true, position: list.length });
  }
});
app.get('/api/matchmaking/status', auth, (req, res) => {
  const match = matchesByUser.get(req.user.id);
  if (match && match.createdAt > now() - 180000) { const g = games.get(match.gameId); if (g) return res.json({ ok: true, matched: true, state: stateFor(g, match.token) }); }
  const entry = [...queues.values()].flat().find(x => x.userId === req.user.id);
  res.json({ ok: true, matched: false, queued: !!entry, position: entry ? queues.get(entry.key).indexOf(entry) + 1 : 0 });
});
app.post('/api/matchmaking/cancel', auth, (req, res) => {
  for (const [key, list] of queues) queues.set(key, list.filter(x => x.userId !== req.user.id));
  matchesByUser.delete(req.user.id);
  res.json({ ok: true, cancelled: true });
});

// Daily games, puzzles, and Puzzle Rush.
app.get('/api/puzzles/list', (_req, res) => res.json({ ok: true, puzzles: PUZZLES.map(({ id, title, theme, rating }) => ({ id, title, theme, rating })) }));
app.get('/api/puzzles/daily', (_req, res) => {
  const day = Math.floor(now() / 86400000);
  const p = PUZZLES[day % PUZZLES.length];
  res.json({ ok: true, puzzle: { id: p.id, title: p.title, theme: p.theme, rating: p.rating, date: new Date().toISOString().slice(0, 10) } });
});
app.post('/api/puzzles/:id/start', auth, (req, res) => {
  const p = getPuzzle(req.params.id); const chess = new Chess(p.fen); const sessionId = id(10);
  puzzleSessions.set(sessionId, { id: sessionId, puzzle: p, chess, userId: req.user.id, createdAt: now(), solved: false, attempts: 0 });
  res.json({ ...puzzleState(chess, p, req.authToken), sessionId, title: p.title, theme: p.theme, rating: p.rating, explanation: p.explanation });
});
app.post('/api/puzzles/session/:id/move', auth, (req, res) => {
  const s = puzzleSessions.get(req.params.id);
  if (!s || s.userId !== req.user.id) return res.status(404).json({ ok: false, error: 'Puzzle session expired.' });
  if (s.solved) return res.json({ ok: true, correct: true, solved: true, explanation: s.puzzle.explanation, state: puzzleState(s.chess, s.puzzle, req.authToken, true) });
  s.attempts++;
  const uci = String(req.body.move || '').toLowerCase();
  const correct = s.puzzle.solution[0] === uci;
  req.user.stats ||= defaultStats(); req.user.stats.puzzleAttempts++;
  if (!correct) { persistUsers(); return res.json({ ok: true, correct: false, solved: false, message: 'Not quite. Try another move.', state: puzzleState(s.chess, s.puzzle, req.authToken, false) }); }
  const mv = uciToMove(uci); s.chess.move(mv); s.solved = true;
  req.user.stats.puzzlesSolved++; req.user.stats.streak++;
  persistUsers();
  res.json({ ok: true, correct: true, solved: true, explanation: s.puzzle.explanation, state: puzzleState(s.chess, s.puzzle, req.authToken, true) });
});
app.post('/api/puzzles/rush/start', auth, (req, res) => {
  const sessionId = id(10); const order = [...PUZZLES].sort(() => Math.random() - 0.5);
  rushSessions.set(sessionId, { id: sessionId, userId: req.user.id, order, index: 0, correct: 0, lives: 3, startedAt: now(), endsAt: now() + 180000 });
  const p = order[0]; const chess = new Chess(p.fen);
  res.json({ ok: true, sessionId, correct: 0, lives: 3, remainingMs: 180000, puzzle: puzzleState(chess, p, req.authToken), puzzleMeta: { title: p.title, rating: p.rating } });
});
app.post('/api/puzzles/rush/:id/answer', auth, (req, res) => {
  const s = rushSessions.get(req.params.id);
  if (!s || s.userId !== req.user.id) return res.status(404).json({ ok: false, error: 'Puzzle Rush session expired.' });
  if (now() >= s.endsAt || s.lives <= 0 || s.index >= s.order.length) return res.json({ ok: true, over: true, correct: s.correct, lives: s.lives, remainingMs: 0 });
  const p = s.order[s.index]; const correct = p.solution[0] === String(req.body.move || '').toLowerCase();
  if (correct) s.correct++; else s.lives--;
  s.index++;
  const over = s.lives <= 0 || now() >= s.endsAt || s.index >= s.order.length;
  const next = over ? null : s.order[s.index];
  const chess = next ? new Chess(next.fen) : null;
  res.json({ ok: true, correct, over, correctCount: s.correct, lives: s.lives, remainingMs: Math.max(0, s.endsAt - now()), puzzle: chess ? puzzleState(chess, next, req.authToken) : null, puzzleMeta: next ? { title: next.title, rating: next.rating } : null });
});

// Position analysis and small opening explorer. Engine results are evaluations, not guarantees.
app.post('/api/analyze', async (req, res) => {
  try {
    const fen = String(req.body.fen || ''); const chess = new Chess(fen);
    const result = await runEngine(chess.fen(), req.body.depth || 12, req.body.movetime || 1200);
    res.json({ ok: true, ...result, legalMoves: chess.moves({ verbose: true }).map(m => ({ from: m.from, to: m.to, san: m.san, uci: moveToUci(m) })) });
  } catch (error) { res.status(400).json({ ok: false, error: error.message || 'Could not analyze this position.' }); }
});
const OPENINGS = [
  { name: 'Italian Game', moves: 'e4 e5 Nf3 Nc6 Bc4', eco: 'C50' },
  { name: 'Ruy Lopez', moves: 'e4 e5 Nf3 Nc6 Bb5', eco: 'C60' },
  { name: 'Sicilian Defense', moves: 'e4 c5', eco: 'B20' },
  { name: 'French Defense', moves: 'e4 e6', eco: 'C00' },
  { name: 'Caro-Kann Defense', moves: 'e4 c6', eco: 'B10' },
  { name: 'Queen’s Gambit', moves: 'd4 d5 c4', eco: 'D06' },
  { name: 'King’s Indian Defense', moves: 'd4 Nf6 c4 g6', eco: 'E60' },
  { name: 'English Opening', moves: 'c4', eco: 'A10' }
];
app.get('/api/explorer/openings', (req, res) => {
  const q = String(req.query.moves || '').toLowerCase();
  res.json({ ok: true, openings: OPENINGS.filter(o => !q || o.moves.toLowerCase().startsWith(q) || q.startsWith(o.moves.toLowerCase())).slice(0, 12) });
});

// Clubs and their message boards.
app.get('/api/clubs', (_req, res) => res.json({ ok: true, clubs: store.clubs.map(c => ({ id: c.id, name: c.name, description: c.description, memberCount: c.members.length })) }));
app.post('/api/clubs', auth, (req, res) => {
  const name = cleanName(req.body.name);
  if (name.length < 3) return res.status(400).json({ ok: false, error: 'Club name must be at least 3 characters.' });
  if (store.clubs.some(c => c.name.toLowerCase() === name.toLowerCase())) return res.status(409).json({ ok: false, error: 'A club with that name already exists.' });
  const club = { id: id(8), name, description: String(req.body.description || '').slice(0, 180), owner: req.user.id, members: [req.user.id], createdAt: now() };
  store.clubs.unshift(club); saveStore(); res.json({ ok: true, club });
});
app.post('/api/clubs/:id/join', auth, (req, res) => {
  const club = store.clubs.find(c => c.id === req.params.id);
  if (!club) return res.status(404).json({ ok: false, error: 'Club not found.' });
  if (!club.members.includes(req.user.id)) club.members.push(req.user.id);
  saveStore(); res.json({ ok: true, club: { ...club, memberCount: club.members.length } });
});
app.get('/api/clubs/:id/messages', auth, (req, res) => {
  const club = store.clubs.find(c => c.id === req.params.id);
  if (!club || !club.members.includes(req.user.id)) return res.status(403).json({ ok: false, error: 'Join this club to view its chat.' });
  res.json({ ok: true, messages: store.messages.filter(m => m.room === `club:${club.id}`).slice(-60) });
});
app.post('/api/clubs/:id/messages', auth, (req, res) => {
  const club = store.clubs.find(c => c.id === req.params.id);
  if (!club || !club.members.includes(req.user.id)) return res.status(403).json({ ok: false, error: 'Join this club to chat.' });
  const checked = validChatText(req.body.text);
  if (checked.error) return res.status(400).json({ ok: false, error: checked.error });
  const text = checked.text;
  const msg = { id: id(6), room: `club:${club.id}`, userId: req.user.id, username: req.user.username, text, createdAt: now() };
  store.messages.push(msg); store.messages = store.messages.slice(-2000); saveStore(); res.json({ ok: true, message: msg });
});

// Simple tournaments: open registration and Swiss-style pairings by rating.
app.get('/api/tournaments', (_req, res) => res.json({ ok: true, tournaments: store.tournaments.filter(t => t.status !== 'finished').map(t => ({ id: t.id, name: t.name, status: t.status, players: t.players.length, rounds: t.rounds.length, maxPlayers: t.maxPlayers })) }));
app.post('/api/tournaments', auth, (req, res) => {
  const name = String(req.body.name || 'Community tournament').trim().slice(0, 40);
  const t = { id: id(8), name, owner: req.user.id, status: 'open', maxPlayers: clamp(req.body.maxPlayers || 16, 2, 64), timeControl: timeControl(req.body.timeControl || { initial: 300 }), players: [{ userId: req.user.id, points: 0, opponents: [] }], rounds: [], createdAt: now() };
  store.tournaments.unshift(t); saveStore(); res.json({ ok: true, tournament: t });
});
app.post('/api/tournaments/:id/join', auth, (req, res) => {
  const t = store.tournaments.find(x => x.id === req.params.id);
  if (!t || t.status !== 'open') return res.status(404).json({ ok: false, error: 'Tournament is not open for joining.' });
  if (t.players.some(p => p.userId === req.user.id)) return res.json({ ok: true, tournament: t });
  if (t.players.length >= t.maxPlayers) return res.status(409).json({ ok: false, error: 'Tournament is full.' });
  t.players.push({ userId: req.user.id, points: 0, opponents: [] }); saveStore(); res.json({ ok: true, tournament: t });
});
app.post('/api/tournaments/:id/start-round', auth, (req, res) => {
  const t = store.tournaments.find(x => x.id === req.params.id);
  if (!t || t.owner !== req.user.id) return res.status(403).json({ ok: false, error: 'Only the tournament creator can start a round.' });
  if (t.players.length < 2) return res.status(400).json({ ok: false, error: 'At least two players are required.' });
  const previous = t.rounds[t.rounds.length - 1];
  if (previous && previous.pairings.some(p => !p.result && (!games.get(p.gameId) || !currentStatus(games.get(p.gameId)).over))) return res.status(409).json({ ok: false, error: 'Finish the previous round first.' });
  const sorted = [...t.players].sort((a, b) => b.points - a.points || (users.get(b.userId)?.rating || 1200) - (users.get(a.userId)?.rating || 1200));
  const used = new Set(), pairings = [];
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i]; if (used.has(p.userId)) continue;
    const opponent = sorted.slice(i + 1).find(x => !used.has(x.userId) && !p.opponents.includes(x.userId));
    if (!opponent) {
      const bye = sorted.slice(i + 1).find(x => !used.has(x.userId));
      if (!bye) { p.points += 1; used.add(p.userId); continue; }
    }
    const rival = opponent || null;
    if (!rival) { p.points += 1; used.add(p.userId); continue; }
    const g = newGame({ mode: 'tournament', whiteUser: p.userId, blackUser: rival.userId, ownerUser: p.userId, rated: false, tc: t.timeControl, tournamentId: t.id });
    pairings.push({ white: p.userId, black: rival.userId, gameId: g.id });
    p.opponents.push(rival.userId); rival.opponents.push(p.userId); used.add(p.userId); used.add(rival.userId);
  }
  t.rounds.push({ number: t.rounds.length + 1, pairings, createdAt: now() }); t.status = 'running'; saveStore();
  res.json({ ok: true, tournament: t, pairings: pairings.map(p => ({ ...p, whiteName: users.get(p.white)?.username, blackName: users.get(p.black)?.username })) });
});
app.get('/api/tournaments/:id', auth, (req, res) => {
  const t = store.tournaments.find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ ok: false, error: 'Tournament not found.' });
  const rounds = t.rounds.map(r => ({ ...r, pairings: r.pairings.map(p => ({ ...p, whiteName: users.get(p.white)?.username, blackName: users.get(p.black)?.username, state: games.has(p.gameId) ? stateFor(games.get(p.gameId), req.authToken) : null })) }));
  res.json({ ok: true, tournament: { ...t, players: t.players.map(p => ({ ...p, username: users.get(p.userId)?.username, rating: users.get(p.userId)?.rating || 1200 })), rounds } });
});

// Game and club chat. Game chat is limited to accepted-friend opponents.
function gameChatAllowed(g, user) {
  if (!user || ['bot', 'local'].includes(g.mode)) return false;
  const opponentId = user.id === g.whiteUser ? g.blackUser : user.id === g.blackUser ? g.whiteUser : null;
  const opponent = opponentId ? users.get(opponentId) : null;
  return !!opponent && (user.friends || []).includes(opponent.id) && (opponent.friends || []).includes(user.id);
}
function validChatText(value) {
  const text = String(value || '').trim().slice(0, 300);
  if (!text) return { error: 'Message cannot be empty.' };
  if (/(https?:\/\/|www\.|discord\.gg\/|t\.me\/|wa\.me\/)/i.test(text)) return { error: 'External links are disabled in chat.' };
  return { text };
}
app.get('/api/game/:id/chat', requireGame, (req, res) => {
  const user = getUser(req.gameToken);
  if (!gameChatAllowed(req.game, user)) return res.status(403).json({ ok: false, error: 'Game chat is available between accepted friends in multiplayer games.' });
  res.json({ ok: true, messages: store.messages.filter(m => m.room === `game:${req.game.id}`).slice(-50) });
});
app.post('/api/game/:id/chat', requireGame, (req, res) => {
  const user = getUser(req.gameToken);
  if (!gameChatAllowed(req.game, user)) return res.status(403).json({ ok: false, error: 'Game chat is available between accepted friends in multiplayer games.' });
  const checked = validChatText(req.body.text);
  if (checked.error) return res.status(400).json({ ok: false, error: checked.error });
  const msg = { id: id(6), room: `game:${req.game.id}`, userId: user.id, username: user.username, text: checked.text, createdAt: now() };
  store.messages.push(msg); store.messages = store.messages.slice(-2000); saveStore(); res.json({ ok: true, message: msg });
});
app.get('/api/chat/direct/:userId', auth, (req, res) => {
  const other = users.get(req.params.userId);
  if (!other || !(req.user.friends || []).includes(other.id)) return res.status(403).json({ ok: false, error: 'You can message friends only.' });
  const room = [req.user.id, other.id].sort().join(':');
  res.json({ ok: true, messages: store.messages.filter(m => m.room === `dm:${room}`).slice(-60) });
});
app.post('/api/chat/direct/:userId', auth, (req, res) => {
  const other = users.get(req.params.userId);
  if (!other || !(req.user.friends || []).includes(other.id)) return res.status(403).json({ ok: false, error: 'You can message friends only.' });
  const checked = validChatText(req.body.text);
  if (checked.error) return res.status(400).json({ ok: false, error: checked.error });
  const text = checked.text;
  const room = [req.user.id, other.id].sort().join(':');
  const msg = { id: id(6), room: `dm:${room}`, userId: req.user.id, username: req.user.username, text, createdAt: now() };
  store.messages.push(msg); store.messages = store.messages.slice(-2000); saveStore(); res.json({ ok: true, message: msg });
});

// Keep in-memory live games from growing forever. Finished games move to the archive.
setInterval(() => {
  for (const [gameId, g] of games) {
    tickClock(g);
    if (currentStatus(g).over) finalizeGame(g);
    if (g.archived && now() - g.updatedAt > 6 * 60 * 60 * 1000) games.delete(gameId);
  }
  for (const [code, g] of rooms) if (now() - g.updatedAt > 4 * 60 * 60 * 1000) rooms.delete(code);
  for (const [key, list] of queues) queues.set(key, list.filter(e => now() - e.joinedAt < 120000));
}, 10000).unref();

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ ok: false, error: 'Internal server error.' });
});
app.listen(PORT, '0.0.0.0', () => console.log(`Roblox Chess Platform API listening on ${PORT}`));
