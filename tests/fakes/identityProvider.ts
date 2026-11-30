/**
 * In-memory IdentityProvider (ADR-0018: fakes only).
 *
 * Tests speak to the port, not to Clerk types. Import is by bcrypt hash;
 * Clerk user ids never appear on this surface.
 *
 * Imports the port module, not the identity barrel, so constructing a fake does
 * not boot the process-wide provider or load `server/config.ts`.
 */

import bcrypt from "bcrypt";
import {
  IdentityProviderError,
  IdentityProviderImportError,
  IdentitySessionError,
  isUsablePasswordHash,
  type IdentityProvider,
  type IdentitySession,
  type PasswordImportRequest,
  type PasswordSetInvite,
  type PasswordSetInviteRequest,
  type ProviderIdentity,
} from "../../server/modules/identity/identityProvider";

type Stored = ProviderIdentity & { passwordHash: string };

function identityOf(stored: Stored): ProviderIdentity {
  return {
    providerSubjectId: stored.providerSubjectId,
    email: stored.email,
    firstName: stored.firstName ?? null,
    lastName: stored.lastName ?? null,
    // This fake only ever holds addresses the provider vouched for: an import
    // by digest and an answered password-set invite are both confirmations.
    emailVerified: true,
  };
}

export class FakeIdentityProvider implements IdentityProvider {
  readonly imports: PasswordImportRequest[] = [];
  readonly invites: PasswordSetInviteRequest[] = [];
  readonly deletedSubjects: string[] = [];
  /** Test switch: makes `deleteIdentity` fail the way an unreachable provider does. */
  failDeletes = false;
  private readonly byEmail = new Map<string, Stored>();
  private readonly sessions = new Map<string, IdentitySession>();
  private readonly pendingInvites = new Map<string, PasswordSetInvite>();
  private readonly acceptedInvites = new Set<string>();
  private seq = 0;
  private inviteSeq = 0;

  async importPasswordUser(request: PasswordImportRequest): Promise<ProviderIdentity> {
    this.imports.push(request);
    if (!isUsablePasswordHash(request.passwordHash)) {
      throw new IdentityProviderImportError(
        `${request.email} has no usable password hash and cannot be imported as a password User`
      );
    }
    const existing = this.byEmail.get(request.email);
    if (existing) return identityOf(existing);
    this.seq += 1;
    const stored: Stored = {
      providerSubjectId: `user_fake_${this.seq}`,
      email: request.email,
      passwordHash: request.passwordHash,
      firstName: request.firstName ?? null,
      lastName: request.lastName ?? null,
    };
    this.byEmail.set(request.email, stored);
    return identityOf(stored);
  }

  async authenticate(email: string, password: string): Promise<ProviderIdentity> {
    const stored = this.byEmail.get(email);
    if (!stored || !(await bcrypt.compare(password, stored.passwordHash))) {
      throw new IdentityProviderError("Invalid email or password");
    }
    return identityOf(stored);
  }

  /** Test helper — not on the port. Maps a linked subject to a session token. */
  issueSessionToken(
    providerSubjectId: string,
    options?: { authorizedParty?: string },
  ): string {
    const stored = [...this.byEmail.values()].find(
      (identity) => identity.providerSubjectId === providerSubjectId
    );
    if (!stored) throw new IdentitySessionError();
    const token = `sess_fake_${providerSubjectId}`;
    this.sessions.set(token, {
      providerSubjectId: stored.providerSubjectId,
      secondFactorVerified: false,
      platformStaff: false,
      authorizedParty: options?.authorizedParty ?? null,
    });
    return token;
  }

  async verifySessionToken(token: string): Promise<IdentitySession> {
    const session = this.sessions.get(token);
    if (!session) throw new IdentitySessionError();
    return session;
  }

  sessionTokenFromCookies(cookies: Readonly<Record<string, string>>): string | undefined {
    return cookies.__session || undefined;
  }

  async sendPasswordSetInvite(request: PasswordSetInviteRequest): Promise<PasswordSetInvite> {
    this.invites.push(request);
    const outstanding = this.pendingInvites.get(request.email);
    if (outstanding) return { ...outstanding, alreadyPending: true };
    this.inviteSeq += 1;
    const invite: PasswordSetInvite = {
      email: request.email,
      inviteId: `inv_fake_${this.inviteSeq}`,
      alreadyPending: false,
    };
    this.pendingInvites.set(request.email, invite);
    return invite;
  }

  async pendingPasswordSetInvites(): Promise<string[]> {
    return [...this.pendingInvites.keys()];
  }

  async hasAcceptedPasswordSetInvite(email: string): Promise<boolean> {
    return this.acceptedInvites.has(email.toLowerCase());
  }

  async findIdentityByEmail(email: string): Promise<ProviderIdentity | undefined> {
    const stored = this.byEmail.get(email);
    return stored ? identityOf(stored) : undefined;
  }

  async findIdentityBySubjectId(providerSubjectId: string): Promise<ProviderIdentity | undefined> {
    const stored = [...this.byEmail.values()].find(
      (identity) => identity.providerSubjectId === providerSubjectId
    );
    return stored ? identityOf(stored) : undefined;
  }

  async deleteIdentity(providerSubjectId: string): Promise<void> {
    if (this.failDeletes) throw new IdentityProviderError("Identity deletion failed");
    this.deletedSubjects.push(providerSubjectId);
    for (const [email, stored] of this.byEmail) {
      if (stored.providerSubjectId === providerSubjectId) this.byEmail.delete(email);
    }
  }

  /**
   * Test helper — not on the port. Stands in for an invitee answering their
   * invite: the provider now holds the address, and the invitation is spent.
   */
  acceptPasswordSetInvite(email: string, passwordHash = "$2b$04$" + "x".repeat(53)): string {
    this.pendingInvites.delete(email);
    this.acceptedInvites.add(email.toLowerCase());
    this.seq += 1;
    const stored: Stored = {
      providerSubjectId: `user_fake_${this.seq}`,
      email,
      passwordHash,
    };
    this.byEmail.set(email, stored);
    return stored.providerSubjectId;
  }
}
