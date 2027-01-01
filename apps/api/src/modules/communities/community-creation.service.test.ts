import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Community } from "@guildpass/shared-types";
import { CommunityCreationService } from "./community-creation.service.js";
import type { CommunityBootstrapRepository } from "./community-bootstrap.repository.js";
import { AppError } from "../../errors/app-error.js";
import { COMMUNITY_OWNER_PERMISSIONS } from "../authorisation/permissions.js";
import type { AuthenticatedPrincipal } from "../auth/types.js";

const PRINCIPAL: AuthenticatedPrincipal = {
  walletId: "wallet-creator-1",
  accountAddress: "GCREATOR",
  network: "testnet-passphrase",
  sessionId: "sess-1"
};

class RecordingBootstrap implements CommunityBootstrapRepository {
  calls: Array<Parameters<CommunityBootstrapRepository["createCommunityWithOwner"]>[0]> = [];
  failWith: unknown = null;
  private seq = 0;

  async createCommunityWithOwner(
    input: Parameters<CommunityBootstrapRepository["createCommunityWithOwner"]>[0]
  ): Promise<Community> {
    this.calls.push(input);
    if (this.failWith) {
      throw this.failWith;
    }
    const now = new Date(Date.UTC(2026, 0, 1) + this.seq++ * 1000);
    return {
      id: `community-${this.seq}`,
      name: input.name,
      slug: input.slug,
      createdAt: now,
      updatedAt: now
    };
  }
}

describe("CommunityCreationService", () => {
  it("creates a community with atomic owner bootstrap for the principal", async () => {
    const repo = new RecordingBootstrap();
    const service = new CommunityCreationService(repo);

    const community = await service.createCommunity(PRINCIPAL, {
      name: "  Guild of Test  ",
      slug: "guild-of-test"
    });

    assert.equal(community.name, "Guild of Test");
    assert.equal(repo.calls.length, 1);
    const call = repo.calls[0];
    // Creator identity comes exclusively from the principal.
    assert.equal(call.walletId, PRINCIPAL.walletId);
    assert.equal(call.ownerRoleName, "owner");
    // Owner permissions are the explicit MVP vocabulary — no wildcards.
    assert.deepEqual([...call.ownerPermissions], [
      ...COMMUNITY_OWNER_PERMISSIONS
    ]);
    assert.ok(call.ownerPermissions.includes("community:read"));
    assert.ok(call.ownerPermissions.includes("community:update"));
    assert.ok(!call.ownerPermissions.includes("*"));
  });

  it("rejects owner/wallet fields smuggled in the request body", async () => {
    const repo = new RecordingBootstrap();
    const service = new CommunityCreationService(repo);

    for (const body of [
      { name: "X", slug: "valid-slug", walletId: "other-wallet" },
      { name: "X", slug: "valid-slug", owner: "someone" },
      { name: "X", slug: "valid-slug", roleDefinitionId: "r-1" },
      { name: "X", slug: "valid-slug", createdAt: "2020-01-01" }
    ]) {
      await assert.rejects(
        service.createCommunity(PRINCIPAL, body),
        (error: unknown) =>
          error instanceof AppError && error.code === "VALIDATION_FAILED"
      );
    }
    assert.equal(repo.calls.length, 0);
  });

  it("rejects invalid community input before touching persistence", async () => {
    const repo = new RecordingBootstrap();
    const service = new CommunityCreationService(repo);

    await assert.rejects(
      service.createCommunity(PRINCIPAL, { name: "", slug: "ok-slug" }),
      AppError
    );
    await assert.rejects(
      service.createCommunity(PRINCIPAL, { name: "Ok", slug: "BAD SLUG" }),
      AppError
    );
    await assert.rejects(
      service.createCommunity(PRINCIPAL, "not-an-object"),
      AppError
    );
    assert.equal(repo.calls.length, 0);
  });

  it("propagates slug conflicts as CONFLICT", async () => {
    const repo = new RecordingBootstrap();
    repo.failWith = new AppError("CONFLICT", "slug taken");
    const service = new CommunityCreationService(repo);

    await assert.rejects(
      service.createCommunity(PRINCIPAL, { name: "X", slug: "taken-slug" }),
      (error: unknown) =>
        error instanceof AppError && error.code === "CONFLICT"
    );
  });

  it("propagates infrastructure failures without partial state", async () => {
    const repo = new RecordingBootstrap();
    repo.failWith = new Error("connection lost mid-transaction");
    const service = new CommunityCreationService(repo);

    // The repository contract guarantees atomicity; the service must
    // surface the failure rather than returning a half-created record.
    await assert.rejects(
      service.createCommunity(PRINCIPAL, { name: "X", slug: "fail-slug" }),
      /connection lost/
    );
  });
});
