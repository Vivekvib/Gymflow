import { describe, expect, it, vi } from "vitest";
import { SignJWT, UnsecuredJWT } from "jose";

// jwt.ts reads validated env at import time. These tests need no database, so
// give it harmless values instead of requiring a real .env.
const { secret } = vi.hoisted(() => {
  const secret = "unit-test-session-secret-0123456789-abcdefghijklmnop";
  process.env.DATABASE_URL ??= "postgresql://unused@localhost:1/unused";
  process.env.DIRECT_URL ??= "postgresql://unused@localhost:1/unused";
  process.env.SESSION_SECRET = secret;
  return { secret };
});

import { sessionKeyFor, signSessionToken, verifySessionToken } from "@/modules/auth/jwt";

/**
 * Admin and member sessions are separated twice: different signing keys, and a
 * role check after the signature. These tests exercise each layer ON ITS OWN,
 * so removing either one later fails a test instead of passing silently
 * because the other still covers for it.
 */
const claims = { gymId: "gym_1", adminId: "admin_1", memberId: "member_1" };
const in1Hour = () => Math.floor(Date.now() / 1000) + 3600;

async function signWith(keyRole: "ADMIN" | "MEMBER", payload: Record<string, unknown>) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(in1Hour())
    .sign(await sessionKeyFor(keyRole));
}

describe("session tokens", () => {
  describe("real tokens", () => {
    it("an admin token is an admin session, and only that", async () => {
      const token = await signSessionToken({ role: "ADMIN", adminId: "admin_1", gymId: "gym_1" });
      expect(await verifySessionToken("ADMIN", token)).toEqual({ role: "ADMIN", adminId: "admin_1", gymId: "gym_1" });
      expect(await verifySessionToken("MEMBER", token)).toBeNull();
    });

    it("a member token is a member session, and only that", async () => {
      const token = await signSessionToken({ role: "MEMBER", memberId: "member_1", gymId: "gym_1" });
      expect(await verifySessionToken("MEMBER", token)).toEqual({ role: "MEMBER", memberId: "member_1", gymId: "gym_1" });
      expect(await verifySessionToken("ADMIN", token)).toBeNull();
    });

    it("returns only the session claims, not the JWT bookkeeping", async () => {
      const token = await signSessionToken({ role: "ADMIN", adminId: "admin_1", gymId: "gym_1" });
      expect(Object.keys((await verifySessionToken("ADMIN", token))!).sort()).toEqual(["adminId", "gymId", "role"]);
    });
  });

  describe("layer 1: separate keys", () => {
    it("the admin key and the member key are different, full-length and not the raw secret", async () => {
      const [admin, member] = await Promise.all([sessionKeyFor("ADMIN"), sessionKeyFor("MEMBER")]);
      expect(admin).toHaveLength(32);
      expect(member).toHaveLength(32);
      expect(Buffer.from(admin).equals(Buffer.from(member))).toBe(false);
      expect(Buffer.from(admin).equals(Buffer.from(secret))).toBe(false);
      expect(Buffer.from(member).equals(Buffer.from(secret))).toBe(false);
    });

    it("a token signed with the member key never verifies as ADMIN, even when it claims to be an admin", async () => {
      // The attacker's best case: a member-key token whose claims are exactly an admin's.
      const token = await signWith("MEMBER", { role: "ADMIN", ...claims });
      expect(await verifySessionToken("ADMIN", token)).toBeNull();
    });

    it("a token signed with the admin key never verifies as MEMBER, even when it claims to be a member", async () => {
      const token = await signWith("ADMIN", { role: "MEMBER", ...claims });
      expect(await verifySessionToken("MEMBER", token)).toBeNull();
    });

    it("the old scheme (every role signed with the raw SESSION_SECRET) is no longer accepted", async () => {
      const legacy = (role: string) =>
        new SignJWT({ role, ...claims })
          .setProtectedHeader({ alg: "HS256" })
          .setIssuedAt()
          .setExpirationTime(in1Hour())
          .sign(new TextEncoder().encode(secret));
      expect(await verifySessionToken("ADMIN", await legacy("ADMIN"))).toBeNull();
      expect(await verifySessionToken("MEMBER", await legacy("MEMBER"))).toBeNull();
    });
  });

  describe("layer 2: the role claim is checked", () => {
    it("a token correctly signed with the ADMIN key but claiming MEMBER is not an admin session", async () => {
      const token = await signWith("ADMIN", { role: "MEMBER", ...claims });
      expect(await verifySessionToken("ADMIN", token)).toBeNull();
    });

    it("a token correctly signed with the MEMBER key but claiming ADMIN is not a member session", async () => {
      const token = await signWith("MEMBER", { role: "ADMIN", ...claims });
      expect(await verifySessionToken("MEMBER", token)).toBeNull();
    });

    it("a token with no role is not a session of either kind", async () => {
      expect(await verifySessionToken("ADMIN", await signWith("ADMIN", { ...claims }))).toBeNull();
      expect(await verifySessionToken("MEMBER", await signWith("MEMBER", { ...claims }))).toBeNull();
    });

    it("a session must carry the id and gym it is about", async () => {
      expect(await verifySessionToken("ADMIN", await signWith("ADMIN", { role: "ADMIN", gymId: "gym_1" }))).toBeNull();
      expect(await verifySessionToken("ADMIN", await signWith("ADMIN", { role: "ADMIN", adminId: "admin_1" }))).toBeNull();
      expect(await verifySessionToken("ADMIN", await signWith("ADMIN", { role: "ADMIN", adminId: "", gymId: "gym_1" }))).toBeNull();
      expect(await verifySessionToken("MEMBER", await signWith("MEMBER", { role: "MEMBER", gymId: "gym_1" }))).toBeNull();
      expect(await verifySessionToken("MEMBER", await signWith("MEMBER", { role: "MEMBER", memberId: "member_1" }))).toBeNull();
    });
  });

  describe("everything else that is not a session", () => {
    it("rejects missing, empty and garbage values", async () => {
      for (const bad of [undefined, null, "", "not-a-jwt", "a.b.c"]) {
        expect(await verifySessionToken("ADMIN", bad)).toBeNull();
        expect(await verifySessionToken("MEMBER", bad)).toBeNull();
      }
    });

    it("rejects an unsigned (alg: none) token", async () => {
      const unsigned = new UnsecuredJWT({ role: "ADMIN", ...claims }).setExpirationTime(in1Hour()).encode();
      expect(await verifySessionToken("ADMIN", unsigned)).toBeNull();
    });

    it("rejects an expired token", async () => {
      const expired = await new SignJWT({ role: "ADMIN", ...claims })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
        .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
        .sign(await sessionKeyFor("ADMIN"));
      expect(await verifySessionToken("ADMIN", expired)).toBeNull();
    });

    it("rejects a token with a tampered payload", async () => {
      const token = await signSessionToken({ role: "MEMBER", memberId: "member_1", gymId: "gym_1" });
      const [header, , signature] = token.split(".");
      const forgedBody = Buffer.from(JSON.stringify({ role: "ADMIN", adminId: "admin_1", gymId: "gym_1" })).toString("base64url");
      expect(await verifySessionToken("ADMIN", `${header}.${forgedBody}.${signature}`)).toBeNull();
    });
  });
});
