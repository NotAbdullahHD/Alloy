// Tiny upstream WebSocket server for the browser test: reports what the handshake carried, then echoes.
const { WebSocketServer } = require('ws');
const wss = new WebSocketServer({ port: Number(process.argv[2] || 9003), host: '127.0.0.1', handleProtocols: (set) => (set.has('p2') ? 'p2' : false) });
wss.on('connection', (sock, req) => {
  sock.send(JSON.stringify({ origin: req.headers.origin || '', cookie: req.headers.cookie || '', protocol: sock.protocol }));
  sock.on('message', (data, isBinary) => sock.send(data, { binary: isBinary }));
});
wss.on('listening', () => console.log('ws-echo ready'));
