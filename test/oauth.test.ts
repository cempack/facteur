import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OAuthProvider, sign, unsign } from "../src/http/oauth/provider.ts";
import { OAuthStore } from "../src/http/oauth/store.ts";

const ISSUER = "https://facteur.example.com";
const SCOPES = ["mail.read", "mail.write", "mail.send"];

function setup() {
  const store = new OAuthStore(join(mkdtempSync(join(tmpdir(), "facteur-")), "oauth.json"));
  const p = new OAuthProvider({ store, issuer: ISSUER, resource: `${ISSUER}/mcp`, scopes: SCOPES, apiToken: "x".repeat(32) });
  return { store, p };
}

const verifier = "v".repeat(50);
const challenge = createHash("sha256").update(verifier).digest("base64url");

function authorize(p: OAuthProvider, clientId: string, extra: Record<string, string> = {}) {
  const req = p.parseAuthorize({
    client_id: clientId,
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st",
    ...extra,
  });
  return new URL(p.approve(req, ["mail.read", "mail.write"]));
}

describe("oauth", () => {
  it("runs register → authorize → token → refresh → revoke", () => {
    const { p } = setup();
    const c = p.register({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "Claude" }) as { client_id: string };
    const back = authorize(p, c.client_id);
    expect(back.searchParams.get("state")).toBe("st");
    expect(back.searchParams.get("iss")).toBe(ISSUER);
    const code = back.searchParams.get("code")!;
    const t = p.token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: c.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback" });
    expect(t.scope).toBe("mail.read mail.write");
    expect(p.verify(t.access_token)?.scopes).toEqual(["mail.read", "mail.write"]);
    // codes are single use
    expect(() => p.token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: c.client_id })).toThrow(/invalid or expired/);
    const r = p.token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: c.client_id });
    expect(p.verify(t.access_token)).toBeUndefined();
    expect(p.verify(r.access_token)).toBeDefined();
    // reusing the old refresh token revokes everything
    expect(() => p.token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: c.client_id })).toThrow(/reuse/);
    expect(p.verify(r.access_token)).toBeUndefined();
  });

  it("rejects a bad PKCE verifier, a wrong redirect and http redirects", () => {
    const { p } = setup();
    const c = p.register({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) as { client_id: string };
    const code = authorize(p, c.client_id).searchParams.get("code")!;
    expect(() => p.token({ grant_type: "authorization_code", code, code_verifier: "w".repeat(50), client_id: c.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback" })).toThrow(/PKCE/);
    expect(() => p.parseAuthorize({ client_id: c.client_id, redirect_uri: "https://evil.example/cb", response_type: "code", code_challenge: challenge, code_challenge_method: "S256" })).toThrow(/redirect_uri/);
    expect(() => p.register({ redirect_uris: ["http://evil.example/cb"] })).toThrow();
    expect(() => p.register({ redirect_uris: ["javascript:alert(1)"] })).toThrow();
    expect(p.register({ redirect_uris: ["http://localhost:3334/callback", "cursor://anysphere.cursor-retrieval/oauth/callback"] })).toHaveProperty("client_id");
  });

  it("requires redirect_uri at the token endpoint when it was sent at authorize", () => {
    const { p } = setup();
    const uri = "https://claude.ai/api/mcp/auth_callback";
    const c = p.register({ redirect_uris: [uri] }) as { client_id: string };
    const code = authorize(p, c.client_id).searchParams.get("code")!;
    expect(() => p.token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: c.client_id })).toThrow(/redirect_uri mismatch/);
    // the failed exchange still burns the code
    expect(() => p.token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: c.client_id, redirect_uri: uri })).toThrow(/invalid or expired/);
    // a single registered URI, never sent at authorize: the token request may omit it
    const req = p.parseAuthorize({ client_id: c.client_id, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" });
    const code2 = new URL(p.approve(req, ["mail.read"])).searchParams.get("code")!;
    expect(p.token({ grant_type: "authorization_code", code: code2, code_verifier: verifier, client_id: c.client_id }).scope).toBe("mail.read");
  });

  it("requires PKCE and checks the resource", () => {
    const { p } = setup();
    const c = p.register({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) as { client_id: string };
    expect(() => authorize(p, c.client_id, { code_challenge_method: "plain" })).toThrow();
    expect(() => authorize(p, c.client_id, { resource: "https://other.example/mcp" })).toThrow(/only issues tokens/);
    expect(authorize(p, c.client_id, { resource: ISSUER }).searchParams.get("code")).toBeTruthy();
  });

  it("accepts the static API token with every scope", () => {
    const { p } = setup();
    expect(p.verify("x".repeat(32))?.scopes).toEqual(SCOPES);
    expect(p.verify("y".repeat(32))).toBeUndefined();
  });

  it("caps unapproved clients even when exactly 500 are approved", () => {
    const store = new OAuthStore(join(mkdtempSync(join(tmpdir(), "facteur-")), "oauth.json"));
    const now = Date.now();
    for (let i = 0; i < 500; i++) {
      const client_id = `approved-${i}`;
      store.clients().push({ client_id, redirect_uris: ["https://claude.ai/cb"], token_endpoint_auth_method: "none", created_at: now });
      store.grants().push({ id: `g${i}`, client_id, scopes: SCOPES, resource: ISSUER, created_at: now, access_hash: "", access_expires: now, refresh_hash: "", refresh_expires: now + 86_400_000 });
    }
    for (let i = 0; i < 10; i++) store.addClient({ client_id: `pending-${i}`, redirect_uris: ["https://claude.ai/cb"], token_endpoint_auth_method: "none", created_at: now });
    expect(store.clients().length).toBe(500);
    expect(store.clients().every((c) => c.client_id.startsWith("approved-"))).toBe(true);
  });

  it("a narrower scope on refresh narrows only that access token, not the grant", () => {
    const { p } = setup();
    const uri = "https://claude.ai/api/mcp/auth_callback";
    const c = p.register({ redirect_uris: [uri] }) as { client_id: string };
    const code = authorize(p, c.client_id).searchParams.get("code")!;
    const t = p.token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: c.client_id, redirect_uri: uri });
    const narrow = p.token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: c.client_id, scope: "mail.read" });
    expect(narrow.scope).toBe("mail.read");
    expect(p.verify(narrow.access_token)?.scopes).toEqual(["mail.read"]);
    // the grant keeps its scopes: a later refresh without scope gets them all back
    const full = p.token({ grant_type: "refresh_token", refresh_token: narrow.refresh_token, client_id: c.client_id });
    expect(full.scope).toBe("mail.read mail.write");
    expect(p.verify(full.access_token)?.scopes).toEqual(["mail.read", "mail.write"]);
    // and still can't widen past the original grant
    expect(() => p.token({ grant_type: "refresh_token", refresh_token: full.refresh_token, client_id: c.client_id, scope: "mail.send" })).toThrow(/widen/);
  });

  it("treats a blank scope on refresh as not sent", () => {
    const { p } = setup();
    const uri = "https://claude.ai/api/mcp/auth_callback";
    const c = p.register({ redirect_uris: [uri] }) as { client_id: string };
    const code = authorize(p, c.client_id).searchParams.get("code")!;
    const t = p.token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: c.client_id, redirect_uri: uri });
    for (const scope of ["", "   "]) {
      const r = p.token({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: c.client_id, scope });
      expect(r.scope).toBe("mail.read mail.write");
      expect(p.verify(r.access_token)?.scopes).toEqual(["mail.read", "mail.write"]);
      t.refresh_token = r.refresh_token;
    }
  });

  it("signs and expires blobs", () => {
    const s = sign("k", { a: 1 }, 1000);
    expect(unsign<{ a: number }>("k", s)?.a).toBe(1);
    expect(unsign("other", s)).toBeUndefined();
    expect(unsign("k", sign("k", { a: 1 }, -1))).toBeUndefined();
  });
});
