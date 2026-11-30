import { useEffect, useRef, useState } from "react";
import { UserProfile, useUser } from "@clerk/clerk-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import {
  ACCOUNT_PAGE,
  accountProfileAppearance,
  accountProfileSyncPath,
  profileSignature,
  profileSyncChangedUser,
  type AccountThemeMode,
} from "./account";
import { motionForSurface } from "./motion";
import { errorMessage, isStandingRefusal, NETWORK_FAILURE, notify } from "./notify";
import { V2FilterSelect, V2_SELECT_NONE } from "./V2Select";
import { DestructiveConfirm } from "./V2DestructiveConfirm";
import {
  accountDeletionConfirmed,
  accountDeletionPath,
  composeAccountDeletion,
  workspaceOwnerPath,
  workspacePath,
  type AccountDeletionState,
  type OwnedWorkspaceRow,
} from "./lifecycle";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useTheme } from "@/components/ThemeProvider";
import { SkeletonSection, V2PageSkeleton } from "./V2Skeleton";
import { V2LoadFailed } from "./V2EmptyState";
import { V2PageHead } from "./V2PageHead";

const GRACE_MOTION = motionForSurface("account-deletion-grace").enterExit;
const CONFIRM_MOTION = motionForSurface("account-confirm-typing").enterExit;

