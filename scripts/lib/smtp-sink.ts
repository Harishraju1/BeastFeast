/**
 * A local test SMTP server for load tests: it speaks real SMTP (EHLO, STARTTLS, AUTH, MAIL/RCPT/DATA) but delivers
 * nothing — every message is counted and dropped. It can imitate Gmail's limits:
 *   perMinute → "421 4.7.0 Try again later" once exceeded in a rolling minute
 *   perDay    → "550 5.4.5 Daily user sending limit exceeded" once exceeded
 * and checks each message carries a genuine-looking confirmation link (token_hash=…).
 */
import { SMTPServer } from "smtp-server";

export interface SinkStats {
  accepted: number;
  rejectedMinute: number;
  rejectedDay: number;
  authFailures: number;
  perRecipient: Map<string, number>;
  withLink: number;
  acceptMs: number[];
}

export function startSmtpSink(opts: { port: number; user: string; pass: string; perMinute?: number; perDay?: number; latencyMs?: number }) {
  const stats: SinkStats = { accepted: 0, rejectedMinute: 0, rejectedDay: 0, authFailures: 0, perRecipient: new Map(), withLink: 0, acceptMs: [] };
  const minute: number[] = [];
  const server = new SMTPServer({
    secure: false,
    // STARTTLS with smtp-server's built-in self-signed certificate; plain-text login is refused before TLS
    allowInsecureAuth: false,
    authMethods: ["PLAIN", "LOGIN"],
    size: 512 * 1024,
    logger: false,
    maxClients: 50,
    onAuth(auth, _session, cb) {
      if (auth.username === opts.user && auth.password === opts.pass) return cb(null, { user: auth.username });
      stats.authFailures++;
      cb(Object.assign(new Error("5.7.8 Username and Password not accepted"), { responseCode: 535 }));
    },
    onData(stream, session, cb) {
      const t0 = Date.now();
      const chunks: Buffer[] = [];
      stream.on("data", (c: Buffer) => chunks.push(c));
      stream.on("end", () => {
        const now = Date.now();
        while (minute.length && minute[0] < now - 60_000) minute.shift();
        if (opts.perDay != null && stats.accepted >= opts.perDay) {
          stats.rejectedDay++;
          return cb(Object.assign(new Error("5.4.5 Daily user sending limit exceeded"), { responseCode: 550 }));
        }
        if (opts.perMinute != null && minute.length >= opts.perMinute) {
          stats.rejectedMinute++;
          return cb(Object.assign(new Error("4.7.0 Try again later, closing connection"), { responseCode: 421 }));
        }
        const finish = () => {
          minute.push(Date.now());
          stats.accepted++;
          const body = Buffer.concat(chunks).toString("utf8");
          // quoted-printable may break the URL across lines: undo soft line breaks before looking for the link
          if (/token_hash(=3D|=)[A-Za-z0-9_-]+/.test(body.replace(/=\r?\n/g, ""))) stats.withLink++;
          for (const r of session.envelope.rcptTo) stats.perRecipient.set(r.address.toLowerCase(), (stats.perRecipient.get(r.address.toLowerCase()) ?? 0) + 1);
          stats.acceptMs.push(Date.now() - t0);
          cb(null, "2.0.0 OK queued (test sink: not delivered)");
        };
        if (opts.latencyMs) setTimeout(finish, opts.latencyMs);
        else finish();
      });
    },
  });
  return new Promise<{ stats: SinkStats; close: () => Promise<void> }>((resolve, reject) => {
    server.on("error", (e) => console.warn("[smtp-sink]", (e as Error).message));
    server.listen(opts.port, "127.0.0.1", () => resolve({ stats, close: () => new Promise((r) => server.close(() => r())) }));
    server.once("error", reject);
  });
}
