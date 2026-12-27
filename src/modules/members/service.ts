import "server-only";
import { db } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { recordAuditLog } from "@/lib/audit";
import { phoneLookupCandidates, stripPhoneFormatting } from "@/lib/phone";
import { hashPassword, verifyPassword } from "@/modules/auth/password";
import { getGymTimezone } from "@/modules/gym/service";
import { generateMemberCode } from "@/modules/members/member-id";
import { getMembership } from "@/modules/membership/state";
import { membershipWhere } from "@/modules/membership/query";
import { DEFAULT_PAGE_SIZE, DB_TRANSACTION_OPTIONS } from "@/config/constants";
import { Prisma } from "@/generated/prisma/client";
import type {
  CreateMemberInput,
  MemberListQuery,
  UpdateMemberInput,
} from "@/modules/members/validation";
import type { MemberListItem, MemberListResult } from "@/modules/members/types";

const MAX_MEMBER_CODE_RETRIES = 3;

/**
 * Paginated, searchable, tenant-scoped member list. Uses a `select`
 * projection (never the full row) because the member list is the one page
 * most likely to be rendered with hundreds of rows - see README's
 * performance section.
 *
 * Which members a status filter keeps, and what status each row shows, both
 * come from modules/membership - one rule, written once.
 */
export async function listMembers(
  gymId: string,
  query: MemberListQuery,
): Promise<MemberListResult> {
  const now = new Date();
  const timeZone = await getGymTimezone(gymId);

  const filters: Prisma.MemberWhereInput[] = [{ gymId }];

  if (query.query) {
    // "98107 40347" should find a number stored as "9810740347".
    const phoneQuery = stripPhoneFormatting(query.query);
    filters.push({
      OR: [
        { name: { contains: query.query, mode: "insensitive" } },
        { phone: { contains: query.query } },
        ...(phoneQuery && phoneQuery !== query.query ? [{ phone: { contains: phoneQuery } }] : []),
        { memberCode: { contains: query.query, mode: "insensitive" } },
      ],
    });
  }

  const statusFilter = membershipWhere(query.status, { now, timeZone, withinDays: query.within });
  if (statusFilter) filters.push(statusFilter);

  const where: Prisma.MemberWhereInput = { AND: filters };
  const pageSize = DEFAULT_PAGE_SIZE;

  const [rows, total] = await Promise.all([
    db.member.findMany({
      where,
      select: {
        id: true,
        memberCode: true,
        name: true,
        phone: true,
        joinDate: true,
        membershipEnd: true,
        active: true,
      },
      orderBy: { createdAt: "desc" },
      skip: (query.page - 1) * pageSize,
      take: pageSize,
    }),
    db.member.count({ where }),
  ]);

  const members: MemberListItem[] = rows.map((row) => {
    const membership = getMembership(row, { now, timeZone });
    return {
      ...row,
      status: membership.state,
      daysLeft: membership.daysLeft,
      nextAction: membership.nextAction,
    };
  });

  return { members, total, page: query.page, pageSize };
}

/**
 * Fetches a single member scoped to gymId, with enough related data to
 * populate the admin member-detail page. Returns null - never throws -
 * when the member doesn't exist *or* belongs to another gym, so a caller
 * always renders the same 404 either way (see lib/errors.ts).
 */
export async function getMemberDetail(gymId: string, memberId: string) {
  return db.member.findFirst({
    where: { id: memberId, gymId },
    include: {
      payments: { orderBy: { paymentDate: "desc" }, take: 10 },
      weightLogs: { orderBy: { date: "desc" }, take: 10 },
      goal: true,
      workoutPlans: {
        where: { active: true },
        include: { days: { include: { exercises: true }, orderBy: { order: "asc" } } },
        take: 1,
      },
    },
  });
}

async function getOwnedMemberOrThrow(gymId: string, memberId: string) {
  const member = await db.member.findFirst({ where: { id: memberId, gymId } });
  if (!member) throw new NotFoundError("Member");
  return member;
}

/**
 * Phone numbers are unique, but rows saved before numbers were normalized may
 * hold the same number in another spelling ("+919810740347" vs "9810740347"),
 * which the database's unique index can't see. Checked here so the same
 * person can't end up as two members.
 */
async function assertPhoneAvailable(phone: string, exceptMemberId?: string) {
  const clash = await db.member.findFirst({
    where: {
      phone: { in: phoneLookupCandidates(phone) },
      ...(exceptMemberId ? { id: { not: exceptMemberId } } : {}),
    },
    select: { id: true },
  });
  if (clash) throw new PhoneInUseError();
}

class PhoneInUseError extends Error {
  constructor() {
    super("That mobile number is already used by another member.");
    this.name = "PhoneInUseError";
  }
}

