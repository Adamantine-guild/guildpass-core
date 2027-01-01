import { Prisma, PrismaClient } from "@prisma/client";
import { AppError } from "../../errors/app-error.js";
import type { Community } from "@guildpass/shared-types";
import type { CommunityBootstrapRepository } from "../../modules/communities/community-bootstrap.repository.js";

function isSlugConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) {
    return false;
  }
  if (error.code !== "P2002") {
    return false;
  }
  const target = error.meta?.target;
  if (Array.isArray(target)) {
    return target.includes("slug");
  }
  return typeof target === "string" && target.includes("slug");
}

/**
 * Prisma/PostgreSQL implementation of atomic Community ownership
 * bootstrap.
 *
 * All five writes run inside ONE interactive transaction:
 *
 *   Community → Member(walletId) → Membership(active)
 *             → RoleDefinition(owner, explicit permissions)
 *             → RoleAssignment(memberId, roleDefinitionId, communityId)
 *
 * Any failure rolls the entire unit back — a Community can never be
 * left without its initial administrator. Slug uniqueness is enforced
 * by the database inside the transaction, so concurrent duplicate-slug
 * creates cannot both succeed. Compound foreign keys guarantee the
 * RoleAssignment references the Member and RoleDefinition of the SAME
 * community. A missing Wallet row surfaces as an FK violation and is
 * mapped to a safe internal error (the creator identity always comes
 * from a verified session, so this indicates an integrity problem).
 */
export class PrismaCommunityBootstrapRepository
  implements CommunityBootstrapRepository
{
  constructor(private readonly prisma: PrismaClient) {}

  async createCommunityWithOwner(input: {
    name: string;
    slug: string;
    walletId: string;
    ownerRoleName: string;
    ownerPermissions: readonly string[];
  }): Promise<Community> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const community = await tx.community.create({
          data: { name: input.name, slug: input.slug }
        });

        const member = await tx.member.create({
          data: {
            communityId: community.id,
            walletId: input.walletId
          }
        });

        await tx.membership.create({
          data: { memberId: member.id, state: "active" }
        });

        const role = await tx.roleDefinition.create({
          data: {
            communityId: community.id,
            name: input.ownerRoleName,
            permissions: [...input.ownerPermissions]
          }
        });

        await tx.roleAssignment.create({
          data: {
            memberId: member.id,
            roleDefinitionId: role.id,
            communityId: community.id
          }
        });

        return {
          id: community.id,
          name: community.name,
          slug: community.slug,
          createdAt: community.createdAt,
          updatedAt: community.updatedAt
        };
      });
    } catch (error) {
      if (isSlugConflict(error)) {
        throw new AppError(
          "CONFLICT",
          "A community with this slug already exists."
        );
      }
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2003"
      ) {
        // Foreign-key violation — in practice the creator Wallet row is
        // missing, which should be impossible for a verified principal.
        throw new AppError(
          "INTERNAL_ERROR",
          "The community could not be created."
        );
      }
      throw error;
    }
  }
}
