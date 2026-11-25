/**
 * Minimal RFC 6455 WebSocket server (text frames only, no extensions).
 * Just enough for a single local browser tab, so the bridge needs no dependencies.
 */
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PING_EVERY_MS = 15_000;
const DEAD_AFTER_MS = 45_000;

class Connection {
  constructor(socket, maxPayload) {
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.closed = false;
    this.lastSeen = Date.now();
    this.onMessage = () => {};
    this.onClose = () => {};

    socket.on('data', chunk => {
      this.lastSeen = Date.now();
      this.buf = Buffer.concat([this.buf, chunk]);
      try { this.#parse(); } catch (err) { this.close(1002, err.message); }
    });
    socket.on('close', () => this.#finish());
    socket.on('error', () => this.#finish());

    this.heartbeat = setInterval(() => {
      if (Date.now() - this.lastSeen > DEAD_AFTER_MS) return this.terminate();
      this.#frame(0x9, Buffer.alloc(0));
    }, PING_EVERY_MS);
    this.heartbeat.unref();
  }

  send(text) {
    if (!this.closed) this.#frame(0x1, Buffer.from(text, 'utf8'));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const r = Buffer.from(reason.slice(0, 100), 'utf8');
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    this.#frame(0x8, payload);
    this.socket.end();
    this.#finish();
  }

  terminate() {
    this.socket.destroy();
    this.#finish();
  }

  #finish() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.onClose();
  }

  #frame(opcode, payload) {
    if (this.socket.destroyed || !this.socket.writable) return;
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  #parse() {
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (!masked) throw new Error('client frames must be masked');
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2); offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayload)) throw new Error('message too large');
        len = Number(big); offset = 10;
      }
      if (len > this.maxPayload) throw new Error('message too large');
      if (this.buf.length < offset + 4 + len) return;

      const mask = this.buf.subarray(offset, offset + 4);
      const data = Buffer.from(this.buf.subarray(offset + 4, offset + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(offset + 4 + len);

      if (opcode === 0x8) { this.close(1000); return; }
      if (opcode === 0x9) { this.#frame(0xA, data); continue; }
      if (opcode === 0xA) continue;
      if (opcode === 0x2) throw new Error('binary frames not supported');
      if (opcode !== 0x0 && opcode !== 0x1) throw new Error('unknown opcode');

      this.fragments.push(data);
      this.fragmentBytes += data.length;
      if (this.fragmentBytes > this.maxPayload) throw new Error('message too large');
      if (fin) {
        const text = Buffer.concat(this.fragments).toString('utf8');
        this.fragments = [];
        this.fragmentBytes = 0;
        this.onMessage(text);
      }
    }
  }
}

export function attachWebSocketServer(httpServer, { verifyOrigin, onConnection, maxPayload = 1 << 20 }) {
  httpServer.on('upgrade', (req, socket) => {
    const reject = (status) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const key = req.headers['sec-websocket-key'];
    if (String(req.headers.upgrade).toLowerCase() !== 'websocket' || !key) return reject('400 Bad Request');
    if (!verifyOrigin(req.headers.origin)) return reject('403 Forbidden');

    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.setNoDelay(true);
    onConnection(new Connection(socket, maxPayload));
  });
}
