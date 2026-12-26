// envislabs.com/mcview: Full-fledged MitCad web & mobile CAD app, private to the owner.
// Cloudflare Access authenticates before requests reach this Worker, and the Worker independently
// verifies Access's RS256 JWT (signature, audience, issuer, expiry, email) so any misconfiguration
// fails closed. Authenticated requests stream zero-copy to mitcad-webd on 127.0.0.1:8795 via
// Workers VPC Service "MYCAD".

const BASE = "/mcview";
// The address before the rename. Pages move to the new one with their ?file= and ?markup= kept;
// API calls and page files still answer here, so a tab left open keeps working.
const OLD_BASE = "/mycad";
let jwks = { at: 0, keys: [] };

function b64url(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function keys(team, refresh) {
  if (refresh || Date.now() - jwks.at > 3600e3) {
    const r = await fetch(team + "/cdn-cgi/access/certs");
    if (!r.ok) throw new Error("certs " + r.status);
    jwks = { at: Date.now(), keys: (await r.json()).keys || [] };
  }
  return jwks.keys;
}

async function signedIn(request, env) {
  const t = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!t) return "no token";
  if (!env.ACCESS_AUD || env.ACCESS_AUD === "SET_ME") return "no aud configured";
  const [h, p, sig] = t.split(".");
  if (!sig) return "malformed";
  const head = JSON.parse(new TextDecoder().decode(b64url(h)));
  if (head.alg !== "RS256") return "alg";
  let jwk = (await keys(env.ACCESS_TEAM)).find((k) => k.kid === head.kid);
  if (!jwk) jwk = (await keys(env.ACCESS_TEAM, true)).find((k) => k.kid === head.kid);
  if (!jwk) return "unknown key";
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64url(sig),
    new TextEncoder().encode(h + "." + p),
  );
  if (!ok) return "bad signature";
  const c = JSON.parse(new TextDecoder().decode(b64url(p)));
  const now = Date.now() / 1000;
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(env.ACCESS_AUD)) return "audience";
  if (c.iss !== env.ACCESS_TEAM) return "issuer";
  if (!(c.exp > now) || (c.nbf && c.nbf > now + 60)) return "expired";
  if (!env.ALLOWED_EMAIL) return "no owner configured";
  const allowed = env.ALLOWED_EMAIL.toLowerCase()
    .split(",")
    .map((x) => x.trim());
  if (typeof c.email !== "string" || !allowed.includes(c.email.toLowerCase())) return "email";
  return "ok";
}

function text(status, body) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

function html(status, title, msg) {
  const esc = (x) =>
    x.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  return new Response(
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
      esc(title) +
      '</title><body style="font:16px system-ui;padding:2em;background:#0f1419;color:#e6edf3"><h1 style="font-size:20px">' +
      esc(title) +
      "</h1><p>" +
      esc(msg) +
      "</p>",
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-robots-tag": "noindex, nofollow",
      },
    },
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Canonicalize /mcview, /MCView, /MCVIEW and the old /mycad, /MyCad, /MYCAD -> /mcview/
    let base = BASE;
    if (!url.pathname.startsWith(BASE + "/")) {
      const lower = url.pathname.toLowerCase();
      const from = [BASE, OLD_BASE].find((b) => lower === b || lower.startsWith(b + "/"));
      if (!from) return text(404, "Not found.");
      const rest = url.pathname.slice(from.length) || "/";
      const isPage = (request.method === "GET" || request.method === "HEAD") && !/^\/(api|assets)\/|\.[a-z0-9]+$/i.test(rest);
      if (from === BASE || isPage) return Response.redirect(url.origin + BASE + rest + url.search, 302);
      base = url.pathname.slice(0, from.length);
    }

    // Fail-closed Cloudflare Access JWT check
    let why;
    try {
      why = await signedIn(request, env);
    } catch (e) {
      why = "error: " + e.message;
    }
    if (why !== "ok") {
      console.log("refused", url.pathname, why, request.headers.get("user-agent"));
      return html(403, "Sign-in required", "MCView is private. (" + why + ")");
    }

    const innerPath = url.pathname.slice(base.length) + url.search;

    // Full app: the real MitCad desktop program in a container on the Mac, its window streamed by noVNC
    // (127.0.0.1:8796, Workers VPC Service "DESKTOP"). Pages and the WebSocket both pass through here.
    if (innerPath === "/desktop") return Response.redirect(url.origin + BASE + "/desktop/", 302);
    if (innerPath.startsWith("/desktop/")) {
      if (env.DESKTOP_ENABLED !== "1") return html(404, "Full app is switched off", "Only the light version of MCView is running.");
      const isSocket = (request.headers.get("upgrade") || "").toLowerCase() === "websocket";
      // A socket opened by another site's page would carry the owner's sign-in cookie: refuse it.
      if (isSocket && request.headers.get("origin") !== url.origin) return text(403, "Wrong origin.");
      const h = new Headers(request.headers);
      for (const k of ["cookie", "cf-access-jwt-assertion", "cf-access-authenticated-user-email"]) h.delete(k);
      try {
        const r = await env.DESKTOP.fetch("http://127.0.0.1:8796" + innerPath.slice("/desktop".length), {
          method: request.method,
          headers: h,
        });
        if (isSocket) return r;
        const out = new Headers();
        for (const k of ["content-type", "content-length", "etag", "last-modified"]) {
          const v = r.headers.get(k);
          if (v) out.set(k, v);
        }
        out.set("cache-control", "private, no-cache");
        out.set("x-robots-tag", "noindex, nofollow");
        out.set("x-content-type-options", "nosniff");
        out.set("referrer-policy", "no-referrer");
        return new Response(r.body, { status: r.status, headers: out });
      } catch (e) {
        return html(502, "Full app unreachable", "The MitCad desktop container on the Mac mini did not answer.");
      }
    }
    const fwdHeaders = new Headers();
    for (const h of ["accept", "content-type", "content-length", "last-event-id", "range"]) {
      const v = request.headers.get(h);
      if (v) fwdHeaders.set(h, v);
    }

    let upstream;
    try {
      const init = {
        method: request.method,
        headers: fwdHeaders,
      };
      if (request.method !== "GET" && request.method !== "HEAD") {
        // Zero-copy streaming body pass-through (stays well below 128 MB Worker RAM limit)
        init.body = request.body;
      }
      upstream = await env.MYCAD.fetch("http://127.0.0.1:8795" + innerPath, init);
    } catch (e) {
      return html(
        502,
        "MCView host unreachable",
        "The Mac mini did not answer (it may be asleep, updating, or mitcad-webd is restarting).",
      );
    }

    const outHeaders = new Headers();
    for (const h of [
      "content-type",
      "content-disposition",
      "content-length",
      "etag",
      "x-accel-buffering",
    ]) {
      const v = upstream.headers.get(h);
      if (v) outHeaders.set(h, v);
    }
    const isImmutableAsset = innerPath.startsWith("/assets/");
    outHeaders.set(
      "cache-control",
      isImmutableAsset ? "private, max-age=31536000, immutable" : "private, no-store",
    );
    outHeaders.set("x-robots-tag", "noindex, nofollow");
    outHeaders.set("x-content-type-options", "nosniff");
    outHeaders.set("referrer-policy", "no-referrer");
    outHeaders.set(
      "content-security-policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'; form-action 'self'; base-uri 'self'",
    );

    return new Response(upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  },
};