/** The mode Clerk's profile should wear: System follows the OS, like the chrome. */
function useAccountThemeMode(): AccountThemeMode {
  const { theme } = useTheme();
  const [systemDark, setSystemDark] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setSystemDark(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  if (theme === "system") return systemDark ? "dark" : "light";
  return theme === "dark" ? "dark" : "light";
}

/**
 * Copies the Clerk User's name, photo and email onto the DocuFlow User whenever
 * they change, including the first read on mount (#316).
 */
function useProfileSync() {
  const { user } = useUser();
  const signature = profileSignature(user);
  const synced = useRef<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  const sync = useMutation({
    mutationFn: () => apiRequest("POST", accountProfileSyncPath()),
    onSuccess: async (synced) => {
      setRefusal(null);
      // Names show across the app, so every read is stale, but only when the
      // sync changed something: a visit that found nothing new re-reads nothing.
      if (profileSyncChangedUser(queryClient.getQueryData(["/api/auth/user"]), synced)) {
        await queryClient.invalidateQueries();
      }
    },
    onError: (error: Error) => {
      if (errorMessage(error) === NETWORK_FAILURE) return notify.error(error);
      // A refusal of the sync is about this page's profile, so it stays beside it.
      setRefusal(error.message);
    },
  });

  useEffect(() => {
    if (signature === null || synced.current === signature) return;
    synced.current = signature;
    sync.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  return refusal;
}

/**
 * Flow 10. The precondition is stated before anything else: every owned
 * Workspace transferred or deleted first. Deletion then opens a cancelable
 * window rather than happening at once, and never touches the Workspace
 * content this User does not control (ADR-0015).
 */
export function V2AccountPage() {
  const [confirmation, setConfirmation] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  const [phraseError, setPhraseError] = useState<string | null>(null);
  const phraseField = useRef<HTMLInputElement>(null);
  const mode = useAccountThemeMode();
  const profileRefusal = useProfileSync();

  const { data, isLoading, isError, refetch } = useQuery<AccountDeletionState>({
    queryKey: [accountDeletionPath()],
  });

  // Only a real answer composes the deletion cards: a failed read says nothing
  // about Workspaces, so it must not read as "you own none".
  const page = data ? composeAccountDeletion({ state: data, confirmation }) : null;

  async function refresh() {
    // Transferring or deleting a Workspace changes what this User belongs to,
    // so the chrome's Membership read is stale alongside the deletion state.
    await queryClient.invalidateQueries({ queryKey: [accountDeletionPath()] });
    await queryClient.invalidateQueries({ queryKey: ["/api/memberships"] });
  }

  function refuse(error: Error) {
    if (!isStandingRefusal(error)) return notify.error(error);
    setRefusal(error.message);
  }

  const start = useMutation({
    mutationFn: () => apiRequest("POST", accountDeletionPath()),
    onSuccess: async () => {
      setConfirmation("");
      setPhraseError(null);
      setRefusal(null);
      await refresh();
      notify.success("Account deletion scheduled");
    },
    onError: refuse,
  });

  const cancel = useMutation({
    mutationFn: () => apiRequest("DELETE", accountDeletionPath()),
    onSuccess: async () => {
      setRefusal(null);
      await refresh();
      notify.success("Account deletion cancelled");
    },
    onError: refuse,
  });

  if (isLoading) {
    return (
      <V2PageSkeleton
        title={ACCOUNT_PAGE.title}
        testId="v2-account"
        status="Loading your account."
      >
        <SkeletonSection title="Profile" lines={4} />
        <SkeletonSection title="Workspaces you own" lines={2} />
        <SkeletonSection title="What stays behind" lines={3} />
      </V2PageSkeleton>
    );
  }

  return (
    <div className="df-page" data-testid="v2-account">
      <V2PageHead
        title={ACCOUNT_PAGE.title}
        subhead={ACCOUNT_PAGE.lead}
      />

      {profileRefusal ? (
        <p className="df-refusal" data-testid="v2-account-profile-refusal">{profileRefusal}</p>
      ) : null}
      <section className="df-account-profile" data-testid="v2-account-profile">
        <UserProfile routing="hash" appearance={accountProfileAppearance(mode)} />
      </section>

      {isError || !page ? (
        <>
          <h2 className="df-account-deletion-heading">Delete your account</h2>
          <V2LoadFailed
            title="Account deletion could not be loaded"
            onRetry={() => refetch()}
            testId="v2-account-load-failed"
          />
        </>
      ) : (
        <>
          <h2 className="df-account-deletion-heading">{page.title}</h2>
          <p className="df-subhead">{page.lead}</p>
          {refusal ? <p className="df-refusal" data-testid="v2-account-refusal">{refusal}</p> : null}

          {page.precondition.rows.length > 0 ? (
            <section className="df-card df-account-owned" data-testid="v2-account-owned">
              <div className="df-card-head">
                <h3 className="df-card-title">Workspaces you own</h3>
              </div>
              {/* The precondition is stated on the card that holds it, not only in
                  a header subhead the narrow chrome hides. */}
              <p className="df-card-sub df-account-precondition">{page.precondition.copy}</p>
              {page.precondition.rows.map((row) => (
                <OwnedWorkspaceCard key={row.workspaceId} row={row} onRefusal={setRefusal} onDone={refresh} />
              ))}
            </section>
          ) : null}

          <section className="df-card df-account-survives" data-testid="v2-account-survives">
            <div className="df-card-head">
              <h3 className="df-card-title">What stays behind</h3>
            </div>
            <p className="df-card-sub">{page.survives}</p>
          </section>

          <section
            className="df-card df-account-grace"
            data-motion={page.grace.active ? GRACE_MOTION : "none"}
            data-testid="v2-account-grace"
          >
            <div className="df-card-head">
              <h3 className="df-card-title">{page.grace.active ? "Deletion scheduled" : "Deletion window"}</h3>
            </div>
            {page.precondition.met ? (
              <p className="df-card-sub df-account-precondition">{page.precondition.copy}</p>
            ) : null}
            <p className="df-card-sub">{page.grace.copy}</p>
            {page.grace.completesOn ? (
              <p className="df-mono df-account-date" data-testid="v2-account-completes-on">
                {page.grace.completesOn}
              </p>
            ) : null}

            {page.action === "cancel" ? (
              <Button variant="default" type="button" data-testid="v2-account-cancel" disabled={cancel.isPending} onClick={() => cancel.mutate()} className="df-btn">
                {page.actionLabel}
              </Button>
            ) : page.action === "blocked" ? (
              <p className="df-note df-account-blocked">Transfer or delete the Workspaces above first.</p>
            ) : (
              <form
                className="df-account-confirm"
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!accountDeletionConfirmed(confirmation)) {
                    setPhraseError(`Type ${page.confirmPhrase} to confirm.`);
                    phraseField.current?.focus();
                    return;
                  }
                  start.mutate();
                }}
              >
                <label className="df-account-confirm-label" htmlFor="v2-account-confirm">
                  Type <span className="df-mono">{page.confirmPhrase}</span> to confirm
                </label>
                <Input
                  id="v2-account-confirm"
                  ref={phraseField}
                  value={confirmation}
                  autoComplete="off"
                  spellCheck={false}
                  aria-invalid={phraseError ? true : undefined}
                  aria-describedby={phraseError ? "v2-account-confirm-error" : undefined}
                  data-motion={CONFIRM_MOTION}
                  data-testid="v2-account-confirm"
                  onChange={(event) => {
                    setConfirmation(event.target.value);
                    setPhraseError(null);
                  }}
                />
                {phraseError ? (
                  <p id="v2-account-confirm-error" className="df-refusal df-flush">
                    {phraseError}
                  </p>
                ) : null}
                <Button variant="destructive" type="submit" data-testid="v2-account-start" disabled={start.isPending} className="df-btn">
                  {page.actionLabel}
                </Button>
              </form>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function OwnedWorkspaceCard({
  row,
  onRefusal,
  onDone,
}: {
  row: OwnedWorkspaceRow;
  onRefusal: (message: string | null) => void;
  onDone: () => Promise<void>;
}) {
  const members = row.members ?? [];
  const [successorId, setSuccessorId] = useState("");
  const [confirmName, setConfirmName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const successor = members.find((member) => member.userId === successorId);

  function refuse(error: Error) {
    if (!isStandingRefusal(error)) return notify.error(error);
    onRefusal(error.message);
  }

  const transfer = useMutation({
    mutationFn: () => apiRequest("POST", workspaceOwnerPath(row.workspaceId), { userId: successorId }),
    onSuccess: async () => {
      onRefusal(null);
      await onDone();
      notify.success("Ownership transferred");
    },
    onError: refuse,
  });

  const remove = useMutation({
    mutationFn: () => apiRequest("DELETE", workspacePath(row.workspaceId), { confirmName: confirmName.trim() }),
    onSuccess: async () => {
      onRefusal(null);
      await onDone();
      notify.success("Workspace deleted");
    },
    onError: refuse,
  });

  return (
    <div className="df-account-workspace" data-testid={`v2-account-workspace-${row.workspaceId}`}>
      <div className="df-account-workspace-head">
        <span className="df-row-title">{row.workspaceName}</span>
      </div>
      <p className="df-card-sub">{row.note}</p>

      {row.choice === "transfer" ? (
        <div className="df-account-workspace-action">
          <V2FilterSelect
            label="New owner"
            ariaLabel={`New Owner for ${row.workspaceName}`}
            value={successorId || V2_SELECT_NONE}
            onChange={(next) => setSuccessorId(next === V2_SELECT_NONE ? "" : next)}
            testId={`v2-account-successor-${row.workspaceId}`}
            options={[
              { value: V2_SELECT_NONE, label: "Choose a Member" },
              ...members.map((member) => ({ value: member.userId, label: member.name })),
            ]}
          />
          <DestructiveConfirm
            tone="neutral"
            label={row.choiceLabel}
            title={`Transfer ${row.workspaceName} to ${successor?.name ?? "this Member"}?`}
            consequence={`${successor?.name ?? "This Member"} becomes the Owner. You become an Administrator, and only ${successor?.name ?? "this Member"} can hand it back.`}
            confirmLabel={transfer.isPending ? "Transferring…" : "Transfer ownership"}
            keepLabel="Keep ownership"
            pending={transfer.isPending}
            disabled={!successorId}
            testId={`v2-account-transfer-${row.workspaceId}`}
            onConfirm={() => transfer.mutate()}
          />
          {!successorId ? <p className="df-note">Choose the new Owner first.</p> : null}
        </div>
      ) : (
        <div className="df-account-field">
          <label className="df-account-confirm-label" htmlFor={`v2-account-confirm-name-${row.workspaceId}`}>
            Type <span className="df-mono">{row.workspaceName}</span> to confirm
          </label>
          {/* The label sits above the row, so the button lines up with the field. */}
          <div className="df-account-workspace-action">
            <Input
              id={`v2-account-confirm-name-${row.workspaceId}`}
              ref={nameField}
              value={confirmName}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={nameError ? true : undefined}
              aria-describedby={nameError ? `v2-account-confirm-name-error-${row.workspaceId}` : undefined}
              data-motion={CONFIRM_MOTION}
              data-testid={`v2-account-confirm-name-${row.workspaceId}`}
              onChange={(event) => {
                setConfirmName(event.target.value);
                setNameError(null);
              }}
            />
            <Button
              variant="destructive"
              type="button"
              data-testid={`v2-account-delete-${row.workspaceId}`}
              disabled={remove.isPending}
              onClick={() => {
                if (confirmName.trim() !== row.workspaceName) {
                  setNameError(`Type ${row.workspaceName} exactly as shown to delete it.`);
                  nameField.current?.focus();
                  return;
                }
                remove.mutate();
              }}
              className="df-btn"
            >
              {row.choiceLabel}
            </Button>
          </div>
          {nameError ? (
            <p id={`v2-account-confirm-name-error-${row.workspaceId}`} className="df-refusal df-flush">
              {nameError}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
