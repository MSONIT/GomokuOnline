// 五子棋 · 弈 —— 实时对战服务器（Node.js + Socket.IO，单端口）
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const N = 15;                     // 15×15 棋盘
const BLACK = 1, WHITE = 2;

const server = http.createServer((req, res) => {
  // 静态托管 public 目录
  let p = req.url.split('?')[0];
  if (p === '/') p = '/index.html';
  const file = path.join(__dirname, 'public', p);
  const fs = require('fs');
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not Found'); return; }
    const ext = path.extname(file);
    const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ico': 'image/x-icon' }[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(data);
  });
});

const io = new Server(server, { cors: { origin: '*' } });

// rooms: code -> { players:[{id,name,color}], board:[], turn, over, rematch:Set, created }
const rooms = new Map();

function newBoard() { return new Array(N * N).fill(0); }

function checkWin(board, idx) {
  const color = board[idx];
  if (!color) return null;
  const x = idx % N, y = Math.floor(idx / N);
  const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
  for (const [dx, dy] of dirs) {
    const line = [idx];
    for (const s of [1, -1]) {
      let cx = x + dx * s, cy = y + dy * s;
      while (cx >= 0 && cx < N && cy >= 0 && cy < N && board[cy * N + cx] === color) {
        line.push(cy * N + cx);
        cx += dx * s; cy += dy * s;
      }
    }
    if (line.length >= 5) {
      line.sort((a, b) => a - b);
      return line.slice(0, Math.max(5, line.length));
    }
  }
  return null;
}

function genCode() {
  for (let t = 0; t < 20; t++) {
    const c = String(Math.floor(1000 + Math.random() * 9000));
    if (!rooms.has(c)) return c;
  }
  return String(Date.now() % 10000).padStart(4, '0');
}

function roomInfo(room) {
  return {
    players: room.players.map(p => ({ name: p.name, color: p.color })),
    turn: room.turn, over: room.over, moves: room.moves.length
  };
}

io.on('connection', (sock) => {
  sock.on('create', ({ name }) => {
    const code = genCode();
    const room = { players: [{ id: sock.id, name: String(name || '玩家').slice(0, 8), color: BLACK }],
                   board: newBoard(), turn: BLACK, over: false, rematch: new Set(), moves: [] };
    rooms.set(code, room);
    sock.join(code);
    sock.data.code = code;
    sock.emit('created', { code, color: BLACK, room: roomInfo(room) });
  });

  sock.on('join', ({ code, name }) => {
    code = String(code || '').trim();
    const room = rooms.get(code);
    if (!room) { sock.emit('join-fail', { msg: '房间不存在，看看号码对不对' }); return; }
    if (room.players.length >= 2) { sock.emit('join-fail', { msg: '房间已满员' }); return; }
    if (room.over !== false && room.players.length === 2) { /* 可观战场景暂不支持 */ }
    room.players.push({ id: sock.id, name: String(name || '玩家').slice(0, 8), color: WHITE });
    sock.join(code);
    sock.data.code = code;
    const peer = room.players[0];
    io.to(code).emit('peer-joined', { room: roomInfo(room) });
    sock.emit('joined', { code, color: WHITE, peer: { name: peer.name }, room: roomInfo(room) });
    io.to(peer.id).emit('start', { room: roomInfo(room) });
  });

  sock.on('move', ({ x, y }) => {
    const code = sock.data.code;
    const room = rooms.get(code);
    if (!room || room.over) return;
    const me = room.players.find(p => p.id === sock.id);
    if (!me || me.color !== room.turn) return;          // 不是你的回合
    if (!(x >= 0 && x < N && y >= 0 && y < N)) return;
    const idx = y * N + x;
    if (room.board[idx] !== 0) return;                   // 此处已有子
    room.board[idx] = me.color;
    room.moves.push({ x, y, c: me.color });
    io.to(code).emit('move', { x, y, c: me.color, n: room.moves.length });
    const win = checkWin(room.board, idx);
    if (win) {
      room.over = true;
      io.to(code).emit('gameover', { winner: me.color, line: win, reason: 'five' });
    } else if (room.moves.length >= N * N) {
      room.over = true;
      io.to(code).emit('gameover', { winner: 0, line: [], reason: 'draw' });
    } else {
      room.turn = me.color === BLACK ? WHITE : BLACK;
      io.to(code).emit('turn', { turn: room.turn, n: room.moves.length });
    }
  });

  sock.on('resign', () => {
    const code = sock.data.code;
    const room = rooms.get(code);
    if (!room || room.over) return;
    const me = room.players.find(p => p.id === sock.id);
    if (!me) return;
    room.over = true;
    const winner = me.color === BLACK ? WHITE : BLACK;
    io.to(code).emit('gameover', { winner, line: [], reason: 'resign', loser: me.color });
  });

  sock.on('rematch', () => {
    const code = sock.data.code;
    const room = rooms.get(code);
    if (!room) return;
    room.rematch.add(sock.id);
    const other = room.players.find(p => p.id !== sock.id);
    if (room.rematch.size >= 2 || !other) {
      // 双色互换，重新开局
      room.players.forEach(p => { p.color = p.color === BLACK ? WHITE : BLACK; });
      room.board = newBoard(); room.moves = [];
      room.turn = BLACK; room.over = false; room.rematch.clear();
      room.players.forEach(p => io.to(p.id).emit('restart', { room: roomInfo(room), yourColor: p.color }));
    } else {
      sock.emit('rematch-wait');
      io.to(other.id).emit('rematch-ask');
    }
  });

  sock.on('close-room', () => {
    const code = sock.data.code;
    const room = rooms.get(code);
    if (!room) return;
    const other = room.players.find(p => p.id !== sock.id);
    if (other) io.to(other.id).emit('room-closed');
    rooms.delete(code);
  });

  sock.on('disconnect', () => {
    const code = sock.data.code;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;
    const other = room.players.find(p => p.id !== sock.id);
    if (other) io.to(other.id).emit('peer-left', {});
    // 对局中一方离开：房间保留几秒让页面提示，随后关闭
    setTimeout(() => { if (rooms.get(code) && io.sockets.adapter.rooms.get(code)?.size !== 2) rooms.delete(code); }, 8000);
  });
});

server.listen(PORT, () => console.log(`弈 · 五子棋服务器已启动 :${PORT}`));
