/**
 * Server-owned boundary; the reader can only address a previously approved,
 * opaque review id. Never accept arbitrary public proof from request bodies.
 * No default reader exists. The isolated SQL contract is NOT deployed.
 */
import { isEligiblePublicSource, type FlexPolicy, type PublicSourceProof } from './publicYoutubeFlex.js';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export type TrustedReviewReader = (reviewId: string) => Promise<unknown>;
export function createReviewedPublicSourceResolver(policy: FlexPolicy, readVerifiedReview?: TrustedReviewReader, clock = Date.now) {
  return async (reviewId: unknown): Promise<PublicSourceProof | null> => {
    if (policy.enabled !== true || !readVerifiedReview || typeof reviewId !== 'string' || !UUID.test(reviewId)) return null;
    try {
      const proof = await readVerifiedReview(reviewId);
      return isEligiblePublicSource(proof, policy, clock()) ? {...proof} : null;
    } catch {
      // Absent schema, revoked evidence, restricted DB and transport fail closed.
      // No raw source text or identifier is emitted to logs.
      return null;
    }
  };
}
