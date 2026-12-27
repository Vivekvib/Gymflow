import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression test for the pre-launch audit's critical finding: the admin and
 * member session cookies used to be signed with the same secret and checked by
 * the same function, which never asked "is this token an ADMIN token?". Any
 * member could copy their own session token into the admin cookie and run
 * every admin action (reset any member's password, record fake payments, ...).
 *
 * This drives the real login actions and the real server actions. Only the
 * three things that exist solely inside a running Next.js request are faked:
 * the cookie jar (`next/headers`), `redirect()` (which in Next throws), and
 * `revalidatePath`. Needs DATABASE_URL, like the other integration tests.
 */
const { jar, redirectTo } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  /** Next's redirect() throws; this does the same and keeps the target readable. */
  const redirectTo = (url: string): never => {
    throw Object.assign(new Error(`NEXT_REDIRECT ${url}`), { redirectUrl: url });
  };
  return { jar, redirectTo };
});

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => void jar.set(name, value),
    delete: (name: string) => void jar.delete(name),
  }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({ redirect: redirectTo }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ADMIN_COOKIE, MEMBER_COOKIE } from "@/modules/auth/jwt";
import { adminLoginAction, memberLoginAction } from "@/modules/auth/actions";
import { hashPassword, verifyPassword } from "@/modules/auth/password";
import { requireAdminSession, requireMemberSession } from "@/modules/auth/guards";
import { createMemberAction, adminResetMemberPasswordAction, setMemberActiveAction, updateMemberAction, changeMemberPasswordAction, updateOwnProfileAction } from "@/modules/members/actions";
import { recordPaymentAction } from "@/modules/payments/actions";
import { updateGymAction } from "@/modules/gym/actions";
import { upsertWorkoutPlanAction, setWorkoutDayDoneAction } from "@/modules/workouts/actions";
import { logWeightAction, logMeasurementsAction, upsertGoalAction } from "@/modules/progress/actions";
import { middleware } from "../../middleware";

const ATTACKER_PASSWORD = "Attacker@12345";
const VICTIM_PASSWORD = "Victim@12345";
const ADMIN_PASSWORD = "Admin@12345";
const HACKED_PASSWORD = "Hacked@12345";

/** Runs something that should redirect and returns where to; null if it did not redirect. */
async function redirectOf(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    const url = (error as { redirectUrl?: string }).redirectUrl;
    if (url) return url;
    throw error;
  }
}

