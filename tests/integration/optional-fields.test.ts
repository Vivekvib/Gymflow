import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { updateMember, updateOwnProfile } from "@/modules/members/service";
import { hashPassword } from "@/modules/auth/password";
import { createMemberSchema, updateMemberSchema } from "@/modules/members/validation";
import type { Gender } from "@/generated/prisma/client";
import { logMeasurements, upsertGoal } from "@/modules/progress/service";
import { goalSchema, logMeasurementsSchema } from "@/modules/progress/validation";

/**
 * Needs DATABASE_URL pointing at a disposable Postgres with migrations
 * applied, like the other integration tests.
 *
 * Optional form fields: what reaches the database when a box is left empty.
 * Input goes through the real zod schemas first, exactly as the server
 * actions do, so a form's "" is what the service receives.
 */
describe("optional fields reach the database as 'nothing', and clearing really clears", () => {
  const stamp = Date.now();
  let gymId = "";
  let adminId = "";
  let counter = 0;
  const nextPhone = () => `9${String(stamp).slice(-7)}${String(++counter).padStart(2, "0")}`;

  beforeAll(async () => {
    gymId = (await db.gym.create({ data: { name: "Optional Fields Gym", slug: `test-optional-${stamp}` } })).id;
    adminId = (
      await db.admin.create({
        data: { gymId, name: "Optional Admin", email: `optional-admin-${stamp}@example.test`, passwordHash: "unused" },
      })
    ).id;
  });

  afterAll(async () => {
    const members = await db.member.findMany({ where: { gymId }, select: { id: true } });
    const memberIds = members.map((m) => m.id);
    await db.auditLog.deleteMany({ where: { gymId } });
    await db.measurementLog.deleteMany({ where: { memberId: { in: memberIds } } });
    await db.goal.deleteMany({ where: { memberId: { in: memberIds } } });
    await db.member.deleteMany({ where: { gymId } });
    await db.admin.deleteMany({ where: { gymId } });
    await db.gym.deleteMany({ where: { id: gymId } });
  });

  /**
   * A member saved the way the add-member action would: the form's raw values
   * go through the real schema, and the parsed result is stored. (Not through
   * createMember, whose member-ID generator counts per gym but the column is
   * unique across gyms, so a second gym's first member collides with the first
   * gym's - fine for a one-gym deployment, but it would break this test's
   * throwaway gym. The browser run covers the real add-member path.)
   */
  const newMember = async (extra: Record<string, unknown> = {}) => {
    const input = createMemberSchema.parse({ name: "Optional Test", phone: nextPhone(), password: "Password@123", ...extra });
    return db.member.create({
      data: {
        gymId,
        memberCode: `TEST-OPT-${stamp}-${counter}`,
        name: input.name,
        phone: input.phone,
        passwordHash: await hashPassword(input.password),
        gender: input.gender as Gender | undefined,
        heightCm: input.heightCm,
      },
    });
  };

  describe("members", () => {
    it("a new member with gender on 'Prefer not to say' and height blank is stored with neither", async () => {
      const member = await newMember({ gender: "", heightCm: "" });
      expect(member.gender).toBeNull();
      expect(member.heightCm).toBeNull();
    });

    it("a new member with gender and height filled in keeps both", async () => {
      const member = await newMember({ gender: "FEMALE", heightCm: "163.5" });
      expect(member.gender).toBe("FEMALE");
      expect(member.heightCm).toBe(163.5);
    });

    it("clearing gender and height on the admin edit form clears them", async () => {
      const member = await newMember({ gender: "MALE", heightCm: "180" });
      await updateMember(
        gymId,
        member.id,
        updateMemberSchema.parse({ name: member.name, phone: member.phone, gender: "", heightCm: "" }),
        adminId,
      );
      const after = await db.member.findUniqueOrThrow({ where: { id: member.id } });
      expect(after.gender).toBeNull();
      expect(after.heightCm).toBeNull();
    });

    it("clearing them on the member's own profile form clears them too", async () => {
      const member = await newMember({ gender: "OTHER", heightCm: "170" });
      await updateOwnProfile(gymId, member.id, updateMemberSchema.parse({ name: member.name, phone: member.phone, gender: "", heightCm: "" }));
      const after = await db.member.findUniqueOrThrow({ where: { id: member.id } });
      expect(after.gender).toBeNull();
      expect(after.heightCm).toBeNull();
    });

    it("changing them on an edit still changes them", async () => {
      const member = await newMember({ gender: "MALE", heightCm: "180" });
      await updateMember(
        gymId,
        member.id,
        updateMemberSchema.parse({ name: member.name, phone: member.phone, gender: "FEMALE", heightCm: "181.5" }),
        adminId,
      );
      const after = await db.member.findUniqueOrThrow({ where: { id: member.id } });
      expect(after.gender).toBe("FEMALE");
      expect(after.heightCm).toBe(181.5);
    });
  });

  describe("measurements", () => {
    it("stores only the measurements that were filled in", async () => {
      const member = await newMember();
      await logMeasurements(gymId, member.id, logMeasurementsSchema.parse({ waistCm: "80", chestCm: "95", hipCm: "", armCm: "", thighCm: "" }));

      const rows = await db.measurementLog.findMany({ where: { memberId: member.id } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ waistCm: 80, chestCm: 95, hipCm: null, armCm: null, thighCm: null });
    });
  });

  describe("goal", () => {
    it("saves a goal with no target weight", async () => {
      const member = await newMember();
      await upsertGoal(gymId, member.id, goalSchema.parse({ goalType: "FITNESS", targetWeightKg: "", targetDate: "" }));
      const goal = await db.goal.findUniqueOrThrow({ where: { memberId: member.id } });
      expect(goal.goalType).toBe("FITNESS");
      expect(goal.targetWeightKg).toBeNull();
    });

    it("saves a goal with a target weight", async () => {
      const member = await newMember();
      await upsertGoal(gymId, member.id, goalSchema.parse({ goalType: "LOSE", targetWeightKg: "65.5" }));
      expect((await db.goal.findUniqueOrThrow({ where: { memberId: member.id } })).targetWeightKg).toBe(65.5);
    });

    it("clearing the target weight on an existing goal clears it", async () => {
      const member = await newMember();
      await upsertGoal(gymId, member.id, goalSchema.parse({ goalType: "LOSE", targetWeightKg: "65" }));
      await upsertGoal(gymId, member.id, goalSchema.parse({ goalType: "MAINTAIN", targetWeightKg: "" }));
      const goal = await db.goal.findUniqueOrThrow({ where: { memberId: member.id } });
      expect(goal.goalType).toBe("MAINTAIN");
      expect(goal.targetWeightKg).toBeNull();
    });
  });
});
