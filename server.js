'use strict';

const express = require('express');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { Chess } = require('chess.js');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const games = new Map();
const rooms = new Map();

app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

function id(bytes = 18) { return crypto.randomBytes(bytes).toString('hex'); }
function roomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  } while (rooms.has(code));
  return code;
}
function fail(res, status, error) { return res.status(status).json({ ok: false, error }); }
function getGame(idValue) { return games.get(String(idValue || '')); }
function gameOutcome(chess) {
  if (chess.isCheckmate()) return { over: true, result: chess.turn() === 'w' ? '0-1' : '1-0', label: `Checkmate. ${chess.turn() === 'w' ? 'Black' : 'White'} wins.` };
  if (chess.isStalemate()) return { over: true, result: '1/2-1/2', label: 'Draw by stalemate.' };
  if (chess.isThreefoldRepetition()) return { over: true, result: '1/2-1/2', label: 'Draw by threefold repetition.' };
  if (chess.isInsufficientMaterial()) return { over: true, result: '1/2-1/2', label: 'Draw by insufficient material.' };
  if (chess.isDraw()) return { over: true, result: '1/2-1/2', label: 'Draw.' };
  return { over: false, result: '*', label: chess.isCheck() ? `${chess.turn() === 'w' ? 'White' : 'Black'} to move - check.` : `${chess.turn() === 'w' ? 'White' : 'Black'} to move.` };
}
function publicState(game, playerColor = null) {
  const outcome = gameOutcome(game.chess);
  const verbose = game.chess.history({ verbose: true });
  const legalMoves = game.chess.moves({ verbose: true }).map(m => ({
    from: m.from,
    to: m.to,
    promotion: m.promotion || null,
    san: m.san,
    uci: m.from + m.to + (m.promotion || ''),
    flags: m.flags
  }));
  return {
    ok: true,
    id: game.id,
    mode: game.mode,
    fen: game.chess.fen(),
    turn: game.chess.turn() === 'w' ? 'white' : 'black',
    playerColor,
    revision: game.revision,
    status: outcome,
    history: verbose.map(m => ({ san: m.san, uci: m.from + m.to + (m.promotion || ''), color: m.color === 'w' ? 'white' : 'black' })),
    legalMoves,
    createdAt: game.createdAt,
    updatedAt: game.updatedAt
  };
}
function touch(game) { game.revision += 1; game.updatedAt = Date.now(); }
function makeGame(mode, extras = {}) {
  const now = Date.now();
  const game = {
    id: id(12), mode, chess: new Chess(), revision: 1,
    createdAt: now, updatedAt: now,
    playerColor: extras.playerColor || 'white',
    difficulty: extras.difficulty ?? 10,
    token: extras.token || id(24),
    roomCode: extras.roomCode || null,
    whiteToken: extras.whiteToken || null,
    blackToken: extras.blackToken || null,
    whiteConnected: true,
    blackConnected: false
  };
  games.set(game.id, game);
  return game;
}
function authorizedGame(game, token) { return !!game && typeof token === 'string' && token === game.token; }
function authorizedRoom(room, token) {
  if (!room || typeof token !== 'string') return null;
  if (token === room.whiteToken) return 'white';
  if (token === room.blackToken) return 'black';
  return null;
}

