import { AppError } from "../../errors/app-error.js";
import type { Community, CommunityPage } from "./types.js";
import type { CommunityRepository } from "./community.repository.js";
import {
  parseCreateCommunityInput,
  parseUpdateCommunityInput
} from "./validation.js";
import {
  parseCommunityListQuery
} from "./pagination.js";

/**
 * Community application service.
 *
 * Internal application component — not exposed over HTTP and performs
 * no authentication/authorisation (introduced in a later phase). All
 * public methods accept `unknown` input and validate it deterministically
 * before touching the repository.
 */
export class CommunityService {
  constructor(private readonly communities: CommunityRepository) {}

  async create(input: unknown): Promise<Community> {
    const { name, slug } = parseCreateCommunityInput(input);
    return this.communities.create({ name, slug });
  }

  async getById(id: string): Promise<Community> {
    const community = await this.communities.findById(requireId(id));
    if (!community) {
      throw new AppError("RESOURCE_NOT_FOUND", "Community not found.");
    }
    return community;
  }

  async getBySlug(slug: string): Promise<Community> {
    const community = await this.communities.findBySlug(requireSlug(slug));
    if (!community) {
      throw new AppError("RESOURCE_NOT_FOUND", "Community not found.");
    }
    return community;
  }

  async list(query: unknown = {}): Promise<CommunityPage> {
    const { cursor, limit } = parseCommunityListQuery(query);
    return this.communities.list({ cursor, limit });
  }

  async update(id: string, input: unknown): Promise<Community> {
    const patch = parseUpdateCommunityInput(input);
    const community = await this.communities.update(requireId(id), patch);
    if (!community) {
      throw new AppError("RESOURCE_NOT_FOUND", "Community not found.");
    }
    return community;
  }
}

function requireId(id: unknown): string {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new AppError("VALIDATION_FAILED", "Community id must be a non-empty string.");
  }
  return id;
}

function requireSlug(slug: unknown): string {
  if (typeof slug !== "string" || slug.trim().length === 0) {
    throw new AppError("VALIDATION_FAILED", "Community slug must be a non-empty string.");
  }
  return slug;
}
