// C-1067: ssh ProxyCommand for the host's GitHub proxy. Usage:
//   node ssh-http-connect.mjs <proxy-host> <proxy-port> <host> <port>
// Opens an HTTP CONNECT tunnel and relays stdin/stdout through it. Errors are
// one line on stderr worded like ssh's own network errors.
import { connect } from "node:net";

const [proxyHost = "", proxyPort = "", host = "", port = ""] =
  process.argv.slice(2);
const name = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/u;
const number = (value) =>
  /^[0-9]{1,5}$/u.test(value) && Number(value) >= 1 && Number(value) <= 65535;
const fail = (message) => {
  process.stderr.write(`ssh-http-connect: ${message}\n`);
  process.exit(255);
};
if (
  process.argv.length !== 6 ||
  !name.test(proxyHost) ||
  !number(proxyPort) ||
  !name.test(host) ||
  !number(port)
)
  fail("usage: ssh-http-connect <proxy-host> <proxy-port> <host> <port>");

const NETWORK = {
  ECONNREFUSED: "Connection refused",
  ECONNRESET: "Connection reset",
  ETIMEDOUT: "Connection timed out",
  EHOSTUNREACH: "No route to host",
  ENETUNREACH: "Network is unreachable",
  ENOTFOUND: "Could not resolve proxy host",
  EAI_AGAIN: "Could not resolve proxy host",
};
const target = `${host}:${port}`;
const socket = connect({ host: proxyHost, port: Number(proxyPort) });
socket.setNoDelay(true);
// Only the tunnel setup is bounded here; the transfer has Git's own limit.
const setup = setTimeout(
  () => fail(`Connection timed out (proxy ${proxyHost}:${proxyPort})`),
  30_000,
);
socket.on("error", (error) =>
  fail(
    `${NETWORK[error.code] ?? "Connection closed"} (proxy ${proxyHost}:${proxyPort})`,
  ),
);
socket.once("connect", () =>
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
);
let head = Buffer.alloc(0);
let tunnel = false;
const handshake = (chunk) => {
  head = Buffer.concat([head, chunk]);
  const end = head.indexOf("\r\n\r\n");
  if (end < 0) {
    if (head.length > 16_384) fail("Connection closed (proxy reply too long)");
    return;
  }
  socket.off("data", handshake);
  const status = /^HTTP\/1\.[01] ([0-9]{3})/u.exec(
    head.subarray(0, end).toString("latin1"),
  )?.[1];
  if (status !== "200")
    fail(
      `Connection refused (proxy ${proxyHost}:${proxyPort} answered ${status ?? "garbage"} to CONNECT ${target})`,
    );
  clearTimeout(setup);
  tunnel = true;
  const rest = head.subarray(end + 4);
  if (rest.length) process.stdout.write(rest);
  socket.pipe(process.stdout);
  process.stdin.pipe(socket);
};
socket.on("data", handshake);
socket.on("close", () => {
  if (!tunnel)
    fail(`Connection closed (proxy ${proxyHost}:${proxyPort} before CONNECT)`);
  // Let pending stdout drain; stdin alone must not keep the process alive.
  process.stdin.unpipe(socket);
  process.stdin.destroy();
});
process.stdin.on("end", () => socket.end());
