import { describe, expect, it } from "vitest";
import { createMemberSchema, updateMemberSchema } from "@/modules/members/validation";
import { goalSchema, logMeasurementsSchema, logWeightSchema } from "@/modules/progress/validation";

/**
 * Regression tests for the pre-launch audit's "optional fields silently refuse
 * to save" finding. An empty text box arrives from a form as "" - an optional
 * field has to treat that as "not given", not as the number 0 or as an
 * invalid choice.
 */
const member = { name: "Asha Rao", phone: "9810740347" };
const memberSchemas = [
  ["createMemberSchema", createMemberSchema, { ...member, password: "Password@123" }],
  ["updateMemberSchema", updateMemberSchema, member],
] as const;

describe.each(memberSchemas)("%s: optional member fields", (_name, schema, base) => {
  describe("gender", () => {
    it('accepts the dropdown\'s default empty value ("Prefer not to say") as "not given"', () => {
      const parsed = schema.safeParse({ ...base, gender: "" });
      expect(parsed.success).toBe(true);
      expect(parsed.success && parsed.data.gender).toBeUndefined();
    });

    it("accepts it being absent", () => {
      expect(schema.safeParse(base).success).toBe(true);
    });

    it.each(["MALE", "FEMALE", "OTHER"])("keeps %s", (gender) => {
      const parsed = schema.safeParse({ ...base, gender });
      expect(parsed.success && parsed.data.gender).toBe(gender);
    });

    it("still rejects a value that is not one of the choices", () => {
      expect(schema.safeParse({ ...base, gender: "robot" }).success).toBe(false);
    });
  });

  describe("height", () => {
    it.each([["empty", ""], ["spaces only", "   "], ["null", null], ["absent", undefined]])("accepts a blank height (%s) as not given", (_label, value) => {
      const parsed = schema.safeParse({ ...base, heightCm: value });
      expect(parsed.success).toBe(true);
      expect(parsed.success && parsed.data.heightCm).toBeUndefined();
    });

    it.each([["172", 172], ["172.5", 172.5], [172, 172], ["  180 ", 180]])("keeps a real height (%j)", (value, expected) => {
      const parsed = schema.safeParse({ ...base, heightCm: value });
      expect(parsed.success && parsed.data.heightCm).toBe(expected);
    });

    it.each([["0"], ["-3"], [0], ["301"], ["abc"]])("still rejects an impossible height (%j), with a message a person can read", (value) => {
      const parsed = schema.safeParse({ ...base, heightCm: value });
      expect(parsed.success).toBe(false);
      const message = !parsed.success ? parsed.error.issues[0]?.message : "";
      expect(message).toMatch(/^Enter a number/);
    });
  });
});

describe("logMeasurementsSchema: measurements left blank", () => {
  const blank = { waistCm: "", chestCm: "", hipCm: "", armCm: "", thighCm: "" };

  it("saves only what was filled in", () => {
    const parsed = logMeasurementsSchema.safeParse({ ...blank, waistCm: "80", chestCm: "95.5" });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.waistCm).toBe(80);
      expect(parsed.data.chestCm).toBe(95.5);
      expect(parsed.data.hipCm).toBeUndefined();
      expect(parsed.data.armCm).toBeUndefined();
      expect(parsed.data.thighCm).toBeUndefined();
    }
  });

  it.each(["waistCm", "chestCm", "hipCm", "armCm", "thighCm"] as const)("accepts %s being the only one filled", (field) => {
    expect(logMeasurementsSchema.safeParse({ ...blank, [field]: "40" }).success).toBe(true);
  });

  it("accepts all five filled", () => {
    expect(logMeasurementsSchema.safeParse({ waistCm: "80", chestCm: "95", hipCm: "98", armCm: "33", thighCm: "55" }).success).toBe(true);
  });

  it("asks for at least one when everything is blank, instead of saving an empty entry", () => {
    const parsed = logMeasurementsSchema.safeParse(blank);
    expect(parsed.success).toBe(false);
    expect(!parsed.success && parsed.error.issues[0]?.message).toBe("Enter at least one measurement.");
    expect(logMeasurementsSchema.safeParse({}).success).toBe(false);
  });

  it("still rejects an impossible measurement", () => {
    expect(logMeasurementsSchema.safeParse({ ...blank, waistCm: "0" }).success).toBe(false);
    expect(logMeasurementsSchema.safeParse({ ...blank, waistCm: "-4", chestCm: "90" }).success).toBe(false);
    expect(logMeasurementsSchema.safeParse({ ...blank, waistCm: "301" }).success).toBe(false);
  });
});

describe("goalSchema: target weight left blank", () => {
  it.each([["empty", ""], ["absent", undefined]])("saves a goal with no target weight (%s)", (_label, value) => {
    const parsed = goalSchema.safeParse({ goalType: "FITNESS", targetWeightKg: value });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.targetWeightKg).toBeUndefined();
  });

  it("keeps a target weight when given", () => {
    const parsed = goalSchema.safeParse({ goalType: "LOSE", targetWeightKg: "65.5" });
    expect(parsed.success && parsed.data.targetWeightKg).toBe(65.5);
  });

  it("still rejects an impossible target", () => {
    expect(goalSchema.safeParse({ goalType: "LOSE", targetWeightKg: "0" }).success).toBe(false);
    expect(goalSchema.safeParse({ goalType: "LOSE", targetWeightKg: "401" }).success).toBe(false);
  });
});

describe("fields that are required stay required", () => {
  it("a weight entry needs a weight", () => {
    expect(logWeightSchema.safeParse({ weightKg: "" }).success).toBe(false);
    expect(logWeightSchema.safeParse({ weightKg: "70.5" }).success).toBe(true);
  });

  it("a new member still needs a name, a phone number and a password", () => {
    expect(createMemberSchema.safeParse({ phone: "9810740347", password: "Password@123" }).success).toBe(false);
    expect(createMemberSchema.safeParse({ name: "Asha Rao", password: "Password@123" }).success).toBe(false);
    expect(createMemberSchema.safeParse({ name: "Asha Rao", phone: "9810740347" }).success).toBe(false);
  });
});
