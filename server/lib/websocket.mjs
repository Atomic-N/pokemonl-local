import crypto from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export class WebSocketConnection {
  constructor(socket, req, head) {
    this.socket = socket;
    this.req = req;
    this.buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this.closed = false;
    this._onmessage = null;
    this.onclose = null;
    this._ontext = null;
    this._onbinary = null;
    // A client may send its first frame in the same packet as the upgrade.
    // Hold those frames until a handler exists instead of dropping them.
    this.queue = [];
    this.fragments = [];
    this.fragmentOp = 0;
    socket.setNoDelay(true);
    socket.on("data", (d) => this.feed(d));
    socket.on("close", () => this.finish());
    socket.on("error", () => this.finish());
    this.flush();
  }

  get ontext() { return this._ontext; }
  set ontext(fn) { this._ontext = fn; this.drain(); }
  get onmessage() { return this._onmessage; }
  set onmessage(fn) { this._onmessage = fn; this.drain(); }
  get onbinary() { return this._onbinary; }
  set onbinary(fn) { this._onbinary = fn; this.drain(); }

  drain() {
    while (this.queue.length && (this._ontext || this._onmessage || this._onbinary)) {
      const { opcode, payload } = this.queue.shift();
      this.emit(opcode, payload);
    }
  }

  feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this.flush();
  }

  flush() {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < off + 2) return;
        len = b.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (b.length < off + 8) return;
        const big = b.readBigUInt64BE(off);
        if (big > 64n * 1024n * 1024n) return this.close(1009, "too big");
        len = Number(big);
        off += 8;
      }
      let maskKey = null;
      if (masked) {
        if (b.length < off + 4) return;
        maskKey = b.subarray(off, off + 4);
        off += 4;
      }
      if (b.length < off + len) return;
      let payload = b.subarray(off, off + len);
      this.buf = b.subarray(off + len);
      if (maskKey) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }
      this.frame(opcode, fin, payload);
    }
  }

  frame(opcode, fin, payload) {
    if (opcode === 0x8) {
      this.close(1000, "");
      return;
    }
    if (opcode === 0x9) {
      this.sendFrame(0xa, payload);
      return;
    }
    if (opcode === 0xa) return;
    if (opcode === 0x0) {
      this.fragments.push(payload);
      if (!fin) return;
      const full = Buffer.concat(this.fragments);
      const op = this.fragmentOp;
      this.fragments = [];
      this.fragmentOp = 0;
      this.deliver(op, full);
      return;
    }
    if (!fin) {
      this.fragmentOp = opcode;
      this.fragments = [payload];
      return;
    }
    this.deliver(opcode, payload);
  }

  deliver(opcode, payload) {
    if (!this._ontext && !this._onmessage && !this._onbinary) {
      this.queue.push({ opcode, payload });
      return;
    }
    this.emit(opcode, payload);
  }

  emit(opcode, payload) {
    if (opcode === 0x1) {
      const text = payload.toString("utf8");
      this.ontext && this.ontext(text);
      this.onmessage && this.onmessage(text);
    } else if (opcode === 0x2) {
      this.onbinary && this.onbinary(payload);
      this.onmessage && this.onmessage(payload);
    }
  }

  sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    try {
      this.socket.write(Buffer.concat([header, payload]));
    } catch {
      this.finish();
    }
  }

  send(text) {
    this.sendFrame(0x1, Buffer.from(typeof text === "string" ? text : JSON.stringify(text), "utf8"));
  }

  sendBinary(buf) {
    this.sendFrame(0x2, Buffer.from(buf));
  }

  ping() {
    this.sendFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this.sendFrame(0x8, body);
    this.closed = true;
    try {
      this.socket.end();
    } catch {}
    setTimeout(() => {
      try {
        this.socket.destroy();
      } catch {}
    }, 200);
    this.onclose && this.onclose(code, reason);
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    this.onclose && this.onclose(1006, "");
  }
}

export function handleUpgrade(req, socket, head, onConnection) {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }
  const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
  const proto = req.headers["sec-websocket-protocol"];
  const offered = typeof proto === "string" ? proto.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const lines = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Accept: " + accept,
  ];
  if (offered.length) lines.push("Sec-WebSocket-Protocol: " + offered[0]);
  socket.write(lines.join("\r\n") + "\r\n\r\n");
  const conn = new WebSocketConnection(socket, req, head);
  onConnection(conn, req, offered);
}
