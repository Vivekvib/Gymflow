import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { env } from "@/lib/env";
import type { AdminSessionPayload, MemberSessionPayload, SessionPayload } from "@/modules/auth/types";

/**
 * Deliberately has no dependency on `next/headers` (Node-only, request-scoped)
 * so that middleware.ts - which runs in the Edge runtime and only has
 * NextRequest's plain `.cookies` map - can verify a session token the exact
 * same way session.ts does for Server Components/Actions. One
 * implementation of "is this token valid", used from both places.
 *
 * Admin and member sessions must never be interchangeable. Two independent
 * rules enforce that, so either one alone would stop a member from using
 * their own token as an admin cookie:
 *
 *   1. Separate keys. Each role signs and verifies with its own key (below),
 *      so a member's token does not even pass the signature check for ADMIN.
 *   2. The role is checked. After the signature passes, `verifySessionToken`
 *      requires the token's own `role` claim to be the role being asked for.
 *
 * Every gate - middleware.ts and, through session.ts, every guard, page and
 * Server Action - goes through `verifySessionToken(role, token)`. There is no
 * role-less verify any more, so a new gate cannot forget to say which kind of
 * session it wants.
 */

export const ADMIN_COOKIE = "gymflow_admin_session";
export const MEMBER_COOKIE = "gymflow_member_session";
export const SESSION_DURATION_SECONDS = 60 * 60 * 24 * 7; // 7 days

export type SessionRole = SessionPayload["role"];

const encoder = new TextEncoder();
const keyCache = new Map<SessionRole, Promise<Uint8Array>>();

/**
 * The signing key for one role: HKDF-SHA256 over SESSION_SECRET with a
 * per-role label, so the admin key and the member key are unrelated to each
 * other without needing a second environment variable. Web Crypto, because
 * this file also runs on the Edge runtime. Exported only so tests can sign a
 * token that is correctly signed but has the wrong role.
 */
export function sessionKeyFor(role: SessionRole): Promise<Uint8Array> {
  let key = keyCache.get(role);
  if (!key) {
    key = (async () => {
      const secret = await crypto.subtle.importKey("raw", encoder.encode(env.SESSION_SECRET), "HKDF", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: encoder.encode("gymflow-session-keys-v1"),
          info: encoder.encode(`${role.toLowerCase()}-session`),
        },
        secret,
        256,
      );
      return new Uint8Array(bits);
    })();
    keyCache.set(role, key);
  }
  return key;
}

export async function signSessionToken(payload: SessionPayload): Promise<string> {
  return new SignJWT({ ...payload })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DURATION_SECONDS}s`)
    .sign(await sessionKeyFor(payload.role));
}

const isFilled = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** The claims a session of this role must carry; anything else is not a session. */
function toSession(role: "ADMIN", claims: JWTPayload): AdminSessionPayload | null;
function toSession(role: "MEMBER", claims: JWTPayload): MemberSessionPayload | null;
function toSession(role: SessionRole, claims: JWTPayload): SessionPayload | null {
  if (claims.role !== role || !isFilled(claims.gymId)) return null;
  if (role === "ADMIN") {
    return isFilled(claims.adminId) ? { role, adminId: claims.adminId, gymId: claims.gymId } : null;
  }
  return isFilled(claims.memberId) ? { role, memberId: claims.memberId, gymId: claims.gymId } : null;
}

/**
 * The session in `token`, if it is a valid, unexpired session of exactly this
 * role; otherwise null. Never throws.
 */
export async function verifySessionToken(role: "ADMIN", token: string | undefined | null): Promise<AdminSessionPayload | null>;
export async function verifySessionToken(role: "MEMBER", token: string | undefined | null): Promise<MemberSessionPayload | null>;
export async function verifySessionToken(role: SessionRole, token: string | undefined | null): Promise<SessionPayload | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, await sessionKeyFor(role), { algorithms: ["HS256"] });
    return role === "ADMIN" ? toSession("ADMIN", payload) : toSession("MEMBER", payload);
  } catch {
    // Expired, tampered, signed with another role's key, or signed with a rotated secret - treat as logged out.
    return null;
  }
}

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: "lax" as const,
    path: "/",
    maxAge: SESSION_DURATION_SECONDS,
  };
}