describe("a member cannot become an admin (and an admin is not a member)", () => {
  const stamp = Date.now();
  let gymId = "";
  let adminEmail = "";
  let attacker: { id: string; memberCode: string };
  let victim: { id: string; passwordHash: string };

  beforeAll(async () => {
    gymId = (await db.gym.create({ data: { name: "Forgery Gym", slug: `test-forgery-${stamp}` } })).id;
    adminEmail = `forgery-admin-${stamp}@example.test`;
    await db.admin.create({
      data: { gymId, name: "Real Admin", email: adminEmail, passwordHash: await hashPassword(ADMIN_PASSWORD) },
    });
    const phoneBase = String(stamp).slice(-8);
    attacker = await db.member.create({
      data: {
        gymId,
        memberCode: `TEST-FG-${stamp}-1`,
        name: "Attacker Member",
        phone: `81${phoneBase}`,
        passwordHash: await hashPassword(ATTACKER_PASSWORD),
      },
    });
    victim = await db.member.create({
      data: {
        gymId,
        memberCode: `TEST-FG-${stamp}-2`,
        name: "Victim Member",
        phone: `82${phoneBase}`,
        passwordHash: await hashPassword(VICTIM_PASSWORD),
      },
    });
  });

  afterAll(async () => {
    await db.auditLog.deleteMany({ where: { gymId } });
    await db.payment.deleteMany({ where: { gymId } });
    await db.member.deleteMany({ where: { gymId } });
    await db.admin.deleteMany({ where: { gymId } });
    await db.gym.deleteMany({ where: { id: gymId } });
  });

  beforeEach(() => jar.clear());

  // Logged in once, through the real login actions (the login form is rate-limited
  // to 5 tries a minute, so logging in per test would trip it).
  let memberToken = "";
  let adminToken = "";

  beforeAll(async () => {
    jar.clear();
    expect(await redirectOf(() => memberLoginAction({ identifier: attacker.memberCode, password: ATTACKER_PASSWORD }))).toBe("/member");
    memberToken = jar.get(MEMBER_COOKIE) ?? "";
    expect(memberToken, "member login should set the member cookie").toBeTruthy();

    jar.clear();
    expect(await redirectOf(() => adminLoginAction({ email: adminEmail, password: ADMIN_PASSWORD }))).toBe("/admin");
    adminToken = jar.get(ADMIN_COOKIE) ?? "";
    expect(adminToken, "admin login should set the admin cookie").toBeTruthy();
    jar.clear();
  });

  const victimPasswordUnchanged = async () => {
    const row = await db.member.findUniqueOrThrow({ where: { id: victim.id } });
    expect(row.passwordHash).toBe(victim.passwordHash);
    expect(await verifyPassword(row.passwordHash, VICTIM_PASSWORD)).toBe(true);
    expect(await verifyPassword(row.passwordHash, HACKED_PASSWORD)).toBe(false);
  };

  // Every admin-only server action, called with the right shape of input so a
  // rejection can only be because of the session, never because of validation.
  const adminActions: [string, () => Promise<unknown>][] = [
    ["reset a member's password", () => adminResetMemberPasswordAction(victim.id, { newPassword: HACKED_PASSWORD })],
    ["create a member", () => createMemberAction({} as never)],
    ["edit a member", () => updateMemberAction(victim.id, {} as never)],
    ["deactivate a member", () => setMemberActiveAction(victim.id, false)],
    ["record a payment", () => recordPaymentAction({} as never)],
    ["save a workout plan", () => upsertWorkoutPlanAction(victim.id, {} as never)],
    ["edit the gym's settings", () => updateGymAction({} as never)],
  ];

  const memberActions: [string, () => Promise<unknown>][] = [
    ["change own password", () => changeMemberPasswordAction({} as never)],
    ["edit own profile", () => updateOwnProfileAction({} as never)],
    ["log weight", () => logWeightAction({} as never)],
    ["log measurements", () => logMeasurementsAction({} as never)],
    ["save a goal", () => upsertGoalAction({} as never)],
    ["tick off a workout day", () => setWorkoutDayDoneAction("anything", true)],
  ];

  describe("the attack from the audit: a member's own token copied into the admin cookie", () => {
    it("is rejected by the admin page guard", async () => {
      jar.set(ADMIN_COOKIE, memberToken);
      expect(await redirectOf(() => requireAdminSession())).toBe("/admin/login");
    });

    it("cannot reset another member's password - the exact exploit from the audit", async () => {
      jar.set(ADMIN_COOKIE, memberToken);

      expect(await redirectOf(() => adminResetMemberPasswordAction(victim.id, { newPassword: HACKED_PASSWORD }))).toBe("/admin/login");

      await victimPasswordUnchanged();
      expect(await db.auditLog.count({ where: { gymId, action: "MEMBER_PASSWORD_RESET" } })).toBe(0);
    });

    it.each(adminActions)("cannot %s", async (_name, run) => {
      jar.set(ADMIN_COOKIE, memberToken);
      expect(await redirectOf(run)).toBe("/admin/login");
    });

    it("changes nothing in the database", async () => {
      jar.set(ADMIN_COOKIE, memberToken);
      const before = await Promise.all([db.member.count({ where: { gymId } }), db.payment.count({ where: { gymId } }), db.gym.findUniqueOrThrow({ where: { id: gymId } })]);

      for (const [, run] of adminActions) await redirectOf(run);

      const after = await Promise.all([db.member.count({ where: { gymId } }), db.payment.count({ where: { gymId } }), db.gym.findUniqueOrThrow({ where: { id: gymId } })]);
      expect(after).toEqual(before);
      const reloaded = await db.member.findUniqueOrThrow({ where: { id: victim.id } });
      expect(reloaded.active).toBe(true);
    });
  });

  describe("the same actions still work for a real admin (so the checks above prove something)", () => {
    it("resets the password when the admin cookie holds a real admin token", async () => {
      jar.set(ADMIN_COOKIE, adminToken);

      const result = await adminResetMemberPasswordAction(victim.id, { newPassword: HACKED_PASSWORD });
      expect(result).toEqual({ success: true, data: undefined });

      const row = await db.member.findUniqueOrThrow({ where: { id: victim.id } });
      expect(await verifyPassword(row.passwordHash, HACKED_PASSWORD)).toBe(true);

      // put it back for the other tests
      await db.member.update({ where: { id: victim.id }, data: { passwordHash: victim.passwordHash } });
    });

    it.each(adminActions)("lets a real admin reach: %s (no redirect)", async (_name, run) => {
      jar.set(ADMIN_COOKIE, adminToken);
      expect(await redirectOf(run)).toBeNull();
      await db.member.update({ where: { id: victim.id }, data: { passwordHash: victim.passwordHash, active: true } });
    });

    it("lets a real member through the member guard", async () => {
      jar.set(MEMBER_COOKIE, memberToken);
      const session = await requireMemberSession();
      expect(session.memberId).toBe(attacker.id);
    });
  });

  describe("the reverse: an admin token copied into the member cookie", () => {
    it("is rejected by the member page guard", async () => {
      jar.set(MEMBER_COOKIE, adminToken);
      expect(await redirectOf(() => requireMemberSession())).toBe("/member/login");
    });

    it.each(memberActions)("cannot %s", async (_name, run) => {
      jar.set(MEMBER_COOKIE, adminToken);
      expect(await redirectOf(run)).toBe("/member/login");
    });
  });

  describe("the edge middleware gives the same answers as the guards", () => {
    const request = (path: string, cookies: Record<string, string>) =>
      new NextRequest(`http://localhost${path}`, {
        headers: { cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ") },
      });
    const locationOf = (response: Response) => {
      const location = response.headers.get("location");
      return location ? new URL(location).pathname : null;
    };

    it("sends a member token in the admin cookie to the admin login", async () => {
      expect(locationOf(await middleware(request("/admin", { [ADMIN_COOKIE]: memberToken })))).toBe("/admin/login");
    });

    it("does not bounce that same forged cookie away from the admin login page", async () => {
      // A forged cookie must not make the login page redirect to /admin, or the guard and middleware would loop.
      expect(locationOf(await middleware(request("/admin/login", { [ADMIN_COOKIE]: memberToken })))).toBeNull();
    });

    it("sends an admin token in the member cookie to the member login", async () => {
      expect(locationOf(await middleware(request("/member", { [MEMBER_COOKIE]: adminToken })))).toBe("/member/login");
    });

    it("lets a real admin and a real member through", async () => {
      expect(locationOf(await middleware(request("/admin", { [ADMIN_COOKIE]: adminToken })))).toBeNull();
      expect(locationOf(await middleware(request("/member", { [MEMBER_COOKIE]: memberToken })))).toBeNull();
    });
  });
});
