import test from "ava";
import net from "net";

// TLS code points (RFC 8446, IANA TLS Supported Groups).
const HANDSHAKE_RECORD = 0x16;
const CLIENT_HELLO = 0x01;
const KEY_SHARE_EXTENSION = 0x0033;
const X25519MLKEM768 = 0x11ec;

// Servers that answer with the client's first key share, without a
// HelloRetryRequest, only end up post-quantum when the hybrid comes first.
test("Remote connections offer the post-quantum hybrid key share first", async (t) => {
  const server = net.createServer();
  const clientHello = new Promise((resolve, reject) => {
    server.on("connection", (socket) => {
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length < 5) return;
        const recordEnd = 5 + buf.readUInt16BE(3);
        if (buf.length < recordEnd) return;
        // Hanging up after the ClientHello makes the client's request fail.
        socket.destroy();
        resolve(buf.subarray(0, recordEnd));
      });
      socket.on("error", reject);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const libsql = await import("libsql/promise");
    // Remote databases connect lazily; the first statement opens the TLS connection.
    await t.throwsAsync(async () => {
      const db = await libsql.connect(`https://localhost:${port}`, { authToken: "test" });
      await db.exec("SELECT 1");
    });
    t.is(keyShareGroups(await clientHello)[0], X25519MLKEM768);
  } finally {
    server.close();
  }
});

/// Returns the named groups of the ClientHello's key shares, in the client's order.
function keyShareGroups(record) {
  if (record[0] !== HANDSHAKE_RECORD || record[5] !== CLIENT_HELLO) {
    throw new Error(`not a ClientHello record: ${record.subarray(0, 6).toString("hex")}`);
  }
  // Record header (5), handshake header (4), legacy_version (2), random (32).
  let pos = 5 + 4 + 2 + 32;
  pos += 1 + record[pos]; // legacy_session_id
  pos += 2 + record.readUInt16BE(pos); // cipher_suites
  pos += 1 + record[pos]; // legacy_compression_methods
  const extensionsEnd = pos + 2 + record.readUInt16BE(pos);
  pos += 2;
  while (pos < extensionsEnd) {
    const type = record.readUInt16BE(pos);
    const length = record.readUInt16BE(pos + 2);
    pos += 4;
    if (type === KEY_SHARE_EXTENSION) {
      const groups = [];
      const sharesEnd = pos + 2 + record.readUInt16BE(pos);
      for (let share = pos + 2; share < sharesEnd; share += 4 + record.readUInt16BE(share + 2)) {
        groups.push(record.readUInt16BE(share));
      }
      return groups;
    }
    pos += length;
  }
  throw new Error("ClientHello has no key_share extension");
}
