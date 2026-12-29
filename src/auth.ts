import { requestUrl } from "obsidian";
import { SCOPE, TOKEN_URL, type Http } from "./drive.ts";

export const http: Http = async (r) => {
  const size = typeof r.body === "string" ? r.body.length : r.body?.byteLength ?? 0;
  let timer = 0;
  const limit = new Promise<never>((_, no) => {
    timer = window.setTimeout(() => no(new Error("Google took too long to answer")), 90_000 + size / 50);
  });
  try {
    const res = await Promise.race([
      requestUrl({ url: r.url, method: r.method, headers: r.headers, body: r.body, throw: false }), limit,
    ]);
    return { status: res.status, headers: res.headers, body: res.arrayBuffer };
  } finally { window.clearTimeout(timer); }
};

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Desktop only: opens the browser and waits for Google to come back to a local port. */
export async function signIn(clientId: string, clientSecret: string): Promise<string> {
  const { createServer } = (window as any).require("http") as typeof import("node:http");
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));

  const server = createServer();
  await new Promise<void>((ok, no) => { server.once("error", no); server.listen(0, "127.0.0.1", ok); });
  const redirect = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let timer = 0;
  try {
    const code = new Promise<string>((ok, no) => {
      timer = window.setTimeout(() => no(new Error("Sign-in timed out. Try again.")), 5 * 60_000);
      server.on("request", (req, res) => {
        const q = new URL(req.url ?? "/", redirect).searchParams;
        if (q.get("state") !== state) { res.writeHead(404).end(); return; }
        const c = q.get("code");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<body style="font:18px system-ui;padding:3em">${c ? "Signed in. You can go back to Obsidian." : "Google did not give access. Go back to Obsidian and try again."}</body>`);
        if (c) ok(c); else no(new Error(`Google did not give access (${q.get("error") ?? "no code"})`));
      });
    });
    window.open(`https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
      client_id: clientId, redirect_uri: redirect, response_type: "code", scope: SCOPE, state,
      code_challenge: challenge, code_challenge_method: "S256", access_type: "offline", prompt: "consent",
    })}`);
    const res = await requestUrl({
      url: TOKEN_URL, method: "POST", throw: false, contentType: "application/x-www-form-urlencoded",
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret, code: await code, code_verifier: verifier,
        grant_type: "authorization_code", redirect_uri: redirect,
      }).toString(),
    });
    const j = res.json;
    if (res.status !== 200 || !j.refresh_token) throw new Error(`Google sign-in failed: ${j.error_description ?? j.error ?? res.status}`);
    if (!String(j.scope ?? "").includes(SCOPE)) throw new Error("The Google Drive permission was not ticked. Sign in again and allow it.");
    return j.refresh_token;
  } finally {
    window.clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
  }
}
