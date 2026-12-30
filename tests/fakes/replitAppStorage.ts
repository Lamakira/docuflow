/**
 * The Google Cloud Storage API that Replit App Storage answers with, on a local
 * port, for the real `@replit/object-storage` client.
 *
 * `tests/fakes/gcs.ts` stands in for the Google client, so it cannot show how
 * the Replit client words an answer. That wording is what broke in production
 * (#68): deleting a file that is not there answers "No such object: …", not
 * "not found". This fake keeps the wording and the status Google sends.
 *
 * The client reads `STORAGE_EMULATOR_HOST` when it is built, and sends no
 * credential to it, so nothing leaves the machine (ADR-0018).
 */

import http from "node:http";
import type { AddressInfo } from "node:net";

export interface ReplitAppStorageFake {
  /** Contents by `<bucket>/<object name>`. */
  objects: Map<string, string>;
  /** Answer every later delete with this status and message. */
  refuseDeletes(status: number, message: string): void;
  close(): Promise<void>;
}

export async function startReplitAppStorageFake(): Promise<ReplitAppStorageFake> {
  const objects = new Map<string, string>();
  let refusal: { status: number; message: string } | undefined;

  const server = http.createServer((req, res) => {
    const fail = (status: number, message: string) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: status, message, errors: [{ message, domain: "global" }] } }));
    };
    const url = new URL(req.url ?? "/", "http://localhost");
    const match = /^\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname);
    if (!match) return fail(501, `This fake does not answer ${req.method} ${url.pathname}`);

    const path = `${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`;
    if (req.method === "DELETE" && refusal) return fail(refusal.status, refusal.message);
    const contents = objects.get(path);
    if (contents === undefined) return fail(404, `No such object: ${path}`);

    if (req.method === "DELETE") {
      objects.delete(path);
      res.writeHead(204);
      return res.end();
    }
    if (url.searchParams.get("alt") === "media") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      return res.end(contents);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ name: path.slice(path.indexOf("/") + 1), bucket: path.slice(0, path.indexOf("/")) }));
  });

  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const previousHost = process.env.STORAGE_EMULATOR_HOST;
  process.env.STORAGE_EMULATOR_HOST = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    objects,
    refuseDeletes(status, message) {
      refusal = { status, message };
    },
    async close() {
      if (previousHost === undefined) delete process.env.STORAGE_EMULATOR_HOST;
      else process.env.STORAGE_EMULATOR_HOST = previousHost;
      server.closeAllConnections();
      await new Promise((closed) => server.close(closed));
    },
  };
}
