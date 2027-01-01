import { PrismaClient, Prisma } from "@prisma/client";
import type {
  AuthorisationRepository,
  CommunityAccessContext
} from "../../modules/authorisation/authorisation.repository.js";

/**
 * Prisma/PostgreSQL implementation of `AuthorisationRepository`.
 *
 * Resolves community existence and the wallet's member access context.
 * Role permissions are the union of `RoleDefinition.permissions` across
 * the member's assignments; cross-community role definitions are
 * impossible because RoleAssignment carries compound foreign keys to
 * both Member and RoleDefinition within the same communityId.
 */
export class PrismaAuthorisationRepository implements AuthorisationRepository {
  constructor(
    private readonly prisma: PrismaClient | Prisma.TransactionClient
  ) {}

  async getAccessContext(
    communityId: string,
    walletId: string
  ): Promise<CommunityAccessContext> {
    const [community, member] = await Promise.all([
      this.prisma.community.findUnique({
        where: { id: communityId },
        select: { id: true }
      }),
      this.prisma.member.findFirst({
        where: { communityId, walletId },
        select: {
          id: true,
          membership: {
            select: { state: true, expiresAt: true }
          },
          roleAssignments: {
            select: {
              roleDefinition: {
                select: { permissions: true }
              }
            }
          }
        }
      })
    ]);

    return {
      communityExists: community !== null,
      member: member
        ? {
            memberId: member.id,
            membership: member.membership
              ? {
                  state: member.membership.state,
                  expiresAt: member.membership.expiresAt
                }
              : null,
            permissions: member.roleAssignments.flatMap(
              (assignment) => assignment.roleDefinition.permissions
            )
          }
        : null
    };
  }
}
