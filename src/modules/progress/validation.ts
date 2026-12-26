import { z } from "zod";
import { optionalPositiveNumber } from "@/lib/zod-fields";

const optionalDateSchema = z.string().trim().optional().or(z.literal(""));
const optionalNotesSchema = z.string().trim().max(300).optional().or(z.literal(""));

export const logWeightSchema = z.object({
  weightKg: z.coerce.number().positive("Enter a valid weight").max(400),
  date: optionalDateSchema,
  notes: optionalNotesSchema,
});
export type LogWeightInput = z.infer<typeof logWeightSchema>;

export const logMeasurementsSchema = z
  .object({
    waistCm: optionalPositiveNumber(300),
    chestCm: optionalPositiveNumber(300),
    hipCm: optionalPositiveNumber(300),
    armCm: optionalPositiveNumber(300),
    thighCm: optionalPositiveNumber(300),
    date: optionalDateSchema,
    notes: optionalNotesSchema,
  })
  // Every measurement is optional, but an entry with none of them is empty.
  // Shown under the first box, which is where the person's eye starts.
  .refine((entry) => [entry.waistCm, entry.chestCm, entry.hipCm, entry.armCm, entry.thighCm].some((value) => value !== undefined), {
    message: "Enter at least one measurement.",
    path: ["waistCm"],
  });
export type LogMeasurementsInput = z.infer<typeof logMeasurementsSchema>;

export const goalSchema = z.object({
  goalType: z.enum(["LOSE", "GAIN", "MAINTAIN", "FITNESS"]),
  targetWeightKg: optionalPositiveNumber(400),
  targetDate: optionalDateSchema,
  notes: optionalNotesSchema,
});
export type GoalInput = z.infer<typeof goalSchema>;

export const bmiCalculatorSchema = z.object({
  weightKg: z.coerce.number().positive().max(400),
  heightCm: z.coerce.number().positive().max(300),
});
export type BmiCalculatorInput = z.infer<typeof bmiCalculatorSchema>;