// One Stockfish process, with searches serialized so requests cannot interrupt one another.
class Stockfish {
  constructor() {
    this.proc = null;
    this.ready = false;
    this.failed = null;
    this.queue = Promise.resolve();
    this.start();
  }
  start() {
    try {
      this.proc = spawn(process.env.STOCKFISH_PATH || 'stockfish', [], { stdio: ['pipe', 'pipe', 'pipe'] });
      const lines = readline.createInterface({ input: this.proc.stdout });
      lines.on('line', line => {
        if (line.trim() === 'uciok') this.ready = true;
        if (this.waiter && /^bestmove\s+/.test(line)) {
          const waiter = this.waiter;
          this.waiter = null;
          clearTimeout(waiter.timer);
          const match = line.trim().match(/^bestmove\s+(\S+)/);
          waiter.resolve(match && match[1] !== '(none)' ? match[1] : null);
        }
      });
      this.proc.stderr.on('data', () => {});
      this.proc.on('error', err => { this.failed = err.message; });
      this.proc.on('exit', code => {
        this.ready = false;
        this.failed = `Stockfish exited (${code})`;
        if (this.waiter) {
          clearTimeout(this.waiter.timer);
          this.waiter.reject(new Error(this.failed));
          this.waiter = null;
        }
      });
      this.proc.stdin.write('uci\n');
    } catch (err) {
      this.failed = err.message;
    }
  }
  async bestMove(fen, difficulty) {
    const run = async () => {
      if (!this.proc || this.failed) throw new Error(this.failed || 'Stockfish is not available.');
      const until = Date.now() + 8000;
      while (!this.ready && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
      if (!this.ready) throw new Error('Stockfish did not finish starting.');
      const level = Math.max(0, Math.min(20, Number(difficulty) || 0));
      const depth = Math.max(3, Math.min(18, Math.round(4 + level * 0.7)));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.waiter = null;
          reject(new Error('Stockfish search timed out.'));
        }, 20000);
        this.waiter = { resolve, reject, timer };
        this.proc.stdin.write(`setoption name Skill Level value ${level}\n`);
        this.proc.stdin.write(`position fen ${fen}\n`);
        this.proc.stdin.write(`go depth ${depth}\n`);
      });
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
}
const engine = new Stockfish();

async function runBotTurn(game) {
  if (game.mode !== 'bot' || gameOutcome(game.chess).over) return;
  const botColor = game.playerColor === 'white' ? 'b' : 'w';
  if (game.chess.turn() !== botColor) return;
  const uci = await engine.bestMove(game.chess.fen(), game.difficulty);
  if (!uci) return;
  const from = uci.slice(0, 2), to = uci.slice(2, 4), promotion = uci[4];
  game.chess.move({ from, to, ...(promotion ? { promotion } : {}) });
  touch(game);
}

app.get('/health', (_req, res) => res.json({
  ok: true,
  service: 'roblox-chess-backend',
  stockfishReady: engine.ready && !engine.failed,
  activeGames: games.size,
  activeRooms: rooms.size
}));

app.post('/api/game/new', async (req, res) => {
  const mode = req.body?.mode === 'local' ? 'local' : 'bot';
  const playerColor = req.body?.side === 'black' ? 'black' : 'white';
  const difficulty = Math.max(0, Math.min(20, Number(req.body?.difficulty ?? 10)));
  if (mode === 'bot' && engine.failed) return fail(res, 503, 'Stockfish is unavailable on this host.');
  const game = makeGame(mode, { playerColor, difficulty });
  if (mode === 'bot' && playerColor === 'black') {
    try { await runBotTurn(game); } catch (err) { games.delete(game.id); return fail(res, 503, err.message || 'Stockfish failed to make its opening move.'); }
  }
  return res.json({ ...publicState(game, mode === 'local' ? null : playerColor), token: game.token });
});

app.get('/api/game/:id', (req, res) => {
  const game = getGame(req.params.id);
  if (!authorizedGame(game, req.query.token)) return fail(res, 404, 'Game not found or token is invalid.');
  return res.json(publicState(game, game.mode === 'local' ? null : game.playerColor));
});

app.post('/api/game/:id/move', async (req, res) => {
  const game = getGame(req.params.id);
  if (!authorizedGame(game, req.body?.token)) return fail(res, 404, 'Game not found or token is invalid.');
  if (gameOutcome(game.chess).over) return fail(res, 409, 'This game has already ended.');
  const uci = String(req.body?.move || '').toLowerCase();
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return fail(res, 400, 'Move must be UCI format, for example e2e4 or a7a8q.');
  if (game.mode === 'bot') {
    const humanTurn = game.playerColor === 'white' ? 'w' : 'b';
    if (game.chess.turn() !== humanTurn) return fail(res, 409, 'It is the bot\'s turn.');
  }
  try {
    const from = uci.slice(0, 2), to = uci.slice(2, 4), promotion = uci[4];
    const moved = game.chess.move({ from, to, ...(promotion ? { promotion } : {}) });
    if (!moved) return fail(res, 400, 'Illegal move.');
    touch(game);
    if (game.mode === 'bot' && !gameOutcome(game.chess).over) await runBotTurn(game);
    return res.json(publicState(game, game.mode === 'local' ? null : game.playerColor));
  } catch (err) {
    return fail(res, 400, err.message || 'Move could not be applied.');
  }
});

