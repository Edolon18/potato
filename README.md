# Roblox Chess (executor client + hosted backend)

This is the first playable foundation for the executor-based chess client.

## Files

- `chess_client.lua` - Roblox GUI and HTTP client. Execute this in your executor.
- `server.js` - API, legal-move validation, private rooms, and Stockfish integration.
- `Dockerfile` - installs Stockfish and runs the API in a container.
- `package.json` - pinned chess.js version and server dependencies.

## Deploy the backend

Deploy this folder as a **Docker web service** on a host that supports Docker containers and allows an HTTP service to listen on the `PORT` environment variable. The container installs Stockfish from the host OS package repository.

The backend listens on port `3000` locally (or the host-provided `PORT`). Once deployed, open:

`https://YOUR-HOST/health`

A healthy result includes `"ok":true` and `"stockfishReady":true`.

For local testing on a computer with Docker:

```bash
docker build -t roblox-chess .
docker run --rm -p 3000:3000 roblox-chess
```

## Connect the executor script

Open `chess_client.lua` and replace:

```lua
local API_BASE = "https://YOUR-BACKEND-URL"
```

with your deployed HTTPS address, without a trailing slash. Then execute the script.

The executor needs an HTTP request function exposed as `request`, `http_request`, or `syn.request`.

## Current features

- Play against Stockfish (difficulty levels 0-20; choose White or Black).
- Local two-player game on the same client.
- Create and join private multiplayer rooms with 6-character codes.
- Server-side legal move validation using chess.js.
- Check, checkmate, stalemate, repetition and insufficient-material detection from chess.js.
- Pawn promotion chooser, including queen, rook, bishop and knight.
- Move list and board flipping.
- HTTP polling for room synchronization (about once per second).

## Important first-version limitations

- Room/game state is held in server memory. Restarting or redeploying the backend ends active games.
- Rooms expire after four hours of inactivity; solo games expire after six hours.
- Multiplayer currently uses polling rather than WebSockets, so updates may take up to about one second.
- No accounts, ratings, persistent match history, clocks, spectators, puzzles, or analysis annotations yet.
- The GUI uses Unicode chess pieces to avoid relying on downloaded image assets or Roblox asset IDs.
- Keep the backend URL private enough for your own use. Room tokens are random, but this first version does not include account login or abuse controls.

## API overview

- `GET /health`
- `POST /api/game/new` with `{ "mode":"bot"|"local", "side":"white"|"black", "difficulty":0..20 }`
- `GET /api/game/:id?token=...`
- `POST /api/game/:id/move` with `{ "token":"...", "move":"e2e4" }`
- `POST /api/room/create`
- `POST /api/room/join` with `{ "code":"ABC234" }`
- `GET /api/room/:code?token=...`
- `POST /api/room/:code/move` with `{ "token":"...", "move":"e2e4" }`
- `POST /api/room/:code/leave` with `{ "token":"..." }`

Moves use UCI coordinate notation. Promotions append `q`, `r`, `b`, or `n`, for example `a7a8q`.