export async function createMember(
  gymId: string,
  input: CreateMemberInput,
  actorAdminId: string,
) {
  await assertPhoneAvailable(input.phone);
  const passwordHash = await hashPassword(input.password);
  let lastError: unknown;

  for (let attempt = 0; attempt < MAX_MEMBER_CODE_RETRIES; attempt += 1) {
    try {
      const member = await db.$transaction(async (tx) => {
        const memberCode = await generateMemberCode(tx, gymId);
        return tx.member.create({
          data: {
            gymId,
            memberCode,
            name: input.name,
            phone: input.phone,
            email: input.email,
            passwordHash,
            gender: input.gender,
            dateOfBirth: input.dateOfBirth ? new Date(input.dateOfBirth) : undefined,
            heightCm: input.heightCm,
            emergencyContactName: input.emergencyContactName,
            emergencyContactPhone: input.emergencyContactPhone,
          },
        });
      }, DB_TRANSACTION_OPTIONS);

      await recordAuditLog({
        gymId,
        actorType: "ADMIN",
        actorId: actorAdminId,
        action: "MEMBER_CREATED",
        entityType: "Member",
        entityId: member.id,
      });

      return member;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const target = Array.isArray(error.meta?.target) ? (error.meta.target as string[]) : [];
        if (target.includes("memberCode")) {
          // Two concurrent creates raced for the same next number - retry
          // with a freshly recomputed one.
          lastError = error;
          continue;
        }
        if (target.includes("phone")) {
          throw new PhoneInUseError();
        }
      }
      throw error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Failed to create member");
}

/** Shared between admin-initiated and self-service profile updates. */
function buildMemberUpdateData(input: UpdateMemberInput) {
  return {
    name: input.name,
    phone: input.phone,
    email: input.email,
    // The edit form always sends every field, so a blank one means "clear it".
    // (Prisma treats undefined as "leave as is", which would make a cleared
    // gender or height quietly come back.)
    gender: input.gender ?? null,
    dateOfBirth: input.dateOfBirth ? new Date(input.dateOfBirth) : null,
    heightCm: input.heightCm ?? null,
    emergencyContactName: input.emergencyContactName,
    emergencyContactPhone: input.emergencyContactPhone,
  };
}

/** Rethrows a friendlier message for a duplicate-phone conflict, otherwise rethrows as-is. */
function rethrowFriendlyPhoneConflict(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    const target = Array.isArray(error.meta?.target) ? (error.meta.target as string[]) : [];
    if (target.includes("phone")) {
      throw new PhoneInUseError();
    }
  }
  throw error;
}

export async function updateMember(
  gymId: string,
  memberId: string,
  input: UpdateMemberInput,
  actorAdminId: string,
) {
  await getOwnedMemberOrThrow(gymId, memberId);
  await assertPhoneAvailable(input.phone, memberId);

  const updated = await db.member
    .update({ where: { id: memberId }, data: buildMemberUpdateData(input) })
    .catch(rethrowFriendlyPhoneConflict);

  await recordAuditLog({
    gymId,
    actorType: "ADMIN",
    actorId: actorAdminId,
    action: "MEMBER_UPDATED",
    entityType: "Member",
    entityId: memberId,
  });

  return updated;
}

/**
 * Same field set as updateMember, but called by the member on their own
 * record (no adminId, no audit log entry - self-service edits to one's own
 * contact info aren't the kind of thing README's "administrative
 * mutations" audit requirement is about).
 */
export async function updateOwnProfile(gymId: string, memberId: string, input: UpdateMemberInput) {
  await getOwnedMemberOrThrow(gymId, memberId);
  await assertPhoneAvailable(input.phone, memberId);

  return db.member
    .update({ where: { id: memberId }, data: buildMemberUpdateData(input) })
    .catch(rethrowFriendlyPhoneConflict);
}

/**
 * For a member who's locked out (forgot their password). Unlike
 * changeMemberPassword this doesn't ask for the old password - the admin
 * is the recovery path, so it's audit-logged instead.
 */
export async function adminResetMemberPassword(
  gymId: string,
  memberId: string,
  newPassword: string,
  actorAdminId: string,
) {
  await getOwnedMemberOrThrow(gymId, memberId);

  const passwordHash = await hashPassword(newPassword);
  await db.member.update({ where: { id: memberId }, data: { passwordHash } });

  await recordAuditLog({
    gymId,
    actorType: "ADMIN",
    actorId: actorAdminId,
    action: "MEMBER_PASSWORD_RESET",
    entityType: "Member",
    entityId: memberId,
  });
}

/**
 * Requires the current password before accepting a new one - even with a
 * valid session, a member shouldn't be able to silently lock out someone
 * whose device/session they've gained temporary access to.
 */
export async function changeMemberPassword(
  gymId: string,
  memberId: string,
  currentPassword: string,
  newPassword: string,
) {
  const member = await getOwnedMemberOrThrow(gymId, memberId);

  const isCurrentPasswordValid = await verifyPassword(member.passwordHash, currentPassword);
  if (!isCurrentPasswordValid) {
    throw new Error("Current password is incorrect.");
  }

  const passwordHash = await hashPassword(newPassword);
  await db.member.update({ where: { id: memberId }, data: { passwordHash } });
}

export async function setMemberActive(
  gymId: string,
  memberId: string,
  active: boolean,
  actorAdminId: string,
) {
  await getOwnedMemberOrThrow(gymId, memberId);

  const updated = await db.member.update({ where: { id: memberId }, data: { active } });

  await recordAuditLog({
    gymId,
    actorType: "ADMIN",
    actorId: actorAdminId,
    action: active ? "MEMBER_REACTIVATED" : "MEMBER_DEACTIVATED",
    entityType: "Member",
    entityId: memberId,
  });

  return updated;
}
