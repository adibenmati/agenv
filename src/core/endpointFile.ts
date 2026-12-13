import fs from "fs";
import path from "path";

/** Where a running agenv says how to reach it, so other programs (the `agenv mcp` server) can find it. */
export const ENDPOINT_FILE = ".agenv-endpoint.json";

export interface Endpoint { url: string; token: string; pid: number; version: string }

/** The address a local client should use for a server listening on `host`: a wildcard host is reached via loopback. */
export function endpointUrl(host: string, port: number): string {
  const local = host === "0.0.0.0" || host === "::" || host === "localhost" || host === "127.0.0.1";
  const h = local ? "127.0.0.1" : host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${h}:${port}`;
}

/** Atomic (temp file, then rename) and private to the user: the file holds the access token. */
export function writeEndpoint(home: string, info: Endpoint): void {
  const file = path.join(home, ENDPOINT_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

/** Only our own: a second agenv that failed to start must not delete the file of the one that is running. */
export function removeEndpoint(home: string, pid: number): void {
  try {
    const file = path.join(home, ENDPOINT_FILE);
    if (readEndpoint(home)?.pid === pid) fs.unlinkSync(file);
  } catch {}
}

/** The endpoint of the agenv running for this home, or null when there is no (readable) file. */
export function readEndpoint(home: string): Endpoint | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(home, ENDPOINT_FILE), "utf8"));
    if (j && typeof j.url === "string" && typeof j.token === "string" && typeof j.pid === "number") {
      return { url: j.url, token: j.token, pid: j.pid, version: typeof j.version === "string" ? j.version : "" };
    }
  } catch {}
  return null;
}