app.post('/api/room/create', (_req, res) => {
  const code = roomCode();
  const whiteToken = id(24);
  const blackToken = id(24);
  const game = makeGame('room', { roomCode: code, whiteToken, blackToken });
  const room = {
    code, gameId: game.id, whiteToken, blackToken,
    createdAt: Date.now(), updatedAt: Date.now(),
    whiteConnected: true, blackConnected: false
  };
  rooms.set(code, room);
  return res.json({ ...publicState(game, 'white'), code, token: whiteToken, color: 'white', waiting: true });
});

app.post('/api/room/join', (req, res) => {
  const code = String(req.body?.code || '').toUpperCase().trim();
  const room = rooms.get(code);
  if (!room) return fail(res, 404, 'Room not found. Check the code.');
  if (room.blackConnected) return fail(res, 409, 'That room already has two players.');
  room.blackConnected = true;
  room.updatedAt = Date.now();
  const game = games.get(room.gameId);
  game.blackConnected = true;
  touch(game);
  return res.json({ ...publicState(game, 'black'), code, token: room.blackToken, color: 'black', waiting: false });
});

app.get('/api/room/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const room = rooms.get(code);
  const color = authorizedRoom(room, req.query.token);
  if (!room || !color) return fail(res, 404, 'Room not found or token is invalid.');
  room.updatedAt = Date.now();
  const game = games.get(room.gameId);
  return res.json({ ...publicState(game, color), code, color, waiting: !room.blackConnected });
});

app.post('/api/room/:code/move', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const room = rooms.get(code);
  const color = authorizedRoom(room, req.body?.token);
  if (!room || !color) return fail(res, 404, 'Room not found or token is invalid.');
  if (!room.blackConnected) return fail(res, 409, 'Waiting for the second player to join.');
  const game = games.get(room.gameId);
  if (gameOutcome(game.chess).over) return fail(res, 409, 'This game has already ended.');
  const expected = game.chess.turn() === 'w' ? 'white' : 'black';
  if (color !== expected) return fail(res, 409, `It is ${expected}'s turn.`);
  const uci = String(req.body?.move || '').toLowerCase();
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return fail(res, 400, 'Invalid UCI move.');
  try {
    const from = uci.slice(0, 2), to = uci.slice(2, 4), promotion = uci[4];
    game.chess.move({ from, to, ...(promotion ? { promotion } : {}) });
    touch(game);
    room.updatedAt = Date.now();
    return res.json({ ...publicState(game, color), code, color, waiting: false });
  } catch (err) {
    return fail(res, 400, err.message || 'Illegal move.');
  }
});

app.post('/api/room/:code/leave', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const room = rooms.get(code);
  const color = authorizedRoom(room, req.body?.token);
  if (!room || !color) return fail(res, 404, 'Room not found or token is invalid.');
  if (color === 'white') room.whiteConnected = false;
  else room.blackConnected = false;
  room.updatedAt = Date.now();
  return res.json({ ok: true });
});

// Keep this first version deliberately small: rooms are in memory and expire after inactivity.
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.updatedAt > 4 * 60 * 60 * 1000) {
      rooms.delete(code);
      games.delete(room.gameId);
    }
  }
  for (const [gameId, game] of games) {
    if (!game.roomCode && now - game.updatedAt > 6 * 60 * 60 * 1000) games.delete(gameId);
  }
}, 5 * 60 * 1000).unref();

app.listen(PORT, HOST, () => {
  console.log(`Roblox chess backend listening on ${HOST}:${PORT}`);
});
