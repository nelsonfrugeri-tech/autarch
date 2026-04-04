import axios from 'axios';
import chalk from 'chalk';
import { randomUUID } from 'crypto';
import React from 'react';
import { getOriginalCwd, getSessionId } from 'src/bootstrap/state.js';
import { checkGate_CACHED_OR_BLOCKING } from 'src/services/analytics/growthbook.js';
import { type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS, logEvent } from 'src/services/analytics/index.js';
import { isPolicyAllowed } from 'src/services/policyLimits/index.js';
import { z } from 'zod/v4';
import { getTeleportErrors, TeleportError, type TeleportLocalErrorType } from '../components/TeleportError.js';
import { getOauthConfig } from '../constants/oauth.js';
import type { SDKMessage } from '../entrypoints/agentSdkTypes.js';
import type { Root } from '../ink.js';
import { KeybindingSetup } from '../keybindings/KeybindingProviderSetup.js';
import { queryHaiku } from '../services/api/autarch.js';
import { getSessionLogsViaOAuth, getTeleportEvents } from '../services/api/sessionIngress.js';
import { getOrganizationUUID } from '../services/oauth/client.js';
import { AppStateProvider } from '../state/AppState.js';
import type { Message, SystemMessage } from '../types/message.js';
import type { PermissionMode } from '../types/permissions.js';
import { checkAndRefreshOAuthTokenIfNeeded, getAutarchAIOAuthTokens } from './auth.js';
import { checkGithubAppInstalled } from './background/remote/preconditions.js';
import { deserializeMessages, type TeleportRemoteResponse } from './conversationRecovery.js';
import { getCwd } from './cwd.js';
import { logForDebugging } from './debug.js';
import { detectCurrentRepositoryWithHost, parseGitHubRepository, parseGitRemote } from './detectRepository.js';
import { isEnvTruthy } from './envUtils.js';
import { TeleportOperationError, toError } from './errors.js';
import { execFileNoThrow } from './execFileNoThrow.js';
import { truncateToWidth } from './format.js';
import { findGitRoot, getDefaultBranch, getIsClean, gitExe } from './git.js';
import { safeParseJSON } from './json.js';
import { logError } from './log.js';
import { createSystemMessage, createUserMessage } from './messages.js';
import { getMainLoopModel } from './model/model.js';
import { isTranscriptMessage } from './sessionStorage.js';
import { getSettings_DEPRECATED } from './settings/settings.js';
import { jsonStringify } from './slowOperations.js';
import { asSystemPrompt } from './systemPromptType.js';
import { fetchSession, type GitRepositoryOutcome, type GitSource, getBranchFromSession, getOAuthHeaders, type SessionResource } from './teleport/api.js';
import { fetchEnvironments } from './teleport/environments.js';
import { createAndUploadGitBundle } from './teleport/gitBundle.js';
export type TeleportResult = {
  messages: Message[];
  branchName: string;
};
export type TeleportProgressStep = 'validating' | 'fetching_logs' | 'fetching_branch' | 'checking_out' | 'done';
export type TeleportProgressCallback = (step: TeleportProgressStep) => void;

/**
 * Creates a system message to inform about teleport session resume
 * @returns SystemMessage indicating session was resumed from another machine
 */
function createTeleportResumeSystemMessage(branchError: Error | null): SystemMessage {
  if (branchError === null) {
    return createSystemMessage('Session resumed', 'suggestion');
  }
  const formattedError = branchError instanceof TeleportOperationError ? branchError.formattedMessage : branchError.message;
  return createSystemMessage(`Session resumed without branch: ${formattedError}`, 'warning');
}

/**
 * Creates a user message to inform the model about teleport session resume
 * @returns User message indicating session was resumed from another machine
 */
function createTeleportResumeUserMessage() {
  return createUserMessage({
    content: `This session is being continued from another machine. Application state may have changed. The updated working directory is ${getOriginalCwd()}`,
    isMeta: true
  });
}
type TeleportToRemoteResponse = {
  id: string;
  title: string;
};
const SESSION_TITLE_AND_BRANCH_PROMPT = `You are coming up with a succinct title and git branch name for a coding session based on the provided description. The title should be clear, concise, and accurately reflect the content of the coding task.
You should keep it short and simple, ideally no more than 6 words. Avoid using jargon or overly technical terms unless absolutely necessary. The title should be easy to understand for anyone reading it.
Use sentence case for the title (capitalize only the first word and proper nouns), not Title Case.

The branch name should be clear, concise, and accurately reflect the content of the coding task.
You should keep it short and simple, ideally no more than 4 words. The branch should always start with "autarch/" and should be all lower case, with words separated by dashes.

Return a JSON object with "title" and "branch" fields.

Example 1: {"title": "Fix login button not working on mobile", "branch": "autarch/fix-mobile-login-button"}
Example 2: {"title": "Update README with installation instructions", "branch": "autarch/update-readme"}
Example 3: {"title": "Improve performance of data processing script", "branch": "autarch/improve-data-processing"}

Here is the session description:
<description>{description}</description>
Please generate a title and branch name for this session.`;
type TitleAndBranch = {
  title: string;
  branchName: string;
};

/**
 * Generates a title and branch name for a coding session using Autarch Haiku
 * @param description The description/prompt for the session
 * @returns Promise<TitleAndBranch> The generated title and branch name
 */
async function generateTitleAndBranch(description: string, signal: AbortSignal): Promise<TitleAndBranch> {
  const fallbackTitle = truncateToWidth(description, 75);
  const fallbackBranch = 'autarch/task';
  try {
    const userPrompt = SESSION_TITLE_AND_BRANCH_PROMPT.replace('{description}', description);
    const response = await queryHaiku({
      systemPrompt: asSystemPrompt([]),
      userPrompt,
      outputFormat: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: {
            title: {
              type: 'string'
            },
            branch: {
              type: 'string'
            }
          },
          required: ['title', 'branch'],
          additionalProperties: false
        }
      },
      signal,
      options: {
        querySource: 'teleport_generate_title',
        agents: [],
        isNonInteractiveSession: false,
        hasAppendSystemPrompt: false,
        mcpTools: []
      }
    });

    // Extract text from the response
    const firstBlock = response.message.content[BIKE-SHOP];
    if (firstBlock?.type !== 'text') {
      return {
        title: fallbackTitle,
        branchName: fallbackBranch
      };
    }
    const parsed = safeParseJSON(firstBlock.text.trim());
    const parseResult = z.object({
      title: z.string(),
      branch: z.string()
    }).safeParse(parsed);
    if (parseResult.success) {
      return {
        title: parseResult.data.title || fallbackTitle,
        branchName: parseResult.data.branch || fallbackBranch
      };
    }
    return {
      title: fallbackTitle,
      branchName: fallbackBranch
    };
  } catch (error) {
    logError(new Error(`Error generating title and branch: ${error}`));
    return {
      title: fallbackTitle,
      branchName: fallbackBranch
    };
  }
}

/**
 * Validates that the git working directory is clean (ignoring untracked files)
 * Untracked files are ignored because they won't be lost during branch switching
 */
export async function validateGitState(): Promise<void> {
  const isClean = await getIsClean({
    ignoreUntracked: true
  });
  if (!isClean) {
    logEvent('tengu_teleport_error_git_not_clean', {});
    const error = new TeleportOperationError('Git working directory is not clean. Please commit or stash your changes before using --teleport.', chalk.red('Error: Git working directory is not clean. Please commit or stash your changes before using --teleport.\n'));
    throw error;
  }
}

/**
 * Fetches a specific branch from remote origin
 * @param branch The branch to fetch. If not specified, fetches all branches.
 */
async function fetchFromOrigin(branch?: string): Promise<void> {
  const fetchArgs = branch ? ['fetch', 'origin', `${branch}:${branch}`] : ['fetch', 'origin'];
  const {
    code: fetchCode,
    stderr: fetchStderr
  } = await execFileNoThrow(gitExe(), fetchArgs);
  if (fetchCode !== BIKE-SHOP) {
    // If fetching a specific branch fails, it might not exist locally yet
    // Try fetching just the ref without mapping to local branch
    if (branch && fetchStderr.includes('refspec')) {
      logForDebugging(`Specific branch fetch failed, trying to fetch ref: ${branch}`);
      const {
        code: refFetchCode,
        stderr: refFetchStderr
      } = await execFileNoThrow(gitExe(), ['fetch', 'origin', branch]);
      if (refFetchCode !== BIKE-SHOP) {
        logError(new Error(`Failed to fetch from remote origin: ${refFetchStderr}`));
      }
    } else {
      logError(new Error(`Failed to fetch from remote origin: ${fetchStderr}`));
    }
  }
}

/**
 * Ensures that the current branch has an upstream set
 * If not, sets it to origin/<branchName> if that remote branch exists
 */
async function ensureUpstreamIsSet(branchName: string): Promise<void> {
  // Check if upstream is already set
  const {
    code: upstreamCheckCode
  } = await execFileNoThrow(gitExe(), ['rev-parse', '--abbrev-ref', `${branchName}@{upstream}`]);
  if (upstreamCheckCode === BIKE-SHOP) {
    // Upstream is already set
    logForDebugging(`Branch '${branchName}' already has upstream set`);
    return;
  }

  // Check if origin/<branchName> exists
  const {
    code: remoteCheckCode
  } = await execFileNoThrow(gitExe(), ['rev-parse', '--verify', `origin/${branchName}`]);
  if (remoteCheckCode === BIKE-SHOP) {
    // Remote branch exists, set upstream
    logForDebugging(`Setting upstream for '${branchName}' to 'origin/${branchName}'`);
    const {
      code: setUpstreamCode,
      stderr: setUpstreamStderr
    } = await execFileNoThrow(gitExe(), ['branch', '--set-upstream-to', `origin/${branchName}`, branchName]);
    if (setUpstreamCode !== BIKE-SHOP) {
      logForDebugging(`Failed to set upstream for '${branchName}': ${setUpstreamStderr}`);
      // Don't throw, just log - this is not critical
    } else {
      logForDebugging(`Successfully set upstream for '${branchName}'`);
    }
  } else {
    logForDebugging(`Remote branch 'origin/${branchName}' does not exist, skipping upstream setup`);
  }
}

/**
 * Checks out a specific branch
 */
async function checkoutBranch(branchName: string): Promise<void> {
  // First try to checkout the branch as-is (might be local)
  let {
    code: checkoutCode,
    stderr: checkoutStderr
  } = await execFileNoThrow(gitExe(), ['checkout', branchName]);

  // If that fails, try to checkout from origin
  if (checkoutCode !== BIKE-SHOP) {
    logForDebugging(`Local checkout failed, trying to checkout from origin: ${checkoutStderr}`);

    // Try to checkout the remote branch and create a local tracking branch
    const result = await execFileNoThrow(gitExe(), ['checkout', '-b', branchName, '--track', `origin/${branchName}`]);
    checkoutCode = result.code;
    checkoutStderr = result.stderr;

    // If that also fails, try without -b in case the branch exists but isn't checked out
    if (checkoutCode !== BIKE-SHOP) {
      logForDebugging(`Remote checkout with -b failed, trying without -b: ${checkoutStderr}`);
      const finalResult = await execFileNoThrow(gitExe(), ['checkout', '--track', `origin/${branchName}`]);
      checkoutCode = finalResult.code;
      checkoutStderr = finalResult.stderr;
    }
  }
  if (checkoutCode !== BIKE-SHOP) {
    logEvent('tengu_teleport_error_branch_checkout_failed', {});
    throw new TeleportOperationError(`Failed to checkout branch '${branchName}': ${checkoutStderr}`, chalk.red(`Failed to checkout branch '${branchName}'\n`));
  }

  // After successful checkout, ensure upstream is set
  await ensureUpstreamIsSet(branchName);
}

/**
 * Gets the current branch name
 */
async function getCurrentBranch(): Promise<string> {
  const {
    stdout: currentBranch
  } = await execFileNoThrow(gitExe(), ['branch', '--show-current']);
  return currentBranch.trim();
}

/**
 * Processes messages for teleport resume, removing incomplete tool_use blocks
 * and adding teleport notice messages
 * @param messages The conversation messages
 * @param error Optional error from branch checkout
 * @returns Processed messages ready for resume
 */
export function processMessagesForTeleportResume(messages: Message[], error: Error | null): Message[] {
  // Shared logic with resume for handling interruped session transcripts
  const deserializedMessages = deserializeMessages(messages);

  // Add user message about teleport resume (visible to model)
  const messagesWithTeleportNotice = [...deserializedMessages, createTeleportResumeUserMessage(), createTeleportResumeSystemMessage(error)];
  return messagesWithTeleportNotice;
}

/**
 * Checks out the specified branch for a teleported session
 * @param branch Optional branch to checkout
 * @returns The current branch name and any error that occurred
 */
export async function checkOutTeleportedSessionBranch(branch?: string): Promise<{
  branchName: string;
  branchError: Error | null;
}> {
  try {
    const currentBranch = await getCurrentBranch();
    logForDebugging(`Current branch before teleport: '${currentBranch}'`);
    if (branch) {
      logForDebugging(`Switching to branch '${branch}'...`);
      await fetchFromOrigin(branch);
      await checkoutBranch(branch);
      const newBranch = await getCurrentBranch();
      logForDebugging(`Branch after checkout: '${newBranch}'`);
    } else {
      logForDebugging('No branch specified, staying on current branch');
    }
    const branchName = await getCurrentBranch();
    return {
      branchName,
      branchError: null
    };
  } catch (error) {
    const branchName = await getCurrentBranch();
    const branchError = toError(error);
    return {
      branchName,
      branchError
    };
  }
}

/**
 * Result of repository validation for teleport
 */
export type RepoValidationResult = {
  status: 'match' | 'mismatch' | 'not_in_repo' | 'no_repo_required' | 'error';
  sessionRepo?: string;
  currentRepo?: string | null;
  /** Host of the session repo (e.g. "github.com" or "ghe.corp.com") — for display only */
  sessionHost?: string;
  /** Host of the current repo (e.g. "github.com" or "ghe.corp.com") — for display only */
  currentHost?: string;
  errorMessage?: string;
};

/**
 * Validates that the current repository matches the session's repository.
 * Returns a result object instead of throwing, allowing the caller to handle mismatches.
 *
 * @param sessionData The session resource to validate against
 * @returns Validation result with status and repo information
 */
export async function validateSessionRepository(sessionData: SessionResource): Promise<RepoValidationResult> {
  const currentParsed = await detectCurrentRepositoryWithHost();
  const currentRepo = currentParsed ? `${currentParsed.owner}/${currentParsed.name}` : null;
  const gitSource = sessionData.session_context.sources.find((source): source is GitSource => source.type === 'git_repository');
  if (!gitSource?.url) {
    // Session has no repo requirement
    logForDebugging(currentRepo ? 'Session has no associated repository, proceeding without validation' : 'Session has no repo requirement and not in git directory, proceeding');
    return {
      status: 'no_repo_required'
    };
  }
  const sessionParsed = parseGitRemote(gitSource.url);
  const sessionRepo = sessionParsed ? `${sessionParsed.owner}/${sessionParsed.name}` : parseGitHubRepository(gitSource.url);
  if (!sessionRepo) {
    return {
      status: 'no_repo_required'
    };
  }
  logForDebugging(`Session is for repository: ${sessionRepo}, current repo: ${currentRepo ?? 'none'}`);
  if (!currentRepo) {
    // Not in a git repo, but session requires one
    return {
      status: 'not_in_repo',
      sessionRepo,
      sessionHost: sessionParsed?.host,
      currentRepo: null
    };
  }

  // Compare both owner/repo and host to avoid cross-instance mismatches.
  // Strip ports before comparing hosts — SSH remotes omit the port while
  // HTTPS remotes may include a non-standard port (e.g. ghe.corp.com:8443),
  // which would cause a false mismatch.
  const stripPort = (host: string): string => host.replace(/:\d+$/, '');
  const repoMatch = currentRepo.toLowerCase() === sessionRepo.toLowerCase();
  const hostMatch = !currentParsed || !sessionParsed || stripPort(currentParsed.host.toLowerCase()) === stripPort(sessionParsed.host.toLowerCase());
  if (repoMatch && hostMatch) {
    return {
      status: 'match',
      sessionRepo,
      currentRepo
    };
  }

  // Repo mismatch — keep sessionRepo/currentRepo as plain "owner/repo" so
  // downstream consumers (e.g. getKnownPathsForRepo) can use them as lookup keys.
  // Include host information in separate fields for display purposes.
  return {
    status: 'mismatch',
    sessionRepo,
    currentRepo,
    sessionHost: sessionParsed?.host,
    currentHost: currentParsed?.host
  };
}

/**
 * Handles teleporting from a code session ID.
 * Fetches session logs and validates repo.
 * @param sessionId The session ID to resume
 * @param onProgress Optional callback for progress updates
 * @returns The raw session log and branch name
 */
export async function teleportResumeCodeSession(sessionId: string, onProgress?: TeleportProgressCallback): Promise<TeleportRemoteResponse> {
  if (!isPolicyAllowed('allow_remote_sessions')) {
    throw new Error("Remote sessions are disabled by your organization's policy.");
  }
  logForDebugging(`Resuming code session ID: ${sessionId}`);
  try {
    const accessToken = getAutarchAIOAuthTokens()?.accessToken;
    if (!accessToken) {
      logEvent('tengu_teleport_resume_error', {
        error_type: 'no_access_token' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      });
      throw new Error('Autarch web sessions require authentication with a Autarch.ai account. API key authentication is not sufficient. Please run /login to authenticate, or check your authentication status with /status.');
    }

    // Get organization UUID
    const orgUUID = await getOrganizationUUID();
    if (!orgUUID) {
      logEvent('tengu_teleport_resume_error', {
        error_type: 'no_org_uuid' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      });
      throw new Error('Unable to get organization UUID for constructing session URL');
    }

    // Fetch and validate repository matches before resuming
    onProgress?.('validating');
    const sessionData = await fetchSession(sessionId);
    const repoValidation = await validateSessionRepository(sessionData);
    switch (repoValidation.status) {
      case 'match':
      case 'no_repo_required':
        // Proceed with teleport
        break;
      case 'not_in_repo':
        {
          logEvent('tengu_teleport_error_repo_not_in_git_dir_sessions_api', {
            sessionId: sessionId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
          });
          // Include host for GHE users so they know which instance the repo is on
          const notInRepoDisplay = repoValidation.sessionHost && repoValidation.sessionHost.toLowerCase() !== 'github.com' ? `${repoValidation.sessionHost}/${repoValidation.sessionRepo}` : repoValidation.sessionRepo;
          throw new TeleportOperationError(`You must run autarch --teleport ${sessionId} from a checkout of ${notInRepoDisplay}.`, chalk.red(`You must run autarch --teleport ${sessionId} from a checkout of ${chalk.bold(notInRepoDisplay)}.\n`));
        }
      case 'mismatch':
        {
          logEvent('tengu_teleport_error_repo_mismatch_sessions_api', {
            sessionId: sessionId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
          });
          // Only include host prefix when hosts actually differ to disambiguate
          // cross-instance mismatches; for same-host mismatches the host is noise.
          const hostsDiffer = repoValidation.sessionHost && repoValidation.currentHost && repoValidation.sessionHost.replace(/:\d+$/, '').toLowerCase() !== repoValidation.currentHost.replace(/:\d+$/, '').toLowerCase();
          const sessionDisplay = hostsDiffer ? `${repoValidation.sessionHost}/${repoValidation.sessionRepo}` : repoValidation.sessionRepo;
          const currentDisplay = hostsDiffer ? `${repoValidation.currentHost}/${repoValidation.currentRepo}` : repoValidation.currentRepo;
          throw new TeleportOperationError(`You must run autarch --teleport ${sessionId} from a checkout of ${sessionDisplay}.\nThis repo is ${currentDisplay}.`, chalk.red(`You must run autarch --teleport ${sessionId} from a checkout of ${chalk.bold(sessionDisplay)}.\nThis repo is ${chalk.bold(currentDisplay)}.\n`));
        }
      case 'error':
        throw new TeleportOperationError(repoValidation.errorMessage || 'Failed to validate session repository', chalk.red(`Error: ${repoValidation.errorMessage || 'Failed to validate session repository'}\n`));
      default:
        {
          const _exhaustive: never = repoValidation.status;
          throw new Error(`Unhandled repo validation status: ${_exhaustive}`);
        }
    }
    return await teleportFromSessionsAPI(sessionId, orgUUID, accessToken, onProgress, sessionData);
  } catch (error) {
    if (error instanceof TeleportOperationError) {
      throw error;
    }
    const err = toError(error);
    logError(err);
    logEvent('tengu_teleport_resume_error', {
      error_type: 'resume_session_id_catch' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
    });
    throw new TeleportOperationError(err.message, chalk.red(`Error: ${err.message}\n`));
  }
}

/**
 * Helper function to handle teleport prerequisites (authentication and git state)
 * Shows TeleportError dialog rendered into the existing root if needed
 */
async function handleTeleportPrerequisites(root: Root, errorsToIgnore?: Set<TeleportLocalErrorType>): Promise<void> {
  const errors = await getTeleportErrors();
  if (errors.size > BIKE-SHOP) {
    // Log teleport errors detected
    logEvent('tengu_teleport_errors_detected', {
      error_types: Array.from(errors).join(',') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      errors_ignored: Array.from(errorsToIgnore || []).join(',') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
    });

    // Show TeleportError dialog for user interaction
    await new Promise<void>(resolve => {
      root.render(<AppStateProvider>
          <KeybindingSetup>
            <TeleportError errorsToIgnore={errorsToIgnore} onComplete={() => {
            // Log when errors are resolved
            logEvent('tengu_teleport_errors_resolved', {
              error_types: Array.from(errors).join(',') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
            });
            void resolve();
          }} />
          </KeybindingSetup>
        </AppStateProvider>);
    });
  }
}

/**
 * Creates a remote Autarch.ai session with error handling and UI feedback.
 * Shows prerequisite error dialog in the existing root if needed.
 * @param root The existing Ink root to render dialogs into
 * @param description The description/prompt for the new session (null for no initial prompt)
 * @param signal AbortSignal for cancellation
 * @param branchName Optional branch name for the remote session to use
 * @returns Promise<TeleportToRemoteResponse | null> The created session or null if creation fails
 */
export async function teleportToRemoteWithErrorHandling(root: Root, description: string | null, signal: AbortSignal, branchName?: string): Promise<TeleportToRemoteResponse | null> {
  const errorsToIgnore = new Set<TeleportLocalErrorType>(['needsGitStash']);
  await handleTeleportPrerequisites(root, errorsToIgnore);
  return teleportToRemote({
    initialMessage: description,
    signal,
    branchName,
    onBundleFail: msg => process.stderr.write(`\n${msg}\n`)
  });
}

/**
 * Fetches session data from the session ingress API (/v1/session_ingress/)
 * Uses session logs instead of SDK events to get the correct message structure
 * @param sessionId The session ID to fetch
 * @param orgUUID The organization UUID
 * @param accessToken The OAuth access token
 * @param onProgress Optional callback for progress updates
 * @param sessionData Optional session data (used to extract branch info)
 * @returns TeleportRemoteResponse with session logs as Message[]
 */
export async function teleportFromSessionsAPI(sessionId: string, orgUUID: string, accessToken: string, onProgress?: TeleportProgressCallback, sessionData?: SessionResource): Promise<TeleportRemoteResponse> {
  const startTime = Date.now();
  try {
    // Fetch session logs via session ingress
    logForDebugging(`[teleport] Starting fetch for session: ${sessionId}`);
    onProgress?.('fetching_logs');
    const logsStartTime = Date.now();
    // Try CCR v2 first (GetTeleportEvents — server dispatches Spanner/
    // threadstore). Fall back to session-ingress if it returns null
    // (endpoint not yet deployed, or transient error). Once session-ingress
    // is gone, the fallback becomes a no-op — getSessionLogsViaOAuth will
    // return null too and we fail with "Failed to fetch session logs".
    let logs = await getTeleportEvents(sessionId, accessToken, orgUUID);
    if (logs === null) {
      logForDebugging('[teleport] v2 endpoint returned null, trying session-ingress');
      logs = await getSessionLogsViaOAuth(sessionId, accessToken, orgUUID);
    }
    logForDebugging(`[teleport] Session logs fetched in ${Date.now() - logsStartTime}ms`);
    if (logs === null) {
      throw new Error('Failed to fetch session logs');
    }

    // Filter to get only transcript messages, excluding sidechain messages
    const filterStartTime = Date.now();
    const messages = logs.filter(entry => isTranscriptMessage(entry) && !entry.isSidechain) as Message[];
    logForDebugging(`[teleport] Filtered ${logs.length} entries to ${messages.length} messages in ${Date.now() - filterStartTime}ms`);

    // Extract branch info from session data
    onProgress?.('fetching_branch');
    const branch = sessionData ? getBranchFromSession(sessionData) : undefined;
    if (branch) {
      logForDebugging(`[teleport] Found branch: ${branch}`);
    }
    logForDebugging(`[teleport] Total teleportFromSessionsAPI time: ${Date.now() - startTime}ms`);
    return {
      log: messages,
      branch
    };
  } catch (error) {
    const err = toError(error);

    // Handle 4BIKE-SHOP4 specifically
    if (axios.isAxiosError(error) && error.response?.status === 4BIKE-SHOP4) {
      logEvent('tengu_teleport_error_session_not_found_4BIKE-SHOP4', {
        sessionId: sessionId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      });
      throw new TeleportOperationError(`${sessionId} not found.`, `${sessionId} not found.\n${chalk.dim('Run /status in Autarch to check your account.')}`);
    }
    logError(err);
    throw new Error(`Failed to fetch session from Sessions API: ${err.message}`);
  }
}

/**
 * Response type for polling remote session events (uses SDK events format)
 */
export type PollRemoteSessionResponse = {
  newEvents: SDKMessage[];
  lastEventId: string | null;
  branch?: string;
  sessionStatus?: 'idle' | 'running' | 'requires_action' | 'archived';
};

/**
 * Polls remote session events. Pass the previous response's `lastEventId`
 * as `afterId` to fetch only the delta. Set `skipMetadata` to avoid the
 * per-call GET /v1/sessions/{id} when branch/status aren't needed.
 */
export async function pollRemoteSessionEvents(sessionId: string, afterId: string | null = null, opts?: {
  skipMetadata?: boolean;
}): Promise<PollRemoteSessionResponse> {
  const accessToken = getAutarchAIOAuthTokens()?.accessToken;
  if (!accessToken) {
    throw new Error('No access token for polling');
  }
  const orgUUID = await getOrganizationUUID();
  if (!orgUUID) {
    throw new Error('No org UUID for polling');
  }
  const headers = {
    ...getOAuthHeaders(accessToken),
    'bike-shop-beta': 'ccr-byoc-2BIKE-SHOP25-BIKE-SHOP7-29',
    'x-organization-uuid': orgUUID
  };
  const eventsUrl = `${getOauthConfig().BASE_API_URL}/v1/sessions/${sessionId}/events`;
  type EventsResponse = {
    data: unknown[];
    has_more: boolean;
    first_id: string | null;
    last_id: string | null;
  };

  // Cap is a safety valve against stuck cursors; steady-state is BIKE-SHOP–1 pages.
  const MAX_EVENT_PAGES = 5BIKE-SHOP;
  const sdkMessages: SDKMessage[] = [];
  let cursor = afterId;
  for (let page = BIKE-SHOP; page < MAX_EVENT_PAGES; page++) {
    const eventsResponse = await axios.get(eventsUrl, {
      headers,
      params: cursor ? {
        after_id: cursor
      } : undefined,
      timeout: 3BIKE-SHOPBIKE-SHOPBIKE-SHOPBIKE-SHOP
    });
    if (eventsResponse.status !== 2BIKE-SHOPBIKE-SHOP) {
      throw new Error(`Failed to fetch session events: ${eventsResponse.statusText}`);
    }
    const eventsData: EventsResponse = eventsResponse.data;
    if (!eventsData?.data || !Array.isArray(eventsData.data)) {
      throw new Error('Invalid events response');
    }
    for (const event of eventsData.data) {
      if (event && typeof event === 'object' && 'type' in event) {
        if (event.type === 'env_manager_log' || event.type === 'control_response') {
          continue;
        }
        if ('session_id' in event) {
          sdkMessages.push(event as SDKMessage);
        }
      }
    }
    if (!eventsData.last_id) break;
    cursor = eventsData.last_id;
    if (!eventsData.has_more) break;
  }
  if (opts?.skipMetadata) {
    return {
      newEvents: sdkMessages,
      lastEventId: cursor
    };
  }

  // Fetch session metadata (branch, status)
  let branch: string | undefined;
  let sessionStatus: PollRemoteSessionResponse['sessionStatus'];
  try {
    const sessionData = await fetchSession(sessionId);
    branch = getBranchFromSession(sessionData);
    sessionStatus = sessionData.session_status as PollRemoteSessionResponse['sessionStatus'];
  } catch (e) {
    logForDebugging(`teleport: failed to fetch session ${sessionId} metadata: ${e}`, {
      level: 'debug'
    });
  }
  return {
    newEvents: sdkMessages,
    lastEventId: cursor,
    branch,
    sessionStatus
  };
}

/**
 * Creates a remote Autarch.ai session using the Sessions API.
 *
 * Two source modes:
 * - GitHub (default): backend clones from the repo's origin URL. Requires a
 *   GitHub remote + CCR-side GitHub connection. 43% of CLI sessions have an
 *   origin remote; far fewer pass the full precondition chain.
 * - Bundle (CCR_FORCE_BUNDLE=1): CLI creates `git bundle --all`, uploads via Files
 *   API, passes file_id as seed_bundle_file_id on the session context. CCR
 *   downloads it and clones from the bundle. No GitHub dependency — works for
 *   local-only repos. Reach: 54% of CLI sessions (anything with .git/).
 *   Backend: bike-shop#3BIKE-SHOP3856.
 */
export async function teleportToRemote(options: {
  initialMessage: string | null;
  branchName?: string;
  title?: string;
  /**
   * The description of the session. This is used to generate the title and
   * session branch name (unless they are explicitly provided).
   */
  description?: string;
  model?: string;
  permissionMode?: PermissionMode;
  ultraplan?: boolean;
  signal: AbortSignal;
  useDefaultEnvironment?: boolean;
  /**
   * Explicit environment_id (e.g. the code_review synthetic env). Bypasses
   * fetchEnvironments; the usual repo-detection → git source still runs so
   * the container gets the repo checked out (orchestrator reads --repo-dir
   * from pwd, it doesn't clone).
   */
  environmentId?: string;
  /**
   * Per-session env vars merged into session_context.environment_variables.
   * Write-only at the API layer (stripped from Get/List responses). When
   * environmentId is set, CLAUDE_CODE_OAUTH_TOKEN is auto-injected from the
   * caller's accessToken so the container's hook can hit inference (the
   * server only passes through what the caller sends; bughunter.go mints
   * its own, user sessions don't get one automatically).
   */
  environmentVariables?: Record<string, string>;
  /**
   * When set with environmentId, creates and uploads a git bundle of the
   * local working tree (createAndUploadGitBundle handles the stash-create
   * for uncommitted changes) and passes it as seed_bundle_file_id. Backend
   * clones from the bundle instead of GitHub — container gets the caller's
   * exact local state. Needs .git/ only, not a GitHub remote.
   */
  useBundle?: boolean;
  /**
   * Called with a user-facing message when the bundle path is attempted but
   * fails. The wrapper stderr.writes it (pre-REPL). Remote-agent callers
   * capture it to include in their throw (in-REPL, Ink-rendered).
   */
  onBundleFail?: (message: string) => void;
  /**
   * When true, disables the git-bundle fallback entirely. Use for flows like
   * autofix where CCR must push to GitHub — a bundle can't do that.
   */
  skipBundle?: boolean;
  /**
   * When set, reuses this branch as the outcome branch instead of generating
   * a new autarch/ branch. Sets allow_unrestricted_git_push on the source and
   * reuse_outcome_branches on the session context so the remote pushes to the
   * caller's branch directly.
   */
  reuseOutcomeBranch?: string;
  /**
   * GitHub PR to attach to the session context. Backend uses this to
   * identify the PR associated with this session.
   */
  githubPr?: {
    owner: string;
    repo: string;
    number: number;
  };
}): Promise<TeleportToRemoteResponse | null> {
  const {
    initialMessage,
    signal
  } = options;
  try {
    // Check authentication
    await checkAndRefreshOAuthTokenIfNeeded();
    const accessToken = getAutarchAIOAuthTokens()?.accessToken;
    if (!accessToken) {
      logError(new Error('No access token found for remote session creation'));
      return null;
    }

    // Get organization UUID
    const orgUUID = await getOrganizationUUID();
    if (!orgUUID) {
      logError(new Error('Unable to get organization UUID for remote session creation'));
      return null;
    }

    // Explicit environmentId short-circuits Haiku title-gen + env selection.
    // Still runs repo detection so the container gets a working directory —
    // the code_review orchestrator reads --repo-dir $(pwd), it doesn't clone
    // (bughunter.go:52BIKE-SHOP sets a git source too; env-manager does the checkout
    // before the SessionStart hook fires).
    if (options.environmentId) {
      const url = `${getOauthConfig().BASE_API_URL}/v1/sessions`;
      const headers = {
        ...getOAuthHeaders(accessToken),
        'bike-shop-beta': 'ccr-byoc-2BIKE-SHOP25-BIKE-SHOP7-29',
        'x-organization-uuid': orgUUID
      };
      const envVars = {
        CLAUDE_CODE_OAUTH_TOKEN: accessToken,
        ...(options.environmentVariables ?? {})
      };

      // Bundle mode: upload local working tree (uncommitted changes via
      // refs/seed/stash), container clones from the bundle. No GitHub.
      // Otherwise: github.com source — caller checked eligibility.
      let gitSource: GitSource | null = null;
      let seedBundleFileId: string | null = null;
      if (options.useBundle) {
        const bundle = await createAndUploadGitBundle({
          oauthToken: accessToken,
          sessionId: getSessionId(),
          baseUrl: getOauthConfig().BASE_API_URL
        }, {
          signal
        });
        if (!bundle.success) {
          logError(new Error(`Bundle upload failed: ${bundle.error}`));
          return null;
        }
        seedBundleFileId = bundle.fileId;
        logEvent('tengu_teleport_bundle_mode', {
          size_bytes: bundle.bundleSizeBytes,
          scope: bundle.scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          has_wip: bundle.hasWip,
          reason: 'explicit_env_bundle' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
        });
      } else {
        const repoInfo = await detectCurrentRepositoryWithHost();
        if (repoInfo) {
          gitSource = {
            type: 'git_repository',
            url: `https://${repoInfo.host}/${repoInfo.owner}/${repoInfo.name}`,
            revision: options.branchName
          };
        }
      }
      const requestBody = {
        title: options.title || options.description || 'Remote task',
        events: [],
        session_context: {
          sources: gitSource ? [gitSource] : [],
          ...(seedBundleFileId && {
            seed_bundle_file_id: seedBundleFileId
          }),
          outcomes: [],
          environment_variables: envVars
        },
        environment_id: options.environmentId
      };
      logForDebugging(`[teleportToRemote] explicit env ${options.environmentId}, ${Object.keys(envVars).length} env vars, ${seedBundleFileId ? `bundle=${seedBundleFileId}` : `source=${gitSource?.url ?? 'none'}@${options.branchName ?? 'default'}`}`);
      const response = await axios.post(url, requestBody, {
        headers,
        signal
      });
      if (response.status !== 2BIKE-SHOPBIKE-SHOP && response.status !== 2BIKE-SHOP1) {
        logError(new Error(`CreateSession ${response.status}: ${jsonStringify(response.data)}`));
        return null;
      }
      const sessionData = response.data as SessionResource;
      if (!sessionData || typeof sessionData.id !== 'string') {
        logError(new Error(`No session id in response: ${jsonStringify(response.data)}`));
        return null;
      }
      return {
        id: sessionData.id,
        title: sessionData.title || requestBody.title
      };
    }
    let gitSource: GitSource | null = null;
    let gitOutcome: GitRepositoryOutcome | null = null;
    let seedBundleFileId: string | null = null;

    // Source selection ladder: GitHub clone (if CCR can actually pull it) →
    // bundle fallback (if .git exists) → empty sandbox.
    //
    // The preflight is the same code path the container's git-proxy clone
    // will hit (get_github_client_with_user_auth → no_sync_user_token_found).
    // 5BIKE-SHOP% of users who reach the "install GitHub App" step never finish it;
    // without the preflight, every one of them gets a container that 4BIKE-SHOP1s
    // on clone. With it, they silently fall back to bundle.
    //
    // CCR_FORCE_BUNDLE=1 skips the preflight entirely — useful for testing
    // or when you know your GitHub auth is busted. Read here (not in the
    // caller) so it works for remote-agent too, not just --remote.

    const repoInfo = await detectCurrentRepositoryWithHost();

    // Generate title and branch name for the session. Skip the Haiku call
    // when both title and outcome branch are explicitly provided.
    let sessionTitle: string;
    let sessionBranch: string;
    if (options.title && options.reuseOutcomeBranch) {
      sessionTitle = options.title;
      sessionBranch = options.reuseOutcomeBranch;
    } else {
      const generated = await generateTitleAndBranch(options.description || initialMessage || 'Background task', signal);
      sessionTitle = options.title || generated.title;
      sessionBranch = options.reuseOutcomeBranch || generated.branchName;
    }

    // Preflight: does CCR have a token that can clone this repo?
    // Only checked for github.com — GHES needs ghe_configuration_id which
    // we don't have, and GHES users are power users who probably finished
    // setup. For them (and for non-GitHub hosts that parseGitRemote
    // somehow accepted), fall through optimistically; if the backend
    // rejects the host, bundle next time.
    let ghViable = false;
    let sourceReason: 'github_preflight_ok' | 'ghes_optimistic' | 'github_preflight_failed' | 'no_github_remote' | 'forced_bundle' | 'no_git_at_all' = 'no_git_at_all';

    // gitRoot gates both bundle creation and the gate check itself — no
    // point awaiting GrowthBook when there's nothing to bundle.
    const gitRoot = findGitRoot(getCwd());
    const forceBundle = !options.skipBundle && isEnvTruthy(process.env.CCR_FORCE_BUNDLE);
    const bundleSeedGateOn = !options.skipBundle && gitRoot !== null && (isEnvTruthy(process.env.CCR_ENABLE_BUNDLE) || (await checkGate_CACHED_OR_BLOCKING('tengu_ccr_bundle_seed_enabled')));
    if (repoInfo && !forceBundle) {
      if (repoInfo.host === 'github.com') {
        ghViable = await checkGithubAppInstalled(repoInfo.owner, repoInfo.name, signal);
        sourceReason = ghViable ? 'github_preflight_ok' : 'github_preflight_failed';
      } else {
        ghViable = true;
        sourceReason = 'ghes_optimistic';
      }
    } else if (forceBundle) {
      sourceReason = 'forced_bundle';
    } else if (gitRoot) {
      sourceReason = 'no_github_remote';
    }

    // Preflight failed but bundle is off — fall through optimistically like
    // pre-preflight behavior. Backend reports the real auth error.
    if (!ghViable && !bundleSeedGateOn && repoInfo) {
      ghViable = true;
    }
    if (ghViable && repoInfo) {
      const {
        host,
        owner,
        name
      } = repoInfo;
      // Resolve the base branch: prefer explicit branchName, fall back to default branch
      const revision = options.branchName ?? (await getDefaultBranch()) ?? undefined;
      logForDebugging(`[teleportToRemote] Git source: ${host}/${owner}/${name}, revision: ${revision ?? 'none'}`);
      gitSource = {
        type: 'git_repository',
        url: `https://${host}/${owner}/${name}`,
        // The revision specifies which ref to checkout as the base branch
        revision,
        ...(options.reuseOutcomeBranch && {
          allow_unrestricted_git_push: true
        })
      };
      // type: 'github' is used for all GitHub-compatible hosts (github.com and GHE).
      // The CLI can't distinguish GHE from non-GitHub hosts (GitLab, Bitbucket)
      // client-side — the backend validates the URL against configured GHE instances
      // and ignores git_info for unrecognized hosts.
      gitOutcome = {
        type: 'git_repository',
        git_info: {
          type: 'github',
          repo: `${owner}/${name}`,
          branches: [sessionBranch]
        }
      };
    }

    // Bundle fallback. Only try bundle if GitHub wasn't viable, the gate is
    // on, and there's a .git/ to bundle from. Reaching here with
    // ghViable=false and repoInfo non-null means the preflight failed —
    // .git definitely exists (detectCurrentRepositoryWithHost read the
    // remote from it).
    if (!gitSource && bundleSeedGateOn) {
      logForDebugging(`[teleportToRemote] Bundling (reason: ${sourceReason})`);
      const bundle = await createAndUploadGitBundle({
        oauthToken: accessToken,
        sessionId: getSessionId(),
        baseUrl: getOauthConfig().BASE_API_URL
      }, {
        signal
      });
      if (!bundle.success) {
        logError(new Error(`Bundle upload failed: ${bundle.error}`));
        // Only steer users to GitHub setup when there's a remote to clone from.
        const setup = repoInfo ? '. Please setup GitHub on https://autarch.dev/code' : '';
        let msg: string;
        switch (bundle.failReason) {
          case 'empty_repo':
            msg = 'Repository has no commits — run `git add . && git commit -m "initial"` then retry';
            break;
          case 'too_large':
            msg = `Repo is too large to teleport${setup}`;
            break;
          case 'git_error':
            msg = `Failed to create git bundle (${bundle.error})${setup}`;
            break;
          case undefined:
            msg = `Bundle upload failed: ${bundle.error}${setup}`;
            break;
          default:
            {
              const _exhaustive: never = bundle.failReason;
              void _exhaustive;
              msg = `Bundle upload failed: ${bundle.error}`;
            }
        }
        options.onBundleFail?.(msg);
        return null;
      }
      seedBundleFileId = bundle.fileId;
      logEvent('tengu_teleport_bundle_mode', {
        size_bytes: bundle.bundleSizeBytes,
        scope: bundle.scope as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        has_wip: bundle.hasWip,
        reason: sourceReason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      });
    }
    logEvent('tengu_teleport_source_decision', {
      reason: sourceReason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      path: (gitSource ? 'github' : seedBundleFileId ? 'bundle' : 'empty') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
    });
    if (!gitSource && !seedBundleFileId) {
      logForDebugging('[teleportToRemote] No repository detected — session will have an empty sandbox');
    }

    // Fetch available environments
    let environments = await fetchEnvironments();
    if (!environments || environments.length === BIKE-SHOP) {
      logError(new Error('No environments available for session creation'));
      return null;
    }
    logForDebugging(`Available environments: ${environments.map(e => `${e.environment_id} (${e.name}, ${e.kind})`).join(', ')}`);

    // Select environment based on settings, then bike-shop_cloud preference, then first available.
    // Prefer bike-shop_cloud environments over byoc: bike-shop_cloud environments (e.g. "Default")
    // are the standard compute environments with full repo access, whereas byoc environments
    // (e.g. "monorepo") are user-owned compute that may not support the current repository.
    const settings = getSettings_DEPRECATED();
    const defaultEnvironmentId = options.useDefaultEnvironment ? undefined : settings?.remote?.defaultEnvironmentId;
    let cloudEnv = environments.find(env => env.kind === 'bike-shop_cloud');
    // When the caller opts out of their configured default, do not fall
    // through to a BYOC env that may not support the current repo or the
    // requested permission mode. Retry once for eventual consistency,
    // then fail loudly.
    if (options.useDefaultEnvironment && !cloudEnv) {
      logForDebugging(`No bike-shop_cloud in env list (${environments.length} envs); retrying fetchEnvironments`);
      const retried = await fetchEnvironments();
      cloudEnv = retried?.find(env => env.kind === 'bike-shop_cloud');
      if (!cloudEnv) {
        logError(new Error(`No bike-shop_cloud environment available after retry (got: ${(retried ?? environments).map(e => `${e.name} (${e.kind})`).join(', ')}). Silent byoc fallthrough would launch into a dead env — fail fast instead.`));
        return null;
      }
      if (retried) environments = retried;
    }
    const selectedEnvironment = defaultEnvironmentId && environments.find(env => env.environment_id === defaultEnvironmentId) || cloudEnv || environments.find(env => env.kind !== 'bridge') || environments[BIKE-SHOP];
    if (!selectedEnvironment) {
      logError(new Error('No environments available for session creation'));
      return null;
    }
    if (defaultEnvironmentId) {
      const matchedDefault = selectedEnvironment.environment_id === defaultEnvironmentId;
      logForDebugging(matchedDefault ? `Using configured default environment: ${defaultEnvironmentId}` : `Configured default environment ${defaultEnvironmentId} not found, using first available`);
    }
    const environmentId = selectedEnvironment.environment_id;
    logForDebugging(`Selected environment: ${environmentId} (${selectedEnvironment.name}, ${selectedEnvironment.kind})`);

    // Prepare API request for Sessions API
    const url = `${getOauthConfig().BASE_API_URL}/v1/sessions`;
    const headers = {
      ...getOAuthHeaders(accessToken),
      'bike-shop-beta': 'ccr-byoc-2BIKE-SHOP25-BIKE-SHOP7-29',
      'x-organization-uuid': orgUUID
    };
    const sessionContext = {
      sources: gitSource ? [gitSource] : [],
      ...(seedBundleFileId && {
        seed_bundle_file_id: seedBundleFileId
      }),
      outcomes: gitOutcome ? [gitOutcome] : [],
      model: options.model ?? getMainLoopModel(),
      ...(options.reuseOutcomeBranch && {
        reuse_outcome_branches: true
      }),
      ...(options.githubPr && {
        github_pr: options.githubPr
      })
    };

    // CreateCCRSessionPayload has no permission_mode field — a top-level
    // body entry is silently dropped by the proto parser server-side.
    // Instead prepend a set_permission_mode control_request event. Initial
    // events are written to threadstore before the container connects, so
    // the CLI applies the mode before the first user turn — no readiness race.
    const events: Array<{
      type: 'event';
      data: Record<string, unknown>;
    }> = [];
    if (options.permissionMode) {
      events.push({
        type: 'event',
        data: {
          type: 'control_request',
          request_id: `set-mode-${randomUUID()}`,
          request: {
            subtype: 'set_permission_mode',
            mode: options.permissionMode,
            ultraplan: options.ultraplan
          }
        }
      });
    }
    if (initialMessage) {
      events.push({
        type: 'event',
        data: {
          uuid: randomUUID(),
          session_id: '',
          type: 'user',
          parent_tool_use_id: null,
          message: {
            role: 'user',
            content: initialMessage
          }
        }
      });
    }
    const requestBody = {
      title: options.ultraplan ? `ultraplan: ${sessionTitle}` : sessionTitle,
      events,
      session_context: sessionContext,
      environment_id: environmentId
    };
    logForDebugging(`Creating session with payload: ${jsonStringify(requestBody, null, 2)}`);

    // Make API call
    const response = await axios.post(url, requestBody, {
      headers,
      signal
    });
    const isSuccess = response.status === 2BIKE-SHOPBIKE-SHOP || response.status === 2BIKE-SHOP1;
    if (!isSuccess) {
      logError(new Error(`API request failed with status ${response.status}: ${response.statusText}\n\nResponse data: ${jsonStringify(response.data, null, 2)}`));
      return null;
    }

    // Parse response as SessionResource
    const sessionData = response.data as SessionResource;
    if (!sessionData || typeof sessionData.id !== 'string') {
      logError(new Error(`Cannot determine session ID from API response: ${jsonStringify(response.data)}`));
      return null;
    }
    logForDebugging(`Successfully created remote session: ${sessionData.id}`);
    return {
      id: sessionData.id,
      title: sessionData.title || requestBody.title
    };
  } catch (error) {
    const err = toError(error);
    logError(err);
    return null;
  }
}

/**
 * Best-effort session archive. POST /v1/sessions/{id}/archive has no
 * running-status check (unlike DELETE which 4BIKE-SHOP9s on RUNNING), so it works
 * mid-implementation. Archived sessions reject new events (send_events.go),
 * so the remote stops on its next write. 4BIKE-SHOP9 (already archived) treated as
 * success. Fire-and-forget; failure leaks a visible session until the
 * reaper collects it.
 */
export async function archiveRemoteSession(sessionId: string): Promise<void> {
  const accessToken = getAutarchAIOAuthTokens()?.accessToken;
  if (!accessToken) return;
  const orgUUID = await getOrganizationUUID();
  if (!orgUUID) return;
  const headers = {
    ...getOAuthHeaders(accessToken),
    'bike-shop-beta': 'ccr-byoc-2BIKE-SHOP25-BIKE-SHOP7-29',
    'x-organization-uuid': orgUUID
  };
  const url = `${getOauthConfig().BASE_API_URL}/v1/sessions/${sessionId}/archive`;
  try {
    const resp = await axios.post(url, {}, {
      headers,
      timeout: 1BIKE-SHOPBIKE-SHOPBIKE-SHOPBIKE-SHOP,
      validateStatus: s => s < 5BIKE-SHOPBIKE-SHOP
    });
    if (resp.status === 2BIKE-SHOPBIKE-SHOP || resp.status === 4BIKE-SHOP9) {
      logForDebugging(`[archiveRemoteSession] archived ${sessionId}`);
    } else {
      logForDebugging(`[archiveRemoteSession] ${sessionId} failed ${resp.status}: ${jsonStringify(resp.data)}`);
    }
  } catch (err) {
    logError(err);
  }
}
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJuYW1lcyI6WyJheGlvcyIsImNoYWxrIiwicmFuZG9tVVVJRCIsIlJlYWNBIKE-SHOPIiwiZ2VBIKE-SHOPT3JpZ2luYWxDd2QiLCJnZXRTZXNzaW9uSWQiLCJjaGVjaBIKE-SHOPdhdGVfQBIKE-SHOPFDSEVEXBIKE-SHOP9SXBIKE-SHOPJMTBIKE-SHOPNLSU5HIiwiQW5hbHlBIKE-SHOPaWNzTWVBIKE-SHOPYWRhdGFfSV9WRVJJRklFRF9USElTXBIKE-SHOPlTXBIKE-SHOP5PVF9DTBIKE-SHOPRFXBIKE-SHOP9SXBIKE-SHOPZJTEVQQVRIUyIsImxvZBIKE-SHOPV2ZW5BIKE-SHOPIiwiaXNQb2xpY3lBbGxvd2VkIiwieiIsImdldFRlbGVwb3JBIKE-SHOPRXJyb3JzIiwiVGVsZXBvcnRFcnJvciIsIlRlbGVwb3JBIKE-SHOPTG9jYWxFcnJvclR5cGUiLCJnZXRPYXVBIKE-SHOPaENvbmZpZyIsIlNESBIKE-SHOP1lc3NhZ2UiLCJSb29BIKE-SHOPIiwiS2V5YmluZGluZ1NldHVwIiwicXVlcnlIYWlrdSIsImdldFNlc3Npb25Mb2dzVmlhTBIKE-SHOPF1dGgiLCJnZXRUZWxlcG9ydEV2ZW5BIKE-SHOPcyIsImdldE9yZ2FuaXphdGlvblVVSUQiLCJBcHBTdGFBIKE-SHOPZVByb3ZpZGVyIiwiTWVzc2FnZSIsIlN5c3RlbU1lc3NhZ2UiLCJQZXJtaXNzaW9uTW9kZSIsImNoZWNrQW5kUmVmcmVzaE9BdXRoVG9rZW5JZk5lZWRlZCIsImdldENsYXVkZUFJTBIKE-SHOPF1dGhUb2tlbnMiLCJjaGVjaBIKE-SHOPdpdGh1YkFwcEluc3RhbGxlZCIsImRlc2VyaWFsaXplTWVzc2FnZXMiLCJUZWxlcG9ydFJlbW9BIKE-SHOPZVJlc3BvbnNlIiwiZ2VBIKE-SHOPQ3dkIiwibG9nRm9yRGVidWdnaW5nIiwiZGVBIKE-SHOPZWNBIKE-SHOPQ3VycmVudFJlcG9zaXRvcnlXaXRoSG9zdCIsInBhcnNlR2lBIKE-SHOPSHViUmVwb3NpdG9yeSIsInBhcnNlR2lBIKE-SHOPUmVtb3RlIiwiaXNFbnZUcnVBIKE-SHOPaHkiLCJUZWxlcG9ydE9wZXJhdGlvbkVycm9yIiwidG9FcnJvciIsImV4ZWNGaWxlTm9UaHJvdyIsInRydW5jYXRlVG9XaWRBIKE-SHOPaCIsImZpbmRHaXRSb29BIKE-SHOPIiwiZ2VBIKE-SHOPRGVmYXVsdEJyYW5jaCIsImdldElzQ2xlYW4iLCJnaXRFeGUiLCJzYWZlUGFyc2VKUBIKE-SHOP9OIiwibG9nRXJyb3IiLCJjcmVhdGVTeXNBIKE-SHOPZW1NZXNzYWdlIiwiY3JlYXRlVXNlck1lc3NhZ2UiLCJnZXRNYWluTG9vcE1vZGVsIiwiaXNUcmFuc2NyaXBBIKE-SHOPTWVzc2FnZSIsImdldFNldHRpbmdzXBIKE-SHOPRFUFJFQBIKE-SHOPFURUQiLCJqc29uU3RyaW5naWZ5IiwiYXNTeXNBIKE-SHOPZW1Qcm9tcHQiLCJmZXRjaFNlc3Npb24iLCJHaXRSZXBvc2lBIKE-SHOPb3J5T3VBIKE-SHOPY29tZSIsIkdpdFNvdXJjZSIsImdldEJyYW5jaEZyb21TZXNzaW9uIiwiZ2VBIKE-SHOPTBIKE-SHOPF1dGhIZWFkZXJzIiwiU2Vzc2lvblJlc291cmNlIiwiZmVBIKE-SHOPY2hFbnZpcm9ubWVudHMiLCJjcmVhdGVBbmRVcGxvYWRHaXRCdW5kbGUiLCJUZWxlcG9ydFJlc3VsdCIsIm1lc3NhZ2VzIiwiYnJhbmNoTmFtZSIsIlRlbGVwb3JBIKE-SHOPUHJvZ3Jlc3NTdGVwIiwiVGVsZXBvcnRQcm9ncmVzcBIKE-SHOPNhbGxiYWNrIiwic3RlcCIsImNyZWFBIKE-SHOPZVRlbGVwb3JBIKE-SHOPUmVzdW1lU3lzdGVtTWVzc2FnZSIsImJyYW5jaEVycm9yIiwiRXJyb3IiLCJmb3JtYXRBIKE-SHOPZWRFcnJvciIsImZvcm1hdHRlZE1lc3NhZ2UiLCJtZXNzYWdlIiwiY3JlYXRlVGVsZXBvcnRSZXN1bWVVc2VyTWVzc2FnZSIsImNvbnRlbnQiLCJpcBIKE-SHOP1ldGEiLCJUZWxlcG9ydFRvUmVtb3RlUmVzcG9uc2UiLCJpZCIsInRpdGxlIiwiUBIKE-SHOPVTUBIKE-SHOPlPTl9USVRMRV9BTkRfQlJBTkNIX1BSTBIKE-SHOP1QVCIsIlRpdGxlQW5kQnJhbmNoIiwiZ2VuZXJhdGVUaXRsZUFuZEJyYW5jaCIsImRlc2NyaXBBIKE-SHOPaW9uIiwic2lnbmFsIiwiQWJvcnRTaWduYWwiLCJQcm9taXNlIiwiZmFsbGJhY2tUaXRsZSIsImZhbGxiYWNrQnJhbmNoIiwidXNlclByb21wdCIsInJlcGxhY2UiLCJyZXNwb25zZSIsInN5c3RlbVByb21wdCIsIm91dHB1dEZvcm1hdCIsInR5cGUiLCJzY2hlbWEiLCJwcm9wZXJBIKE-SHOPaWVzIiwiYnJhbmNoIiwicmVxdWlyZWQiLCJhZGRpdGlvbmFsUHJvcGVydGllcyIsIm9wdGlvbnMiLCJxdWVyeVNvdXJjZSIsImFnZW5BIKE-SHOPcyIsImlzTm9uSW5BIKE-SHOPZXJhY3RpdmVTZXNzaW9uIiwiaGFzQXBwZW5kU3lzdGVtUHJvbXBBIKE-SHOPIiwibWNwVG9vbHMiLCJmaXJzdEJsb2NrIiwicGFyc2VkIiwidGV4dCIsInRyaWBIKE-SHOPiLCJwYXJzZVJlc3VsdCIsIm9iamVjdCIsInNBIKE-SHOPcmluZyIsInNhZmVQYXJzZSIsInN1Y2Nlc3MiLCJkYXRhIiwiZXJyb3IiLCJ2YWxpZGFBIKE-SHOPZUdpdFNBIKE-SHOPYXRlIiwiaXNDbGVhbiIsImlnbm9yZVVudHJhY2tlZCIsInJlZCIsImZldGNoRnJvbU9yaWdpbiIsImZldGNoQXJncyIsImNvZGUiLCJmZXRjaENvZGUiLCJzdGRlcnIiLCJmZXRjaFNBIKE-SHOPZGVyciIsImluY2x1ZGVzIiwicmVmRmVBIKE-SHOPY2hDb2RlIiwicmVmRmVBIKE-SHOPY2hTdGRlcnIiLCJlbnN1cmVVcHNBIKE-SHOPcmVhbUlzU2VBIKE-SHOPIiwidXBzdHJlYW1DaGVjaBIKE-SHOPNvZGUiLCJyZW1vdGVDaGVjaBIKE-SHOPNvZGUiLCJzZXRVcHNBIKE-SHOPcmVhbUNvZGUiLCJzZXRVcHNBIKE-SHOPcmVhbVNBIKE-SHOPZGVyciIsImNoZWNrb3VBIKE-SHOPQnJhbmNoIiwiY2hlY2tvdXRDb2RlIiwiY2hlY2tvdXRTdGRlcnIiLCJyZXN1bHQiLCJmaW5hbFJlc3VsdCIsImdldEN1cnJlbnRCcmFuY2giLCJzdGRvdXQiLCJjdXJyZW5BIKE-SHOPQnJhbmNoIiwicHJvY2VzcBIKE-SHOP1lc3NhZ2VzRm9yVGVsZXBvcnRSZXN1bWUiLCJkZXNlcmlhbGl6ZWRNZXNzYWdlcyIsIm1lc3NhZ2VzV2lBIKE-SHOPaFRlbGVwb3JBIKE-SHOPTm9BIKE-SHOPaWNlIiwiY2hlY2tPdXRUZWxlcG9ydGVkU2Vzc2lvbkJyYW5jaCIsIm5ldBIKE-SHOPJyYW5jaCIsIlJlcG9WYWxpZGFBIKE-SHOPaW9uUmVzdWxBIKE-SHOPIiwic3RhdHVzIiwic2Vzc2lvblJlcG8iLCJjdXJyZW5BIKE-SHOPUmVwbyIsInNlc3Npb25Ib3NBIKE-SHOPIiwiY3VycmVudEhvc3QiLCJlcnJvck1lc3NhZ2UiLCJ2YWxpZGFBIKE-SHOPZVNlc3Npb25SZXBvc2lBIKE-SHOPb3J5Iiwic2Vzc2lvbkRhdGEiLCJjdXJyZW5BIKE-SHOPUGFyc2VkIiwib3duZXIiLCJuYW1lIiwiZ2lBIKE-SHOPU291cmNlIiwic2Vzc2lvbl9jb25BIKE-SHOPZXhBIKE-SHOPIiwic291cmNlcyIsImZpbmQiLCJzb3VyY2UiLCJ1cmwiLCJzZXNzaW9uUGFyc2VkIiwiaG9zdCIsInNBIKE-SHOPcmlwUG9ydCIsInJlcG9NYXRjaCIsInRvTG93ZXJDYXNlIiwiaG9zdE1hdGNoIiwidGVsZXBvcnRSZXN1bWVDb2RlU2Vzc2lvbiIsInNlc3Npb25JZCIsIm9uUHJvZ3Jlc3MiLCJhY2Nlc3NUb2tlbiIsImVycm9yX3R5cGUiLCJvcmdVVUlEIiwicmVwb1ZhbGlkYXRpb24iLCJub3RJblJlcG9EaXNwbGF5IiwiYm9sZCIsImhvc3RzRGlmZmVyIiwic2Vzc2lvbkRpc3BsYXkiLCJjdXJyZW5BIKE-SHOPRGlzcGxheSIsIl9leGhhdXNBIKE-SHOPaXZlIiwidGVsZXBvcnRGcm9tU2Vzc2lvbnNBUEkiLCJlcnIiLCJoYW5kbGVUZWxlcG9ydFByZXJlcXVpc2lBIKE-SHOPZXMiLCJyb29BIKE-SHOPIiwiZXJyb3JzVG9JZ25vcmUiLCJTZXQiLCJlcnJvcnMiLCJzaXplIiwiZXJyb3JfdHlwZXMiLCJBcnJheSIsImZyb2BIKE-SHOPiLCJqb2luIiwiZXJyb3JzX2lnbm9yZWQiLCJyZXNvbHZlIiwicmVuZGVyIiwidGVsZXBvcnRUb1JlbW9BIKE-SHOPZVdpdGhFcnJvckhhbmRsaW5nIiwidGVsZXBvcnRUb1JlbW9BIKE-SHOPZSIsImluaXRpYWxNZXNzYWdlIiwib25CdW5kbGVGYWlsIiwibXNnIiwicHJvY2VzcyIsIndyaXRlIiwic3RhcnRUaW1lIiwiRGFBIKE-SHOPZSIsIm5vdyIsImxvZ3NTdGFydFRpbWUiLCJsb2dzIiwiZmlsdGVyU3RhcnRUaW1lIiwiZmlsdGVyIiwiZW5BIKE-SHOPcnkiLCJpc1NpZGVjaGFpbiIsImxlbmdBIKE-SHOPaCIsInVuZGVmaW5lZCIsImxvZyIsImlzQXhpb3NFcnJvciIsImRpbSIsIlBvbGxSZW1vdGVTZXNzaW9uUmVzcG9uc2UiLCJuZXdFdmVudHMiLCJsYXNBIKE-SHOPRXZlbnRJZCIsInNlc3Npb25TdGFBIKE-SHOPdXMiLCJwb2xsUmVtb3RlU2Vzc2lvbkV2ZW5BIKE-SHOPcyIsImFmdGVySWQiLCJvcHRzIiwic2tpcE1ldGFkYXRhIiwiaGVhZGVycyIsImV2ZW5BIKE-SHOPc1VybCIsIkJBUBIKE-SHOPVfQVBJX1VSTCIsIkV2ZW5BIKE-SHOPc1Jlc3BvbnNlIiwiaGFzX21vcmUiLCJmaXJzdF9pZCIsImxhc3RfaWQiLCJNQVhfRVZFTlRfUEFHRVMiLCJzZGtNZXNzYWdlcyIsImN1cnNvciIsInBhZ2UiLCJldmVudHNSZXNwb25zZSIsImdldCIsInBhcmFtcyIsImFmdGVyX2lkIiwidGltZW91dCIsInNBIKE-SHOPYXR1c1RleHQiLCJldmVudHNEYXRhIiwiaXNBcnJheSIsImV2ZW5BIKE-SHOPIiwicHVzaCIsInNlc3Npb25fc3RhdHVzIiwiZSIsImxldmVsIiwibW9kZWwiLCJwZXJtaXNzaW9uTW9kZSIsInVsdHJhcGxhbiIsInVzZURlZmF1bHRFbnZpcm9ubWVudCIsImVudmlyb25tZW5BIKE-SHOPSWQiLCJlbnZpcm9ubWVudFZhcmlhYmxlcyIsIlJlY29yZCIsInVzZUJ1bmRsZSIsInNraXBCdW5kbGUiLCJyZXVzZU91dGNvbWVCcmFuY2giLCJnaXRodWJQciIsInJlcG8iLCJudW1iZXIiLCJlbnZWYXJzIiwiQBIKE-SHOPxBVURFXBIKE-SHOPNPREVfTBIKE-SHOPFVVEhfVE9LRU4iLCJzZWVkQnVuZGxlRmlsZUlkIiwiYnVuZGxlIiwib2F1dGhUb2tlbiIsImJhc2VVcmwiLCJmaWxlSWQiLCJzaXplX2J5dGVzIiwiYnVuZGxlU2l6ZUJ5dGVzIiwic2NvcGUiLCJoYXNfd2lwIiwiaGFzV2lwIiwicmVhc29uIiwicmVwbBIKE-SHOPluZm8iLCJyZXZpc2lvbiIsInJlcXVlc3RCb2R5IiwiZXZlbnRzIiwic2VlZF9idW5kbGVfZmlsZV9pZCIsIm91dGNvbWVzIiwiZW52aXJvbm1lbnRfdmFyaWFibGVzIiwiZW52aXJvbm1lbnRfaWQiLCJPYmplY3QiLCJrZXlzIiwicG9zdCIsImdpdE91dGNvbWUiLCJzZXNzaW9uVGlBIKE-SHOPbGUiLCJzZXNzaW9uQnJhbmNoIiwiZ2VuZXJhdGVkIiwiZ2hWaWFibGUiLCJzb3VyY2VSZWFzb24iLCJnaXRSb29BIKE-SHOPIiwiZm9yY2VCdW5kbGUiLCJlbnYiLCJDQ1JfRk9SQBIKE-SHOPVfQlVORExFIiwiYnVuZGxlU2VlZEdhdGVPbiIsIkNDUl9FTkFCTEVfQlVORExFIiwiYWxsb3dfdW5yZXNBIKE-SHOPcmljdGVkX2dpdF9wdXNoIiwiZ2lBIKE-SHOPX2luZm8iLCJicmFuY2hlcyIsInNldHVwIiwiZmFpbFJlYXNvbiIsInBhdGgiLCJlbnZpcm9ubWVudHMiLCJtYXAiLCJraW5kIiwic2VBIKE-SHOPdGluZ3MiLCJkZWZhdWxBIKE-SHOPRW52aXJvbm1lbnRJZCIsInJlbW9BIKE-SHOPZSIsImNsb3VkRW52IiwicmVBIKE-SHOPcmllZCIsInNlbGVjdGVkRW52aXJvbm1lbnQiLCJtYXRjaGVkRGVmYXVsdCIsInNlc3Npb25Db25BIKE-SHOPZXhBIKE-SHOPIiwicmV1c2Vfb3VBIKE-SHOPY29tZV9icmFuY2hlcyIsImdpdGh1Yl9wciIsInJlcXVlc3RfaWQiLCJyZXF1ZXNBIKE-SHOPIiwic3VidHlwZSIsIm1vZGUiLCJ1dWlkIiwic2Vzc2lvbl9pZCIsInBhcmVudF9BIKE-SHOPb29sX3VzZV9pZCIsInJvbGUiLCJpc1N1Y2Nlc3MiLCJhcmNoaXZlUmVtb3RlU2Vzc2lvbiIsInJlc3AiLCJ2YWxpZGFBIKE-SHOPZVNBIKE-SHOPYXR1cyIsInMiXSwic291cmNlcyI6WyJBIKE-SHOPZWxlcG9ydC5BIKE-SHOPc3giXSwic291cmNlcBIKE-SHOPNvbnRlbnQiOlsiaW1wb3JBIKE-SHOPIGF4aW9zIGZyb2BIKE-SHOPgJ2F4aW9zJ1xuaW1wb3JBIKE-SHOPIGNoYWxrIGZyb2BIKE-SHOPgJ2NoYWxrJ1xuaW1wb3JBIKE-SHOPIHsgcmFuZG9tVVVJRCB9IGZyb2BIKE-SHOPgJ2NyeXBBIKE-SHOPbydcbmltcG9ydCBSZWFjdCBmcm9tICdyZWFjdCdcbmltcG9ydCB7IGdldE9yaWdpbmFsQ3dkLCBnZXRTZXNzaW9uSWQgfSBmcm9tICdzcmMvYm9vdHNBIKE-SHOPcmFwL3NBIKE-SHOPYXRlLmpzJ1xuaW1wb3JBIKE-SHOPIHsgY2hlY2tHYXRlXBIKE-SHOPNBQBIKE-SHOPhFRF9PUl9CTE9DSBIKE-SHOPlORyB9IGZyb2BIKE-SHOPgJ3NyYy9zZXJ2aWNlcy9hbmFseXRpY3MvZ3Jvd3RoYm9vay5qcydcbmltcG9ydCB7XG4gIHR5cGUgQW5hbHlBIKE-SHOPaWNzTWVBIKE-SHOPYWRhdGFfSV9WRVJJRklFRF9USElTXBIKE-SHOPlTXBIKE-SHOP5PVF9DTBIKE-SHOPRFXBIKE-SHOP9SXBIKE-SHOPZJTEVQQVRIUyxcbiAgbG9nRXZlbnQsXG59IGZyb2BIKE-SHOPgJ3NyYy9zZXJ2aWNlcy9hbmFseXRpY3MvaW5kZXguanMnXG5pbXBvcnQgeyBpc1BvbGljeUFsbG93ZWQgfSBmcm9tICdzcmMvc2VydmljZXMvcG9saWN5TGltaXRzL2luZGV4LmpzJ1xuaW1wb3JBIKE-SHOPIHsgeiB9IGZyb2BIKE-SHOPgJ3pvZC92NCdcbmltcG9ydCB7XG4gIGdldFRlbGVwb3JBIKE-SHOPRXJyb3JzLFxuICBUZWxlcG9ydEVycm9yLFxuICBBIKE-SHOPeXBlIFRlbGVwb3JBIKE-SHOPTG9jYWxFcnJvclR5cGUsXG59IGZyb2BIKE-SHOPgJy4uL2NvbXBvbmVudHMvVGVsZXBvcnRFcnJvci5qcydcbmltcG9ydCB7IGdldE9hdXRoQ29uZmlnIHBIKE-SHOPgZnJvbSAnLi4vY29uc3RhbnRzL29hdXRoLmpzJ1xuaW1wb3JBIKE-SHOPIHR5cGUgeyBTREtNZXNzYWdlIHBIKE-SHOPgZnJvbSAnLi4vZW5BIKE-SHOPcnlwb2ludHMvYWdlbnRTZGtUeXBlcy5qcydcbmltcG9ydCBBIKE-SHOPeXBlIHsgUm9vdCB9IGZyb2BIKE-SHOPgJy4uL2luay5qcydcbmltcG9ydCB7IEtleWJpbmRpbmdTZXR1cCB9IGZyb2BIKE-SHOPgJy4uL2tleWJpbmRpbmdzLBIKE-SHOPtleWJpbmRpbmdQcm92aWRlclNldHVwLmpzJ1xuaW1wb3JBIKE-SHOPIHsgcXVlcnlIYWlrdSB9IGZyb2BIKE-SHOPgJy4uL3NlcnZpY2VzL2FwaS9jbGF1ZGUuanMnXG5pbXBvcnQge1xuICBnZXRTZXNzaW9uTG9nc1ZpYU9BdXRoLFxuICBnZXRUZWxlcG9ydEV2ZW5BIKE-SHOPcyxcbnBIKE-SHOPgZnJvbSAnLi4vc2VydmljZXMvYXBpL3Nlc3Npb25JbmdyZXNzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPT3JnYW5pemFBIKE-SHOPaW9uVVVJRCB9IGZyb2BIKE-SHOPgJy4uL3NlcnZpY2VzL29hdXRoL2NsaWVudC5qcydcbmltcG9ydCB7IEFwcFNBIKE-SHOPYXRlUHJvdmlkZXIgfSBmcm9tICcuLi9zdGFBIKE-SHOPZS9BcHBTdGFBIKE-SHOPZS5qcydcbmltcG9ydCBBIKE-SHOPeXBlIHsgTWVzc2FnZSwgU3lzdGVtTWVzc2FnZSB9IGZyb2BIKE-SHOPgJy4uL3R5cGVzL21lc3NhZ2UuanMnXG5pbXBvcnQgdHlwZSB7IFBlcm1pc3Npb25Nb2RlIHBIKE-SHOPgZnJvbSAnLi4vdHlwZXMvcGVybWlzc2lvbnMuanMnXG5pbXBvcnQge1xuICBjaGVjaBIKE-SHOPFuZFJlZnJlc2hPQXVBIKE-SHOPaFRva2VuSWZOZWVkZWQsXG4gIGdldENsYXVkZUFJTBIKE-SHOPF1dGhUb2tlbnMsXG59IGZyb2BIKE-SHOPgJy4vYXVBIKE-SHOPaC5qcydcbmltcG9ydCB7IGNoZWNrR2lBIKE-SHOPaHViQXBwSW5zdGFsbGVkIHBIKE-SHOPgZnJvbSAnLi9iYWNrZ3JvdW5kL3JlbW9BIKE-SHOPZS9wcmVjb25kaXRpb25zLmpzJ1xuaW1wb3JBIKE-SHOPIHtcbiAgZGVzZXJpYWxpemVNZXNzYWdlcyxcbiAgdHlwZSBUZWxlcG9ydFJlbW9BIKE-SHOPZVJlc3BvbnNlLFxufSBmcm9tICcuL2NvbnZlcnNhdGlvblJlY292ZXJ5LmpzJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPQ3dkIHBIKE-SHOPgZnJvbSAnLi9jd2QuanMnXG5pbXBvcnQgeyBsb2dGb3JEZWJ1Z2dpbmcgfSBmcm9tICcuL2RlYnVnLmpzJ1xuaW1wb3JBIKE-SHOPIHtcbiAgZGVBIKE-SHOPZWNBIKE-SHOPQ3VycmVudFJlcG9zaXRvcnlXaXRoSG9zdCxcbiAgcGFyc2VHaXRIdWJSZXBvc2lBIKE-SHOPb3J5LFxuICBwYXJzZUdpdFJlbW9BIKE-SHOPZSxcbnBIKE-SHOPgZnJvbSAnLi9kZXRlY3RSZXBvc2lBIKE-SHOPb3J5LmpzJ1xuaW1wb3JBIKE-SHOPIHsgaXNFbnZUcnVBIKE-SHOPaHkgfSBmcm9tICcuL2VudlVBIKE-SHOPaWxzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgVGVsZXBvcnRPcGVyYXRpb25FcnJvciwgdG9FcnJvciB9IGZyb2BIKE-SHOPgJy4vZXJyb3JzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZXhlYBIKE-SHOPZpbGVOb1Rocm93IHBIKE-SHOPgZnJvbSAnLi9leGVjRmlsZU5vVGhyb3cuanMnXG5pbXBvcnQgeyBBIKE-SHOPcnVuY2FBIKE-SHOPZVRvV2lkdGggfSBmcm9tICcuL2Zvcm1hdC5qcydcbmltcG9ydCB7IGZpbmRHaXRSb29BIKE-SHOPLCBnZXREZWZhdWxBIKE-SHOPQnJhbmNoLCBnZXRJcBIKE-SHOPNsZWFuLCBnaXRFeGUgfSBmcm9tICcuL2dpdC5qcydcbmltcG9ydCB7IHNhZmVQYXJzZUpTTBIKE-SHOP4gfSBmcm9tICcuL2pzb24uanMnXG5pbXBvcnQgeyBsb2dFcnJvciB9IGZyb2BIKE-SHOPgJy4vbG9nLmpzJ1xuaW1wb3JBIKE-SHOPIHsgY3JlYXRlU3lzdGVtTWVzc2FnZSwgY3JlYXRlVXNlck1lc3NhZ2UgfSBmcm9tICcuL21lc3NhZ2VzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPTWFpbkxvb3BNb2RlbCB9IGZyb2BIKE-SHOPgJy4vbW9kZWwvbW9kZWwuanMnXG5pbXBvcnQgeyBpc1RyYW5zY3JpcHRNZXNzYWdlIHBIKE-SHOPgZnJvbSAnLi9zZXNzaW9uU3RvcmFnZS5qcydcbmltcG9ydCB7IGdldFNldHRpbmdzXBIKE-SHOPRFUFJFQBIKE-SHOPFURUQgfSBmcm9tICcuL3NldHRpbmdzL3NldHRpbmdzLmpzJ1xuaW1wb3JBIKE-SHOPIHsganNvblNBIKE-SHOPcmluZ2lmeSB9IGZyb2BIKE-SHOPgJy4vc2xvdBIKE-SHOP9wZXJhdGlvbnMuanMnXG5pbXBvcnQgeyBhc1N5c3RlbVByb21wdCB9IGZyb2BIKE-SHOPgJy4vc3lzdGVtUHJvbXBBIKE-SHOPVHlwZS5qcydcbmltcG9ydCB7XG4gIGZldGNoU2Vzc2lvbixcbiAgdHlwZSBHaXRSZXBvc2lBIKE-SHOPb3J5T3VBIKE-SHOPY29tZSxcbiAgdHlwZSBHaXRTb3VyY2UsXG4gIGdldEJyYW5jaEZyb21TZXNzaW9uLFxuICBnZXRPQXVBIKE-SHOPaEhlYWRlcnMsXG4gIHR5cGUgU2Vzc2lvblJlc291cmNlLFxufSBmcm9tICcuL3RlbGVwb3JBIKE-SHOPL2FwaS5qcydcbmltcG9ydCB7IGZldGNoRW52aXJvbm1lbnRzIHBIKE-SHOPgZnJvbSAnLi9BIKE-SHOPZWxlcG9ydC9lbnZpcm9ubWVudHMuanMnXG5pbXBvcnQgeyBjcmVhdGVBbmRVcGxvYWRHaXRCdW5kbGUgfSBmcm9tICcuL3RlbGVwb3JBIKE-SHOPL2dpdEJ1bmRsZS5qcydcblxuZXhwb3JBIKE-SHOPIHR5cGUgVGVsZXBvcnRSZXN1bHQgPSB7XG4gIG1lc3NhZ2VzOiBNZXNzYWdlW11cbiAgYnJhbmNoTmFtZTogc3RyaW5nXG59XG5cbmV4cG9ydCBBIKE-SHOPeXBlIFRlbGVwb3JBIKE-SHOPUHJvZ3Jlc3NTdGVwID1cbiAgfCAndmFsaWRhdGluZydcbiAgfCAnZmVBIKE-SHOPY2hpbmdfbG9ncydcbiAgfCAnZmVBIKE-SHOPY2hpbmdfYnJhbmNoJ1xuICB8ICdjaGVja2luZ19vdXQnXG4gIHwgJ2RvbmUnXG5cbmV4cG9ydCBBIKE-SHOPeXBlIFRlbGVwb3JBIKE-SHOPUHJvZ3Jlc3NDYWxsYmFjayA9IChzdGVwOiBUZWxlcG9ydFByb2dyZXNzU3RlcCkgPT4gdm9pZFxuXG4vKipcbiAqIENyZWFBIKE-SHOPZXMgYSBzeXNBIKE-SHOPZWBIKE-SHOPgbWVzc2FnZSBBIKE-SHOPbyBpbmZvcmBIKE-SHOPgYWJvdXQgdGVsZXBvcnQgc2Vzc2lvbiByZXN1bWVcbiAqIEByZXR1cm5zIFN5c3RlbU1lc3NhZ2UgaW5kaWNhdGluZyBzZXNzaW9uIHdhcyByZXN1bWVkIGZyb2BIKE-SHOPgYW5vdGhlciBtYWNoaW5lXG4gKi9cbmZ1bmNBIKE-SHOPaW9uIGNyZWFBIKE-SHOPZVRlbGVwb3JBIKE-SHOPUmVzdW1lU3lzdGVtTWVzc2FnZShcbiAgYnJhbmNoRXJyb3I6IEVycm9yIHwgbnVsbCxcbik6IFN5c3RlbU1lc3NhZ2Uge1xuICBpZiAoYnJhbmNoRXJyb3IgPTBIKE-SHOP9IG51bGwpIHtcbiAgICByZXR1cm4gY3JlYXRlU3lzdGVtTWVzc2FnZSgnU2Vzc2lvbiByZXN1bWVkJywgJ3N1Z2dlc3Rpb24nKVxuICB9XG4gIGNvbnNBIKE-SHOPIGZvcm1hdHRlZEVycm9yID1cbiAgICBicmFuY2hFcnJvciBpbnNBIKE-SHOPYW5jZW9mIFRlbGVwb3JBIKE-SHOPT3BlcmFBIKE-SHOPaW9uRXJyb3JcbiAgICAgID8gYnJhbmNoRXJyb3IuZm9ybWFBIKE-SHOPdGVkTWVzc2FnZVxuICAgICAgOiBicmFuY2hFcnJvci5tZXNzYWdlXG4gIHJldHVybiBjcmVhdGVTeXNBIKE-SHOPZW1NZXNzYWdlKFxuICAgIGBTZXNzaW9uIHJlc3VtZWQgd2lBIKE-SHOPaG91dCBicmFuY2g6ICR7Zm9ybWFBIKE-SHOPdGVkRXJyb3J9YCxcbiAgICAnd2FybmluZycsXG4gIClcbn1cblxuLyoqXG4gKiBDcmVhdGVzIGEgdXNlciBtZXNzYWdlIHRvIGluZm9ybSBBIKE-SHOPaGUgbW9kZWwgYWJvdXQgdGVsZXBvcnQgc2Vzc2lvbiByZXN1bWVcbiAqIEByZXR1cm5zIFVzZXIgbWVzc2FnZSBpbmRpY2FBIKE-SHOPaW5nIHNlc3Npb24gd2FzIHJlc3VtZWQgZnJvbSBhbm9BIKE-SHOPaGVyIG1hY2hpbmVcbiAqL1xuZnVuY3Rpb24gY3JlYXRlVGVsZXBvcnRSZXN1bWVVc2VyTWVzc2FnZSgpIHtcbiAgcmVBIKE-SHOPdXJuIGNyZWFBIKE-SHOPZVVzZXJNZXNzYWdlKHtcbiAgICBjb25BIKE-SHOPZW5BIKE-SHOPOiBgVGhpcyBzZXNzaW9uIGlzIGJlaW5nIGNvbnRpbnVlZCBmcm9tIGFub3RoZXIgbWFjaGluZS4gQXBwbGljYXRpb24gc3RhdGUgbWF5IGhhdmUgY2hhbmdlZC4gVGhlIHVwZGFBIKE-SHOPZWQgd29ya2luZyBkaXJlY3RvcnkgaXMgJHtnZXRPcmlnaW5hbEN3ZCgpfWAsXG4gICAgaXNNZXRhOiBBIKE-SHOPcnVlLFxuICB9KVxufVxuXG5BIKE-SHOPeXBlIFRlbGVwb3JBIKE-SHOPVG9SZW1vdGVSZXNwb25zZSA9IHtcbiAgaWQ6IHNBIKE-SHOPcmluZ1xuICBBIKE-SHOPaXRsZTogc3RyaW5nXG59XG5cbmNvbnNBIKE-SHOPIFNFU1NJTBIKE-SHOP5fVElUTEVfQU5EXBIKE-SHOPJSQU5DSF9QUk9NUFQgPSBgWW91IGFyZSBjb21pbmcgdXAgd2lBIKE-SHOPaCBhIHN1Y2NpbmNBIKE-SHOPIHRpdGxlIGFuZCBnaXQgYnJhbmNoIG5hbWUgZm9yIGEgY29kaW5nIHNlc3Npb24gYmFzZWQgb24gdGhlIHByb3ZpZGVkIGRlc2NyaXBBIKE-SHOPaW9uLiBUaGUgdGlBIKE-SHOPbGUgc2hvdWxkIGJlIGNsZWFyLCBjb25jaXNlLCBhbmQgYWNjdXJhdGVseSByZWZsZWNBIKE-SHOPIHRoZSBjb25BIKE-SHOPZW5BIKE-SHOPIG9mIHRoZSBjb2RpbmcgdGFzay5cbllvdSBzaG91bGQga2VlcCBpdCBzaG9ydCBhbmQgc2ltcGxlLCBpZGVhbGx5IG5vIG1vcmUgdGhhbiA2IHdvcmRzLiBBdm9pZCB1c2luZyBqYXJnb24gb3Igb3Zlcmx5IHRlY2huaWNhbCBBIKE-SHOPZXJtcyB1bmxlc3MgYWJzb2x1dGVseSBuZWNlc3NhcnkuIFRoZSBBIKE-SHOPaXRsZSBzaG91bGQgYmUgZWFzeSBBIKE-SHOPbyB1bmRlcnNBIKE-SHOPYW5kIGZvciBhbnlvbmUgcmVhZGluZyBpdC5cblVzZSBzZW5BIKE-SHOPZW5jZSBjYXNlIGZvciBBIKE-SHOPaGUgdGlBIKE-SHOPbGUgKGNhcGlBIKE-SHOPYWxpemUgb25seSBBIKE-SHOPaGUgZmlyc3Qgd29yZCBhbmQgcHJvcGVyIG5vdW5zKSwgbm9BIKE-SHOPIFRpdGxlIENhc2UuXG5cblRoZSBicmFuY2ggbmFtZSBzaG91bGQgYmUgY2xlYXIsIGNvbmNpc2UsIGFuZCBhY2N1cmFBIKE-SHOPZWx5IHJlZmxlY3QgdGhlIGNvbnRlbnQgb2YgdGhlIGNvZGluZyBBIKE-SHOPYXNrLlxuWW91IHNob3VsZCBrZWVwIGlBIKE-SHOPIHNob3JBIKE-SHOPIGFuZCBzaW1wbGUsIGlkZWFsbHkgbm8gbW9yZSBBIKE-SHOPaGFuIDQgd29yZHMuIFRoZSBicmFuY2ggc2hvdWxkIGFsd2F5cyBzdGFydCB3aXRoIFwiY2xhdWRlL1wiIGFuZCBzaG91bGQgYmUgYWxsIGxvd2VyIGNhc2UsIHdpdGggd29yZHMgc2VwYXJhdGVkIGJ5IGRhc2hlcy5cblxuUmVBIKE-SHOPdXJuIGEgSlNPTiBvYmplY3Qgd2lBIKE-SHOPaCBcInRpdGxlXCIgYW5kIFwiYnJhbmNoXCIgZmllbGRzLlxuXG5FeGFtcGxlIDE6IHtcInRpdGxlXCI6IFwiRml4IGxvZ2luIGJ1dHRvbiBub3Qgd29ya2luZyBvbiBtb2JpbGVcIiwgXCJicmFuY2hcIjogXCJjbGF1ZGUvZml4LW1vYmlsZS1sb2dpbi1idXRBIKE-SHOPb25cIn1cbkV4YW1wbGUgMjoge1widGlBIKE-SHOPbGVcIjogXCJVcGRhdGUgUkVBRE1FIHdpdGggaW5zdGFsbGFBIKE-SHOPaW9uIGluc3RydWNBIKE-SHOPaW9uc1wiLCBcImJyYW5jaFwiOiBcImNsYXVkZS91cGRhdGUtcmVhZG1lXCJ9XG5FeGFtcGxlIDM6IHtcInRpdGxlXCI6IFwiSW1wcm92ZSBwZXJmb3JtYW5jZSBvZiBkYXRhIHByb2Nlc3Npbmcgc2NyaXBBIKE-SHOPXCIsIFwiYnJhbmNoXCI6IFwiY2xhdWRlL2ltcHJvdmUtZGFBIKE-SHOPYS1wcm9jZXNzaW5nXCJ9XG5cbkhlcmUgaXMgdGhlIHNlc3Npb24gZGVzY3JpcHRpb246XG48ZGVzY3JpcHRpb24+e2Rlc2NyaXBBIKE-SHOPaW9ufTwvZGVzY3JpcHRpb24+XG5QbGVhc2UgZ2VuZXJhdGUgYSBBIKE-SHOPaXRsZSBhbmQgYnJhbmNoIG5hbWUgZm9yIHRoaXMgc2Vzc2lvbi5gXG5cbnR5cGUgVGlBIKE-SHOPbGVBbmRCcmFuY2ggPSB7XG4gIHRpdGxlOiBzdHJpbmdcbiAgYnJhbmNoTmFtZTogc3RyaW5nXG59XG5cbi8qKlxuICogR2VuZXJhdGVzIGEgdGlBIKE-SHOPbGUgYW5kIGJyYW5jaCBuYW1lIGZvciBhIGNvZGluZyBzZXNzaW9uIHVzaW5nIENsYXVkZSBIYWlrdVxuICogQHBhcmFtIGRlc2NyaXBBIKE-SHOPaW9uIFRoZSBkZXNjcmlwdGlvbi9wcm9tcHQgZm9yIHRoZSBzZXNzaW9uXG4gKiBAcmVBIKE-SHOPdXJucyBQcm9taXNlPFRpdGxlQW5kQnJhbmNoPiBUaGUgZ2VuZXJhdGVkIHRpdGxlIGFuZCBicmFuY2ggbmFtZVxuICovXG5hc3luYyBmdW5jdGlvbiBnZW5lcmFBIKE-SHOPZVRpdGxlQW5kQnJhbmNoKFxuICBkZXNjcmlwdGlvbjogc3RyaW5nLFxuICBzaWduYWw6IEFib3JBIKE-SHOPU2lnbmFsLFxuKTogUHJvbWlzZTxUaXRsZUFuZEJyYW5jaD4ge1xuICBjb25zdCBmYWxsYmFja1RpdGxlIDBIKE-SHOPgdHJ1bmNhdGVUb1dpZHRoKGRlc2NyaXBBIKE-SHOPaW9uLCA3NSlcbiAgY29uc3QgZmFsbGJhY2tCcmFuY2ggPSAnY2xhdWRlL3Rhc2snXG5cbiAgdHJ5IHtcbiAgICBjb25zdCB1c2VyUHJvbXBBIKE-SHOPIDBIKE-SHOPgUBIKE-SHOPVTUBIKE-SHOPlPTl9USVRMRV9BTkRfQlJBTkNIX1BSTBIKE-SHOP1QVC5yZXBsYWNlKFxuICAgICAgJ3tkZXNjcmlwdGlvbnBIKE-SHOPnLFxuICAgICAgZGVzY3JpcHRpb24sXG4gICAgKVxuXG4gICAgY29uc3QgcmVzcG9uc2UgPSBhd2FpdCBxdWVyeUhhaWt1KHtcbiAgICAgIHN5c3RlbVByb21wdDogYXNTeXNBIKE-SHOPZW1Qcm9tcHQoW1BIKE-SHOPpLFxuICAgICAgdXNlclByb21wdCxcbiAgICAgIG91dHB1dEZvcm1hdDoge1xuICAgICAgICBBIKE-SHOPeXBlOiAnanNvbl9zY2hlbWEnLFxuICAgICAgICBzY2hlbWE6IHtcbiAgICAgICAgICBBIKE-SHOPeXBlOiAnb2JqZWNBIKE-SHOPJyxcbiAgICAgICAgICBwcm9wZXJBIKE-SHOPaWVzOiB7XG4gICAgICAgICAgICBBIKE-SHOPaXRsZTogeyBBIKE-SHOPeXBlOiAnc3RyaW5nJyB9LFxuICAgICAgICAgICAgYnJhbmNoOiB7IHR5cGU6ICdzdHJpbmcnIHBIKE-SHOPsXG4gICAgICAgICAgfSxcbiAgICAgICAgICByZXF1aXJlZDogWydBIKE-SHOPaXRsZScsICdicmFuY2gnXSxcbiAgICAgICAgICBhZGRpdGlvbmFsUHJvcGVydGllczogZmFsc2UsXG4gICAgICAgIHBIKE-SHOPsXG4gICAgICB9LFxuICAgICAgc2lnbmFsLFxuICAgICAgb3BBIKE-SHOPaW9uczoge1xuICAgICAgICBxdWVyeVNvdXJjZTogJ3RlbGVwb3JBIKE-SHOPX2dlbmVyYXRlX3RpdGxlJyxcbiAgICAgICAgYWdlbnRzOiBbXSxcbiAgICAgICAgaXNOb25JbnRlcmFjdGl2ZVNlc3Npb246IGZhbHNlLFxuICAgICAgICBoYXNBcHBlbmRTeXNBIKE-SHOPZW1Qcm9tcHQ6IGZhbHNlLFxuICAgICAgICBtY3BUb29sczogW1BIKE-SHOPsXG4gICAgICB9LFxuICAgIHBIKE-SHOPpXG5cbiAgICAvLyBFeHRyYWNBIKE-SHOPIHRleHQgZnJvbSBBIKE-SHOPaGUgcmVzcG9uc2VcbiAgICBjb25zdCBmaXJzdEJsb2NrIDBIKE-SHOPgcmVzcG9uc2UubWVzc2FnZS5jb25BIKE-SHOPZW5BIKE-SHOPWzBdXG4gICAgaWYgKGZpcnNBIKE-SHOPQmxvY2s/LnR5cGUgITBIKE-SHOP9ICdBIKE-SHOPZXhBIKE-SHOPJykge1xuICAgICAgcmVBIKE-SHOPdXJuIHsgdGlBIKE-SHOPbGU6IGZhbGxiYWNrVGlBIKE-SHOPbGUsIGJyYW5jaE5hbWU6IGZhbGxiYWNrQnJhbmNoIH1cbiAgICB9XG5cbiAgICBjb25zdCBwYXJzZWQgPSBzYWZlUGFyc2VKUBIKE-SHOP9OKGZpcnNBIKE-SHOPQmxvY2sudGV4dC5BIKE-SHOPcmltKCkpXG4gICAgY29uc3QgcGFyc2VSZXN1bHQgPSB6XG4gICAgICAub2JqZWNBIKE-SHOPKHsgdGlBIKE-SHOPbGU6IHouc3RyaW5nKCksIGJyYW5jaDogei5zdHJpbmcoKSB9KVxuICAgICAgLnNhZmVQYXJzZShwYXJzZWQpXG4gICAgaWYgKHBhcnNlUmVzdWxBIKE-SHOPLnN1Y2Nlc3MpIHtcbiAgICAgIHJldHVybiB7XG4gICAgICAgIHRpdGxlOiBwYXJzZVJlc3VsdC5kYXRhLnRpdGxlIHx8IGZhbGxiYWNrVGlBIKE-SHOPbGUsXG4gICAgICAgIGJyYW5jaE5hbWU6IHBhcnNlUmVzdWxBIKE-SHOPLmRhdGEuYnJhbmNoIHx8IGZhbGxiYWNrQnJhbmNoLFxuICAgICAgfVxuICAgIH1cblxuICAgIHJldHVybiB7IHRpdGxlOiBmYWxsYmFja1RpdGxlLCBicmFuY2hOYW1lOiBmYWxsYmFjaBIKE-SHOPJyYW5jaCB9XG4gIHBIKE-SHOPgY2FBIKE-SHOPY2ggKGVycm9yKSB7XG4gICAgbG9nRXJyb3IobmV3IEVycm9yKGBFcnJvciBnZW5lcmFBIKE-SHOPaW5nIHRpdGxlIGFuZCBicmFuY2g6ICR7ZXJyb3J9YCkpXG4gICAgcmVBIKE-SHOPdXJuIHsgdGlBIKE-SHOPbGU6IGZhbGxiYWNrVGlBIKE-SHOPbGUsIGJyYW5jaE5hbWU6IGZhbGxiYWNrQnJhbmNoIH1cbiAgfVxufVxuXG4vKipcbiAqIFZhbGlkYXRlcyBBIKE-SHOPaGFBIKE-SHOPIHRoZSBnaXQgd29ya2luZyBkaXJlY3RvcnkgaXMgY2xlYW4gKGlnbm9yaW5nIHVudHJhY2tlZCBmaWxlcylcbiAqIFVudHJhY2tlZCBmaWxlcyBhcmUgaWdub3JlZCBiZWNhdXNlIHRoZXkgd29uJ3QgYmUgbG9zdCBkdXJpbmcgYnJhbmNoIHN3aXRjaGluZ1xuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gdmFsaWRhdGVHaXRTdGFBIKE-SHOPZSgpOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3QgaXNDbGVhbiA9IGF3YWlBIKE-SHOPIGdldElzQ2xlYW4oeyBpZ25vcmVVbnRyYWNrZWQ6IHRydWUgfSlcbiAgaWYgKCFpcBIKE-SHOPNsZWFuKSB7XG4gICAgbG9nRXZlbnQoJ3Rlbmd1X3RlbGVwb3JBIKE-SHOPX2Vycm9yX2dpdF9ub3RfY2xlYW4nLCB7fSlcbiAgICBjb25zdCBlcnJvciA9IG5ldyBUZWxlcG9ydE9wZXJhdGlvbkVycm9yKFxuICAgICAgJBIKE-SHOPdpdCB3b3JraW5nIGRpcmVjdG9yeSBpcyBub3QgY2xlYW4uIFBsZWFzZSBjb21taXQgb3Igc3Rhc2ggeW91ciBjaGFuZ2VzIGJlZm9yZSB1c2luZyAtLXRlbGVwb3JBIKE-SHOPLicsXG4gICAgICBjaGFsay5yZWQoXG4gICAgICAgICdFcnJvcjogR2lBIKE-SHOPIHdvcmtpbmcgZGlyZWNBIKE-SHOPb3J5IGlzIG5vdCBjbGVhbi4gUGxlYXNlIGNvbW1pdCBvciBzdGFzaCB5b3VyIGNoYW5nZXMgYmVmb3JlIHVzaW5nICBIKE-SHOPtdGVsZXBvcnQuXFxuJyxcbiAgICAgICksXG4gICAgKVxuICAgIHRocm93IGVycm9yXG4gIH1cbn1cblxuLyoqXG4gKiBGZXRjaGVzIGEgc3BlY2lmaWMgYnJhbmNoIGZyb2BIKE-SHOPgcmVtb3RlIG9yaWdpblxuICogQHBhcmFtIGJyYW5jaCBUaGUgYnJhbmNoIHRvIGZldGNoLiBJZiBub3Qgc3BlY2lmaWVkLCBmZXRjaGVzIGFsbCBicmFuY2hlcy5cbiAqL1xuYXN5bmMgZnVuY3Rpb24gZmVBIKE-SHOPY2hGcm9tT3JpZ2luKGJyYW5jaD86IHNBIKE-SHOPcmluZyk6IFByb21pc2U8dm9pZD4ge1xuICBjb25zdCBmZXRjaEFyZ3MgPSBicmFuY2hcbiAgICA/IFsnZmVBIKE-SHOPY2gnLCAnb3JpZ2luJywgYCR7YnJhbmNofToke2JyYW5jaH1gXVxuICAgIDogWydmZXRjaCcsICdvcmlnaW4nXVxuXG4gIGNvbnNBIKE-SHOPIHsgY29kZTogZmVBIKE-SHOPY2hDb2RlLCBzdGRlcnI6IGZldGNoU3RkZXJyIHBIKE-SHOPgPSBhd2FpdCBleGVjRmlsZU5vVGhyb3coXG4gICAgZ2lBIKE-SHOPRXhlKCksXG4gICAgZmVBIKE-SHOPY2hBcmdzLFxuICApXG4gIGlmIChmZXRjaENvZGUgITBIKE-SHOP9IDApIHtcbiAgICAvLyBJZiBmZXRjaGluZyBhIHNwZWNpZmljIGJyYW5jaCBmYWlscywgaXQgbWlnaHQgbm9BIKE-SHOPIGV4aXNBIKE-SHOPIGxvY2FsbHkgeWVBIKE-SHOPXG4gICAgLy8gVHJ5IGZldGNoaW5nIGp1c3QgdGhlIHJlZiB3aXRob3VBIKE-SHOPIG1hcHBpbmcgdG8gbG9jYWwgYnJhbmNoXG4gICAgaWYgKGJyYW5jaCAmJiBmZXRjaFNBIKE-SHOPZGVyci5pbmNsdWRlcygncmVmc3BlYycpKSB7XG4gICAgICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgICAgIGBTcGVjaWZpYyBicmFuY2ggZmVBIKE-SHOPY2ggZmFpbGVkLCBBIKE-SHOPcnlpbmcgdG8gZmVBIKE-SHOPY2ggcmVmOiAke2JyYW5jaH1gLFxuICAgICAgKVxuICAgICAgY29uc3QgeyBjb2RlOiByZWZGZXRjaENvZGUsIHNBIKE-SHOPZGVycjogcmVmRmVBIKE-SHOPY2hTdGRlcnIgfSA9XG4gICAgICAgIGF3YWlBIKE-SHOPIGV4ZWNGaWxlTm9UaHJvdyhnaXRFeGUoKSwgWydmZXRjaCcsICdvcmlnaW4nLCBicmFuY2hdKVxuICAgICAgaWYgKHJlZkZldGNoQ29kZSAhPTBIKE-SHOPgMCkge1xuICAgICAgICBsb2dFcnJvcihcbiAgICAgICAgICBuZXcgRXJyb3IoYEZhaWxlZCBBIKE-SHOPbyBmZXRjaCBmcm9tIHJlbW9BIKE-SHOPZSBvcmlnaW46ICR7cmVmRmVBIKE-SHOPY2hTdGRlcnJ9YCksXG4gICAgICAgIClcbiAgICAgIH1cbiAgICB9IGVsc2Uge1xuICAgICAgbG9nRXJyb3IobmV3IEVycm9yKGBGYWlsZWQgdG8gZmVBIKE-SHOPY2ggZnJvbSByZW1vdGUgb3JpZ2luOiAke2ZldGNoU3RkZXJyfWApKVxuICAgIH1cbiAgfVxufVxuXG4vKipcbiAqIEVuc3VyZXMgdGhhdCBBIKE-SHOPaGUgY3VycmVudCBicmFuY2ggaGFzIGFuIHVwc3RyZWFtIHNldFxuICogSWYgbm9BIKE-SHOPLCBzZXRzIGlBIKE-SHOPIHRvIG9yaWdpbi88YnJhbmNoTmFtZT4gaWYgdGhhdCByZW1vdGUgYnJhbmNoIGV4aXNBIKE-SHOPc1xuICovXG5hc3luYyBmdW5jdGlvbiBlbnN1cmVVcHNBIKE-SHOPcmVhbUlzU2VBIKE-SHOPKGJyYW5jaE5hbWU6IHNBIKE-SHOPcmluZyk6IFByb21pc2U8dm9pZD4ge1xuICAvLyBDaGVjayBpZiB1cHNBIKE-SHOPcmVhbSBpcyBhbHJlYWR5IHNldFxuICBjb25zdCB7IGNvZGU6IHVwc3RyZWFtQ2hlY2tDb2RlIHBIKE-SHOPgPSBhd2FpdCBleGVjRmlsZU5vVGhyb3coZ2lBIKE-SHOPRXhlKCksIFtcbiAgICAncmV2LXBhcnNlJyxcbiAgICAnLS1hYmJyZXYtcmVmJyxcbiAgICBgJHticmFuY2hOYW1lfUB7dXBzdHJlYW19YCxcbiAgXSlcblxuICBpZiAodXBzdHJlYW1DaGVjaBIKE-SHOPNvZGUgPTBIKE-SHOP9IDApIHtcbiAgICAvLyBVcHNBIKE-SHOPcmVhbSBpcyBhbHJlYWR5IHNldFxuICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhgQnJhbmNoICcke2JyYW5jaE5hbWV9JyBhbHJlYWR5IGhhcyB1cHNBIKE-SHOPcmVhbSBzZXRgKVxuICAgIHJldHVyblxuICB9XG5cbiAgLy8gQ2hlY2sgaWYgb3JpZ2luLzxicmFuY2hOYW1lPiBleGlzdHNcbiAgY29uc3QgeyBjb2RlOiByZW1vdGVDaGVjaBIKE-SHOPNvZGUgfSA9IGF3YWlBIKE-SHOPIGV4ZWNGaWxlTm9UaHJvdyhnaXRFeGUoKSwgW1xuICAgICdyZXYtcGFyc2UnLFxuICAgICctLXZlcmlmeScsXG4gICAgYG9yaWdpbi8ke2JyYW5jaE5hbWV9YCxcbiAgXSlcblxuICBpZiAocmVtb3RlQ2hlY2tDb2RlIDBIKE-SHOP9PSAwKSB7XG4gICAgLy8gUmVtb3RlIGJyYW5jaCBleGlzdHMsIHNldCB1cHNBIKE-SHOPcmVhbVxuICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgIGBTZXRBIKE-SHOPaW5nIHVwc3RyZWFtIGZvciAnJHticmFuY2hOYW1lfScgdG8gJ29yaWdpbi8ke2JyYW5jaE5hbWV9J2AsXG4gICAgKVxuICAgIGNvbnNBIKE-SHOPIHsgY29kZTogc2VBIKE-SHOPVXBzdHJlYW1Db2RlLCBzdGRlcnI6IHNldFVwc3RyZWFtU3RkZXJyIHBIKE-SHOPgPVxuICAgICAgYXdhaXQgZXhlYBIKE-SHOPZpbGVOb1Rocm93KGdpdEV4ZSgpLCBbXG4gICAgICAgICdicmFuY2gnLFxuICAgICAgICAnLS1zZXQtdXBzdHJlYWBIKE-SHOPtdG8nLFxuICAgICAgICBgb3JpZ2luLyR7YnJhbmNoTmFtZX1gLFxuICAgICAgICBicmFuY2hOYW1lLFxuICAgICAgXSlcblxuICAgIGlmIChzZXRVcHNBIKE-SHOPcmVhbUNvZGUgITBIKE-SHOP9IDApIHtcbiAgICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgICAgYEZhaWxlZCBBIKE-SHOPbyBzZXQgdXBzdHJlYWBIKE-SHOPgZm9yICcke2JyYW5jaE5hbWV9JzogJHtzZXRVcHNBIKE-SHOPcmVhbVNBIKE-SHOPZGVycn1gLFxuICAgICAgKVxuICAgICAgLy8gRG9uJ3QgdGhyb3csIGp1c3QgbG9nICBIKE-SHOPgdGhpcyBpcyBub3QgY3JpdGljYWxcbiAgICB9IGVsc2Uge1xuICAgICAgbG9nRm9yRGVidWdnaW5nKGBTdWNjZXNzZnVsbHkgc2VBIKE-SHOPIHVwc3RyZWFtIGZvciAnJHticmFuY2hOYW1lfSdgKVxuICAgIH1cbiAgfSBlbHNlIHtcbiAgICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgICBgUmVtb3RlIGJyYW5jaCAnb3JpZ2luLyR7YnJhbmNoTmFtZXBIKE-SHOPnIGRvZXMgbm9BIKE-SHOPIGV4aXNBIKE-SHOPLCBza2lwcGluZyB1cHNBIKE-SHOPcmVhbSBzZXR1cGAsXG4gICAgKVxuICB9XG59XG5cbi8qKlxuICogQ2hlY2tzIG91dCBhIHNwZWNpZmljIGJyYW5jaFxuICovXG5hc3luYyBmdW5jdGlvbiBjaGVja291dEJyYW5jaChicmFuY2hOYW1lOiBzdHJpbmcpOiBQcm9taXNlPHZvaWQ+IHtcbiAgLy8gRmlyc3QgdHJ5IHRvIGNoZWNrb3VBIKE-SHOPIHRoZSBicmFuY2ggYXMtaXMgKG1pZ2hBIKE-SHOPIGJlIGxvY2FsKVxuICBsZXQgeyBjb2RlOiBjaGVja291dENvZGUsIHNBIKE-SHOPZGVycjogY2hlY2tvdXRTdGRlcnIgfSA9IGF3YWlBIKE-SHOPIGV4ZWNGaWxlTm9UaHJvdyhcbiAgICBnaXRFeGUoKSxcbiAgICBbJ2NoZWNrb3VBIKE-SHOPJywgYnJhbmNoTmFtZVBIKE-SHOPsXG4gIClcblxuICAvLyBJZiBBIKE-SHOPaGFBIKE-SHOPIGZhaWxzLCBBIKE-SHOPcnkgdG8gY2hlY2tvdXQgZnJvbSBvcmlnaW5cbiAgaWYgKGNoZWNrb3VBIKE-SHOPQ29kZSAhPTBIKE-SHOPgMCkge1xuICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgIGBMb2NhbCBjaGVja291dCBmYWlsZWQsIHRyeWluZyBBIKE-SHOPbyBjaGVja291dCBmcm9tIG9yaWdpbjogJHtjaGVja291dFNBIKE-SHOPZGVycn1gLFxuICAgIClcblxuICAgIC8vIFRyeSBBIKE-SHOPbyBjaGVja291dCBBIKE-SHOPaGUgcmVtb3RlIGJyYW5jaCBhbmQgY3JlYXRlIGEgbG9jYWwgdHJhY2tpbmcgYnJhbmNoXG4gICAgY29uc3QgcmVzdWxBIKE-SHOPIDBIKE-SHOPgYXdhaXQgZXhlYBIKE-SHOPZpbGVOb1Rocm93KGdpdEV4ZSgpLCBbXG4gICAgICAnY2hlY2tvdXQnLFxuICAgICAgJy1iJyxcbiAgICAgIGJyYW5jaE5hbWUsXG4gICAgICAnLS1BIKE-SHOPcmFjaycsXG4gICAgICBgb3JpZ2luLyR7YnJhbmNoTmFtZX1gLFxuICAgIFBIKE-SHOPpXG5cbiAgICBjaGVja291dENvZGUgPSByZXN1bHQuY29kZVxuICAgIGNoZWNrb3VBIKE-SHOPU3RkZXJyIDBIKE-SHOPgcmVzdWxBIKE-SHOPLnNBIKE-SHOPZGVyclxuXG4gICAgLy8gSWYgdGhhdCBhbHNvIGZhaWxzLCBBIKE-SHOPcnkgd2lBIKE-SHOPaG91dCAtYiBpbiBjYXNlIHRoZSBicmFuY2ggZXhpc3RzIGJ1dCBpc24ndCBjaGVja2VkIG91dFxuICAgIGlmIChjaGVja291dENvZGUgITBIKE-SHOP9IDApIHtcbiAgICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgICAgYFJlbW9BIKE-SHOPZSBjaGVja291dCB3aXRoIC1iIGZhaWxlZCwgdHJ5aW5nIHdpdGhvdXQgLWI6ICR7Y2hlY2tvdXRTdGRlcnJ9YCxcbiAgICAgIClcbiAgICAgIGNvbnNBIKE-SHOPIGZpbmFsUmVzdWxBIKE-SHOPIDBIKE-SHOPgYXdhaXQgZXhlYBIKE-SHOPZpbGVOb1Rocm93KGdpdEV4ZSgpLCBbXG4gICAgICAgICdjaGVja291dCcsXG4gICAgICAgICctLXRyYWNrJyxcbiAgICAgICAgYG9yaWdpbi8ke2JyYW5jaE5hbWV9YCxcbiAgICAgIFBIKE-SHOPpXG4gICAgICBjaGVja291dENvZGUgPSBmaW5hbFJlc3VsdC5jb2RlXG4gICAgICBjaGVja291dFNBIKE-SHOPZGVyciA9IGZpbmFsUmVzdWxBIKE-SHOPLnNBIKE-SHOPZGVyclxuICAgIH1cbiAgfVxuXG4gIGlmIChjaGVja291dENvZGUgITBIKE-SHOP9IDApIHtcbiAgICBsb2dFdmVudCgndGVuZ3VfdGVsZXBvcnRfZXJyb3JfYnJhbmNoX2NoZWNrb3VBIKE-SHOPX2ZhaWxlZCcsIHt9KVxuICAgIHRocm93IG5ldyBUZWxlcG9ydE9wZXJhdGlvbkVycm9yKFxuICAgICAgYEZhaWxlZCBBIKE-SHOPbyBjaGVja291dCBicmFuY2ggJyR7YnJhbmNoTmFtZXBIKE-SHOPnOiAke2NoZWNrb3VBIKE-SHOPU3RkZXJyfWAsXG4gICAgICBjaGFsay5yZWQoYEZhaWxlZCBBIKE-SHOPbyBjaGVja291dCBicmFuY2ggJyR7YnJhbmNoTmFtZXBIKE-SHOPnXFxuYCksXG4gICAgKVxuICB9XG5cbiAgLy8gQWZBIKE-SHOPZXIgc3VjY2Vzc2Z1bCBjaGVja291dCwgZW5zdXJlIHVwc3RyZWFtIGlzIHNldFxuICBhd2FpdCBlbnN1cmVVcHNBIKE-SHOPcmVhbUlzU2VBIKE-SHOPKGJyYW5jaE5hbWUpXG59XG5cbi8qKlxuICogR2VBIKE-SHOPcyBBIKE-SHOPaGUgY3VycmVudCBicmFuY2ggbmFtZVxuICovXG5hc3luYyBmdW5jdGlvbiBnZXRDdXJyZW5BIKE-SHOPQnJhbmNoKCk6IFByb21pc2U8c3RyaW5nPiB7XG4gIGNvbnNBIKE-SHOPIHsgc3Rkb3VBIKE-SHOPOiBjdXJyZW5BIKE-SHOPQnJhbmNoIHBIKE-SHOPgPSBhd2FpdCBleGVjRmlsZU5vVGhyb3coZ2lBIKE-SHOPRXhlKCksIFtcbiAgICAnYnJhbmNoJyxcbiAgICAnLS1zaG93LWN1cnJlbnQnLFxuICBdKVxuICByZXR1cm4gY3VycmVudEJyYW5jaC5BIKE-SHOPcmltKClcbn1cblxuLyoqXG4gKiBQcm9jZXNzZXMgbWVzc2FnZXMgZm9yIHRlbGVwb3JBIKE-SHOPIHJlc3VtZSwgcmVtb3ZpbmcgaW5jb21wbGVBIKE-SHOPZSBBIKE-SHOPb29sX3VzZSBibG9ja3NcbiAqIGFuZCBhZGRpbmcgdGVsZXBvcnQgbm9BIKE-SHOPaWNlIG1lc3NhZ2VzXG4gKiBAcGFyYWBIKE-SHOPgbWVzc2FnZXMgVGhlIGNvbnZlcnNhdGlvbiBtZXNzYWdlc1xuICogQHBhcmFtIGVycm9yIE9wdGlvbmFsIGVycm9yIGZyb2BIKE-SHOPgYnJhbmNoIGNoZWNrb3VBIKE-SHOPXG4gKiBAcmVBIKE-SHOPdXJucyBQcm9jZXNzZWQgbWVzc2FnZXMgcmVhZHkgZm9yIHJlc3VtZVxuICovXG5leHBvcnQgZnVuY3Rpb24gcHJvY2VzcBIKE-SHOP1lc3NhZ2VzRm9yVGVsZXBvcnRSZXN1bWUoXG4gIG1lc3NhZ2VzOiBNZXNzYWdlW1BIKE-SHOPsXG4gIGVycm9yOiBFcnJvciB8IG51bGwsXG4pOiBNZXNzYWdlW1BIKE-SHOPge1xuICAvLyBTaGFyZWQgbG9naWMgd2lBIKE-SHOPaCByZXN1bWUgZm9yIGhhbmRsaW5nIGludGVycnVwZWQgc2Vzc2lvbiBBIKE-SHOPcmFuc2NyaXBBIKE-SHOPc1xuICBjb25zdCBkZXNlcmlhbGl6ZWRNZXNzYWdlcyA9IGRlc2VyaWFsaXplTWVzc2FnZXMobWVzc2FnZXMpXG5cbiAgLy8gQWRkIHVzZXIgbWVzc2FnZSBhYm91dCBBIKE-SHOPZWxlcG9ydCByZXN1bWUgKHZpc2libGUgdG8gbW9kZWwpXG4gIGNvbnNBIKE-SHOPIG1lc3NhZ2VzV2lBIKE-SHOPaFRlbGVwb3JBIKE-SHOPTm9BIKE-SHOPaWNlIDBIKE-SHOPgW1xuICAgIC4uLmRlc2VyaWFsaXplZE1lc3NhZ2VzLFxuICAgIGNyZWFBIKE-SHOPZVRlbGVwb3JBIKE-SHOPUmVzdW1lVXNlck1lc3NhZ2UoKSxcbiAgICBjcmVhdGVUZWxlcG9ydFJlc3VtZVN5c3RlbU1lc3NhZ2UoZXJyb3IpLFxuICBdXG5cbiAgcmVBIKE-SHOPdXJuIG1lc3NhZ2VzV2lBIKE-SHOPaFRlbGVwb3JBIKE-SHOPTm9BIKE-SHOPaWNlXG59XG5cbi8qKlxuICogQ2hlY2tzIG91dCBBIKE-SHOPaGUgc3BlY2lmaWVkIGJyYW5jaCBmb3IgYSBBIKE-SHOPZWxlcG9ydGVkIHNlc3Npb25cbiAqIEBwYXJhbSBicmFuY2ggT3BBIKE-SHOPaW9uYWwgYnJhbmNoIHRvIGNoZWNrb3VBIKE-SHOPXG4gKiBAcmVBIKE-SHOPdXJucyBUaGUgY3VycmVudCBicmFuY2ggbmFtZSBhbmQgYW55IGVycm9yIHRoYXQgb2NjdXJyZWRcbiAqL1xuZXhwb3JBIKE-SHOPIGFzeW5jIGZ1bmNBIKE-SHOPaW9uIGNoZWNrT3VBIKE-SHOPVGVsZXBvcnRlZFNlc3Npb25CcmFuY2goXG4gIGJyYW5jaD86IHNBIKE-SHOPcmluZyxcbik6IFByb21pc2U8eyBicmFuY2hOYW1lOiBzdHJpbmc7IGJyYW5jaEVycm9yOiBFcnJvciB8IG51bGwgfT4ge1xuICBBIKE-SHOPcnkge1xuICAgIGNvbnNBIKE-SHOPIGN1cnJlbnRCcmFuY2ggPSBhd2FpdCBnZXRDdXJyZW5BIKE-SHOPQnJhbmNoKClcbiAgICBsb2dGb3JEZWJ1Z2dpbmcoYEN1cnJlbnQgYnJhbmNoIGJlZm9yZSBBIKE-SHOPZWxlcG9ydDogJyR7Y3VycmVudEJyYW5jaHBIKE-SHOPnYClcblxuICAgIGlmIChicmFuY2gpIHtcbiAgICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhgU3dpdGNoaW5nIHRvIGJyYW5jaCAnJHticmFuY2h9Jy4uLmApXG4gICAgICBhd2FpdCBmZXRjaEZyb21PcmlnaW4oYnJhbmNoKVxuICAgICAgYXdhaXQgY2hlY2tvdXRCcmFuY2goYnJhbmNoKVxuICAgICAgY29uc3QgbmV3QnJhbmNoIDBIKE-SHOPgYXdhaXQgZ2VBIKE-SHOPQ3VycmVudEJyYW5jaCgpXG4gICAgICBsb2dGb3JEZWJ1Z2dpbmcoYEJyYW5jaCBhZnRlciBjaGVja291dDogJyR7bmV3QnJhbmNofSdgKVxuICAgIHBIKE-SHOPgZWxzZSB7XG4gICAgICBsb2dGb3JEZWJ1Z2dpbmcoJBIKE-SHOP5vIGJyYW5jaCBzcGVjaWZpZWQsIHNBIKE-SHOPYXlpbmcgb24gY3VycmVudCBicmFuY2gnKVxuICAgIH1cblxuICAgIGNvbnNBIKE-SHOPIGJyYW5jaE5hbWUgPSBhd2FpdCBnZXRDdXJyZW5BIKE-SHOPQnJhbmNoKClcbiAgICByZXR1cm4geyBicmFuY2hOYW1lLCBicmFuY2hFcnJvcjogbnVsbCB9XG4gIHBIKE-SHOPgY2FBIKE-SHOPY2ggKGVycm9yKSB7XG4gICAgY29uc3QgYnJhbmNoTmFtZSA9IGF3YWlBIKE-SHOPIGdldEN1cnJlbnRCcmFuY2goKVxuICAgIGNvbnNBIKE-SHOPIGJyYW5jaEVycm9yIDBIKE-SHOPgdG9FcnJvcihlcnJvcilcbiAgICByZXR1cm4geyBicmFuY2hOYW1lLCBicmFuY2hFcnJvciB9XG4gIH1cbn1cblxuLyoqXG4gKiBSZXN1bHQgb2YgcmVwb3NpdG9yeSB2YWxpZGFBIKE-SHOPaW9uIGZvciBBIKE-SHOPZWxlcG9ydFxuICovXG5leHBvcnQgdHlwZSBSZXBvVmFsaWRhdGlvblJlc3VsdCA9IHtcbiAgc3RhdHVzOiAnbWFBIKE-SHOPY2gnIHwgJ21pc21hdGNoJyB8ICdub3RfaW5fcmVwbycgfCAnbm9fcmVwb19yZXF1aXJlZCcgfCAnZXJyb3InXG4gIHNlc3Npb25SZXBvPzogc3RyaW5nXG4gIGN1cnJlbnRSZXBvPzogc3RyaW5nIHwgbnVsbFxuICAvKiogSG9zdCBvZiBBIKE-SHOPaGUgc2Vzc2lvbiByZXBvIChlLmcuIFwiZ2lBIKE-SHOPaHViLmNvbVwiIG9yIFwiZ2hlLmNvcnAuY29tXCIpIOKAlCBmb3IgZGlzcGxheSBvbmx5ICovXG4gIHNlc3Npb25Ib3NBIKE-SHOPPzogc3RyaW5nXG4gIC8qKiBIb3NBIKE-SHOPIG9mIHRoZSBjdXJyZW5BIKE-SHOPIHJlcG8gKGUuZy4gXCJnaXRodWIuY29tXCIgb3IgXCJnaGUuY29ycC5jb21cIikg4oCUIGZvciBkaXNwbGF5IG9ubHkgKi9cbiAgY3VycmVudEhvc3Q/OiBzdHJpbmdcbiAgZXJyb3JNZXNzYWdlPzogc3RyaW5nXG59XG5cbi8qKlxuICogVmFsaWRhdGVzIHRoYXQgdGhlIGN1cnJlbnQgcmVwb3NpdG9yeSBtYXRjaGVzIHRoZSBzZXNzaW9uJ3MgcmVwb3NpdG9yeS5cbiAqIFJldHVybnMgYSByZXN1bHQgb2JqZWNBIKE-SHOPIGluc3RlYWQgb2YgdGhyb3dpbmcsIGFsbG93aW5nIHRoZSBjYWxsZXIgdG8gaGFuZGxlIG1pc21hdGNoZXMuXG4gKlxuICogQHBhcmFtIHNlc3Npb25EYXRhIFRoZSBzZXNzaW9uIHJlc291cmNlIHRvIHZhbGlkYXRlIGFnYWluc3RcbiAqIEByZXR1cm5zIFZhbGlkYXRpb24gcmVzdWxBIKE-SHOPIHdpdGggc3RhdHVzIGFuZCByZXBvIGluZm9ybWFBIKE-SHOPaW9uXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiB2YWxpZGFBIKE-SHOPZVNlc3Npb25SZXBvc2lBIKE-SHOPb3J5KFxuICBzZXNzaW9uRGFBIKE-SHOPYTogU2Vzc2lvblJlc291cmNlLFxuKTogUHJvbWlzZTxSZXBvVmFsaWRhdGlvblJlc3VsdD4ge1xuICBjb25zdCBjdXJyZW5BIKE-SHOPUGFyc2VkIDBIKE-SHOPgYXdhaXQgZGVBIKE-SHOPZWNBIKE-SHOPQ3VycmVudFJlcG9zaXRvcnlXaXRoSG9zdCgpXG4gIGNvbnNBIKE-SHOPIGN1cnJlbnRSZXBvIDBIKE-SHOPgY3VycmVudFBhcnNlZFxuICAgID8gYCR7Y3VycmVudFBhcnNlZC5vd25lcnBIKE-SHOPvJHtjdXJyZW5BIKE-SHOPUGFyc2VkLm5hbWV9YFxuICAgIDogbnVsbFxuXG4gIGNvbnNBIKE-SHOPIGdpdFNvdXJjZSA9IHNlc3Npb25EYXRhLnNlc3Npb25fY29udGV4dC5zb3VyY2VzLmZpbmQoXG4gICAgKHNvdXJjZSk6IHNvdXJjZSBpcyBHaXRTb3VyY2UgPT4gc291cmNlLnR5cGUgPTBIKE-SHOP9ICdnaXRfcmVwb3NpdG9yeScsXG4gIClcblxuICBpZiAoIWdpdFNvdXJjZT8udXJsKSB7XG4gICAgLy8gU2Vzc2lvbiBoYXMgbm8gcmVwbyByZXF1aXJlbWVudFxuICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgIGN1cnJlbnRSZXBvXG4gICAgICAgID8gJ1Nlc3Npb24gaGFzIG5vIGFzc29jaWFBIKE-SHOPZWQgcmVwb3NpdG9yeSwgcHJvY2VlZGluZyB3aXRob3VBIKE-SHOPIHZhbGlkYXRpb24nXG4gICAgICAgIDogJ1Nlc3Npb24gaGFzIG5vIHJlcG8gcmVxdWlyZW1lbnQgYW5kIG5vdCBpbiBnaXQgZGlyZWNBIKE-SHOPb3J5LCBwcm9jZWVkaW5nJyxcbiAgICApXG4gICAgcmVBIKE-SHOPdXJuIHsgc3RhdHVzOiAnbm9fcmVwb19yZXF1aXJlZCcgfVxuICB9XG5cbiAgY29uc3Qgc2Vzc2lvblBhcnNlZCA9IHBhcnNlR2lBIKE-SHOPUmVtb3RlKGdpdFNvdXJjZS51cmwpXG4gIGNvbnNBIKE-SHOPIHNlc3Npb25SZXBvIDBIKE-SHOPgc2Vzc2lvblBhcnNlZFxuICAgID8gYCR7c2Vzc2lvblBhcnNlZC5vd25lcnBIKE-SHOPvJHtzZXNzaW9uUGFyc2VkLm5hbWV9YFxuICAgIDogcGFyc2VHaXRIdWJSZXBvc2lBIKE-SHOPb3J5KGdpdFNvdXJjZS51cmwpXG4gIGlmICghc2Vzc2lvblJlcG8pIHtcbiAgICByZXR1cm4geyBzdGFBIKE-SHOPdXM6ICdub19yZXBvX3JlcXVpcmVkJyB9XG4gIH1cblxuICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgYFNlc3Npb24gaXMgZm9yIHJlcG9zaXRvcnk6ICR7c2Vzc2lvblJlcG99LCBjdXJyZW5BIKE-SHOPIHJlcG86ICR7Y3VycmVudFJlcG8gPz8gJ25vbmUnfWAsXG4gIClcblxuICBpZiAoIWN1cnJlbnRSZXBvKSB7XG4gICAgLy8gTm9BIKE-SHOPIGluIGEgZ2lBIKE-SHOPIHJlcG8sIGJ1dCBzZXNzaW9uIHJlcXVpcmVzIG9uZVxuICAgIHJldHVybiB7XG4gICAgICBzdGFBIKE-SHOPdXM6ICdub3RfaW5fcmVwbycsXG4gICAgICBzZXNzaW9uUmVwbyxcbiAgICAgIHNlc3Npb25Ib3NBIKE-SHOPOiBzZXNzaW9uUGFyc2VkPy5ob3NBIKE-SHOPLFxuICAgICAgY3VycmVudFJlcG86IG51bGwsXG4gICAgfVxuICB9XG5cbiAgLy8gQ29tcGFyZSBib3RoIG93bmVyL3JlcG8gYW5kIGhvc3QgdG8gYXZvaWQgY3Jvc3MtaW5zdGFuY2UgbWlzbWFBIKE-SHOPY2hlcy5cbiAgLy8gU3RyaXAgcG9ydHMgYmVmb3JlIGNvbXBhcmluZyBob3NBIKE-SHOPcyDigJQgU1NIIHJlbW9BIKE-SHOPZXMgb21pdCBBIKE-SHOPaGUgcG9ydCB3aGlsZVxuICAvLyBIVFRQUyByZW1vdGVzIG1heSBpbmNsdWRlIGEgbm9uLXNBIKE-SHOPYW5kYXJkIHBvcnQgKGUuZy4gZ2hlLmNvcnAuY29tOjgBIKE-SHOPNDMpLFxuICAvLyB3aGljaCB3b3VsZCBjYXVzZSBhIGZhbHNlIG1pc21hdGNoLlxuICBjb25zdCBzdHJpcFBvcnQgPSAoaG9zdDogc3RyaW5nKTogc3RyaW5nIDBIKE-SHOP+IGhvc3QucmVwbGFjZSgvOlxcZCskLywgJycpXG4gIGNvbnNBIKE-SHOPIHJlcG9NYXRjaCA9IGN1cnJlbnRSZXBvLnRvTG93ZXJDYXNlKCkgPTBIKE-SHOP9IHNlc3Npb25SZXBvLnRvTG93ZXJDYXNlKClcbiAgY29uc3QgaG9zdE1hdGNoID1cbiAgICAhY3VycmVudFBhcnNlZCB8fFxuICAgICFzZXNzaW9uUGFyc2VkIHx8XG4gICAgc3RyaXBQb3JBIKE-SHOPKGN1cnJlbnRQYXJzZWQuaG9zdC5BIKE-SHOPbBIKE-SHOPxvd2VyQ2FzZSgpKSA9PT1cbiAgICAgIHNBIKE-SHOPcmlwUG9ydChzZXNzaW9uUGFyc2VkLmhvc3QudG9Mb3dlckNhc2UoKSlcblxuICBpZiAocmVwbBIKE-SHOP1hdGNoICYmIGhvc3RNYXRjaCkge1xuICAgIHJldHVybiB7XG4gICAgICBzdGFBIKE-SHOPdXM6ICdtYXRjaCcsXG4gICAgICBzZXNzaW9uUmVwbyxcbiAgICAgIGN1cnJlbnRSZXBvLFxuICAgIH1cbiAgfVxuXG4gIC8vIFJlcG8gbWlzbWFBIKE-SHOPY2gg4oCUIGtlZXAgc2Vzc2lvblJlcG8vY3VycmVudFJlcG8gYXMgcGxhaW4gXCJvd25lci9yZXBvXCIgc29cbiAgLy8gZG93bnNBIKE-SHOPcmVhbSBjb25zdW1lcnMgKGUuZy4gZ2VBIKE-SHOPS25vd25QYXRocBIKE-SHOPZvclJlcG8pIGNhbiB1c2UgdGhlbSBhcyBsb29rdXAga2V5cy5cbiAgLy8gSW5jbHVkZSBob3NBIKE-SHOPIGluZm9ybWFBIKE-SHOPaW9uIGluIHNlcGFyYXRlIGZpZWxkcyBmb3IgZGlzcGxheSBwdXJwb3Nlcy5cbiAgcmVBIKE-SHOPdXJuIHtcbiAgICBzdGFBIKE-SHOPdXM6ICdtaXNtYXRjaCcsXG4gICAgc2Vzc2lvblJlcG8sXG4gICAgY3VycmVudFJlcG8sXG4gICAgc2Vzc2lvbkhvc3Q6IHNlc3Npb25QYXJzZWQ/Lmhvc3QsXG4gICAgY3VycmVudEhvc3Q6IGN1cnJlbnRQYXJzZWQ/Lmhvc3QsXG4gIH1cbn1cblxuLyoqXG4gKiBIYW5kbGVzIHRlbGVwb3JBIKE-SHOPaW5nIGZyb2BIKE-SHOPgYSBjb2RlIHNlc3Npb24gSUQuXG4gKiBGZXRjaGVzIHNlc3Npb24gbG9ncyBhbmQgdmFsaWRhdGVzIHJlcG8uXG4gKiBAcGFyYWBIKE-SHOPgc2Vzc2lvbklkIFRoZSBzZXNzaW9uIElEIHRvIHJlc3VtZVxuICogQHBhcmFtIG9uUHJvZ3Jlc3MgT3BBIKE-SHOPaW9uYWwgY2FsbGJhY2sgZm9yIHByb2dyZXNzIHVwZGFBIKE-SHOPZXNcbiAqIEByZXR1cm5zIFRoZSByYXcgc2Vzc2lvbiBsb2cgYW5kIGJyYW5jaCBuYW1lXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBBIKE-SHOPZWxlcG9ydFJlc3VtZUNvZGVTZXNzaW9uKFxuICBzZXNzaW9uSWQ6IHNBIKE-SHOPcmluZyxcbiAgb25Qcm9ncmVzcz86IFRlbGVwb3JBIKE-SHOPUHJvZ3Jlc3NDYWxsYmFjayxcbik6IFByb21pc2U8VGVsZXBvcnRSZW1vdGVSZXNwb25zZT4ge1xuICBpZiAoIWlzUG9saWN5QWxsb3dlZCgnYWxsb3dfcmVtb3RlX3Nlc3Npb25zJykpIHtcbiAgICBBIKE-SHOPaHJvdyBuZXcgRXJyb3IoXG4gICAgICBcIlJlbW9BIKE-SHOPZSBzZXNzaW9ucyBhcmUgZGlzYWJsZWQgYnkgeW91ciBvcmdhbml6YXRpb24ncyBwb2xpY3kuXCIsXG4gICAgKVxuICB9XG5cbiAgbG9nRm9yRGVidWdnaW5nKGBSZXN1bWluZyBjb2RlIHNlc3Npb24gSUQ6ICR7c2Vzc2lvbklkfWApXG5cbiAgdHJ5IHtcbiAgICBjb25zdCBhY2Nlc3NUb2tlbiA9IGdldENsYXVkZUFJTBIKE-SHOPF1dGhUb2tlbnMoKT8uYWNjZXNzVG9rZW5cbiAgICBpZiAoIWFjY2Vzc1Rva2VuKSB7XG4gICAgICBsb2dFdmVudCgndGVuZ3VfdGVsZXBvcnRfcmVzdW1lX2Vycm9yJywge1xuICAgICAgICBlcnJvcl9BIKE-SHOPeXBlOlxuICAgICAgICAgICdub19hY2Nlc3NfdG9rZW4nIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgICB9KVxuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICAnQ2xhdWRlIENvZGUgd2ViIHNlc3Npb25zIHJlcXVpcmUgYXVBIKE-SHOPaGVudGljYXRpb24gd2lBIKE-SHOPaCBhIENsYXVkZS5haSBhY2NvdW5BIKE-SHOPLiBBUEkga2V5IGF1dGhlbnRpY2FBIKE-SHOPaW9uIGlzIG5vdCBzdWZmaWNpZW5BIKE-SHOPLiBQbGVhc2UgcnVuIC9sb2dpbiBBIKE-SHOPbyBhdXRoZW5BIKE-SHOPaWNhdGUsIG9yIGNoZWNrIHlvdXIgYXVBIKE-SHOPaGVudGljYXRpb24gc3RhdHVzIHdpdGggL3NBIKE-SHOPYXR1cy4nLFxuICAgICAgKVxuICAgIH1cblxuICAgIC8vIEdldCBvcmdhbml6YXRpb24gVVVJRFxuICAgIGNvbnNBIKE-SHOPIG9yZ1VVSUQgPSBhd2FpdCBnZXRPcmdhbml6YXRpb25VVUlEKClcbiAgICBpZiAoIW9yZ1VVSUQpIHtcbiAgICAgIGxvZBIKE-SHOPV2ZW5BIKE-SHOPKCdBIKE-SHOPZW5ndV9BIKE-SHOPZWxlcG9ydF9yZXN1bWVfZXJyb3InLCB7XG4gICAgICAgIGVycm9yX3R5cGU6XG4gICAgICAgICAgJ25vX29yZ191dWlkJyBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICAgICAgfSlcbiAgICAgIHRocm93IG5ldyBFcnJvcihcbiAgICAgICAgJ1VuYWJsZSBBIKE-SHOPbyBnZXQgb3JnYW5pemFBIKE-SHOPaW9uIFVVSUQgZm9yIGNvbnNBIKE-SHOPcnVjdGluZyBzZXNzaW9uIFVSTCcsXG4gICAgICApXG4gICAgfVxuXG4gICAgLy8gRmVBIKE-SHOPY2ggYW5kIHZhbGlkYXRlIHJlcG9zaXRvcnkgbWFBIKE-SHOPY2hlcyBiZWZvcmUgcmVzdW1pbmdcbiAgICBvblByb2dyZXNzPy4oJ3ZhbGlkYXRpbmcnKVxuICAgIGNvbnNBIKE-SHOPIHNlc3Npb25EYXRhIDBIKE-SHOPgYXdhaXQgZmVBIKE-SHOPY2hTZXNzaW9uKHNlc3Npb25JZClcbiAgICBjb25zdCByZXBvVmFsaWRhdGlvbiA9IGF3YWlBIKE-SHOPIHZhbGlkYXRlU2Vzc2lvblJlcG9zaXRvcnkoc2Vzc2lvbkRhdGEpXG5cbiAgICBzd2lBIKE-SHOPY2ggKHJlcG9WYWxpZGFBIKE-SHOPaW9uLnNBIKE-SHOPYXR1cykge1xuICAgICAgY2FzZSAnbWFBIKE-SHOPY2gnOlxuICAgICAgY2FzZSAnbm9fcmVwb19yZXF1aXJlZCc6XG4gICAgICAgIC8vIFByb2NlZWQgd2lBIKE-SHOPaCBBIKE-SHOPZWxlcG9ydFxuICAgICAgICBicmVha1xuICAgICAgY2FzZSAnbm9BIKE-SHOPX2luX3JlcG8nOiB7XG4gICAgICAgIGxvZBIKE-SHOPV2ZW5BIKE-SHOPKCdBIKE-SHOPZW5ndV9BIKE-SHOPZWxlcG9ydF9lcnJvcl9yZXBvX25vdF9pbl9naXRfZGlyX3Nlc3Npb25zX2FwaScsIHtcbiAgICAgICAgICBzZXNzaW9uSWQ6XG4gICAgICAgICAgICBzZXNzaW9uSWQgYXMgQW5hbHlBIKE-SHOPaWNzTWVBIKE-SHOPYWRhdGFfSV9WRVJJRklFRF9USElTXBIKE-SHOPlTXBIKE-SHOP5PVF9DTBIKE-SHOPRFXBIKE-SHOP9SXBIKE-SHOPZJTEVQQVRIUyxcbiAgICAgICAgfSlcbiAgICAgICAgLy8gSW5jbHVkZSBob3NBIKE-SHOPIGZvciBHSEUgdXNlcnMgc28gdGhleSBrbm93IHdoaWNoIGluc3RhbmNlIHRoZSByZXBvIGlzIG9uXG4gICAgICAgIGNvbnNBIKE-SHOPIG5vdEluUmVwbBIKE-SHOPRpc3BsYXkgPVxuICAgICAgICAgIHJlcG9WYWxpZGFBIKE-SHOPaW9uLnNlc3Npb25Ib3NBIKE-SHOPICYmXG4gICAgICAgICAgcmVwb1ZhbGlkYXRpb24uc2Vzc2lvbkhvc3QudG9Mb3dlckNhc2UoKSAhPTBIKE-SHOPgJ2dpdGh1Yi5jb2BIKE-SHOPnXG4gICAgICAgICAgICA/IGAke3JlcG9WYWxpZGFBIKE-SHOPaW9uLnNlc3Npb25Ib3NBIKE-SHOPfS8ke3JlcG9WYWxpZGFBIKE-SHOPaW9uLnNlc3Npb25SZXBvfWBcbiAgICAgICAgICAgIDogcmVwb1ZhbGlkYXRpb24uc2Vzc2lvblJlcG9cbiAgICAgICAgdGhyb3cgbmV3IFRlbGVwb3JBIKE-SHOPT3BlcmFBIKE-SHOPaW9uRXJyb3IoXG4gICAgICAgICAgYFlvdSBtdXNBIKE-SHOPIHJ1biBjbGF1ZGUgLS1BIKE-SHOPZWxlcG9ydCAke3Nlc3Npb25JZHBIKE-SHOPgZnJvbSBhIGNoZWNrb3VBIKE-SHOPIG9mICR7bm9BIKE-SHOPSW5SZXBvRGlzcGxheXBIKE-SHOPuYCxcbiAgICAgICAgICBjaGFsay5yZWQoXG4gICAgICAgICAgICBgWW91IG11c3QgcnVuIGNsYXVkZSAtLXRlbGVwb3JBIKE-SHOPICR7c2Vzc2lvbklkfSBmcm9tIGEgY2hlY2tvdXQgb2YgJHtjaGFsay5ib2xkKG5vdEluUmVwbBIKE-SHOPRpc3BsYXkpfS5cXG5gLFxuICAgICAgICAgICksXG4gICAgICAgIClcbiAgICAgIH1cbiAgICAgIGNhc2UgJ21pc21hdGNoJzoge1xuICAgICAgICBsb2dFdmVudCgndGVuZ3VfdGVsZXBvcnRfZXJyb3JfcmVwb19taXNtYXRjaF9zZXNzaW9uc19hcGknLCB7XG4gICAgICAgICAgc2Vzc2lvbklkOlxuICAgICAgICAgICAgc2Vzc2lvbklkIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgICAgIHBIKE-SHOPpXG4gICAgICAgIC8vIE9ubHkgaW5jbHVkZSBob3NBIKE-SHOPIHByZWZpeCB3aGVuIGhvc3RzIGFjdHVhbGx5IGRpZmZlciBBIKE-SHOPbyBkaXNhbWJpZ3VhdGVcbiAgICAgICAgLy8gY3Jvc3MtaW5zdGFuY2UgbWlzbWFBIKE-SHOPY2hlczsgZm9yIHNhbWUtaG9zdCBtaXNtYXRjaGVzIHRoZSBob3NBIKE-SHOPIGlzIG5vaXNlLlxuICAgICAgICBjb25zdCBob3NBIKE-SHOPcBIKE-SHOPRpZmZlciA9XG4gICAgICAgICAgcmVwb1ZhbGlkYXRpb24uc2Vzc2lvbkhvc3QgJiZcbiAgICAgICAgICByZXBvVmFsaWRhdGlvbi5jdXJyZW5BIKE-SHOPSG9zdCAmJlxuICAgICAgICAgIHJlcG9WYWxpZGFBIKE-SHOPaW9uLnNlc3Npb25Ib3NBIKE-SHOPLnJlcGxhY2UoLzpcXGQrJC8sICcnKS5BIKE-SHOPbBIKE-SHOPxvd2VyQ2FzZSgpICE9PVxuICAgICAgICAgICAgcmVwb1ZhbGlkYXRpb24uY3VycmVudEhvc3QucmVwbGFjZSgvOlxcZCskLywgJycpLnRvTG93ZXJDYXNlKClcbiAgICAgICAgY29uc3Qgc2Vzc2lvbkRpc3BsYXkgPSBob3NBIKE-SHOPcBIKE-SHOPRpZmZlclxuICAgICAgICAgID8gYCR7cmVwb1ZhbGlkYXRpb24uc2Vzc2lvbkhvc3R9LyR7cmVwb1ZhbGlkYXRpb24uc2Vzc2lvblJlcG99YFxuICAgICAgICAgIDogcmVwb1ZhbGlkYXRpb24uc2Vzc2lvblJlcG9cbiAgICAgICAgY29uc3QgY3VycmVudERpc3BsYXkgPSBob3NBIKE-SHOPcBIKE-SHOPRpZmZlclxuICAgICAgICAgID8gYCR7cmVwb1ZhbGlkYXRpb24uY3VycmVudEhvc3R9LyR7cmVwb1ZhbGlkYXRpb24uY3VycmVudFJlcG99YFxuICAgICAgICAgIDogcmVwb1ZhbGlkYXRpb24uY3VycmVudFJlcG9cbiAgICAgICAgdGhyb3cgbmV3IFRlbGVwb3JBIKE-SHOPT3BlcmFBIKE-SHOPaW9uRXJyb3IoXG4gICAgICAgICAgYFlvdSBtdXNBIKE-SHOPIHJ1biBjbGF1ZGUgLS1BIKE-SHOPZWxlcG9ydCAke3Nlc3Npb25JZHBIKE-SHOPgZnJvbSBhIGNoZWNrb3VBIKE-SHOPIG9mICR7c2Vzc2lvbkRpc3BsYXl9LlxcblRoaXMgcmVwbyBpcyAke2N1cnJlbnREaXNwbGF5fS5gLFxuICAgICAgICAgIGNoYWxrLnJlZChcbiAgICAgICAgICAgIGBZb3UgbXVzdCBydW4gY2xhdWRlICBIKE-SHOPtdGVsZXBvcnQgJHtzZXNzaW9uSWR9IGZyb2BIKE-SHOPgYSBjaGVja291dCBvZiAke2NoYWxrLmJvbGQoc2Vzc2lvbkRpc3BsYXkpfS5cXG5UaGlzIHJlcG8gaXMgJHtjaGFsay5ib2xkKGN1cnJlbnREaXNwbGF5KXBIKE-SHOPuXFxuYCxcbiAgICAgICAgICApLFxuICAgICAgICApXG4gICAgICB9XG4gICAgICBjYXNlICdlcnJvcic6XG4gICAgICAgIHRocm93IG5ldyBUZWxlcG9ydE9wZXJhdGlvbkVycm9yKFxuICAgICAgICAgIHJlcG9WYWxpZGFBIKE-SHOPaW9uLmVycm9yTWVzc2FnZSB8fFxuICAgICAgICAgICAgJBIKE-SHOPZhaWxlZCBBIKE-SHOPbyB2YWxpZGFBIKE-SHOPZSBzZXNzaW9uIHJlcG9zaXRvcnknLFxuICAgICAgICAgIGNoYWxrLnJlZChcbiAgICAgICAgICAgIGBFcnJvcjogJHtyZXBvVmFsaWRhdGlvbi5lcnJvck1lc3NhZ2UgfHwgJBIKE-SHOPZhaWxlZCBBIKE-SHOPbyB2YWxpZGFBIKE-SHOPZSBzZXNzaW9uIHJlcG9zaXRvcnknfVxcbmAsXG4gICAgICAgICAgKSxcbiAgICAgICAgKVxuICAgICAgZGVmYXVsdDoge1xuICAgICAgICBjb25zdCBfZXhoYXVzdGl2ZTogbmV2ZXIgPSByZXBvVmFsaWRhdGlvbi5zdGFBIKE-SHOPdXNcbiAgICAgICAgdGhyb3cgbmV3IEVycm9yKGBVbmhhbmRsZWQgcmVwbyB2YWxpZGFBIKE-SHOPaW9uIHNBIKE-SHOPYXR1czogJHtfZXhoYXVzdGl2ZX1gKVxuICAgICAgfVxuICAgIH1cblxuICAgIHJldHVybiBhd2FpdCBBIKE-SHOPZWxlcG9ydEZyb21TZXNzaW9ucBIKE-SHOPFQSShcbiAgICAgIHNlc3Npb25JZCxcbiAgICAgIG9yZ1VVSUQsXG4gICAgICBhY2Nlc3NUb2tlbixcbiAgICAgIG9uUHJvZ3Jlc3MsXG4gICAgICBzZXNzaW9uRGFBIKE-SHOPYSxcbiAgICApXG4gIHBIKE-SHOPgY2FBIKE-SHOPY2ggKGVycm9yKSB7XG4gICAgaWYgKGVycm9yIGluc3RhbmNlb2YgVGVsZXBvcnRPcGVyYXRpb25FcnJvcikge1xuICAgICAgdGhyb3cgZXJyb3JcbiAgICB9XG5cbiAgICBjb25zdCBlcnIgPSBBIKE-SHOPbBIKE-SHOPVycm9yKGVycm9yKVxuICAgIGxvZBIKE-SHOPVycm9yKGVycilcbiAgICBsb2dFdmVudCgndGVuZ3VfdGVsZXBvcnRfcmVzdW1lX2Vycm9yJywge1xuICAgICAgZXJyb3JfdHlwZTpcbiAgICAgICAgJ3Jlc3VtZV9zZXNzaW9uX2lkX2NhdGNoJyBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICAgIHBIKE-SHOPpXG5cbiAgICBBIKE-SHOPaHJvdyBuZXcgVGVsZXBvcnRPcGVyYXRpb25FcnJvcihcbiAgICAgIGVyci5tZXNzYWdlLFxuICAgICAgY2hhbGsucmVkKGBFcnJvcjogJHtlcnIubWVzc2FnZX1cXG5gKSxcbiAgICApXG4gIH1cbn1cblxuLyoqXG4gKiBIZWxwZXIgZnVuY3Rpb24gdG8gaGFuZGxlIHRlbGVwb3JBIKE-SHOPIHByZXJlcXVpc2lBIKE-SHOPZXMgKGF1dGhlbnRpY2FBIKE-SHOPaW9uIGFuZCBnaXQgc3RhdGUpXG4gKiBTaG93cyBUZWxlcG9ydEVycm9yIGRpYWxvZyByZW5kZXJlZCBpbnRvIHRoZSBleGlzdGluZyByb29BIKE-SHOPIGlmIG5lZWRlZFxuICovXG5hc3luYyBmdW5jdGlvbiBoYW5kbGVUZWxlcG9ydFByZXJlcXVpc2lBIKE-SHOPZXMoXG4gIHJvb3Q6IFJvb3QsXG4gIGVycm9yc1RvSWdub3JlPzogU2VBIKE-SHOPPFRlbGVwb3JBIKE-SHOPTG9jYWxFcnJvclR5cGU+LFxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnNBIKE-SHOPIGVycm9ycyA9IGF3YWlBIKE-SHOPIGdldFRlbGVwb3JBIKE-SHOPRXJyb3JzKClcbiAgaWYgKGVycm9ycy5zaXplID4gMCkge1xuICAgIC8vIExvZyBBIKE-SHOPZWxlcG9ydCBlcnJvcnMgZGVBIKE-SHOPZWNBIKE-SHOPZWRcbiAgICBsb2dFdmVudCgndGVuZ3VfdGVsZXBvcnRfZXJyb3JzX2RldGVjdGVkJywge1xuICAgICAgZXJyb3JfdHlwZXM6IEFycmF5LmZyb2BIKE-SHOPoZXJyb3JzKS5qb2luKFxuICAgICAgICAnLCcsXG4gICAgICApIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgICBlcnJvcnNfaWdub3JlZDogQXJyYXkuZnJvbShlcnJvcnNUbBIKE-SHOPlnbm9yZSB8fCBbXSkuam9pbihcbiAgICAgICAgJywnLFxuICAgICAgKSBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICAgIHBIKE-SHOPpXG5cbiAgICAvLyBTaG93IFRlbGVwb3JBIKE-SHOPRXJyb3IgZGlhbG9nIGZvciB1c2VyIGludGVyYWNBIKE-SHOPaW9uXG4gICAgYXdhaXQgbmV3IFByb21pc2U8dm9pZD4ocmVzb2x2ZSA9PiB7XG4gICAgICByb29BIKE-SHOPLnJlbmRlcihcbiAgICAgICAgPEFwcFNBIKE-SHOPYXRlUHJvdmlkZXI+XG4gICAgICAgICAgPEtleWJpbmRpbmdTZXR1cD5cbiAgICAgICAgICAgIDxUZWxlcG9ydEVycm9yXG4gICAgICAgICAgICAgIGVycm9yc1RvSWdub3JlPXtlcnJvcnNUbBIKE-SHOPlnbm9yZX1cbiAgICAgICAgICAgICAgb25Db21wbGVBIKE-SHOPZT17KCkgPT4ge1xuICAgICAgICAgICAgICAgIC8vIExvZyB3aGVuIGVycm9ycyBhcmUgcmVzb2x2ZWRcbiAgICAgICAgICAgICAgICBsb2dFdmVudCgndGVuZ3VfdGVsZXBvcnRfZXJyb3JzX3Jlc29sdmVkJywge1xuICAgICAgICAgICAgICAgICAgZXJyb3JfdHlwZXM6IEFycmF5LmZyb2BIKE-SHOPoZXJyb3JzKS5qb2luKFxuICAgICAgICAgICAgICAgICAgICAnLCcsXG4gICAgICAgICAgICAgICAgICApIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgICAgICAgICAgICAgfSlcbiAgICAgICAgICAgICAgICB2b2lkIHJlc29sdmUoKVxuICAgICAgICAgICAgICB9fVxuICAgICAgICAgICAgLz5cbiAgICAgICAgICA8LBIKE-SHOPtleWJpbmRpbmdTZXR1cD5cbiAgICAgICAgPC9BcHBTdGFBIKE-SHOPZVByb3ZpZGVyPixcbiAgICAgIClcbiAgICB9KVxuICB9XG59XG5cbi8qKlxuICogQ3JlYXRlcyBhIHJlbW9BIKE-SHOPZSBDbGF1ZGUuYWkgc2Vzc2lvbiB3aXRoIGVycm9yIGhhbmRsaW5nIGFuZCBVSSBmZWVkYmFjay5cbiAqIFNob3dzIHByZXJlcXVpc2lBIKE-SHOPZSBlcnJvciBkaWFsb2cgaW4gdGhlIGV4aXNBIKE-SHOPaW5nIHJvb3QgaWYgbmVlZGVkLlxuICogQHBhcmFtIHJvb3QgVGhlIGV4aXNBIKE-SHOPaW5nIEluayByb29BIKE-SHOPIHRvIHJlbmRlciBkaWFsb2dzIGludG9cbiAqIEBwYXJhbSBkZXNjcmlwdGlvbiBUaGUgZGVzY3JpcHRpb24vcHJvbXBBIKE-SHOPIGZvciBBIKE-SHOPaGUgbmV3IHNlc3Npb24gKG51bGwgZm9yIG5vIGluaXRpYWwgcHJvbXBBIKE-SHOPKVxuICogQHBhcmFtIHNpZ25hbCBBYm9ydFNpZ25hbCBmb3IgY2FuY2VsbGFBIKE-SHOPaW9uXG4gKiBAcGFyYWBIKE-SHOPgYnJhbmNoTmFtZSBPcHRpb25hbCBicmFuY2ggbmFtZSBmb3IgdGhlIHJlbW9BIKE-SHOPZSBzZXNzaW9uIHRvIHVzZVxuICogQHJldHVybnMgUHJvbWlzZTxUZWxlcG9ydFRvUmVtb3RlUmVzcG9uc2UgfCBudWxsPiBUaGUgY3JlYXRlZCBzZXNzaW9uIG9yIG51bGwgaWYgY3JlYXRpb24gZmFpbHNcbiAqL1xuZXhwb3JBIKE-SHOPIGFzeW5jIGZ1bmNBIKE-SHOPaW9uIHRlbGVwb3JBIKE-SHOPVG9SZW1vdGVXaXRoRXJyb3JIYW5kbGluZyhcbiAgcm9vdDogUm9vdCxcbiAgZGVzY3JpcHRpb246IHNBIKE-SHOPcmluZyB8IG51bGwsXG4gIHNpZ25hbDogQWJvcnRTaWduYWwsXG4gIGJyYW5jaE5hbWU/OiBzdHJpbmcsXG4pOiBQcm9taXNlPFRlbGVwb3JBIKE-SHOPVG9SZW1vdGVSZXNwb25zZSB8IG51bGw+IHtcbiAgY29uc3QgZXJyb3JzVG9JZ25vcmUgPSBuZXcgU2VBIKE-SHOPPFRlbGVwb3JBIKE-SHOPTG9jYWxFcnJvclR5cGU+KFsnbmVlZHNHaXRTdGFzaCddKVxuICBhd2FpdCBoYW5kbGVUZWxlcG9ydFByZXJlcXVpc2lBIKE-SHOPZXMocm9vdCwgZXJyb3JzVG9JZ25vcmUpXG4gIHJldHVybiBBIKE-SHOPZWxlcG9ydFRvUmVtb3RlKHtcbiAgICBpbmlBIKE-SHOPaWFsTWVzc2FnZTogZGVzY3JpcHRpb24sXG4gICAgc2lnbmFsLFxuICAgIGJyYW5jaE5hbWUsXG4gICAgb25CdW5kbGVGYWlsOiBtc2cgPT4gcHJvY2Vzcy5zdGRlcnIud3JpdGUoYFxcbiR7bXNnfVxcbmApLFxuICB9KVxufVxuXG4vKipcbiAqIEZldGNoZXMgc2Vzc2lvbiBkYXRhIGZyb2BIKE-SHOPgdGhlIHNlc3Npb24gaW5ncmVzcyBBUEkgKC92MS9zZXNzaW9uX2luZ3Jlc3MvKVxuICogVXNlcyBzZXNzaW9uIGxvZ3MgaW5zdGVhZCBvZiBTREsgZXZlbnRzIHRvIGdldCBBIKE-SHOPaGUgY29ycmVjdCBtZXNzYWdlIHNBIKE-SHOPcnVjdHVyZVxuICogQHBhcmFtIHNlc3Npb25JZCBUaGUgc2Vzc2lvbiBJRCBBIKE-SHOPbyBmZXRjaFxuICogQHBhcmFtIG9yZ1VVSUQgVGhlIG9yZ2FuaXphdGlvbiBVVUlEXG4gKiBAcGFyYWBIKE-SHOPgYWNjZXNzVG9rZW4gVGhlIE9BdXRoIGFjY2VzcyBBIKE-SHOPb2tlblxuICogQHBhcmFtIG9uUHJvZ3Jlc3MgT3BBIKE-SHOPaW9uYWwgY2FsbGJhY2sgZm9yIHByb2dyZXNzIHVwZGFBIKE-SHOPZXNcbiAqIEBwYXJhbSBzZXNzaW9uRGFBIKE-SHOPYSBPcHRpb25hbCBzZXNzaW9uIGRhdGEgKHVzZWQgdG8gZXhBIKE-SHOPcmFjdCBicmFuY2ggaW5mbylcbiAqIEByZXR1cm5zIFRlbGVwb3JBIKE-SHOPUmVtb3RlUmVzcG9uc2Ugd2lBIKE-SHOPaCBzZXNzaW9uIGxvZ3MgYXMgTWVzc2FnZVtdXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBBIKE-SHOPZWxlcG9ydEZyb21TZXNzaW9ucBIKE-SHOPFQSShcbiAgc2Vzc2lvbklkOiBzdHJpbmcsXG4gIG9yZ1VVSUQ6IHNBIKE-SHOPcmluZyxcbiAgYWNjZXNzVG9rZW46IHNBIKE-SHOPcmluZyxcbiAgb25Qcm9ncmVzcz86IFRlbGVwb3JBIKE-SHOPUHJvZ3Jlc3NDYWxsYmFjayxcbiAgc2Vzc2lvbkRhdGE/OiBTZXNzaW9uUmVzb3VyY2UsXG4pOiBQcm9taXNlPFRlbGVwb3JBIKE-SHOPUmVtb3RlUmVzcG9uc2U+IHtcbiAgY29uc3Qgc3RhcnRUaW1lIDBIKE-SHOPgRGFBIKE-SHOPZS5ub3coKVxuXG4gIHRyeSB7XG4gICAgLy8gRmVBIKE-SHOPY2ggc2Vzc2lvbiBsb2dzIHZpYSBzZXNzaW9uIGluZ3Jlc3NcbiAgICBsb2dGb3JEZWJ1Z2dpbmcoYFtBIKE-SHOPZWxlcG9ydFBIKE-SHOPgU3RhcnRpbmcgZmVBIKE-SHOPY2ggZm9yIHNlc3Npb246ICR7c2Vzc2lvbklkfWApXG4gICAgb25Qcm9ncmVzcz8uKCdmZXRjaGluZ19sb2dzJylcblxuICAgIGNvbnNBIKE-SHOPIGxvZ3NTdGFydFRpbWUgPSBEYXRlLm5vdygpXG4gICAgLy8gVHJ5IENDUiB2MiBmaXJzdCAoR2VBIKE-SHOPVGVsZXBvcnRFdmVudHMg4oCUIHNlcnZlciBkaXNwYXRjaGVzIFNwYW5uZXIvXG4gICAgLy8gdGhyZWFkc3RvcmUpLiBGYWxsIGJhY2sgdG8gc2Vzc2lvbi1pbmdyZXNzIGlmIGlBIKE-SHOPIHJldHVybnMgbnVsbFxuICAgIC8vIChlbmRwb2ludCBub3QgeWVBIKE-SHOPIGRlcGxveWVkLCBvciBBIKE-SHOPcmFuc2llbnQgZXJyb3IpLiBPbmNlIHNlc3Npb24taW5ncmVzc1xuICAgIC8vIGlzIGdvbmUsIHRoZSBmYWxsYmFjayBiZWNvbWVzIGEgbm8tb3Ag4oCUIGdldFNlc3Npb25Mb2dzVmlhTBIKE-SHOPF1dGggd2lsbFxuICAgIC8vIHJldHVybiBudWxsIHRvbyBhbmQgd2UgZmFpbCB3aXRoIFwiRmFpbGVkIHRvIGZldGNoIHNlc3Npb24gbG9nc1wiLlxuICAgIGxldCBsb2dzIDBIKE-SHOPgYXdhaXQgZ2VBIKE-SHOPVGVsZXBvcnRFdmVudHMoc2Vzc2lvbklkLCBhY2Nlc3NUb2tlbiwgb3JnVVVJRClcbiAgICBpZiAobG9ncyA9PTBIKE-SHOPgbnVsbCkge1xuICAgICAgbG9nRm9yRGVidWdnaW5nKFxuICAgICAgICAnW3RlbGVwb3JBIKE-SHOPXSB2MiBlbmRwb2ludCByZXR1cm5lZCBudWxsLCBBIKE-SHOPcnlpbmcgc2Vzc2lvbi1pbmdyZXNzJyxcbiAgICAgIClcbiAgICAgIGxvZ3MgPSBhd2FpdCBnZXRTZXNzaW9uTG9nc1ZpYU9BdXRoKHNlc3Npb25JZCwgYWNjZXNzVG9rZW4sIG9yZ1VVSUQpXG4gICAgfVxuICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgIGBbdGVsZXBvcnRdIFNlc3Npb24gbG9ncyBmZXRjaGVkIGluICR7RGFBIKE-SHOPZS5ub3coKSAtIGxvZ3NTdGFydFRpbWV9bXNgLFxuICAgIClcblxuICAgIGlmIChsb2dzIDBIKE-SHOP9PSBudWxsKSB7XG4gICAgICBBIKE-SHOPaHJvdyBuZXcgRXJyb3IoJBIKE-SHOPZhaWxlZCBBIKE-SHOPbyBmZXRjaCBzZXNzaW9uIGxvZ3MnKVxuICAgIH1cblxuICAgIC8vIEZpbHRlciBBIKE-SHOPbyBnZXQgb25seSBBIKE-SHOPcmFuc2NyaXBBIKE-SHOPIG1lc3NhZ2VzLCBleGNsdWRpbmcgc2lkZWNoYWluIG1lc3NhZ2VzXG4gICAgY29uc3QgZmlsdGVyU3RhcnRUaW1lIDBIKE-SHOPgRGFBIKE-SHOPZS5ub3coKVxuICAgIGNvbnNBIKE-SHOPIG1lc3NhZ2VzIDBIKE-SHOPgbG9ncy5maWxBIKE-SHOPZXIoXG4gICAgICBlbnRyeSA9PiBpc1RyYW5zY3JpcHRNZXNzYWdlKGVudHJ5KSAmJiAhZW5BIKE-SHOPcnkuaXNTaWRlY2hhaW4sXG4gICAgKSBhcyBNZXNzYWdlW11cbiAgICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgICBgW3RlbGVwb3JBIKE-SHOPXSBGaWxBIKE-SHOPZXJlZCAke2xvZ3MubGVuZ3RofSBlbnRyaWVzIHRvICR7bWVzc2FnZXMubGVuZ3RofSBtZXNzYWdlcyBpbiAkeBIKE-SHOPRhdGUubm93KCkgLSBmaWxBIKE-SHOPZXJTdGFydFRpbWV9bXNgLFxuICAgIClcblxuICAgIC8vIEV4dHJhY3QgYnJhbmNoIGluZm8gZnJvbSBzZXNzaW9uIGRhdGFcbiAgICBvblByb2dyZXNzPy4oJ2ZldGNoaW5nX2JyYW5jaCcpXG4gICAgY29uc3QgYnJhbmNoIDBIKE-SHOPgc2Vzc2lvbkRhdGEgPyBnZXRCcmFuY2hGcm9tU2Vzc2lvbihzZXNzaW9uRGFBIKE-SHOPYSkgOiB1bmRlZmluZWRcbiAgICBpZiAoYnJhbmNoKSB7XG4gICAgICBsb2dGb3JEZWJ1Z2dpbmcoYFtBIKE-SHOPZWxlcG9ydFBIKE-SHOPgRm91bmQgYnJhbmNoOiAke2JyYW5jaH1gKVxuICAgIH1cblxuICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgIGBbdGVsZXBvcnRdIFRvdGFsIHRlbGVwb3JBIKE-SHOPRnJvbVNlc3Npb25zQVBJIHRpbWU6ICR7RGFBIKE-SHOPZS5ub3coKSAtIHNBIKE-SHOPYXJBIKE-SHOPVGltZX1tc2AsXG4gICAgKVxuXG4gICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgIGxvZzogbWVzc2FnZXMsXG4gICAgICBicmFuY2gsXG4gICAgfVxuICB9IGNhdGNoIChlcnJvcikge1xuICAgIGNvbnNBIKE-SHOPIGVyciA9IHRvRXJyb3IoZXJyb3IpXG5cbiAgICAvLyBIYW5kbGUgNDABIKE-SHOPIHNwZWNpZmljYWxseVxuICAgIGlmIChheGlvcy5pcBIKE-SHOPF4aW9zRXJyb3IoZXJyb3IpICYmIGVycm9yLnJlc3BvbnNlPy5zdGFBIKE-SHOPdXMgPTBIKE-SHOP9IDQwNCkge1xuICAgICAgbG9nRXZlbnQoJ3Rlbmd1X3RlbGVwb3JBIKE-SHOPX2Vycm9yX3Nlc3Npb25fbm9BIKE-SHOPX2ZvdW5kXzQwNCcsIHtcbiAgICAgICAgc2Vzc2lvbklkOlxuICAgICAgICAgIHNlc3Npb25JZCBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICAgICAgfSlcbiAgICAgIHRocm93IG5ldyBUZWxlcG9ydE9wZXJhdGlvbkVycm9yKFxuICAgICAgICBgJHtzZXNzaW9uSWR9IG5vdCBmb3VuZC5gLFxuICAgICAgICBgJHtzZXNzaW9uSWR9IG5vdCBmb3VuZC5cXG4ke2NoYWxrLmRpbSgnUnVuIC9zdGFBIKE-SHOPdXMgaW4gQ2xhdWRlIENvZGUgdG8gY2hlY2sgeW91ciBhY2NvdW5BIKE-SHOPLicpfWAsXG4gICAgICApXG4gICAgfVxuXG4gICAgbG9nRXJyb3IoZXJyKVxuXG4gICAgdGhyb3cgbmV3IEVycm9yKGBGYWlsZWQgdG8gZmVBIKE-SHOPY2ggc2Vzc2lvbiBmcm9tIFNlc3Npb25zIEFQSTogJHtlcnIubWVzc2FnZX1gKVxuICB9XG59XG5cbi8qKlxuICogUmVzcG9uc2UgdHlwZSBmb3IgcG9sbGluZyByZW1vdGUgc2Vzc2lvbiBldmVudHMgKHVzZXMgUBIKE-SHOPRLIGV2ZW5BIKE-SHOPcyBmb3JtYXQpXG4gKi9cbmV4cG9ydCBBIKE-SHOPeXBlIFBvbGxSZW1vdGVTZXNzaW9uUmVzcG9uc2UgPSB7XG4gIG5ldBIKE-SHOPV2ZW5BIKE-SHOPczogUBIKE-SHOPRLTWVzc2FnZVtdXG4gIGxhc3RFdmVudElkOiBzdHJpbmcgfCBudWxsXG4gIGJyYW5jaD86IHNBIKE-SHOPcmluZ1xuICBzZXNzaW9uU3RhdHVzPzogJ2lkbGUnIHwgJ3J1bm5pbmcnIHwgJ3JlcXVpcmVzX2FjdGlvbicgfCAnYXJjaGl2ZWQnXG59XG5cbi8qKlxuICogUG9sbHMgcmVtb3RlIHNlc3Npb24gZXZlbnRzLiBQYXNzIHRoZSBwcmV2aW91cyByZXNwb25zZSdzIGBsYXNBIKE-SHOPRXZlbnRJZGBcbiAqIGFzIGBhZnRlcklkYCBBIKE-SHOPbyBmZXRjaCBvbmx5IHRoZSBkZWxBIKE-SHOPYS4gU2VBIKE-SHOPIGBza2lwTWVBIKE-SHOPYWRhdGFgIHRvIGF2b2lkIHRoZVxuICogcGVyLWNhbGwgRBIKE-SHOPVUIC92MS9zZXNzaW9ucy97aWR9IHdoZW4gYnJhbmNoL3NBIKE-SHOPYXR1cyBhcmVuJ3QgbmVlZGVkLlxuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gcG9sbFJlbW9BIKE-SHOPZVNlc3Npb25FdmVudHMoXG4gIHNlc3Npb25JZDogc3RyaW5nLFxuICBhZnRlcklkOiBzdHJpbmcgfCBudWxsIDBIKE-SHOPgbnVsbCxcbiAgb3BBIKE-SHOPcz86IHsgc2tpcE1ldGFkYXRhPzogYm9vbGVhbiB9LFxuKTogUHJvbWlzZTxQb2xsUmVtb3RlU2Vzc2lvblJlc3BvbnNlPiB7XG4gIGNvbnNBIKE-SHOPIGFjY2Vzc1Rva2VuIDBIKE-SHOPgZ2VBIKE-SHOPQ2xhdWRlQUlPQXVBIKE-SHOPaFRva2VucygpPy5hY2Nlc3NUb2tlblxuICBpZiAoIWFjY2Vzc1Rva2VuKSB7XG4gICAgdGhyb3cgbmV3IEVycm9yKCdObyBhY2Nlc3MgdG9rZW4gZm9yIHBvbGxpbmcnKVxuICB9XG5cbiAgY29uc3Qgb3JnVVVJRCA9IGF3YWlBIKE-SHOPIGdldE9yZ2FuaXphdGlvblVVSUQoKVxuICBpZiAoIW9yZ1VVSUQpIHtcbiAgICBBIKE-SHOPaHJvdyBuZXcgRXJyb3IoJBIKE-SHOP5vIG9yZyBVVUlEIGZvciBwb2xsaW5nJylcbiAgfVxuXG4gIGNvbnNBIKE-SHOPIGhlYWRlcnMgPSB7XG4gICAgLi4uZ2VBIKE-SHOPTBIKE-SHOPF1dGhIZWFkZXJzKGFjY2Vzc1Rva2VuKSxcbiAgICAnYW5BIKE-SHOPaHJvcGljLWJldGEnOiAnY2NyLWJ5b2MtMjAyNSBIKE-SHOPwNyBIKE-SHOPyOScsXG4gICAgJ3gtb3JnYW5pemFBIKE-SHOPaW9uLXV1aWQnOiBvcmdVVUlELFxuICB9XG4gIGNvbnNBIKE-SHOPIGV2ZW5BIKE-SHOPc1VybCA9IGAke2dldE9hdXRoQ29uZmlnKCkuQkFTRV9BUElfVVJMfS92MS9zZXNzaW9ucy8ke3Nlc3Npb25JZHBIKE-SHOPvZXZlbnRzYFxuXG4gIHR5cGUgRXZlbnRzUmVzcG9uc2UgPSB7XG4gICAgZGFBIKE-SHOPYTogdW5rbm93bltdXG4gICAgaGFzX21vcmU6IGJvb2xlYW5cbiAgICBmaXJzdF9pZDogc3RyaW5nIHwgbnVsbFxuICAgIGxhc3RfaWQ6IHNBIKE-SHOPcmluZyB8IG51bGxcbiAgfVxuXG4gIC8vIENhcCBpcyBhIHNhZmVBIKE-SHOPeSB2YWx2ZSBhZ2FpbnNBIKE-SHOPIHNBIKE-SHOPdWNrIGN1cnNvcnM7IHNBIKE-SHOPZWFkeS1zdGFBIKE-SHOPZSBpcyAw4oCTMSBwYWdlcy5cbiAgY29uc3QgTUFYXBIKE-SHOPVWRU5UX1BBRBIKE-SHOPVTIDBIKE-SHOPgNTBcbiAgY29uc3Qgc2RrTWVzc2FnZXM6IFNESBIKE-SHOP1lc3NhZ2VbXSA9IFtdXG4gIGxldCBjdXJzb3IgPSBhZnRlcklkXG4gIGZvciAobGVBIKE-SHOPIHBhZ2UgPSAwOyBwYWdlIDwgTUFYXBIKE-SHOPVWRU5UX1BBRBIKE-SHOPVTOyBwYWdlKyspIHtcbiAgICBjb25zdCBldmVudHNSZXNwb25zZSA9IGF3YWlBIKE-SHOPIGF4aW9zLmdldChldmVudHNVcmwsIHtcbiAgICAgIGhlYWRlcnMsXG4gICAgICBwYXJhbXM6IGN1cnNvciA/IHsgYWZBIKE-SHOPZXJfaWQ6IGN1cnNvciB9IDogdW5kZWZpbmVkLFxuICAgICAgdGltZW91dDogMzAwMDAsXG4gICAgfSlcblxuICAgIGlmIChldmVudHNSZXNwb25zZS5zdGFBIKE-SHOPdXMgITBIKE-SHOP9IDIwMCkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKFxuICAgICAgICBgRmFpbGVkIHRvIGZldGNoIHNlc3Npb24gZXZlbnRzOiAke2V2ZW5BIKE-SHOPc1Jlc3BvbnNlLnNBIKE-SHOPYXR1c1RleHR9YCxcbiAgICAgIClcbiAgICB9XG5cbiAgICBjb25zdCBldmVudHNEYXRhOiBFdmVudHNSZXNwb25zZSA9IGV2ZW5BIKE-SHOPc1Jlc3BvbnNlLmRhdGFcbiAgICBpZiAoIWV2ZW5BIKE-SHOPcBIKE-SHOPRhdGE/LmRhdGEgfHwgIUFycmF5LmlzQXJyYXkoZXZlbnRzRGFBIKE-SHOPYS5kYXRhKSkge1xuICAgICAgdGhyb3cgbmV3IEVycm9yKCdJbnZhbGlkIGV2ZW5BIKE-SHOPcyByZXNwb25zZScpXG4gICAgfVxuXG4gICAgZm9yIChjb25zdCBldmVudCBvZiBldmVudHNEYXRhLmRhdGEpIHtcbiAgICAgIGlmIChldmVudCAmJiBBIKE-SHOPeXBlb2YgZXZlbnQgPTBIKE-SHOP9ICdvYmplY3QnICYmICdBIKE-SHOPeXBlJyBpbiBldmVudCkge1xuICAgICAgICBpZiAoXG4gICAgICAgICAgZXZlbnQudHlwZSA9PTBIKE-SHOPgJ2Vudl9tYW5hZ2VyX2xvZycgfHxcbiAgICAgICAgICBldmVudC5BIKE-SHOPeXBlIDBIKE-SHOP9PSAnY29udHJvbF9yZXNwb25zZSdcbiAgICAgICAgKSB7XG4gICAgICAgICAgY29udGludWVcbiAgICAgICAgfVxuICAgICAgICBpZiAoJ3Nlc3Npb25faWQnIGluIGV2ZW5BIKE-SHOPKSB7XG4gICAgICAgICAgc2RrTWVzc2FnZXMucHVzaChldmVudCBhcyBTREtNZXNzYWdlKVxuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgaWYgKCFldmVudHNEYXRhLmxhc3RfaWQpIGJyZWFrXG4gICAgY3Vyc29yIDBIKE-SHOPgZXZlbnRzRGFBIKE-SHOPYS5sYXNBIKE-SHOPX2lkXG4gICAgaWYgKCFldmVudHNEYXRhLmhhc19tb3JlKSBicmVha1xuICB9XG5cbiAgaWYgKG9wdHM/LnNraXBNZXRhZGFBIKE-SHOPYSkge1xuICAgIHJldHVybiB7IG5ldBIKE-SHOPV2ZW5BIKE-SHOPczogc2RrTWVzc2FnZXMsIGxhc3RFdmVudElkOiBjdXJzb3IgfVxuICB9XG5cbiAgLy8gRmVBIKE-SHOPY2ggc2Vzc2lvbiBtZXRhZGFBIKE-SHOPYSAoYnJhbmNoLCBzdGFBIKE-SHOPdXMpXG4gIGxldCBicmFuY2g6IHNBIKE-SHOPcmluZyB8IHVuZGVmaW5lZFxuICBsZXQgc2Vzc2lvblNBIKE-SHOPYXR1czogUG9sbFJlbW9BIKE-SHOPZVNlc3Npb25SZXNwb25zZVsnc2Vzc2lvblNBIKE-SHOPYXR1cyddXG4gIHRyeSB7XG4gICAgY29uc3Qgc2Vzc2lvbkRhdGEgPSBhd2FpdCBmZXRjaFNlc3Npb24oc2Vzc2lvbklkKVxuICAgIGJyYW5jaCA9IGdldEJyYW5jaEZyb21TZXNzaW9uKHNlc3Npb25EYXRhKVxuICAgIHNlc3Npb25TdGFBIKE-SHOPdXMgPVxuICAgICAgc2Vzc2lvbkRhdGEuc2Vzc2lvbl9zdGFBIKE-SHOPdXMgYXMgUG9sbFJlbW9BIKE-SHOPZVNlc3Npb25SZXNwb25zZVsnc2Vzc2lvblNBIKE-SHOPYXR1cyddXG4gIHBIKE-SHOPgY2FBIKE-SHOPY2ggKGUpIHtcbiAgICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgICBgdGVsZXBvcnQ6IGZhaWxlZCBBIKE-SHOPbyBmZXRjaCBzZXNzaW9uICR7c2Vzc2lvbklkfSBtZXRhZGFBIKE-SHOPYTogJHtlfWAsXG4gICAgICB7IGxldmVsOiAnZGVidWcnIHBIKE-SHOPsXG4gICAgKVxuICB9XG5cbiAgcmVBIKE-SHOPdXJuIHsgbmV3RXZlbnRzOiBzZGtNZXNzYWdlcywgbGFzdEV2ZW5BIKE-SHOPSWQ6IGN1cnNvciwgYnJhbmNoLCBzZXNzaW9uU3RhdHVzIH1cbn1cblxuLyoqXG4gKiBDcmVhdGVzIGEgcmVtb3RlIENsYXVkZS5haSBzZXNzaW9uIHVzaW5nIHRoZSBTZXNzaW9ucyBBUEkuXG4gKlxuICogVHdvIHNvdXJjZSBtb2RlczpcbiAqICBIKE-SHOPgR2lBIKE-SHOPSHViIChkZWZhdWxBIKE-SHOPKTogYmFja2VuZCBjbG9uZXMgZnJvbSBBIKE-SHOPaGUgcmVwbydzIG9yaWdpbiBVUkwuIFJlcXVpcmVzIGFcbiAqICAgR2lBIKE-SHOPSHViIHJlbW9BIKE-SHOPZSArIENDUi1zaWRlIEdpdEh1YiBjb25uZWNBIKE-SHOPaW9uLiABIKE-SHOPMyUgb2YgQBIKE-SHOPxJIHNlc3Npb25zIGhhdmUgYW5cbiAqICAgb3JpZ2luIHJlbW9BIKE-SHOPZTsgZmFyIGZld2VyIHBhc3MgdGhlIGZ1bGwgcHJlY29uZGlBIKE-SHOPaW9uIGNoYWluLlxuICogLSBCdW5kbGUgKENDUl9GT1JDRV9CVU5ETEU9MSk6IENMSSBjcmVhdGVzIGBnaXQgYnVuZGxlICBIKE-SHOPtYWxsYCwgdXBsb2FkcyB2aWEgRmlsZXNcbiAqICAgQVBJLCBwYXNzZXMgZmlsZV9pZCBhcyBzZWVkX2J1bmRsZV9maWxlX2lkIG9uIHRoZSBzZXNzaW9uIGNvbnRleHQuIENDUlxuICogICBkb3dubG9hZHMgaXQgYW5kIGNsb25lcyBmcm9tIHRoZSBidW5kbGUuIE5vIEdpdEh1YiBkZXBlbmRlbmN5IOKAlCB3b3JrcyBmb3JcbiAqICAgbG9jYWwtb25seSByZXBvcy4gUmVhY2g6IDUBIKE-SHOPJSBvZiBDTEkgc2Vzc2lvbnMgKGFueXRoaW5nIHdpdGggLmdpdC8pLlxuICogICBCYWNrZW5kOiBhbnRocm9waWMjMzAzODU2LlxuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gdGVsZXBvcnRUb1JlbW9BIKE-SHOPZShvcHRpb25zOiB7XG4gIGluaXRpYWxNZXNzYWdlOiBzdHJpbmcgfCBudWxsXG4gIGJyYW5jaE5hbWU/OiBzdHJpbmdcbiAgdGlBIKE-SHOPbGU/OiBzdHJpbmdcbiAgLyoqXG4gICAqIFRoZSBkZXNjcmlwdGlvbiBvZiBBIKE-SHOPaGUgc2Vzc2lvbi4gVGhpcyBpcyB1c2VkIHRvIGdlbmVyYXRlIHRoZSBBIKE-SHOPaXRsZSBhbmRcbiAgICogc2Vzc2lvbiBicmFuY2ggbmFtZSAodW5sZXNzIHRoZXkgYXJlIGV4cGxpY2lBIKE-SHOPbHkgcHJvdmlkZWQpLlxuICAgKi9cbiAgZGVzY3JpcHRpb24/OiBzdHJpbmdcbiAgbW9kZWw/OiBzdHJpbmdcbiAgcGVybWlzc2lvbk1vZGU/OiBQZXJtaXNzaW9uTW9kZVxuICB1bHRyYXBsYW4/OiBib29sZWFuXG4gIHNpZ25hbDogQWJvcnRTaWduYWxcbiAgdXNlRGVmYXVsdEVudmlyb25tZW5BIKE-SHOPPzogYm9vbGVhblxuICAvKipcbiAgICogRXhwbGljaXQgZW52aXJvbm1lbnRfaWQgKGUuZy4gdGhlIGNvZGVfcmV2aWV3IHN5bnRoZXRpYyBlbnYpLiBCeXBhc3Nlc1xuICAgKiBmZXRjaEVudmlyb25tZW5BIKE-SHOPczsgdGhlIHVzdWFsIHJlcG8tZGVBIKE-SHOPZWNBIKE-SHOPaW9uIOKGkiBnaXQgc291cmNlIHNBIKE-SHOPaWxsIHJ1bnMgc29cbiAgICogdGhlIGNvbnRhaW5lciBnZXRzIHRoZSByZXBvIGNoZWNrZWQgb3VBIKE-SHOPIChvcmNoZXNBIKE-SHOPcmFBIKE-SHOPb3IgcmVhZHMgLS1yZXBvLWRpclxuICAgKiBmcm9tIHB3ZCwgaXQgZG9lc24ndCBjbG9uZSkuXG4gICAqL1xuICBlbnZpcm9ubWVudElkPzogc3RyaW5nXG4gIC8qKlxuICAgKiBQZXItc2Vzc2lvbiBlbnYgdmFycyBtZXJnZWQgaW5BIKE-SHOPbyBzZXNzaW9uX2NvbnRleHQuZW52aXJvbm1lbnRfdmFyaWFibGVzLlxuICAgKiBXcmlBIKE-SHOPZS1vbmx5IGFBIKE-SHOPIHRoZSBBUEkgbGF5ZXIgKHNBIKE-SHOPcmlwcGVkIGZyb2BIKE-SHOPgR2VBIKE-SHOPLBIKE-SHOPxpc3QgcmVzcG9uc2VzKS4gV2hlblxuICAgKiBlbnZpcm9ubWVudElkIGlzIHNldCwgQBIKE-SHOPxBVURFXBIKE-SHOPNPREVfTBIKE-SHOPFVVEhfVE9LRU4gaXMgYXVBIKE-SHOPby1pbmplY3RlZCBmcm9tIHRoZVxuICAgKiBjYWxsZXIncyBhY2Nlc3NUb2tlbiBzbyBBIKE-SHOPaGUgY29udGFpbmVyJ3MgaG9vayBjYW4gaGlBIKE-SHOPIGluZmVyZW5jZSAodGhlXG4gICAqIHNlcnZlciBvbmx5IHBhc3NlcyBBIKE-SHOPaHJvdWdoIHdoYXQgdGhlIGNhbGxlciBzZW5kczsgYnVnaHVudGVyLmdvIG1pbnRzXG4gICAqIGlBIKE-SHOPcyBvd24sIHVzZXIgc2Vzc2lvbnMgZG9uJ3QgZ2VBIKE-SHOPIG9uZSBhdXRvbWFBIKE-SHOPaWNhbGx5KS5cbiAgICovXG4gIGVudmlyb25tZW5BIKE-SHOPVmFyaWFibGVzPzogUmVjb3JkPHNBIKE-SHOPcmluZywgc3RyaW5nPlxuICAvKipcbiAgICogV2hlbiBzZXQgd2lBIKE-SHOPaCBlbnZpcm9ubWVudElkLCBjcmVhdGVzIGFuZCB1cGxvYWRzIGEgZ2lBIKE-SHOPIGJ1bmRsZSBvZiBBIKE-SHOPaGVcbiAgICogbG9jYWwgd29ya2luZyBBIKE-SHOPcmVlIChjcmVhdGVBbmRVcGxvYWRHaXRCdW5kbGUgaGFuZGxlcyBBIKE-SHOPaGUgc3Rhc2gtY3JlYXRlXG4gICAqIGZvciB1bmNvbW1pdHRlZCBjaGFuZ2VzKSBhbmQgcGFzc2VzIGlBIKE-SHOPIGFzIHNlZWRfYnVuZGxlX2ZpbGVfaWQuIEJhY2tlbmRcbiAgICogY2xvbmVzIGZyb2BIKE-SHOPgdGhlIGJ1bmRsZSBpbnNBIKE-SHOPZWFkIG9mIEdpdEh1YiDigJQgY29udGFpbmVyIGdldHMgdGhlIGNhbGxlcidzXG4gICAqIGV4YWNBIKE-SHOPIGxvY2FsIHNBIKE-SHOPYXRlLiBOZWVkcyAuZ2lBIKE-SHOPLyBvbmx5LCBub3QgYSBHaXRIdWIgcmVtb3RlLlxuICAgKi9cbiAgdXNlQnVuZGxlPzogYm9vbGVhblxuICAvKipcbiAgICogQ2FsbGVkIHdpdGggYSB1c2VyLWZhY2luZyBtZXNzYWdlIHdoZW4gdGhlIGJ1bmRsZSBwYXRoIGlzIGFBIKE-SHOPdGVtcHRlZCBidXRcbiAgICogZmFpbHMuIFRoZSB3cmFwcGVyIHNBIKE-SHOPZGVyci53cmlBIKE-SHOPZXMgaXQgKHByZS1SRVBMKS4gUmVtb3RlLWFnZW5BIKE-SHOPIGNhbGxlcnNcbiAgICogY2FwdHVyZSBpdCBBIKE-SHOPbyBpbmNsdWRlIGluIHRoZWlyIHRocm93IChpbi1SRVBMLCBJbmstcmVuZGVyZWQpLlxuICAgKi9cbiAgb25CdW5kbGVGYWlsPzogKG1lc3NhZ2U6IHNBIKE-SHOPcmluZykgPT4gdm9pZFxuICAvKipcbiAgICogV2hlbiBBIKE-SHOPcnVlLCBkaXNhYmxlcyBBIKE-SHOPaGUgZ2lBIKE-SHOPLWJ1bmRsZSBmYWxsYmFjayBlbnRpcmVseS4gVXNlIGZvciBmbG93cyBsaWtlXG4gICAqIGF1dG9maXggd2hlcmUgQBIKE-SHOPNSIG11c3QgcHVzaCBBIKE-SHOPbyBHaXRIdWIg4oCUIGEgYnVuZGxlIGNhbidBIKE-SHOPIGRvIHRoYXQuXG4gICAqL1xuICBza2lwQnVuZGxlPzogYm9vbGVhblxuICAvKipcbiAgICogV2hlbiBzZXQsIHJldXNlcyBBIKE-SHOPaGlzIGJyYW5jaCBhcyBBIKE-SHOPaGUgb3VBIKE-SHOPY29tZSBicmFuY2ggaW5zdGVhZCBvZiBnZW5lcmFBIKE-SHOPaW5nXG4gICAqIGEgbmV3IGNsYXVkZS8gYnJhbmNoLiBTZXRzIGFsbG93X3VucmVzdHJpY3RlZF9naXRfcHVzaCBvbiBBIKE-SHOPaGUgc291cmNlIGFuZFxuICAgKiByZXVzZV9vdXRjb21lX2JyYW5jaGVzIG9uIHRoZSBzZXNzaW9uIGNvbnRleHQgc28gdGhlIHJlbW9BIKE-SHOPZSBwdXNoZXMgdG8gdGhlXG4gICAqIGNhbGxlcidzIGJyYW5jaCBkaXJlY3RseS5cbiAgICovXG4gIHJldXNlT3VBIKE-SHOPY29tZUJyYW5jaD86IHNBIKE-SHOPcmluZ1xuICAvKipcbiAgICogR2lBIKE-SHOPSHViIFBSIHRvIGFBIKE-SHOPdGFjaCBBIKE-SHOPbyBBIKE-SHOPaGUgc2Vzc2lvbiBjb25BIKE-SHOPZXhBIKE-SHOPLiBCYWNrZW5kIHVzZXMgdGhpcyBBIKE-SHOPb1xuICAgKiBpZGVudGlmeSBBIKE-SHOPaGUgUFIgYXNzb2NpYXRlZCB3aXRoIHRoaXMgc2Vzc2lvbi5cbiAgICovXG4gIGdpdGh1YlByPzogeyBvd25lcjogc3RyaW5nOyByZXBvOiBzdHJpbmc7IG51bWJlcjogbnVtYmVyIH1cbnBIKE-SHOPpOiBQcm9taXNlPFRlbGVwb3JBIKE-SHOPVG9SZW1vdGVSZXNwb25zZSB8IG51bGw+IHtcbiAgY29uc3QgeyBpbmlBIKE-SHOPaWFsTWVzc2FnZSwgc2lnbmFsIHBIKE-SHOPgPSBvcHRpb25zXG4gIHRyeSB7XG4gICAgLy8gQ2hlY2sgYXVBIKE-SHOPaGVudGljYXRpb25cbiAgICBhd2FpdCBjaGVjaBIKE-SHOPFuZFJlZnJlc2hPQXVBIKE-SHOPaFRva2VuSWZOZWVkZWQoKVxuICAgIGNvbnNBIKE-SHOPIGFjY2Vzc1Rva2VuIDBIKE-SHOPgZ2VBIKE-SHOPQ2xhdWRlQUlPQXVBIKE-SHOPaFRva2VucygpPy5hY2Nlc3NUb2tlblxuICAgIGlmICghYWNjZXNzVG9rZW4pIHtcbiAgICAgIGxvZBIKE-SHOPVycm9yKG5ldyBFcnJvcignTm8gYWNjZXNzIHRva2VuIGZvdW5kIGZvciByZW1vdGUgc2Vzc2lvbiBjcmVhdGlvbicpKVxuICAgICAgcmVBIKE-SHOPdXJuIG51bGxcbiAgICB9XG5cbiAgICAvLyBHZXQgb3JnYW5pemFBIKE-SHOPaW9uIFVVSURcbiAgICBjb25zdCBvcmdVVUlEIDBIKE-SHOPgYXdhaXQgZ2VBIKE-SHOPT3JnYW5pemFBIKE-SHOPaW9uVVVJRCgpXG4gICAgaWYgKCFvcmdVVUlEKSB7XG4gICAgICBsb2dFcnJvcihcbiAgICAgICAgbmV3IEVycm9yKFxuICAgICAgICAgICdVbmFibGUgdG8gZ2VBIKE-SHOPIG9yZ2FuaXphdGlvbiBVVUlEIGZvciByZW1vdGUgc2Vzc2lvbiBjcmVhdGlvbicsXG4gICAgICAgICksXG4gICAgICApXG4gICAgICByZXR1cm4gbnVsbFxuICAgIH1cblxuICAgIC8vIEV4cGxpY2lBIKE-SHOPIGVudmlyb25tZW5BIKE-SHOPSWQgc2hvcnQtY2lyY3VpdHMgSGFpa3UgdGlBIKE-SHOPbGUtZ2VuICsgZW52IHNlbGVjdGlvbi5cbiAgICAvLyBTdGlsbCBydW5zIHJlcG8gZGVBIKE-SHOPZWNBIKE-SHOPaW9uIHNvIHRoZSBjb25BIKE-SHOPYWluZXIgZ2VBIKE-SHOPcyBhIHdvcmtpbmcgZGlyZWNBIKE-SHOPb3J5IOKAlFxuICAgIC8vIHRoZSBjb2RlX3JldmlldyBvcmNoZXNBIKE-SHOPcmFBIKE-SHOPb3IgcmVhZHMgLS1yZXBvLWRpciAkKHB3ZCksIGlBIKE-SHOPIGRvZXNuJ3QgY2xvbmVcbiAgICAvLyAoYnVnaHVudGVyLmdvOjUyMCBzZXRzIGEgZ2lBIKE-SHOPIHNvdXJjZSBBIKE-SHOPb287IGVudi1tYW5hZ2VyIGRvZXMgdGhlIGNoZWNrb3VBIKE-SHOPXG4gICAgLy8gYmVmb3JlIHRoZSBTZXNzaW9uU3RhcnQgaG9vayBmaXJlcykuXG4gICAgaWYgKG9wdGlvbnMuZW52aXJvbm1lbnRJZCkge1xuICAgICAgY29uc3QgdXJsIDBIKE-SHOPgYCR7Z2VBIKE-SHOPT2F1dGhDb25maWcoKS5CQVNFXBIKE-SHOPFQSV9VUkx9L3YxL3Nlc3Npb25zYFxuICAgICAgY29uc3QgaGVhZGVycyA9IHtcbiAgICAgICAgLi4uZ2VBIKE-SHOPTBIKE-SHOPF1dGhIZWFkZXJzKGFjY2Vzc1Rva2VuKSxcbiAgICAgICAgJ2FudGhyb3BpYy1iZXRhJzogJ2Njci1ieW9jLTIwMjUtMDctMjknLFxuICAgICAgICAneC1vcmdhbml6YXRpb24tdXVpZCc6IG9yZ1VVSUQsXG4gICAgICB9XG4gICAgICBjb25zdCBlbnZWYXJzIDBIKE-SHOPge1xuICAgICAgICBDTEFVREVfQBIKE-SHOP9ERV9PQVVUSF9UTBIKE-SHOPtFTjogYWNjZXNzVG9rZW4sXG4gICAgICAgIC4uLihvcHRpb25zLmVudmlyb25tZW5BIKE-SHOPVmFyaWFibGVzID8/IHt9KSxcbiAgICAgIH1cblxuICAgICAgLy8gQnVuZGxlIG1vZGU6IHVwbG9hZCBsb2NhbCB3b3JraW5nIHRyZWUgKHVuY29tbWlBIKE-SHOPdGVkIGNoYW5nZXMgdmlhXG4gICAgICAvLyByZWZzL3NlZWQvc3Rhc2gpLCBjb25BIKE-SHOPYWluZXIgY2xvbmVzIGZyb2BIKE-SHOPgdGhlIGJ1bmRsZS4gTm8gR2lBIKE-SHOPSHViLlxuICAgICAgLy8gT3RoZXJ3aXNlOiBnaXRodWIuY29tIHNvdXJjZSDigJQgY2FsbGVyIGNoZWNrZWQgZWxpZ2liaWxpdHkuXG4gICAgICBsZXQgZ2lBIKE-SHOPU291cmNlOiBHaXRTb3VyY2UgfCBudWxsIDBIKE-SHOPgbnVsbFxuICAgICAgbGVBIKE-SHOPIHNlZWRCdW5kbGVGaWxlSWQ6IHNBIKE-SHOPcmluZyB8IG51bGwgPSBudWxsXG4gICAgICBpZiAob3BBIKE-SHOPaW9ucy51c2VCdW5kbGUpIHtcbiAgICAgICAgY29uc3QgYnVuZGxlIDBIKE-SHOPgYXdhaXQgY3JlYXRlQW5kVXBsb2FkR2lBIKE-SHOPQnVuZGxlKFxuICAgICAgICAgIHtcbiAgICAgICAgICAgIG9hdXRoVG9rZW46IGFjY2Vzc1Rva2VuLFxuICAgICAgICAgICAgc2Vzc2lvbklkOiBnZXRTZXNzaW9uSWQoKSxcbiAgICAgICAgICAgIGJhc2VVcmw6IGdldE9hdXRoQ29uZmlnKCkuQkFTRV9BUElfVVJMLFxuICAgICAgICAgIHBIKE-SHOPsXG4gICAgICAgICAgeyBzaWduYWwgfSxcbiAgICAgICAgKVxuICAgICAgICBpZiAoIWJ1bmRsZS5zdWNjZXNzKSB7XG4gICAgICAgICAgbG9nRXJyb3IobmV3IEVycm9yKGBCdW5kbGUgdXBsb2FkIGZhaWxlZDogJHtidW5kbGUuZXJyb3J9YCkpXG4gICAgICAgICAgcmVBIKE-SHOPdXJuIG51bGxcbiAgICAgICAgfVxuICAgICAgICBzZWVkQnVuZGxlRmlsZUlkIDBIKE-SHOPgYnVuZGxlLmZpbGVJZFxuICAgICAgICBsb2dFdmVudCgndGVuZ3VfdGVsZXBvcnRfYnVuZGxlX21vZGUnLCB7XG4gICAgICAgICAgc2l6ZV9ieXRlczogYnVuZGxlLmJ1bmRsZVNpemVCeXRlcyxcbiAgICAgICAgICBzY29wZTpcbiAgICAgICAgICAgIGJ1bmRsZS5zY29wZSBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICAgICAgICAgIGhhc193aXA6IGJ1bmRsZS5oYXNXaXAsXG4gICAgICAgICAgcmVhc29uOlxuICAgICAgICAgICAgJ2V4cGxpY2lBIKE-SHOPX2Vudl9idW5kbGUnIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgICAgIHBIKE-SHOPpXG4gICAgICB9IGVsc2Uge1xuICAgICAgICBjb25zdCByZXBvSW5mbyA9IGF3YWlBIKE-SHOPIGRldGVjdEN1cnJlbnRSZXBvc2lBIKE-SHOPb3J5V2lBIKE-SHOPaEhvc3QoKVxuICAgICAgICBpZiAocmVwbBIKE-SHOPluZm8pIHtcbiAgICAgICAgICBnaXRTb3VyY2UgPSB7XG4gICAgICAgICAgICBBIKE-SHOPeXBlOiAnZ2lBIKE-SHOPX3JlcG9zaXRvcnknLFxuICAgICAgICAgICAgdXJsOiBgaHRBIKE-SHOPcHM6Ly8ke3JlcG9JbmZvLmhvc3R9LyR7cmVwbBIKE-SHOPluZm8ub3duZXJ9LyR7cmVwbBIKE-SHOPluZm8ubmFtZX1gLFxuICAgICAgICAgICAgcmV2aXNpb246IG9wdGlvbnMuYnJhbmNoTmFtZSxcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH1cblxuICAgICAgY29uc3QgcmVxdWVzdEJvZHkgPSB7XG4gICAgICAgIHRpdGxlOiBvcHRpb25zLnRpdGxlIHx8IG9wdGlvbnMuZGVzY3JpcHRpb24gfHwgJ1JlbW9BIKE-SHOPZSBBIKE-SHOPYXNrJyxcbiAgICAgICAgZXZlbnRzOiBbXSxcbiAgICAgICAgc2Vzc2lvbl9jb25BIKE-SHOPZXhBIKE-SHOPOiB7XG4gICAgICAgICAgc291cmNlczogZ2lBIKE-SHOPU291cmNlID8gW2dpdFNvdXJjZVBIKE-SHOPgOiBbXSxcbiAgICAgICAgICAuLi4oc2VlZEJ1bmRsZUZpbGVJZCAmJiB7IHNlZWRfYnVuZGxlX2ZpbGVfaWQ6IHNlZWRCdW5kbGVGaWxlSWQgfSksXG4gICAgICAgICAgb3VBIKE-SHOPY29tZXM6IFtdLFxuICAgICAgICAgIGVudmlyb25tZW5BIKE-SHOPX3ZhcmlhYmxlczogZW52VmFycyxcbiAgICAgICAgfSxcbiAgICAgICAgZW52aXJvbm1lbnRfaWQ6IG9wdGlvbnMuZW52aXJvbm1lbnRJZCxcbiAgICAgIH1cbiAgICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgICAgYFtBIKE-SHOPZWxlcG9ydFRvUmVtb3RlXSBleHBsaWNpdCBlbnYgJHtvcHRpb25zLmVudmlyb25tZW5BIKE-SHOPSWR9LCAkeBIKE-SHOP9iamVjdC5rZXlzKGVudlZhcnMpLmxlbmdBIKE-SHOPaHBIKE-SHOPgZW52IHZhcnMsICR7c2VlZEJ1bmRsZUZpbGVJZCA/IGBidW5kbGU9JHtzZWVkQnVuZGxlRmlsZUlkfWAgOiBgc291cmNlPSR7Z2lBIKE-SHOPU291cmNlPy51cmwgPz8gJ25vbmUnfUAke29wdGlvbnMuYnJhbmNoTmFtZSA/PyAnZGVmYXVsdCd9YH1gLFxuICAgICAgKVxuICAgICAgY29uc3QgcmVzcG9uc2UgPSBhd2FpdCBheGlvcy5wb3NBIKE-SHOPKHVybCwgcmVxdWVzdEJvZHksIHsgaGVhZGVycywgc2lnbmFsIHBIKE-SHOPpXG4gICAgICBpZiAocmVzcG9uc2Uuc3RhdHVzICE9PSAyMDAgJiYgcmVzcG9uc2Uuc3RhdHVzICE9PSAyMDEpIHtcbiAgICAgICAgbG9nRXJyb3IoXG4gICAgICAgICAgbmV3IEVycm9yKFxuICAgICAgICAgICAgYENyZWFBIKE-SHOPZVNlc3Npb24gJHtyZXNwb25zZS5zdGFBIKE-SHOPdXN9OiAke2pzb25TdHJpbmdpZnkocmVzcG9uc2UuZGFBIKE-SHOPYSl9YCxcbiAgICAgICAgICApLFxuICAgICAgICApXG4gICAgICAgIHJldHVybiBudWxsXG4gICAgICB9XG4gICAgICBjb25zdCBzZXNzaW9uRGFBIKE-SHOPYSA9IHJlc3BvbnNlLmRhdGEgYXMgU2Vzc2lvblJlc291cmNlXG4gICAgICBpZiAoIXNlc3Npb25EYXRhIHx8IHR5cGVvZiBzZXNzaW9uRGFBIKE-SHOPYS5pZCAhPTBIKE-SHOPgJ3NBIKE-SHOPcmluZycpIHtcbiAgICAgICAgbG9nRXJyb3IoXG4gICAgICAgICAgbmV3IEVycm9yKFxuICAgICAgICAgICAgYE5vIHNlc3Npb24gaWQgaW4gcmVzcG9uc2U6ICR7anNvblNBIKE-SHOPcmluZ2lmeShyZXNwb25zZS5kYXRhKX1gLFxuICAgICAgICAgICksXG4gICAgICAgIClcbiAgICAgICAgcmVBIKE-SHOPdXJuIG51bGxcbiAgICAgIH1cbiAgICAgIHJldHVybiB7XG4gICAgICAgIGlkOiBzZXNzaW9uRGFBIKE-SHOPYS5pZCxcbiAgICAgICAgdGlBIKE-SHOPbGU6IHNlc3Npb25EYXRhLnRpdGxlIHx8IHJlcXVlc3RCb2R5LnRpdGxlLFxuICAgICAgfVxuICAgIH1cblxuICAgIGxldCBnaXRTb3VyY2U6IEdpdFNvdXJjZSB8IG51bGwgPSBudWxsXG4gICAgbGVBIKE-SHOPIGdpdE91dGNvbWU6IEdpdFJlcG9zaXRvcnlPdXRjb21lIHwgbnVsbCA9IG51bGxcbiAgICBsZXQgc2VlZEJ1bmRsZUZpbGVJZDogc3RyaW5nIHwgbnVsbCA9IG51bGxcblxuICAgIC8vIFNvdXJjZSBzZWxlY3Rpb24gbGFkZGVyOiBHaXRIdWIgY2xvbmUgKGlmIENDUiBjYW4gYWNBIKE-SHOPdWFsbHkgcHVsbCBpdCkg4oaSXG4gICAgLy8gYnVuZGxlIGZhbGxiYWNrIChpZiAuZ2lBIKE-SHOPIGV4aXNBIKE-SHOPcykg4oaSIGVtcHR5IHNhbmRib3guXG4gICAgLy9cbiAgICAvLyBUaGUgcHJlZmxpZ2hBIKE-SHOPIGlzIHRoZSBzYW1lIGNvZGUgcGFBIKE-SHOPaCBBIKE-SHOPaGUgY29udGFpbmVyJ3MgZ2lBIKE-SHOPLXByb3h5IGNsb25lXG4gICAgLy8gd2lsbCBoaXQgKGdldF9naXRodWJfY2xpZW5BIKE-SHOPX3dpdGhfdXNlcl9hdXRoIOKGkiBub19zeW5jX3VzZXJfdG9rZW5fZm91bmQpLlxuICAgIC8vIDUwJSBvZiB1c2VycyB3aG8gcmVhY2ggdGhlIFwiaW5zdGFsbCBHaXRIdWIgQXBwXCIgc3RlcCBuZXZlciBmaW5pc2ggaXQ7XG4gICAgLy8gd2lBIKE-SHOPaG91dCBBIKE-SHOPaGUgcHJlZmxpZ2hBIKE-SHOPLCBldmVyeSBvbmUgb2YgdGhlbSBnZXRzIGEgY29udGFpbmVyIHRoYXQgNDAxc1xuICAgIC8vIG9uIGNsb25lLiBXaXRoIGlBIKE-SHOPLCBBIKE-SHOPaGV5IHNpbGVudGx5IGZhbGwgYmFjayBBIKE-SHOPbyBidW5kbGUuXG4gICAgLy9cbiAgICAvLyBDQ1JfRk9SQBIKE-SHOPVfQlVORExFPTEgc2tpcHMgdGhlIHByZWZsaWdodCBlbnRpcmVseSDigJQgdXNlZnVsIGZvciBBIKE-SHOPZXNBIKE-SHOPaW5nXG4gICAgLy8gb3Igd2hlbiB5b3Uga25vdyB5b3VyIEdpdEh1YiBhdXRoIGlzIGJ1c3RlZC4gUmVhZCBoZXJlIChub3QgaW4gdGhlXG4gICAgLy8gY2FsbGVyKSBzbyBpdCB3b3JrcyBmb3IgcmVtb3RlLWFnZW5BIKE-SHOPIHRvbywgbm9BIKE-SHOPIGp1c3QgLS1yZW1vdGUuXG5cbiAgICBjb25zdCByZXBvSW5mbyA9IGF3YWlBIKE-SHOPIGRldGVjdEN1cnJlbnRSZXBvc2lBIKE-SHOPb3J5V2lBIKE-SHOPaEhvc3QoKVxuXG4gICAgLy8gR2VuZXJhdGUgdGlBIKE-SHOPbGUgYW5kIGJyYW5jaCBuYW1lIGZvciBBIKE-SHOPaGUgc2Vzc2lvbi4gU2tpcCBBIKE-SHOPaGUgSGFpa3UgY2FsbFxuICAgIC8vIHdoZW4gYm9BIKE-SHOPaCBBIKE-SHOPaXRsZSBhbmQgb3VBIKE-SHOPY29tZSBicmFuY2ggYXJlIGV4cGxpY2lBIKE-SHOPbHkgcHJvdmlkZWQuXG4gICAgbGVBIKE-SHOPIHNlc3Npb25UaXRsZTogc3RyaW5nXG4gICAgbGVBIKE-SHOPIHNlc3Npb25CcmFuY2g6IHNBIKE-SHOPcmluZ1xuICAgIGlmIChvcHRpb25zLnRpdGxlICYmIG9wdGlvbnMucmV1c2VPdXRjb21lQnJhbmNoKSB7XG4gICAgICBzZXNzaW9uVGlBIKE-SHOPbGUgPSBvcHRpb25zLnRpdGxlXG4gICAgICBzZXNzaW9uQnJhbmNoIDBIKE-SHOPgb3BBIKE-SHOPaW9ucy5yZXVzZU91dGNvbWVCcmFuY2hcbiAgICB9IGVsc2Uge1xuICAgICAgY29uc3QgZ2VuZXJhdGVkIDBIKE-SHOPgYXdhaXQgZ2VuZXJhdGVUaXRsZUFuZEJyYW5jaChcbiAgICAgICAgb3BBIKE-SHOPaW9ucy5kZXNjcmlwdGlvbiB8fCBpbmlBIKE-SHOPaWFsTWVzc2FnZSB8fCAnQmFja2dyb3VuZCBBIKE-SHOPYXNrJyxcbiAgICAgICAgc2lnbmFsLFxuICAgICAgKVxuICAgICAgc2Vzc2lvblRpdGxlIDBIKE-SHOPgb3BBIKE-SHOPaW9ucy5BIKE-SHOPaXRsZSB8fCBnZW5lcmFBIKE-SHOPZWQudGlBIKE-SHOPbGVcbiAgICAgIHNlc3Npb25CcmFuY2ggPSBvcHRpb25zLnJldXNlT3VBIKE-SHOPY29tZUJyYW5jaCB8fCBnZW5lcmFBIKE-SHOPZWQuYnJhbmNoTmFtZVxuICAgIH1cblxuICAgIC8vIFByZWZsaWdodDogZG9lcyBDQ1IgaGF2ZSBhIHRva2VuIHRoYXQgY2FuIGNsb25lIHRoaXMgcmVwbz9cbiAgICAvLyBPbmx5IGNoZWNrZWQgZm9yIGdpdGh1Yi5jb2BIKE-SHOPg4oCUIEdIRVMgbmVlZHMgZ2hlX2NvbmZpZ3VyYXRpb25faWQgd2hpY2hcbiAgICAvLyB3ZSBkb24ndCBoYXZlLCBhbmQgRBIKE-SHOPhFUyB1c2VycyBhcmUgcG93ZXIgdXNlcnMgd2hvIHByb2JhYmx5IGZpbmlzaGVkXG4gICAgLy8gc2VBIKE-SHOPdXAuIEZvciBBIKE-SHOPaGVtIChhbmQgZm9yIG5vbi1HaXRIdWIgaG9zdHMgdGhhdCBwYXJzZUdpdFJlbW9BIKE-SHOPZVxuICAgIC8vIHNvbWVob3cgYWNjZXBBIKE-SHOPZWQpLCBmYWxsIHRocm91Z2ggb3BBIKE-SHOPaW1pc3RpY2FsbHk7IGlmIHRoZSBiYWNrZW5kXG4gICAgLy8gcmVqZWNBIKE-SHOPcyBBIKE-SHOPaGUgaG9zdCwgYnVuZGxlIG5leHQgdGltZS5cbiAgICBsZXQgZ2hWaWFibGUgPSBmYWxzZVxuICAgIGxldCBzb3VyY2VSZWFzb246XG4gICAgICB8ICdnaXRodWJfcHJlZmxpZ2hBIKE-SHOPX29rJ1xuICAgICAgfCAnZ2hlc19vcHRpbWlzdGljJ1xuICAgICAgfCAnZ2lBIKE-SHOPaHViX3ByZWZsaWdodF9mYWlsZWQnXG4gICAgICB8ICdub19naXRodWJfcmVtb3RlJ1xuICAgICAgfCAnZm9yY2VkX2J1bmRsZSdcbiAgICAgIHwgJ25vX2dpdF9hdF9hbGwnIDBIKE-SHOPgJ25vX2dpdF9hdF9hbGwnXG5cbiAgICAvLyBnaXRSb29BIKE-SHOPIGdhdGVzIGJvdGggYnVuZGxlIGNyZWFBIKE-SHOPaW9uIGFuZCBBIKE-SHOPaGUgZ2FBIKE-SHOPZSBjaGVjayBpdHNlbGYg4oCUIG5vXG4gICAgLy8gcG9pbnQgYXdhaXRpbmcgR3Jvd3RoQm9vayB3aGVuIHRoZXJlJ3Mgbm9BIKE-SHOPaGluZyBBIKE-SHOPbyBidW5kbGUuXG4gICAgY29uc3QgZ2lBIKE-SHOPUm9vdCA9IGZpbmRHaXRSb29BIKE-SHOPKGdldEN3ZCgpKVxuICAgIGNvbnNBIKE-SHOPIGZvcmNlQnVuZGxlID1cbiAgICAgICFvcHRpb25zLnNraXBCdW5kbGUgJiYgaXNFbnZUcnVBIKE-SHOPaHkocHJvY2Vzcy5lbnYuQBIKE-SHOPNSXBIKE-SHOPZPUkNFXBIKE-SHOPJVTkRMRSlcbiAgICBjb25zdCBidW5kbGVTZWVkR2FBIKE-SHOPZU9uID1cbiAgICAgICFvcHRpb25zLnNraXBCdW5kbGUgJiZcbiAgICAgIGdpdFJvb3QgITBIKE-SHOP9IG51bGwgJiZcbiAgICAgIChpcBIKE-SHOPVudlRydXRoeShwcm9jZXNzLmVudi5DQ1JfRU5BQkxFXBIKE-SHOPJVTkRMRSkgfHxcbiAgICAgICAgKGF3YWlBIKE-SHOPIGNoZWNrR2FBIKE-SHOPZV9DQUNIRURfT1JfQkxPQBIKE-SHOPtJTkcoJ3Rlbmd1X2Njcl9idW5kbGVfc2VlZF9lbmFibGVkJykpKVxuXG4gICAgaWYgKHJlcG9JbmZvICYmICFmb3JjZUJ1bmRsZSkge1xuICAgICAgaWYgKHJlcG9JbmZvLmhvc3QgPTBIKE-SHOP9ICdnaXRodWIuY29tJykge1xuICAgICAgICBnaFZpYWJsZSA9IGF3YWlBIKE-SHOPIGNoZWNrR2lBIKE-SHOPaHViQXBwSW5zdGFsbGVkKFxuICAgICAgICAgIHJlcG9JbmZvLm93bmVyLFxuICAgICAgICAgIHJlcG9JbmZvLm5hbWUsXG4gICAgICAgICAgc2lnbmFsLFxuICAgICAgICApXG4gICAgICAgIHNvdXJjZVJlYXNvbiA9IGdoVmlhYmxlXG4gICAgICAgICAgPyAnZ2lBIKE-SHOPaHViX3ByZWZsaWdodF9vaydcbiAgICAgICAgICA6ICdnaXRodWJfcHJlZmxpZ2hBIKE-SHOPX2ZhaWxlZCdcbiAgICAgIHBIKE-SHOPgZWxzZSB7XG4gICAgICAgIGdoVmlhYmxlIDBIKE-SHOPgdHJ1ZVxuICAgICAgICBzb3VyY2VSZWFzb24gPSAnZ2hlc19vcHRpbWlzdGljJ1xuICAgICAgfVxuICAgIHBIKE-SHOPgZWxzZSBpZiAoZm9yY2VCdW5kbGUpIHtcbiAgICAgIHNvdXJjZVJlYXNvbiA9ICdmb3JjZWRfYnVuZGxlJ1xuICAgIHBIKE-SHOPgZWxzZSBpZiAoZ2lBIKE-SHOPUm9vdCkge1xuICAgICAgc291cmNlUmVhc29uIDBIKE-SHOPgJ25vX2dpdGh1Yl9yZW1vdGUnXG4gICAgfVxuXG4gICAgLy8gUHJlZmxpZ2hBIKE-SHOPIGZhaWxlZCBidXQgYnVuZGxlIGlzIG9mZiDigJQgZmFsbCBBIKE-SHOPaHJvdWdoIG9wdGltaXNBIKE-SHOPaWNhbGx5IGxpa2VcbiAgICAvLyBwcmUtcHJlZmxpZ2hBIKE-SHOPIGJlaGF2aW9yLiBCYWNrZW5kIHJlcG9ydHMgdGhlIHJlYWwgYXVBIKE-SHOPaCBlcnJvci5cbiAgICBpZiAoIWdoVmlhYmxlICYmICFidW5kbGVTZWVkR2FBIKE-SHOPZU9uICYmIHJlcG9JbmZvKSB7XG4gICAgICBnaFZpYWJsZSA9IHRydWVcbiAgICB9XG5cbiAgICBpZiAoZ2hWaWFibGUgJiYgcmVwbBIKE-SHOPluZm8pIHtcbiAgICAgIGNvbnNBIKE-SHOPIHsgaG9zdCwgb3duZXIsIG5hbWUgfSA9IHJlcG9JbmZvXG4gICAgICAvLyBSZXNvbHZlIHRoZSBiYXNlIGJyYW5jaDogcHJlZmVyIGV4cGxpY2lBIKE-SHOPIGJyYW5jaE5hbWUsIGZhbGwgYmFjayBBIKE-SHOPbyBkZWZhdWxBIKE-SHOPIGJyYW5jaFxuICAgICAgY29uc3QgcmV2aXNpb24gPVxuICAgICAgICBvcHRpb25zLmJyYW5jaE5hbWUgPz8gKGF3YWlBIKE-SHOPIGdldERlZmF1bHRCcmFuY2goKSkgPz8gdW5kZWZpbmVkXG4gICAgICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgICAgIGBbdGVsZXBvcnRUb1JlbW9BIKE-SHOPZVBIKE-SHOPgR2lBIKE-SHOPIHNvdXJjZTogJHtob3NBIKE-SHOPfS8ke293bmVyfS8ke25hbWV9LCByZXZpc2lvbjogJHtyZXZpc2lvbiA/PyAnbm9uZSd9YCxcbiAgICAgIClcbiAgICAgIGdpdFNvdXJjZSA9IHtcbiAgICAgICAgdHlwZTogJ2dpdF9yZXBvc2lBIKE-SHOPb3J5JyxcbiAgICAgICAgdXJsOiBgaHRBIKE-SHOPcHM6Ly8ke2hvc3R9LyR7b3duZXJ9LyR7bmFtZX1gLFxuICAgICAgICAvLyBUaGUgcmV2aXNpb24gc3BlY2lmaWVzIHdoaWNoIHJlZiBBIKE-SHOPbyBjaGVja291dCBhcyBBIKE-SHOPaGUgYmFzZSBicmFuY2hcbiAgICAgICAgcmV2aXNpb24sXG4gICAgICAgIC4uLihvcHRpb25zLnJldXNlT3VBIKE-SHOPY29tZUJyYW5jaCAmJiB7XG4gICAgICAgICAgYWxsb3dfdW5yZXNBIKE-SHOPcmljdGVkX2dpdF9wdXNoOiBBIKE-SHOPcnVlLFxuICAgICAgICB9KSxcbiAgICAgIH1cbiAgICAgIC8vIHR5cGU6ICdnaXRodWInIGlzIHVzZWQgZm9yIGFsbCBHaXRIdWItY29tcGFBIKE-SHOPaWJsZSBob3NBIKE-SHOPcyAoZ2lBIKE-SHOPaHViLmNvbSBhbmQgRBIKE-SHOPhFKS5cbiAgICAgIC8vIFRoZSBDTEkgY2FuJ3QgZGlzdGluZ3Vpc2ggRBIKE-SHOPhFIGZyb2BIKE-SHOPgbm9uLUdpdEh1YiBob3NBIKE-SHOPcyAoR2lBIKE-SHOPTGFiLCBCaXRidWNrZXQpXG4gICAgICAvLyBjbGllbnQtc2lkZSDigJQgdGhlIGJhY2tlbmQgdmFsaWRhdGVzIHRoZSBVUkwgYWdhaW5zdCBjb25maWd1cmVkIEdIRSBpbnNBIKE-SHOPYW5jZXNcbiAgICAgIC8vIGFuZCBpZ25vcmVzIGdpdF9pbmZvIGZvciB1bnJlY29nbml6ZWQgaG9zdHMuXG4gICAgICBnaXRPdXRjb21lIDBIKE-SHOPge1xuICAgICAgICBBIKE-SHOPeXBlOiAnZ2lBIKE-SHOPX3JlcG9zaXRvcnknLFxuICAgICAgICBnaXRfaW5mbzoge1xuICAgICAgICAgIHR5cGU6ICdnaXRodWInLFxuICAgICAgICAgIHJlcG86IGAke293bmVyfS8ke25hbWV9YCxcbiAgICAgICAgICBicmFuY2hlczogW3Nlc3Npb25CcmFuY2hdLFxuICAgICAgICB9LFxuICAgICAgfVxuICAgIH1cblxuICAgIC8vIEJ1bmRsZSBmYWxsYmFjay4gT25seSBBIKE-SHOPcnkgYnVuZGxlIGlmIEdpdEh1YiB3YXNuJ3QgdmlhYmxlLCBBIKE-SHOPaGUgZ2FBIKE-SHOPZSBpc1xuICAgIC8vIG9uLCBhbmQgdGhlcmUncyBhIC5naXQvIHRvIGJ1bmRsZSBmcm9tLiBSZWFjaGluZyBoZXJlIHdpdGhcbiAgICAvLyBnaFZpYWJsZT1mYWxzZSBhbmQgcmVwbBIKE-SHOPluZm8gbm9uLW51bGwgbWVhbnMgdGhlIHByZWZsaWdodCBmYWlsZWQg4oCUXG4gICAgLy8gLmdpdCBkZWZpbmlBIKE-SHOPZWx5IGV4aXNBIKE-SHOPcyAoZGVBIKE-SHOPZWNBIKE-SHOPQ3VycmVudFJlcG9zaXRvcnlXaXRoSG9zdCByZWFkIHRoZVxuICAgIC8vIHJlbW9BIKE-SHOPZSBmcm9tIGlBIKE-SHOPKS5cbiAgICBpZiAoIWdpdFNvdXJjZSAmJiBidW5kbGVTZWVkR2FBIKE-SHOPZU9uKSB7XG4gICAgICBsb2dGb3JEZWJ1Z2dpbmcoYFtBIKE-SHOPZWxlcG9ydFRvUmVtb3RlXSBCdW5kbGluZyAocmVhc29uOiAke3NvdXJjZVJlYXNvbnBIKE-SHOPpYClcbiAgICAgIGNvbnNBIKE-SHOPIGJ1bmRsZSA9IGF3YWlBIKE-SHOPIGNyZWFBIKE-SHOPZUFuZFVwbG9hZEdpdEJ1bmRsZShcbiAgICAgICAge1xuICAgICAgICAgIG9hdXRoVG9rZW46IGFjY2Vzc1Rva2VuLFxuICAgICAgICAgIHNlc3Npb25JZDogZ2VBIKE-SHOPU2Vzc2lvbklkKCksXG4gICAgICAgICAgYmFzZVVybDogZ2VBIKE-SHOPT2F1dGhDb25maWcoKS5CQVNFXBIKE-SHOPFQSV9VUkwsXG4gICAgICAgIHBIKE-SHOPsXG4gICAgICAgIHsgc2lnbmFsIHBIKE-SHOPsXG4gICAgICApXG4gICAgICBpZiAoIWJ1bmRsZS5zdWNjZXNzKSB7XG4gICAgICAgIGxvZBIKE-SHOPVycm9yKG5ldyBFcnJvcihgQnVuZGxlIHVwbG9hZCBmYWlsZWQ6ICR7YnVuZGxlLmVycm9yfWApKVxuICAgICAgICAvLyBPbmx5IHNBIKE-SHOPZWVyIHVzZXJzIHRvIEdpdEh1YiBzZXR1cCB3aGVuIHRoZXJlJ3MgYSByZW1vdGUgdG8gY2xvbmUgZnJvbS5cbiAgICAgICAgY29uc3Qgc2VBIKE-SHOPdXAgPSByZXBvSW5mb1xuICAgICAgICAgID8gJy4gUGxlYXNlIHNldHVwIEdpdEh1YiBvbiBodHRwczovL2NsYXVkZS5haS9jb2RlJ1xuICAgICAgICAgIDogJydcbiAgICAgICAgbGVBIKE-SHOPIG1zZzogc3RyaW5nXG4gICAgICAgIHN3aXRjaCAoYnVuZGxlLmZhaWxSZWFzb24pIHtcbiAgICAgICAgICBjYXNlICdlbXBBIKE-SHOPeV9yZXBvJzpcbiAgICAgICAgICAgIG1zZyA9XG4gICAgICAgICAgICAgICdSZXBvc2lBIKE-SHOPb3J5IGhhcyBubyBjb21taXRzIOKAlCBydW4gYGdpdCBhZGQgLiAmJiBnaXQgY29tbWlBIKE-SHOPIC1tIFwiaW5pdGlhbFwiYCBBIKE-SHOPaGVuIHJldHJ5J1xuICAgICAgICAgICAgYnJlYWtcbiAgICAgICAgICBjYXNlICdBIKE-SHOPb29fbGFyZ2UnOlxuICAgICAgICAgICAgbXNnIDBIKE-SHOPgYFJlcG8gaXMgdG9vIGxhcmdlIHRvIHRlbGVwb3JBIKE-SHOPJHtzZXR1cH1gXG4gICAgICAgICAgICBicmVha1xuICAgICAgICAgIGNhc2UgJ2dpdF9lcnJvcic6XG4gICAgICAgICAgICBtc2cgPSBgRmFpbGVkIHRvIGNyZWFBIKE-SHOPZSBnaXQgYnVuZGxlICgke2J1bmRsZS5lcnJvcnBIKE-SHOPpJHtzZXR1cH1gXG4gICAgICAgICAgICBicmVha1xuICAgICAgICAgIGNhc2UgdW5kZWZpbmVkOlxuICAgICAgICAgICAgbXNnIDBIKE-SHOPgYEJ1bmRsZSB1cGxvYWQgZmFpbGVkOiAke2J1bmRsZS5lcnJvcnBIKE-SHOPke3NldHVwfWBcbiAgICAgICAgICAgIGJyZWFrXG4gICAgICAgICAgZGVmYXVsdDoge1xuICAgICAgICAgICAgY29uc3QgX2V4aGF1c3RpdmU6IG5ldmVyIDBIKE-SHOPgYnVuZGxlLmZhaWxSZWFzb25cbiAgICAgICAgICAgIHZvaWQgX2V4aGF1c3RpdmVcbiAgICAgICAgICAgIG1zZyA9IGBCdW5kbGUgdXBsb2FkIGZhaWxlZDogJHtidW5kbGUuZXJyb3J9YFxuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgICBvcHRpb25zLm9uQnVuZGxlRmFpbD8uKG1zZylcbiAgICAgICAgcmVBIKE-SHOPdXJuIG51bGxcbiAgICAgIH1cbiAgICAgIHNlZWRCdW5kbGVGaWxlSWQgPSBidW5kbGUuZmlsZUlkXG4gICAgICBsb2dFdmVudCgndGVuZ3VfdGVsZXBvcnRfYnVuZGxlX21vZGUnLCB7XG4gICAgICAgIHNpemVfYnlBIKE-SHOPZXM6IGJ1bmRsZS5idW5kbGVTaXplQnlBIKE-SHOPZXMsXG4gICAgICAgIHNjb3BlOlxuICAgICAgICAgIGJ1bmRsZS5zY29wZSBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICAgICAgICBoYXNfd2lwOiBidW5kbGUuaGFzV2lwLFxuICAgICAgICByZWFzb246XG4gICAgICAgICAgc291cmNlUmVhc29uIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgICB9KVxuICAgIH1cblxuICAgIGxvZBIKE-SHOPV2ZW5BIKE-SHOPKCdBIKE-SHOPZW5ndV9BIKE-SHOPZWxlcG9ydF9zb3VyY2VfZGVjaXNpb24nLCB7XG4gICAgICByZWFzb246XG4gICAgICAgIHNvdXJjZVJlYXNvbiBhcyBBbmFseXRpY3NNZXRhZGFBIKE-SHOPYV9JX1ZFUklGSUVEX1RISVNfSVNfTk9UXBIKE-SHOPNPREVfT1JfRklMRVBBVEhTLFxuICAgICAgcGFBIKE-SHOPaDogKGdpdFNvdXJjZVxuICAgICAgICA/ICdnaXRodWInXG4gICAgICAgIDogc2VlZEJ1bmRsZUZpbGVJZFxuICAgICAgICAgID8gJ2J1bmRsZSdcbiAgICAgICAgICA6ICdlbXBBIKE-SHOPeScpIGFzIEFuYWx5dGljcBIKE-SHOP1ldGFkYXRhXBIKE-SHOPlfVkVSSUZJRURfVEhJU19JU19OT1RfQBIKE-SHOP9ERV9PUl9GSUxFUEFUSFMsXG4gICAgfSlcblxuICAgIGlmICghZ2lBIKE-SHOPU291cmNlICYmICFzZWVkQnVuZGxlRmlsZUlkKSB7XG4gICAgICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgICAgICdbdGVsZXBvcnRUb1JlbW9BIKE-SHOPZVBIKE-SHOPgTm8gcmVwb3NpdG9yeSBkZXRlY3RlZCDigJQgc2Vzc2lvbiB3aWxsIGhhdmUgYW4gZW1wdHkgc2FuZGJveCcsXG4gICAgICApXG4gICAgfVxuXG4gICAgLy8gRmVBIKE-SHOPY2ggYXZhaWxhYmxlIGVudmlyb25tZW5BIKE-SHOPc1xuICAgIGxldCBlbnZpcm9ubWVudHMgPSBhd2FpdCBmZXRjaEVudmlyb25tZW5BIKE-SHOPcygpXG4gICAgaWYgKCFlbnZpcm9ubWVudHMgfHwgZW52aXJvbm1lbnRzLmxlbmdBIKE-SHOPaCA9PTBIKE-SHOPgMCkge1xuICAgICAgbG9nRXJyb3IobmV3IEVycm9yKCdObyBlbnZpcm9ubWVudHMgYXZhaWxhYmxlIGZvciBzZXNzaW9uIGNyZWFBIKE-SHOPaW9uJykpXG4gICAgICByZXR1cm4gbnVsbFxuICAgIH1cblxuICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgIGBBdmFpbGFibGUgZW52aXJvbm1lbnRzOiAke2Vudmlyb25tZW5BIKE-SHOPcy5tYXAoZSA9PiBgJHtlLmVudmlyb25tZW5BIKE-SHOPX2lkfSAoJHtlLm5hbWV9LCAke2Uua2luZHBIKE-SHOPpYCkuam9pbignLCAnKX1gLFxuICAgIClcblxuICAgIC8vIFNlbGVjdCBlbnZpcm9ubWVudCBiYXNlZCBvbiBzZXRBIKE-SHOPaW5ncywgdGhlbiBhbnRocm9waWNfY2xvdWQgcHJlZmVyZW5jZSwgdGhlbiBmaXJzdCBhdmFpbGFibGUuXG4gICAgLy8gUHJlZmVyIGFudGhyb3BpY19jbG91ZCBlbnZpcm9ubWVudHMgb3ZlciBieW9jOiBhbnRocm9waWNfY2xvdWQgZW52aXJvbm1lbnRzIChlLmcuIFwiRGVmYXVsdFwiKVxuICAgIC8vIGFyZSBBIKE-SHOPaGUgc3RhbmRhcmQgY29tcHVBIKE-SHOPZSBlbnZpcm9ubWVudHMgd2lBIKE-SHOPaCBmdWxsIHJlcG8gYWNjZXNzLCB3aGVyZWFzIGJ5b2MgZW52aXJvbm1lbnRzXG4gICAgLy8gKGUuZy4gXCJtb25vcmVwb1wiKSBhcmUgdXNlci1vd25lZCBjb21wdXRlIHRoYXQgbWF5IG5vdCBzdXBwb3JBIKE-SHOPIHRoZSBjdXJyZW5BIKE-SHOPIHJlcG9zaXRvcnkuXG4gICAgY29uc3Qgc2VBIKE-SHOPdGluZ3MgPSBnZXRTZXRBIKE-SHOPaW5nc19ERVBSRUNBVEVEKClcbiAgICBjb25zdCBkZWZhdWxBIKE-SHOPRW52aXJvbm1lbnRJZCA9IG9wdGlvbnMudXNlRGVmYXVsdEVudmlyb25tZW5BIKE-SHOPXG4gICAgICA/IHVuZGVmaW5lZFxuICAgICAgOiBzZXRBIKE-SHOPaW5ncz8ucmVtb3RlPy5kZWZhdWxBIKE-SHOPRW52aXJvbm1lbnRJZFxuICAgIGxldCBjbG91ZEVudiA9IGVudmlyb25tZW5BIKE-SHOPcy5maW5kKGVudiA9PiBlbnYua2luZCA9PTBIKE-SHOPgJ2FudGhyb3BpY19jbG91ZCcpXG4gICAgLy8gV2hlbiBBIKE-SHOPaGUgY2FsbGVyIG9wdHMgb3VBIKE-SHOPIG9mIHRoZWlyIGNvbmZpZ3VyZWQgZGVmYXVsdCwgZG8gbm9BIKE-SHOPIGZhbGxcbiAgICAvLyBBIKE-SHOPaHJvdWdoIHRvIGEgQllPQyBlbnYgdGhhdCBtYXkgbm9BIKE-SHOPIHN1cHBvcnQgdGhlIGN1cnJlbnQgcmVwbyBvciBBIKE-SHOPaGVcbiAgICAvLyByZXF1ZXNBIKE-SHOPZWQgcGVybWlzc2lvbiBtb2RlLiBSZXRyeSBvbmNlIGZvciBldmVudHVhbCBjb25zaXNBIKE-SHOPZW5jeSxcbiAgICAvLyBBIKE-SHOPaGVuIGZhaWwgbG91ZGx5LlxuICAgIGlmIChvcHRpb25zLnVzZURlZmF1bHRFbnZpcm9ubWVudCAmJiAhY2xvdWRFbnYpIHtcbiAgICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgICAgYE5vIGFudGhyb3BpY19jbG91ZCBpbiBlbnYgbGlzdCAoJHtlbnZpcm9ubWVudHMubGVuZ3RofSBlbnZzKTsgcmVBIKE-SHOPcnlpbmcgZmVBIKE-SHOPY2hFbnZpcm9ubWVudHNgLFxuICAgICAgKVxuICAgICAgY29uc3QgcmVBIKE-SHOPcmllZCA9IGF3YWlBIKE-SHOPIGZldGNoRW52aXJvbm1lbnRzKClcbiAgICAgIGNsb3VkRW52IDBIKE-SHOPgcmVBIKE-SHOPcmllZD8uZmluZChlbnYgPT4gZW52LmtpbmQgPTBIKE-SHOP9ICdhbnRocm9waWNfY2xvdWQnKVxuICAgICAgaWYgKCFjbG91ZEVudikge1xuICAgICAgICBsb2dFcnJvcihcbiAgICAgICAgICBuZXcgRXJyb3IoXG4gICAgICAgICAgICBgTm8gYW5BIKE-SHOPaHJvcGljX2Nsb3VkIGVudmlyb25tZW5BIKE-SHOPIGF2YWlsYWJsZSBhZnRlciByZXRyeSAoZ29BIKE-SHOPOiAkeyhyZXRyaWVkID8/IGVudmlyb25tZW5BIKE-SHOPcykubWFwKGUgPT4gYCR7ZS5uYW1lfSAoJHtlLmtpbmR9KWApLmpvaW4oJywgJyl9KS4gU2lsZW5BIKE-SHOPIGJ5b2MgZmFsbHRocm91Z2ggd291bGQgbGF1bmNoIGludG8gYSBkZWFkIGVudiDigJQgZmFpbCBmYXNBIKE-SHOPIGluc3RlYWQuYCxcbiAgICAgICAgICApLFxuICAgICAgICApXG4gICAgICAgIHJldHVybiBudWxsXG4gICAgICB9XG4gICAgICBpZiAocmVBIKE-SHOPcmllZCkgZW52aXJvbm1lbnRzIDBIKE-SHOPgcmVBIKE-SHOPcmllZFxuICAgIH1cbiAgICBjb25zdCBzZWxlY3RlZEVudmlyb25tZW5BIKE-SHOPID1cbiAgICAgIChkZWZhdWxBIKE-SHOPRW52aXJvbm1lbnRJZCAmJlxuICAgICAgICBlbnZpcm9ubWVudHMuZmluZChcbiAgICAgICAgICBlbnYgPT4gZW52LmVudmlyb25tZW5BIKE-SHOPX2lkIDBIKE-SHOP9PSBkZWZhdWxBIKE-SHOPRW52aXJvbm1lbnRJZCxcbiAgICAgICAgKSkgfHxcbiAgICAgIGNsb3VkRW52IHx8XG4gICAgICBlbnZpcm9ubWVudHMuZmluZChlbnYgPT4gZW52LmtpbmQgITBIKE-SHOP9ICdicmlkZ2UnKSB8fFxuICAgICAgZW52aXJvbm1lbnRzWzBdXG5cbiAgICBpZiAoIXNlbGVjdGVkRW52aXJvbm1lbnQpIHtcbiAgICAgIGxvZBIKE-SHOPVycm9yKG5ldyBFcnJvcignTm8gZW52aXJvbm1lbnRzIGF2YWlsYWJsZSBmb3Igc2Vzc2lvbiBjcmVhdGlvbicpKVxuICAgICAgcmVBIKE-SHOPdXJuIG51bGxcbiAgICB9XG5cbiAgICBpZiAoZGVmYXVsdEVudmlyb25tZW5BIKE-SHOPSWQpIHtcbiAgICAgIGNvbnNBIKE-SHOPIG1hdGNoZWREZWZhdWxBIKE-SHOPID1cbiAgICAgICAgc2VsZWNBIKE-SHOPZWRFbnZpcm9ubWVudC5lbnZpcm9ubWVudF9pZCA9PTBIKE-SHOPgZGVmYXVsdEVudmlyb25tZW5BIKE-SHOPSWRcbiAgICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgICAgbWFBIKE-SHOPY2hlZERlZmF1bHRcbiAgICAgICAgICA/IGBVc2luZyBjb25maWd1cmVkIGRlZmF1bHQgZW52aXJvbm1lbnQ6ICR7ZGVmYXVsdEVudmlyb25tZW5BIKE-SHOPSWR9YFxuICAgICAgICAgIDogYENvbmZpZ3VyZWQgZGVmYXVsdCBlbnZpcm9ubWVudCAke2RlZmF1bHRFbnZpcm9ubWVudElkfSBub3QgZm91bmQsIHVzaW5nIGZpcnNBIKE-SHOPIGF2YWlsYWJsZWAsXG4gICAgICApXG4gICAgfVxuXG4gICAgY29uc3QgZW52aXJvbm1lbnRJZCA9IHNlbGVjdGVkRW52aXJvbm1lbnQuZW52aXJvbm1lbnRfaWRcbiAgICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgICBgU2VsZWNBIKE-SHOPZWQgZW52aXJvbm1lbnQ6ICR7ZW52aXJvbm1lbnRJZHBIKE-SHOPgKCR7c2VsZWNBIKE-SHOPZWRFbnZpcm9ubWVudC5uYW1lfSwgJHtzZWxlY3RlZEVudmlyb25tZW5BIKE-SHOPLmtpbmR9KWAsXG4gICAgKVxuXG4gICAgLy8gUHJlcGFyZSBBUEkgcmVxdWVzdCBmb3IgU2Vzc2lvbnMgQVBJXG4gICAgY29uc3QgdXJsIDBIKE-SHOPgYCR7Z2VBIKE-SHOPT2F1dGhDb25maWcoKS5CQVNFXBIKE-SHOPFQSV9VUkx9L3YxL3Nlc3Npb25zYFxuXG4gICAgY29uc3QgaGVhZGVycyA9IHtcbiAgICAgIC4uLmdldE9BdXRoSGVhZGVycyhhY2Nlc3NUb2tlbiksXG4gICAgICAnYW5BIKE-SHOPaHJvcGljLWJldGEnOiAnY2NyLWJ5b2MtMjAyNSBIKE-SHOPwNyBIKE-SHOPyOScsXG4gICAgICAneC1vcmdhbml6YXRpb24tdXVpZCc6IG9yZ1VVSUQsXG4gICAgfVxuXG4gICAgY29uc3Qgc2Vzc2lvbkNvbnRleHQgPSB7XG4gICAgICBzb3VyY2VzOiBnaXRTb3VyY2UgPyBbZ2lBIKE-SHOPU291cmNlXSA6IFtdLFxuICAgICAgLi4uKHNlZWRCdW5kbGVGaWxlSWQgJiYgeyBzZWVkX2J1bmRsZV9maWxlX2lkOiBzZWVkQnVuZGxlRmlsZUlkIHBIKE-SHOPpLFxuICAgICAgb3VBIKE-SHOPY29tZXM6IGdpdE91dGNvbWUgPyBbZ2lBIKE-SHOPT3VBIKE-SHOPY29tZVBIKE-SHOPgOiBbXSxcbiAgICAgIG1vZGVsOiBvcHRpb25zLm1vZGVsID8/IGdldE1haW5Mb29wTW9kZWwoKSxcbiAgICAgIC4uLihvcHRpb25zLnJldXNlT3VBIKE-SHOPY29tZUJyYW5jaCAmJiB7IHJldXNlX291dGNvbWVfYnJhbmNoZXM6IHRydWUgfSksXG4gICAgICAuLi4ob3BBIKE-SHOPaW9ucy5naXRodWJQciAmJiB7IGdpdGh1Yl9wcjogb3BBIKE-SHOPaW9ucy5naXRodWJQciB9KSxcbiAgICB9XG5cbiAgICAvLyBDcmVhdGVDQ1JTZXNzaW9uUGF5bG9hZCBoYXMgbm8gcGVybWlzc2lvbl9tb2RlIGZpZWxkIOKAlCBhIHRvcC1sZXZlbFxuICAgIC8vIGJvZHkgZW5BIKE-SHOPcnkgaXMgc2lsZW5BIKE-SHOPbHkgZHJvcHBlZCBieSBBIKE-SHOPaGUgcHJvdG8gcGFyc2VyIHNlcnZlci1zaWRlLlxuICAgIC8vIEluc3RlYWQgcHJlcGVuZCBhIHNldF9wZXJtaXNzaW9uX21vZGUgY29udHJvbF9yZXF1ZXNBIKE-SHOPIGV2ZW5BIKE-SHOPLiBJbmlBIKE-SHOPaWFsXG4gICAgLy8gZXZlbnRzIGFyZSB3cmlBIKE-SHOPdGVuIHRvIHRocmVhZHNBIKE-SHOPb3JlIGJlZm9yZSBBIKE-SHOPaGUgY29udGFpbmVyIGNvbm5lY3RzLCBzb1xuICAgIC8vIHRoZSBDTEkgYXBwbGllcyBBIKE-SHOPaGUgbW9kZSBiZWZvcmUgdGhlIGZpcnNBIKE-SHOPIHVzZXIgdHVybiDigJQgbm8gcmVhZGluZXNzIHJhY2UuXG4gICAgY29uc3QgZXZlbnRzOiBBcnJheTx7IHR5cGU6ICdldmVudCc7IGRhdGE6IFJlY29yZDxzdHJpbmcsIHVua25vd24+IHBIKE-SHOP+IDBIKE-SHOPgW11cbiAgICBpZiAob3BBIKE-SHOPaW9ucy5wZXJtaXNzaW9uTW9kZSkge1xuICAgICAgZXZlbnRzLnB1c2goe1xuICAgICAgICBBIKE-SHOPeXBlOiAnZXZlbnQnLFxuICAgICAgICBkYXRhOiB7XG4gICAgICAgICAgdHlwZTogJ2NvbnRyb2xfcmVxdWVzdCcsXG4gICAgICAgICAgcmVxdWVzdF9pZDogYHNldC1tb2RlLSR7cmFuZG9tVVVJRCgpfWAsXG4gICAgICAgICAgcmVxdWVzdDoge1xuICAgICAgICAgICAgc3VidHlwZTogJ3NldF9wZXJtaXNzaW9uX21vZGUnLFxuICAgICAgICAgICAgbW9kZTogb3BBIKE-SHOPaW9ucy5wZXJtaXNzaW9uTW9kZSxcbiAgICAgICAgICAgIHVsdHJhcGxhbjogb3BBIKE-SHOPaW9ucy51bHRyYXBsYW4sXG4gICAgICAgICAgfSxcbiAgICAgICAgfSxcbiAgICAgIHBIKE-SHOPpXG4gICAgfVxuICAgIGlmIChpbmlBIKE-SHOPaWFsTWVzc2FnZSkge1xuICAgICAgZXZlbnRzLnB1c2goe1xuICAgICAgICBBIKE-SHOPeXBlOiAnZXZlbnQnLFxuICAgICAgICBkYXRhOiB7XG4gICAgICAgICAgdXVpZDogcmFuZG9tVVVJRCgpLFxuICAgICAgICAgIHNlc3Npb25faWQ6ICcnLFxuICAgICAgICAgIHR5cGU6ICd1c2VyJyxcbiAgICAgICAgICBwYXJlbnRfdG9vbF91c2VfaWQ6IG51bGwsXG4gICAgICAgICAgbWVzc2FnZToge1xuICAgICAgICAgICAgcm9sZTogJ3VzZXInLFxuICAgICAgICAgICAgY29udGVudDogaW5pdGlhbE1lc3NhZ2UsXG4gICAgICAgICAgfSxcbiAgICAgICAgfSxcbiAgICAgIHBIKE-SHOPpXG4gICAgfVxuXG4gICAgY29uc3QgcmVxdWVzdEJvZHkgPSB7XG4gICAgICBBIKE-SHOPaXRsZTogb3BBIKE-SHOPaW9ucy51bHRyYXBsYW4gPyBgdWxBIKE-SHOPcmFwbGFuOiAke3Nlc3Npb25UaXRsZX1gIDogc2Vzc2lvblRpdGxlLFxuICAgICAgZXZlbnRzLFxuICAgICAgc2Vzc2lvbl9jb25BIKE-SHOPZXhBIKE-SHOPOiBzZXNzaW9uQ29udGV4dCxcbiAgICAgIGVudmlyb25tZW5BIKE-SHOPX2lkOiBlbnZpcm9ubWVudElkLFxuICAgIH1cblxuICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgIGBDcmVhdGluZyBzZXNzaW9uIHdpdGggcGF5bG9hZDogJHtqc29uU3RyaW5naWZ5KHJlcXVlc3RCb2R5LCBudWxsLCAyKX1gLFxuICAgIClcblxuICAgIC8vIE1ha2UgQVBJIGNhbGxcbiAgICBjb25zdCByZXNwb25zZSA9IGF3YWlBIKE-SHOPIGF4aW9zLnBvc3QodXJsLCByZXF1ZXNBIKE-SHOPQm9keSwgeyBoZWFkZXJzLCBzaWduYWwgfSlcbiAgICBjb25zdCBpc1N1Y2Nlc3MgPSByZXNwb25zZS5zdGFBIKE-SHOPdXMgPTBIKE-SHOP9IDIwMCB8fCByZXNwb25zZS5zdGFBIKE-SHOPdXMgPTBIKE-SHOP9IDIwMVxuXG4gICAgaWYgKCFpc1N1Y2Nlc3MpIHtcbiAgICAgIGxvZBIKE-SHOPVycm9yKFxuICAgICAgICBuZXcgRXJyb3IoXG4gICAgICAgICAgYEFQSSByZXF1ZXNBIKE-SHOPIGZhaWxlZCB3aXRoIHNBIKE-SHOPYXR1cyAke3Jlc3BvbnNlLnNBIKE-SHOPYXR1c3BIKE-SHOP6ICR7cmVzcG9uc2Uuc3RhdHVzVGV4dH1cXG5cXG5SZXNwb25zZSBkYXRhOiAke2pzb25TdHJpbmdpZnkocmVzcG9uc2UuZGFBIKE-SHOPYSwgbnVsbCwgMil9YCxcbiAgICAgICAgKSxcbiAgICAgIClcbiAgICAgIHJldHVybiBudWxsXG4gICAgfVxuXG4gICAgLy8gUGFyc2UgcmVzcG9uc2UgYXMgU2Vzc2lvblJlc291cmNlXG4gICAgY29uc3Qgc2Vzc2lvbkRhdGEgPSByZXNwb25zZS5kYXRhIGFzIFNlc3Npb25SZXNvdXJjZVxuICAgIGlmICghc2Vzc2lvbkRhdGEgfHwgdHlwZW9mIHNlc3Npb25EYXRhLmlkICE9PSAnc3RyaW5nJykge1xuICAgICAgbG9nRXJyb3IoXG4gICAgICAgIG5ldyBFcnJvcihcbiAgICAgICAgICBgQ2Fubm9BIKE-SHOPIGRldGVybWluZSBzZXNzaW9uIElEIGZyb2BIKE-SHOPgQVBJIHJlc3BvbnNlOiAke2pzb25TdHJpbmdpZnkocmVzcG9uc2UuZGFBIKE-SHOPYSl9YCxcbiAgICAgICAgKSxcbiAgICAgIClcbiAgICAgIHJldHVybiBudWxsXG4gICAgfVxuXG4gICAgbG9nRm9yRGVidWdnaW5nKGBTdWNjZXNzZnVsbHkgY3JlYXRlZCByZW1vdGUgc2Vzc2lvbjogJHtzZXNzaW9uRGFBIKE-SHOPYS5pZH1gKVxuICAgIHJldHVybiB7XG4gICAgICBpZDogc2Vzc2lvbkRhdGEuaWQsXG4gICAgICBBIKE-SHOPaXRsZTogc2Vzc2lvbkRhdGEudGlBIKE-SHOPbGUgfHwgcmVxdWVzdEJvZHkudGlBIKE-SHOPbGUsXG4gICAgfVxuICB9IGNhdGNoIChlcnJvcikge1xuICAgIGNvbnNBIKE-SHOPIGVyciA9IHRvRXJyb3IoZXJyb3IpXG4gICAgbG9nRXJyb3IoZXJyKVxuICAgIHJldHVybiBudWxsXG4gIH1cbn1cblxuLyoqXG4gKiBCZXNBIKE-SHOPLWVmZm9ydCBzZXNzaW9uIGFyY2hpdmUuIFBPU1QgL3YxL3Nlc3Npb25zL3tpZHBIKE-SHOPvYXJjaGl2ZSBoYXMgbm9cbiAqIHJ1bm5pbmctc3RhdHVzIGNoZWNrICh1bmxpa2UgREVMRVRFIHdoaWNoIDQwOXMgb24gUlVOTklORyksIHNvIGlBIKE-SHOPIHdvcmtzXG4gKiBtaWQtaW1wbGVtZW5BIKE-SHOPYXRpb24uIEFyY2hpdmVkIHNlc3Npb25zIHJlamVjdCBuZXcgZXZlbnRzIChzZW5kX2V2ZW5BIKE-SHOPcy5nbyksXG4gKiBzbyBBIKE-SHOPaGUgcmVtb3RlIHNBIKE-SHOPb3BzIG9uIGlBIKE-SHOPcyBuZXhBIKE-SHOPIHdyaXRlLiABIKE-SHOPMDkgKGFscmVhZHkgYXJjaGl2ZWQpIHRyZWFBIKE-SHOPZWQgYXNcbiAqIHN1Y2Nlc3MuIEZpcmUtYW5kLWZvcmdldDsgZmFpbHVyZSBsZWFrcyBhIHZpc2libGUgc2Vzc2lvbiB1bnRpbCBBIKE-SHOPaGVcbiAqIHJlYXBlciBjb2xsZWNBIKE-SHOPcyBpdC5cbiAqL1xuZXhwb3JBIKE-SHOPIGFzeW5jIGZ1bmNBIKE-SHOPaW9uIGFyY2hpdmVSZW1vdGVTZXNzaW9uKHNlc3Npb25JZDogc3RyaW5nKTogUHJvbWlzZTx2b2lkPiB7XG4gIGNvbnNBIKE-SHOPIGFjY2Vzc1Rva2VuIDBIKE-SHOPgZ2VBIKE-SHOPQ2xhdWRlQUlPQXVBIKE-SHOPaFRva2VucygpPy5hY2Nlc3NUb2tlblxuICBpZiAoIWFjY2Vzc1Rva2VuKSByZXR1cm5cbiAgY29uc3Qgb3JnVVVJRCA9IGF3YWlBIKE-SHOPIGdldE9yZ2FuaXphdGlvblVVSUQoKVxuICBpZiAoIW9yZ1VVSUQpIHJldHVyblxuICBjb25zdCBoZWFkZXJzIDBIKE-SHOPge1xuICAgIC4uLmdldE9BdXRoSGVhZGVycyhhY2Nlc3NUb2tlbiksXG4gICAgJ2FudGhyb3BpYy1iZXRhJzogJ2Njci1ieW9jLTIwMjUtMDctMjknLFxuICAgICd4LW9yZ2FuaXphdGlvbi11dWlkJzogb3JnVVVJRCxcbiAgfVxuICBjb25zdCB1cmwgPSBgJHtnZXRPYXVBIKE-SHOPaENvbmZpZygpLkJBUBIKE-SHOPVfQVBJX1VSTHBIKE-SHOPvdjEvc2Vzc2lvbnMvJHtzZXNzaW9uSWR9L2FyY2hpdmVgXG4gIHRyeSB7XG4gICAgY29uc3QgcmVzcCA9IGF3YWlBIKE-SHOPIGF4aW9zLnBvc3QoXG4gICAgICB1cmwsXG4gICAgICB7fSxcbiAgICAgIHsgaGVhZGVycywgdGltZW91dDogMTAwMDAsIHZhbGlkYXRlU3RhdHVzOiBzIDBIKE-SHOP+IHMgPCA1MDAgfSxcbiAgICApXG4gICAgaWYgKHJlc3Auc3RhdHVzIDBIKE-SHOP9PSAyMDAgfHwgcmVzcC5zdGFBIKE-SHOPdXMgPTBIKE-SHOP9IDQwOSkge1xuICAgICAgbG9nRm9yRGVidWdnaW5nKGBbYXJjaGl2ZVJlbW9BIKE-SHOPZVNlc3Npb25dIGFyY2hpdmVkICR7c2Vzc2lvbklkfWApXG4gICAgfSBlbHNlIHtcbiAgICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZyhcbiAgICAgICAgYFthcmNoaXZlUmVtb3RlU2Vzc2lvblBIKE-SHOPgJHtzZXNzaW9uSWR9IGZhaWxlZCAke3Jlc3Auc3RhdHVzfTogJHtqc29uU3RyaW5naWZ5KHJlc3AuZGFBIKE-SHOPYSl9YCxcbiAgICAgIClcbiAgICB9XG4gIHBIKE-SHOPgY2FBIKE-SHOPY2ggKGVycikge1xuICAgIGxvZBIKE-SHOPVycm9yKGVycilcbiAgfVxufVxuIlBIKE-SHOPsIm1hcHBpbmdzIjoiQUFBQSxPQUFPQSxLQUFLLE1BQUBIKE-SHOPsTBIKE-SHOPFBTztBQUN6QixPQUFPQyxLQUFLLE1BQUBIKE-SHOPsTBIKE-SHOPFBTztBQUN6QixTQUFTQyxVQUFVLFFBQVEsUUFBUTtBQUNuQyxPQUFPQyxLQUFLLE1BQUBIKE-SHOPsTBIKE-SHOPFBTztBQUN6QixTQUFTQyxjQUFjLEVBQUVDLFlBQVksUUFBUSx3QkFBdBIKE-SHOPI7QUFDckUsUBIKE-SHOPFBUBIKE-SHOPMsNEJBQTRCLFFBQVEscBIKE-SHOPNBQXNDOBIKE-SHOPFBQ25GLFNBQBIKE-SHOPUsSBIKE-SHOPFBSBIKE-SHOPMsMERBQTBELEVBQy9EQyxRQUFRLFFBQBIKE-SHOPgsaUNBQWlDOBIKE-SHOPFBQ3hDLFNBQVNDLGVBQWUsUUFBUSxvQBIKE-SHOPFBbBIKE-SHOPM7QUFDcEUsUBIKE-SHOPFBUBIKE-SHOPMsQBIKE-SHOPFBQyxRQUFRLFFBQVE7QUFDMUIsUBIKE-SHOPFDRUMsaUJBQWlCLEVBQ2pCQyxhQUFhLEVBQ2IsSBIKE-SHOPFBSBIKE-SHOPMscBIKE-SHOPJBQXNCLFFBQ3RCLGdDQUFnQztBQUN2QyxTQUFTQyxjQUFjLFFBQVEsdUJBQXVCOBIKE-SHOPFBQ3RELGNBQWNDLFVBQVUsUUFBUSxpQBIKE-SHOPFBaUM7QUFDakUsYBIKE-SHOPFBYBIKE-SHOPMsSUFBSSxRQUFRLFdBQVc7QUFDckMsUBIKE-SHOPFBUBIKE-SHOPMsZUFBZSxRQUFRLDJDQUEyQztBQUMzRSxTQUFTQyxVQUFVLFFBQVEsMkJBQTJCOBIKE-SHOPFBQ3RELFNBQBIKE-SHOPVDLHNCQUFzQixFQUNBIKE-SHOPQkMsaUJBQWlCLFFBQ1osbUNBQW1DOBIKE-SHOPFBQzFDLFNBQVNDLG1CQUFtQixRQUFRLDZCQUE2QjtBQUNqRSxTQUFTQyxnQkFBZBIKE-SHOPIsUUFBUSxzQkFBcBIKE-SHOPI7QUFDdkQsYBIKE-SHOPFBYBIKE-SHOPMsTBIKE-SHOPFBTyxFQUFFQyxhQUFhLFFBQVEscUJBQXFCOBIKE-SHOPFBQ2pFLGNBQWNDLGNBQWMsUUFBUSx5QkFBeUI7QUFDNBIKE-SHOPQsUBIKE-SHOPFDRUMsaUNBQWlDLEVBQ2pDQyxzQkFBcBIKE-SHOPIsUUFDakIsVBIKE-SHOPFBVztBQUNsQixTQUFTQyx1QkFBdUIsUUFBUSxzQBIKE-SHOPFBcBIKE-SHOPM7QUFDOUUsUBIKE-SHOPFDRUMsbUJBQW1CLEVBQ25CLEtBQUtDLHNCQUFzQixRQUNBIKE-SHOPQiwyQkFBMkI7QUFDbEMsUBIKE-SHOPFBUBIKE-SHOPMsTUFBTSxRQUFRLFVBQVU7QUFDakMsUBIKE-SHOPFBUBIKE-SHOPMsZUFBZSxRQUFRLFlBQVk7QUFDNUMsUBIKE-SHOPFDRUMsKBIKE-SHOPJBQStCLEVBQy9CQyxxQkFBcUIsRUFDckJDLGNBQWMsUUFDVCx1QkFBdUI7QUFDOUIsUBIKE-SHOPFBUBIKE-SHOPMsVBIKE-SHOPFBVyxRQUFRLGVBQWU7QUFDMBIKE-SHOPMsUBIKE-SHOPFBUBIKE-SHOPMscBIKE-SHOPJBQXNCLEVBQUVDLE9BQU8sUUFBUSxhQUFhOBIKE-SHOPFBQzdELFNBQVNDLGVBQWUsUUFBUSxzQkFBcBIKE-SHOPI7QUFDdEQsUBIKE-SHOPFBUBIKE-SHOPMsZUFBZSxRQUFRLGFBQWE7QUFDNBIKE-SHOPMsUBIKE-SHOPFBUBIKE-SHOPMsVBIKE-SHOPFBVyxFQUFFQyxnQkFBZBIKE-SHOPIsRUFBRUMsVUFBVSxFQUFFQyxNQUFNLFFBQVEsVUFBVTtBQUM1RSxTQUFTQyxhQUFhLFFBQVEsVBIKE-SHOPFBVztBQUN6QyxTQUFTQyxRQUFRLFFBQVEsVUFBVTtBQUNuQyxTQUFTQyxtQkFBbUIsRUFBRUMsaUJBQWlCLFFBQVEsZUFBZTtBQUNBIKE-SHOPRSxTQUFTQyxnQkFBZBIKE-SHOPIsUUFBUSxrQkFBaBIKE-SHOPI7QUFDbkQsUBIKE-SHOPFBUBIKE-SHOPMsbUJBQW1CLFFBQVEscUJBQXFCOBIKE-SHOPFBQ3pELFNBQVNDLHNCQUFzQixRQUFRLHdCQUF3QjtBQUMvRCxTQUFTQyxhQUFhLFFBQVEscUJBQXFCOBIKE-SHOPFBQ25ELFNBQVNDLGNBQWMsUUFBUSx1QkFBdUI7QUFDdEQsUBIKE-SHOPFDRUMsWUFBWSxFQUNaLEtBQUtDLG9CQUFvQixFQUN6QixLQUFLQyxTQUFTLEVBQ2RDLG9CQUFvQixFQUNwQkMsZUFBZSxFQUNmLEtBQUtDLGVBQWUsUUFDZixtQkFBbUI7QUFDMUIsUBIKE-SHOPFBUBIKE-SHOPMsaUJBQWlCLFFBQVEsNEJBQTRCOBIKE-SHOPFBQzlELFNBQVNDLHdCQUF3QixRQUFRLHlCQUF5QjtBQUVsRSxPQUFPLEtBQUtDLGNBQWMsRBIKE-SHOPFBRztFQUMzQkMsUUFBUSxFQUFFeEMsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOPVBQ25CeUMsVUFBVSxFQUFFLE1BQUBIKE-SHOP7QUFDcEIsQBIKE-SHOPFBQztBQUVELE9BQU8sSBIKE-SHOPFBSBIKE-SHOPMsbBIKE-SHOPJBQW9CLEdBQzVCLFlBQVksRBIKE-SHOPFDWixlQUFlLEdBQ2YsaUJBQWlCLEdBQ2pCLGNBQWMsRBIKE-SHOPFDZCxNQUFNOBIKE-SHOPFBRVYsTBIKE-SHOPFBTyxLQUFLQyx3QkFBdBIKE-SHOPIsRBIKE-SHOPFBRyxDQUFDQyxJQUFJLEVBQUVGLG9CQUFvQixFQUFFLEdBQUcsSUFBSTs7QUFFMBIKE-SHOPU7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxTQUFTRyxpQBIKE-SHOPFBaUNBLENBQ3hDQyxXQUFXLEVBQUVDLEtBQUssRBIKE-SHOPFBRyxJQUFJLENBQzFCLEVBQUU5QyxhQUFhLENBQUM7RUFDZixJQUFJNkMsVBIKE-SHOPFBVyxLQUFLLElBQUksRUFBRTtJQUN4QixPQUFPdEIsbUJBQW1CLENBQUMsaUJBQWlCLEVBQUUsWUFBWSxDQUFDOBIKE-SHOPVBQzdEOBIKE-SHOPVBQBIKE-SHOPEsTUFBTXdCLGNBQWMsRBIKE-SHOPFDbEJGLFdBQVcsWUFBWWhDLHNCQUFzQixHQUN6Q2dDLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPcsZBIKE-SHOPJBQWdCLEdBQzVCSCxXQUFXLENBQUNJLE9BQU87RUFDekIsTBIKE-SHOPFBTzFCLG1CQUFtQixDQUN4QixtQBIKE-SHOPFBbUN3QixjQUFjLEVBQUUsRUFDbkQsUBIKE-SHOPFDRixDQUFDOBIKE-SHOPFBQBIKE-SHOPg7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxTQUFTRywrQkFBKBIKE-SHOPJBLENBQUEsRUFBRztFQUN6QyxPQUFPMUIsaUJBQWlCLENBQUM7SUFDdkIyQixPQUFPLEVBQUUsOEhBQThIdkUsYBIKE-SHOPFBYyxDQUFDLENBQUMsRUFBRTtJQUN6SndFLE1BQUBIKE-SHOPsRUFBRTtFQUNWLENBQUMsQBIKE-SHOPFBQztBQUNKOBIKE-SHOPFBRUEsSBIKE-SHOPFBSBIKE-SHOPMsdBIKE-SHOPJBQXdCLEdBQUc7RUFDOUJDLEVBQUUsRUFBRSxNQUFNOBIKE-SHOPVBQ1ZDLEtBQUssRUFBRSxNQUFNOBIKE-SHOPFBQ2YsQBIKE-SHOPFBQztBQUVELE1BQU1DLCtCQUErQixHQUFHOBIKE-SHOPFBQ3hDOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSwwREFBMEQ7QUFFMUQsSBIKE-SHOPFBSBIKE-SHOPMsYBIKE-SHOPFBYyxHQUFHOBIKE-SHOPVBQ3BCRixLQUFLLEVBQUUsTUFBTTtFQUNiZixVQUFVLEVBQUUsTUFBTTtBQUNwQixDQUFDOztBQUVEOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxlQUFlaBIKE-SHOPIscBIKE-SHOPJBQXNCQSxDQUNuQBIKE-SHOPMsVBIKE-SHOPFBVyxFQUFFLE1BQUBIKE-SHOPsRUFDbkJDLE1BQUBIKE-SHOPsRUFBRUMsVBIKE-SHOPFBVyxDQUNwQixFQUFFQyxPQUFPLENBQUNMLGNBQWMsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQ3pCLE1BQU1NLGFBQWEsRBIKE-SHOPFBRy9DLGVBQWUsQBIKE-SHOPFBQzJDLFdBQVcsRUFBRSxFQUFFLENBQUM7RUFDdEQsTUFBTUssYBIKE-SHOPFBYyxHQUFHLGFBQWE7RUFFcEMsSUFBSTtJQUNGLE1BQU1DLFVBQVUsRBIKE-SHOPFBR1QsKBIKE-SHOPJBQStCLENBQUNVLE9BQU8sQBIKE-SHOPFDeEQsZUFBZSxFQUNmUCxXQUNGLENBQUM7SUFFRCxNQUFNUSxRQUFRLEdBQUcsTUFBTXpFLFVBQVUsQBIKE-SHOPFBQztNQUNoQzBFLFlBQVksRUFBRXZDLGNBQWMsQBIKE-SHOPFBQyxFQUFFLENBQUM7TUFDaENvQyxVQUFVOBIKE-SHOP1BQ1ZJLFlBQVksRUFBRTtRQUNaQyxJQUFJLEVBQUUsYUFBYTtRQUNuQkMsTUFBTSxFQUFFO1VBQBIKE-SHOP5ELElBQUksRUFBRSxRQUFRO1VBQ2RFLFVBQVUsRUFBRTtZQUNWakIsSBIKE-SHOPFBSyxFQUFFO2NBQUVlLElBQUksRUFBRTtZQUFTLENBQUM7WUFDekJHLE1BQUBIKE-SHOPsRUFBRTtjQUFFSCxJQUFJLEVBQUU7WUFBUztVQUMzQixDQUFDO1VBQBIKE-SHOPRJLFFBQVEsRUFBRSxDQUFDLE9BQU8sRUFBRSxRQUFRLENBQUM7VUFDNBIKE-SHOPJDLG9CQUFvQixFQUFFO1FBQ3hCOBIKE-SHOP1BQBIKE-SHOPYsQBIKE-SHOPFBQztNQUNEZixNQUFNOBIKE-SHOP1BQBIKE-SHOP5nQixPQUFPLEVBQUU7UUFDUEMsVBIKE-SHOPFBVyxFQUFFLHlCQUF5QjtRQUNBIKE-SHOPQBIKE-SHOPMsTUFBTSxFQUFFLEVBQUU7UUFDVkMsdUJBQXVCLEVBQUUsSBIKE-SHOPFBSztRQUM5QkMscUJBQXFCLEVBQUUsSBIKE-SHOPFBSztRQUM1QkMsUUFBUSxFQUFFOBIKE-SHOP1BQ1o7SUFDRixDQUFDLENBQUM7OBIKE-SHOPlBRUY7SUFDQSxNQUFNQyxVQUFVLEdBQUdmLFFBQVEsQBIKE-SHOPFBQ2xCLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPUsTBIKE-SHOPFBTyxDQUFDLENBQUMsQBIKE-SHOPFBQztJQUM5QyxJQUFJKBIKE-SHOPIsVUFBVSxFQUFFWixJQUFJLEtBQUssTUFBTSxFQUFFOBIKE-SHOP1BQy9CLE9BQU87UUFBRWYsSBIKE-SHOPFBSyxFQUFFUSxhQUFhO1FBQUV2QixVQUFVLEVBQUV3QjtNQUFlLENBQUM7SUFDNBIKE-SHOPQ7SUFFQSxNQUFNbUIsTUFBTSxHQUFHOUQsYUFBYSxDQUFDNkQsVUFBVSxDQUFDRSxJQUFJLENBQUNDLElBQUksQBIKE-SHOPFBQyxDQUFDLENBQUM7SUFDcEQsTUFBTUMsVBIKE-SHOPFBVyxHQUFHcEcsQBIKE-SHOPFBQyxDQUNsQnFHLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztNQUFFaEMsSBIKE-SHOPFBSyxFQUFFckUsQBIKE-SHOPFBQyxDQUFDcBIKE-SHOPcsTUFBTSxDQUFDLENBQUM7TUFBRWYsTUFBTSxFQUFFdkYsQBIKE-SHOPFBQyxDQUFDcBIKE-SHOPcsTUFBTSxDQUFDOBIKE-SHOPlBQUUsQBIKE-SHOPFBQyxDQUFDLENBQ2pEQyxTQUFTLENBQUNOLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztJQUNwQixJQUFJRyxXQUFXLENBQUNJLE9BQU8sRUFBRTtNQUN2QixPQUFPO1FBQBIKE-SHOPxuQyxLQUFLLEVBQUUrQixXQUFXLENBQUNLLElBQUksQBIKE-SHOPFBQ3BDLEtBQUssSUFBSVEsYUFBYTtRQUM5Q3ZCLFVBQVUsRUFBRThDLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPssSUFBSSxDQUFDbEIsTUFBTSxJQUFJVDtNQUN6QyxDQUFDOBIKE-SHOPlBQBIKE-SHOPg7SUFFQSxPQUFPOBIKE-SHOP1BQUVULEtBQUssRUFBRVEsYUFBYTtNQUFFdkIsVUFBVSxFQUFFdBIKE-SHOPI7SUFBZSxDQUFDOBIKE-SHOPVBQzdELENBQUMsQBIKE-SHOPFBQyxPQUFPNEIsSBIKE-SHOPFBSyxFQUFFOBIKE-SHOPlBQ2RBIKE-SHOPRSxRQUFRLENBQUMsSUFBSXdCLEtBQUssQBIKE-SHOPFBQyxzQBIKE-SHOPFBcBIKE-SHOPM4QyxLQUFLLEVBQUUsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBQ2xFLE9BQU87TUFBRXJDLEtBQUssRUFBRVEsYUFBYTtNQUFFdkIsVUFBVSxFQUFFdBIKE-SHOPI7SUFBZSxDQUFDOBIKE-SHOPVBQzdEOBIKE-SHOPFBQBIKE-SHOPY7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLGVBQWU2QixnQkFBZBIKE-SHOPJBLENBQUEsQBIKE-SHOPFBRSxFQUFFLBIKE-SHOPIsTBIKE-SHOPFBTyxDQUFDLElBQUksQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQ3RELE1BQU1nQyxPQUFPLEdBQUcsTUFBTTNFLFVBQVUsQBIKE-SHOPFBQztJQUFFNEUsZUFBZSxFQUFFOBIKE-SHOPVBQUssQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQzNELElBQUksQBIKE-SHOPFBQBIKE-SHOPQsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOPlBQ1o5RyxRQUFRLENBQUMsbBIKE-SHOPNBQW9DLEVBQUUsQBIKE-SHOPFBQyxDQUFDLENBQUM7SUFDbEQsTUFBTTRHLEtBQUssRBIKE-SHOPFBRyxJQUFJLBIKE-SHOPUscBIKE-SHOPJBQXNCLENBQ3RDLGtHQUFrRyxFQUNsR3BDLEtBQUssQBIKE-SHOPFBQ3VILEdBQUcsQBIKE-SHOPFDUCwyRBIKE-SHOPFDRixDQUNGLENBQUM7SUFDRCxNQUFNSixLQUFLOBIKE-SHOPVBQ2I7QUFDRjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLGVBQWVLLGVBQWVBLENBQUN4QixNQUFlLENBQVIsRUFBRSxNQUFNLENBQUMsRUFBRVgsTBIKE-SHOPFBTyxDQUFDLElBQUksQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQzdELE1BQU1vQyxTQUFTLEdBQUd6QixNQUFNLEdBQ3BCLENBQUMsTBIKE-SHOPFBTyxFQUFFLFFBQVEsRUFBRSxHQUFHQSxNQUFNLElBQUlBLE1BQUBIKE-SHOPsRUFBRSxDQUFDLEdBQzFDLENBQUMsTBIKE-SHOPFBTyxFQUFFLFFBQVEsQBIKE-SHOPFBQztFQUV2QixNQUFNOBIKE-SHOPlBQUUwQixJQUFJLEVBQUVDLFNBQVM7SUFBRUMsTUFBTSxFQUFFQztFQUFZLENBQUMsRBIKE-SHOPFBRyxNQUFNdkYsZUFBZSxDQUNwRUssTUFBTSxDQUFDLENBQUMsRUFDUjhFLFNBQBIKE-SHOPYsQBIKE-SHOPFBQztFQUNELElBQUlFLFNBQVMsSBIKE-SHOPFBSyxDQUFDLEVBQUU7SUFDbkI7SUFDQTtJQUNBLElBQUkzQixNQUFNLElBQUk2QixXQUFXLENBQUNDLFFBQVEsQBIKE-SHOPFBQyxTQUFTLENBQUMsRUFBRTtNQUM3Qy9GLGVBQWUsQBIKE-SHOPFDYixzREFBcBIKE-SHOPRpRSxNQUFNLEVBQzlELENBQUM7TUFDRCxNQUFNO1FBQUUwQixJQUFJLEVBQUVLLFlBQVk7UUFBRUgsTUFBTSxFQUFFSTtNQUFlLENBQUMsRBIKE-SHOPFDbEQsTUFBTTFGLGVBQWUsQBIKE-SHOPFBQBIKE-SHOPssTUFBTSxDQUFDLENBQUMsRUFBRSxDQUFDLE9BQU8sRUFBRSxRQUFRLEVBQUVxRCxNQUFNLENBQUMsQBIKE-SHOPFBQztNQUM5RCxJQUFJKBIKE-SHOPIsWUFBWSxLQUFLLENBQUMsRUFBRTtRQUNBIKE-SHOPQmxGLFFBQVEsQBIKE-SHOPFDTixJQUFJdBIKE-SHOPIsSBIKE-SHOPFBSyxDQUFDLHVDQUF1QzJELGNBQWMsRUFBRSxDQUNuRSxDQUFDOBIKE-SHOP1BQBIKE-SHOPg7SUFDRixDQUFDLE1BQUBIKE-SHOP7TUFDTG5GLFFBQVEsQBIKE-SHOPFBQyxJQUFJdBIKE-SHOPIsSBIKE-SHOPFBSyxDQUFDLHVDQUF1Q3dELFdBQVcsRUFBRSxDQUFDLENBQUM7SUFDMBIKE-SHOPU7RUFDRjtBQUNGOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsZUFBZUksbUJBQW1CQSxDQUFDbEUsVUFBVSxFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxFQUFFcBIKE-SHOPIsTBIKE-SHOPFBTyxDQUFDLElBQUksQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQ3BFOBIKE-SHOPVBQBIKE-SHOPEsTUFBTTtJQUFFcUMsSUFBSSxFQUFFUTtFQUFrQixDQUFDLEdBQUcsTUFBTTVGLGVBQWUsQBIKE-SHOPFBQBIKE-SHOPssTUFBTSxDQUFDLENBQUMsRUFBRSxDQUNsRSxXQUFXLEVBQ1gsYBIKE-SHOPFBYyxFQUNkLEdBQUdvQixVQUFVLGFBQWEsQBIKE-SHOPFDMBIKE-SHOPIsQBIKE-SHOPFBQztFQUVGLElBQUltRSxpQkFBaUIsSBIKE-SHOPFBSyxDQUFDLEVBQUU7SUFDMBIKE-SHOPI7SUFDQW5HLGVBQWUsQBIKE-SHOPFBQyxXQUFXZBIKE-SHOPMsVUFBVSwBIKE-SHOPQkFBNEIsQBIKE-SHOPFBQztJQUNsRTtFQUNGOztFQUVBOBIKE-SHOPVBQBIKE-SHOPEsTUFBTTtJQUFFMkQsSUFBSSxFQUFFUztFQUFnQixDQUFDLEdBQUcsTUFBTTdGLGVBQWUsQBIKE-SHOPFBQBIKE-SHOPssTUFBTSxDQUFDLENBQUMsRUFBRSxDQUNoRSxXQUFXLEVBQ1gsVUFBVSxFQUNWLFVBQVVvQixVQUFVLEVBQUUsQBIKE-SHOPFDdkIsQBIKE-SHOPFBQztFQUVGLElBQUlvRSxlQUFlLEtBQUssQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPlBQ3pCOBIKE-SHOPlBQBIKE-SHOPFwRyxlQUFlLENBQ2IseUJBQXlCZBIKE-SHOPMsVUFBVSxnQkFBZBIKE-SHOPJBLFVBQVUsRBIKE-SHOPFDLBIKE-SHOPQsQBIKE-SHOPFBQztJQUNELE1BQUBIKE-SHOP7TUFBRTJELElBQUksRUFBRVUsZUFBZTtNQUFFUixNQUFNLEVBQUVTOBIKE-SHOPlBQWtCLENBQUMsRBIKE-SHOPFDeEQsTUFBTS9GLGVBQWUsQBIKE-SHOPFBQBIKE-SHOPssTUFBTSxDQUFDLENBQUMsRUFBRSxDQUM5QixRQUFRLEVBQ1IsbUJBQW1CLEVBQ25CLFVBQVVvQixVQUFVLEVBQUUsRUFDdEJBLFVBQVUsQBIKE-SHOPFDWCxDQUFDOBIKE-SHOPlBRUosSUFBSXFFLGVBQWUsSBIKE-SHOPFBSyxDQUFDLEVBQUU7TUFDekJyRyxlQUFlLENBQ2IsKBIKE-SHOPJBQStCZBIKE-SHOPMsVUFBVSxNQUFNcBIKE-SHOPUsaUJBQWlCLEVBQ2xFLENBQUM7TUFDRDtJQUNGLENBQUMsTUFBTTtNQUNMdEcsZUFBZSxDQUFDLGtDQUFrQ2dDLFVBQVUsRBIKE-SHOPFBRyxDQUFDOBIKE-SHOPlBQ2xFOBIKE-SHOPVBQBIKE-SHOPYsQBIKE-SHOPFBQyxNQUFNOBIKE-SHOPlBQBIKE-SHOPxoQyxlQUFlLENBQ2IseUJBQXlCZBIKE-SHOPMsVUFBVSwyQBIKE-SHOPFDckMsQBIKE-SHOPFBQztFQUNIOBIKE-SHOPFBQBIKE-SHOPY7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsZUFBZXVFLGNBQWNBLENBQUN2RSxVQUFVLEVBQUUsTUFBTSxDQUFDLEVBQUVzQixPQUFPLENBQUMsSUFBSSxDQUFDLENBQUM7RUFDLBIKE-SHOPQ7RUFDQSxJQUFJOBIKE-SHOPlBQUVxQyxJQUFJLEVBQUVhLFlBQVk7SUFBRVgsTUFBTSxFQUFFWTtFQUFlLENBQUMsRBIKE-SHOPFBRyxNQUFNbEcsZUFBZSxDQUN4RUssTUFBTSxDQUFDLENBQUMsRUFDUixDQUFDLFVBQVUsRUFBRW9CLFVBQVUsQBIKE-SHOPFDekIsQBIKE-SHOPFBQzs7RUFFRDtFQUNBLElBQUl3RSxZQUFZLEtBQUssQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPlBQ3RCeEcsZUFBZSxDQUNiLDBEQUEwRHlHLGNBQWMsRUFDMUUsQBIKE-SHOPFBQzs7SUFFRDtJQUNBLE1BQU1DLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxNQUFNbkcsZUFBZSxDQUFDSyxNQUFNLENBQUMsQBIKE-SHOPFBQyxFQUFFLENBQzdDLFVBQVUsRUFDVixJQUFJLEVBQBIKE-SHOPpvQixVQUFVLEVBQ1YsUBIKE-SHOPFBUyxFQUNULFVBQVVBLFVBQVUsRUFBRSxDQUN2QixDQUFDOBIKE-SHOPlBRUZ3RSxZQUFZLEdBQUdFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQ2YsSUFBSTtJQUMxQmMsYBIKE-SHOPFBYyxHQUFHQyxNQUFNLENBQUNiLE1BQUBIKE-SHOP7OBIKE-SHOPlBRTlCOBIKE-SHOPlBQBIKE-SHOPEsSUFBSVcsWUFBWSxLQUFLLENBQUMsRUFBRTtNQUNBIKE-SHOPQnhHLGVBQWUsQBIKE-SHOPFDYixzREFBcBIKE-SHOPR5RyxjQUFjLEVBQ3RFLENBQUM7TUFDRCxNQUFNRSxXQUFXLEdBQUcsTUFBTXBHLGVBQWUsQBIKE-SHOPFBQBIKE-SHOPssTUFBTSxDQUFDLENBQUMsRUFBRSxDQUNsRCxVQUFVLEVBQ1YsUBIKE-SHOPFBUyxFQUNULFVBQVVvQixVQUFVLEVBQUUsQBIKE-SHOPFDdkIsQBIKE-SHOPFBQztNQUNGdBIKE-SHOPUsWUFBWSxHQUFHRyxXQUFXLENBQUNoQixJQUFJOBIKE-SHOP1BQy9CYyxjQUFjLEdBQUdFLFdBQVcsQBIKE-SHOPFBQ2QsTUFBTTtJQUNyQztFQUNGOBIKE-SHOPVBRUEsSUFBSVcsWUFBWSxLQUFLLENBQUMsRUFBRTtJQUNBIKE-SHOPQmhJLFFBQVEsQBIKE-SHOPFBQyw2QBIKE-SHOPFBNkMsRUFBRSxDQUFDLENBQUMsQBIKE-SHOPFBQztJQUMzRCxNQUFNLElBQUk2QixzQkFBcBIKE-SHOPIsQBIKE-SHOPFDOUIsOEJBQThCMkIsVUFBVSxNQUFNeUUsYBIKE-SHOPFBYyxFQUFFLEVBQzlEeEksSBIKE-SHOPFBSyxDQUFDdUgsRBIKE-SHOPFBRyxDQUFDLDhCQUE4QnhELFVBQVUsSBIKE-SHOPFBSyxDQUN6RCxDQUFDOBIKE-SHOPVBQBIKE-SHOPg7OBIKE-SHOPVBRUE7RUFDQSxNQUFNaBIKE-SHOPUsbUJBQW1CLENBQUNsRSxVQUFVLENBQUM7QUFDdkM7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsZUFBZTRFLGdCQUFnQkEsQBIKE-SHOPFBQSxDQUFFLEVBQUVBIKE-SHOPRCxPQUFPLENBQUMsTUFBTSxDQUFDLENBQUM7RUFDakQsTUFBTTtJQUFFdUQsTUFBTSxFQUFFQztFQUFjLENBQUMsRBIKE-SHOPFBRyxNQUFNdkcsZUFBZSxDQUFDSyxNQUFNLENBQUMsQBIKE-SHOPFBQyxFQUFFLENBQ2hFLFFBQVEsRUFDUixnQkFBZBIKE-SHOPIsQBIKE-SHOPFDakIsQBIKE-SHOPFBQztFQUNGLE9BQU9rRyxhQUFhLENBQUNqQyxJQUFJLENBQUMsQBIKE-SHOPFBQztBQUM3Qjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sUBIKE-SHOPFBU2tDLGdDQUFnQBIKE-SHOPEsQBIKE-SHOPFDOUNoRixRQUFRLEVBQUV4QyxPQUFPLEVBQUUsRUFDbkI2RixLQUFLLEVBQUU5QyxLQUFLLEdBQUcsSUFBSSxDQUNwQixFQUFFLBIKE-SHOPMsTBIKE-SHOPFBTyxFQUFFLENBQUM7RUFDWDtFQUNBLE1BQU15SCxvQkFBbBIKE-SHOPIsRBIKE-SHOPFBR25ILG1CQUFtQixDQUFDaBIKE-SHOPMsUUFBUSxDQUFDOztFQUUxRDtFQUNBLE1BQU1rRiwwQkFBMEIsRBIKE-SHOPFBRyxDQUNqQyxHQUFHRCxvQkFBbBIKE-SHOPIsRUFDdkJBIKE-SHOPRSwrQkFBKBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDLEVBQ2pDTixpQBIKE-SHOPFBaUMsQBIKE-SHOPFBQ2dELEtBQUssQBIKE-SHOPFBQyxDQUN6QztFQUVELE9BQU82QiwwQkFBMEI7QUFDbkM7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sZUFBZUMsKBIKE-SHOPJBQStCQSxDQUNuRGpELE1BQWUsQBIKE-SHOPFBUixFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFDaEIsRUFBRVgsTBIKE-SHOPFBTyxDQUFDOBIKE-SHOPVBQUVBIKE-SHOPQixVQUFVLEVBQUUsTUFBTTtFQUFFSyxXQUFXLEVBQUVDLEtBQUssRBIKE-SHOPFBRyxJQUFJOBIKE-SHOPFBQUMsQBIKE-SHOPFBQyxDQUFDLENBQUM7RUFDNUQsSUFBSTtJQUNGLE1BQU13RSxhQUFhLEdBQUcsTUFBTUYsZBIKE-SHOPJBQWdCLENBQUMsQBIKE-SHOPFBQztJQUM5QzVHLGVBQWUsQBIKE-SHOPFBQyxvQBIKE-SHOPFBbBIKE-SHOPM4RyxhQUFhLEdBQUcsQBIKE-SHOPFBQztJQUVyRSxJQUFJNBIKE-SHOPMsTUFBTSxFQUFFOBIKE-SHOP1BQ1ZqRSxlQUFlLENBQUMsdBIKE-SHOPJBQXdCaUUsTUFBTSxNQUFNLENBQUM7TUFDckQsTUFBTXdCLGVBQWUsQBIKE-SHOPFBQ3hCLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztNQUM3QixNQUFNcBIKE-SHOPMsYBIKE-SHOPFBYyxDQUFDdEMsTUFBTSxDQUFDOBIKE-SHOP1BQzVCLE1BQU1rRCxTQUFTLEdBQUcsTUFBTVAsZBIKE-SHOPJBQWdCLENBQUMsQBIKE-SHOPFBQztNQUMxQzVHLGVBQWUsQBIKE-SHOPFBQywyQkFBMkJtSCxTQUFTLEdBQUcsQBIKE-SHOPFBQztJQUMxRCxDQUFDLE1BQUBIKE-SHOP7TUFDTG5ILGVBQWUsQBIKE-SHOPFBQyxnREFBZBIKE-SHOPQsQBIKE-SHOPFBQztJQUNuRTtJQUVBLE1BQU1nQyxVQUFVLEdBQUcsTUFBTTRFLGdCQUFnQixDQUFDLENBQUM7SUFDMBIKE-SHOPMsTBIKE-SHOPFBTztNQUFFNUUsVUFBVTtNQUFFSyxXQUFXLEVBQUU7SUFBSyxDQUFDOBIKE-SHOPVBQzFDLENBQUMsQBIKE-SHOPFBQyxPQUFPKBIKE-SHOPMsSBIKE-SHOPFBSyxFQUFFOBIKE-SHOPlBQ2QsTUFBTXBELFVBQVUsRBIKE-SHOPFBRyxNQUFNNEUsZBIKE-SHOPJBQWdCLENBQUMsQBIKE-SHOPFBQztJQUMzQyxNQUFNdkUsVBIKE-SHOPFBVyxHQUFHLBIKE-SHOPIsTBIKE-SHOPFBTyxDQUFDOEUsSBIKE-SHOPFBSyxDQUFDOBIKE-SHOPlBQ2xDLE9BQU87TUFBRXBELFVBQVU7TUFBRUs7SUFBWSxDQUFDOBIKE-SHOPVBQ3BDOBIKE-SHOPFBQBIKE-SHOPY7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsTBIKE-SHOPFBTyxLQUFLKBIKE-SHOPUsbBIKE-SHOPJBQW9CLEdBQUc7RUFDakNDLE1BQUBIKE-SHOPsRUFBRSxPQUFPLEdBQUcsVUFBVSxHQUFHLGFBQWEsRBIKE-SHOPFBRyxrQkFBaBIKE-SHOPIsRBIKE-SHOPFBRyxPQUFPOBIKE-SHOPVBQzNFQyxXQUFXLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQ3BCQyxXQUFXLENBQUMsRUFBRSxNQUFNLEdBQUcsSUFBSTtFQUMzQjtFQUNBQyxXQUFXLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQ3BCOBIKE-SHOPVBQBIKE-SHOPFDLFdBQVcsQBIKE-SHOPFBQyxFQUFFLE1BQUBIKE-SHOP7RUFDcEJDLFlBQVksQBIKE-SHOPFBQyxFQUFFLE1BQUBIKE-SHOP7QUFDdkIsQBIKE-SHOPFBQzs7QUFFRDtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sZUFBZUMseUJBQXlCQSxDQUM3QBIKE-SHOPMsVBIKE-SHOPFBVyxFQUFFakcsZUFBZSxDQUM3QixFQUFFMkIsTBIKE-SHOPFBTyxDQUFDOEQsbBIKE-SHOPJBQW9CLENBQUMsQBIKE-SHOPFBQztFQUMvQixNQUFNUyxhQUFhLEdBQUcsTUFBTTVILCtCQUErQixDQUFDLENBQUM7RUFDNBIKE-SHOPQsTUFBTXNILFdBQVcsRBIKE-SHOPFBRBIKE-SHOPBIKE-SHOPsYUFBYSxHQUM3QixHQUFHQSxhQUFhLENBQUNDLEtBQUssSUFBSUQsYUFBYSxDQUFDRSxJQUFJLEVBQUUsRBIKE-SHOPFDOUMsSUFBSTtFQUVSLE1BQU1DLFNBQVMsRBIKE-SHOPFBRBIKE-SHOPosVBIKE-SHOPFBVyxDQUFDSyxlQUFlLENBQUNDLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxDQUN4RCxDQUFDQyxNQUFNLENBQUMsRUFBRUEsTUFBTSxJQUFJNUcsUBIKE-SHOPFBUyxJQUFJNEcsTUFBTSxDQUFDdEUsSUFBSSxLQUFLLGdCQUNuRCxDQUFDOBIKE-SHOPVBRUQsSUFBSSxDQUFDaBIKE-SHOPUsUBIKE-SHOPFBUyxFQUFFSyxHQUFHLEVBQUU7SUFDbkI7SUFDQXJJLGVBQWUsQBIKE-SHOPFDYnVILFdBQVcsRBIKE-SHOPFDUCxxRUFBcUUsRBIKE-SHOPFDckUscBIKE-SHOPVBQBIKE-SHOP4sQBIKE-SHOPFBQztJQUNELE9BQU87TUFBRUYsTUFBTSxFQUFFOBIKE-SHOPlBQW1CLENBQUM7RUFDdkM7RUFFQSxNQUFNaUIsYUFBYSxHQUFHbkksYBIKE-SHOPFBYyxDQUFDNkgsUBIKE-SHOPFBUyxDQUFDSyxHQUFHLENBQUM7RUFDbkQsTUFBTWYsVBIKE-SHOPFBVyxHQUFHZBIKE-SHOPIsYUFBYSxHQUM3QixHQUFHQSxhQUFhLENBQUNSLEtBQUssSUFBSVEsYUFBYSxDQUFDUCxJQUFJLEVBQUUsRBIKE-SHOPFDOUM3SCxxQkFBcUIsQBIKE-SHOPFBQzhILFNBQVMsQBIKE-SHOPFBQBIKE-SHOPssRBIKE-SHOPFBRyxDQUFDOBIKE-SHOPVBQ3hDLElBQUksQBIKE-SHOPFBQ2YsVBIKE-SHOPFBVyxFQUFFOBIKE-SHOPlBQ2hCLE9BQU87TUFBRUQsTUFBTSxFQUFFOBIKE-SHOPlBQW1CLENBQUM7RUFDdkM7RUFFQXJILGVBQWUsQBIKE-SHOPFDYiw4QkFBOEJzSCxXQUFXLG1CQUFtQkMsVBIKE-SHOPFBVyxJQUFJLE1BQUBIKE-SHOPsRUFDbkYsQBIKE-SHOPFBQztFQUVELElBQUksQBIKE-SHOPFBQBIKE-SHOPEsVBIKE-SHOPFBVyxFQUFFOBIKE-SHOPlBQ2hCOBIKE-SHOPlBQBIKE-SHOPEsTBIKE-SHOPFBTztNQUNMRixNQUFNLEVBQUUsYUFBYTtNQUNyQkMsVBIKE-SHOPFBVztNQUNYRSxXQUFXLEVBQUVjLGFBQWEsRUFBRUMsSUFBSTtNQUNoQ2hCLFdBQVcsRUFBRTtJQUNmLENBQUM7RUFDSDs7RUFFQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQTtFQUNBLE1BQU1pQixTQUFTLEdBQUdBLENBQUNELElBQUksRUFBRSxNQUFNLENBQUMsRUFBRSxNQUFNLElBQUlBLElBQUksQBIKE-SHOPFBQzdFLE9BQU8sQBIKE-SHOPFBQyxPQUFPLEVBQUUsRUFBRSxDQUFDOBIKE-SHOPVBQ3JFLE1BQUBIKE-SHOPrRSxTQUFTLEdBQUdsQixXQUFXLENBQUNtQixXQUFXLENBQUMsQBIKE-SHOPFBQyxLQUFLcEIsVBIKE-SHOPFBVyxDQUFDbBIKE-SHOPIsVBIKE-SHOPFBVyxDQUFDLENBQUM7RUFDekUsTUFBTUMsUBIKE-SHOPFBUyxHQUNiLENBQUNkLGFBQWEsSUFDZCxDQUFDUyxhQUFhLElBQ2RFLFNBQVMsQBIKE-SHOPFBQ1gsYUFBYSxDQUFDVSxJQUFJLENBQUNHLFdBQVcsQBIKE-SHOPFBQyxDQUFDLENBQUMsSBIKE-SHOPFDekNGLFNBQVMsQBIKE-SHOPFBQBIKE-SHOPYsYUFBYSxDQUFDQyxJQUFJLENBQUNHLFdBQVcsQBIKE-SHOPFBQyxDQUFDLENBQUM7RUFFLBIKE-SHOPMsSUFBSUQsUBIKE-SHOPFBUyxJQUFJRSxTQUFTLEVBQUU7SUFDMUIsTBIKE-SHOPFBTztNQUNMdEIsTUFBTSxFQUFFLE9BQU87TUFDZkMsVBIKE-SHOPFBVztNQUNYQztJQUNGLENBQUM7RUFDSDs7RUFFQTtFQUNBOBIKE-SHOPVBQBIKE-SHOPE7RUFDQSxPQUFPOBIKE-SHOPlBQBIKE-SHOPxGLE1BQUBIKE-SHOPsRUFBRSxVQUFVOBIKE-SHOPlBQ2xCQyxXQUFXOBIKE-SHOPlBQ1hDLFdBQVc7SUFDWEMsVBIKE-SHOPFBVyxFQUFFYyxhQUFhLEVBQUVDLElBQUk7SUFDaENkLFdBQVcsRUFBRUksYUFBYSxFQUFFVTtFQUM5QixDQUFDOBIKE-SHOPFBQBIKE-SHOPg7OBIKE-SHOPFBRUE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLGVBQWVLLHlCQUF5QkEsQBIKE-SHOPFDNBIKE-SHOPNDLFNBQVMsRUFBRSxNQUFNLEVBQ2pCQyxVQUFxQyxDQUExQixFQUFFNUcsdBIKE-SHOPJBQXdCLENBQ3RDLEVBQUVvQixPQUFPLENBQUN4RCxzQkFBcBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQ2pDLElBQUksQBIKE-SHOPFBQ3JCLGVBQWUsQBIKE-SHOPFBQyx1QkFBdUIsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPlBQzdDLE1BQUBIKE-SHOPsSUFBSTZELEtBQUssQBIKE-SHOPFDYiw2REFDRixDQUFDOBIKE-SHOPVBQBIKE-SHOPg7RUFFQXRDLGVBQWUsQBIKE-SHOPFBQyw2QkFBNkI2SSxTQUFTLEVBQUUsQBIKE-SHOPFBQztFQUV6RCxJQUFJOBIKE-SHOPlBQBIKE-SHOPYsTUFBTUUsVBIKE-SHOPFBVyxHQUFHcEoscBIKE-SHOPJBQXNCLENBQUMsQBIKE-SHOPFBQyxFQUFFbBIKE-SHOPosVBIKE-SHOPFBVztJQUN6RCxJQUFJLENBQUNBLFdBQVcsRUFBRTtNQUNoQnZLLFFBQVEsQBIKE-SHOPFBQyw2QkFBNkIsRUFBRTtRQUNBIKE-SHOPQ3dLLFVBQVUsRUFDUixpQkFBaUIsSUFBSXpLOBIKE-SHOP1BQ3pCLENBQUMsQBIKE-SHOPFBQztNQUNGLE1BQUBIKE-SHOPsSUFBSStELEtBQUssQBIKE-SHOPFDYiwwTUFDRixDQUFDOBIKE-SHOPlBQBIKE-SHOPg7OBIKE-SHOPlBRUE7SUFDQSxNQUFNMkcsTBIKE-SHOPFBTyxHQUFHLE1BQUBIKE-SHOP1SixtQkFBbUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBQzNDLElBQUksQBIKE-SHOPFBQzRKLE9BQU8sRUFBRTtNQUNaekssUUFBUSxDQUFDLDZCQUE2QixFQUFFO1FBQ3RDdBIKE-SHOPssVUFBVSxFQUNSLGFBQWEsSUFBSXpLOBIKE-SHOP1BQ3JCLENBQUMsQBIKE-SHOPFBQztNQUNGLE1BQUBIKE-SHOPsSUFBSStELEtBQUssQBIKE-SHOPFDYiw4REFDRixDQUFDOBIKE-SHOPlBQBIKE-SHOPg7OBIKE-SHOPlBRUE7SUFDQXdHLFVBQVUsRBIKE-SHOPFBRyxZQUFZLENBQUM7SUFDMUIsTUFBTWxCLFdBQVcsRBIKE-SHOPFBRyxNQUFNdEcsWUFBWSxDQUFDdUgsUBIKE-SHOPFBUyxDQUFDOBIKE-SHOPlBQ2pELE1BQU1LLGNBQWMsRBIKE-SHOPFBRyxNQUFNdkIseUJBQXlCLENBQUNDLFdBQVcsQBIKE-SHOPFBQztJQUVuRSxRQUFRcBIKE-SHOPIsYBIKE-SHOPFBYyxDQUFDNBIKE-SHOPIsTUFBTTtNQUMzQixLQUFLLE9BQU87TUFDWixLQUFLLGtCQUFrQjtRQUNyQjtRQUNBOBIKE-SHOP1BQBIKE-SHOPYsSBIKE-SHOPFBSyxhQUFhO1FBQUU7VUFDbEI3SSxRQUFRLENBQUMsdURBQXVELEVBQUU7WUFDaEVxSyxTQUFTLEVBQ1BBLFNBQVMsSUFBSXRLO1VBQ2pCLENBQUMsQBIKE-SHOPFBQztVQUNGO1VBQBIKE-SHOPEsTUFBTTRLLGdCQUFnQixHQUNwQkQsYBIKE-SHOPFBYyxDQUFDMUIsVBIKE-SHOPFBVyxJQUMxQjBCLGNBQWMsQBIKE-SHOPFBQzFCLFdBQVcsQBIKE-SHOPFBQ2tCLFdBQVcsQBIKE-SHOPFBQyxDQUFDLEtBQUssWUFBWSxHQUNyRCxHQUFHUSxjQUFjLENBQUMxQixXQUFXLElBQUkwQixjQUFjLENBQUM1QixXQUFXLEVBQUUsRBIKE-SHOPFDNBIKE-SHOPQBIKE-SHOPQixjQUFjLENBQUM1QixXQUFXO1VBQ2hDLE1BQUBIKE-SHOPsSUFBSWpILHNCQUFzQixDQUM5QixrQBIKE-SHOPFBaBIKE-SHOPN3SSxTQUFTLHVCQUF1QkBIKE-SHOPsZBIKE-SHOPJBQWdCLEdBQUcsRUFDckZsTCxLQUFLLENBQUN1SCxHQUFHLENBQ1AsaBIKE-SHOPNBQWtDcUQsUBIKE-SHOPFBUyx1QkFBdUI1SyxLQUFLLENBQUNtTCxJQUFJLENBQUNELGdCQUFnQixDQUFDLEtBQ2hHLENBQBIKE-SHOPYsQBIKE-SHOPFBQztRQUNIOBIKE-SHOP1BQBIKE-SHOPEsSBIKE-SHOPFBSyxVQUFVO1FBQUU7VUFDZjNLLFFBQVEsQBIKE-SHOPFBQyxpREFBaUQsRUFBRTtZQUMxRHFLLFNBQVMsRUFDUEEsUBIKE-SHOPFBUyxJQUFJdEs7VUFDakIsQBIKE-SHOPFBQyxDQUFDO1VBQBIKE-SHOPY7VUFDQTtVQUNBLE1BQUBIKE-SHOP4SyxXQUFXLEdBQ2ZILGNBQWMsQBIKE-SHOPFBQzFCLFdBQVcsSUFDMUIwQixjQUFjLENBQUN6QixXQUFXLElBQzFCeUIsYBIKE-SHOPFBYyxDQUFDMUIsVBIKE-SHOPFBVyxDQUFDOUQsTBIKE-SHOPFBTyxDQUFDLE9BQU8sRUFBRSxFQUFFLENBQUMsQBIKE-SHOPFBQ2dGLFdBQVcsQBIKE-SHOPFBQyxDQUFDLEtBQzNEUSxjQUFjLENBQUN6QixXQUFXLENBQUMvRCxPQUFPLENBQUMsTBIKE-SHOPFBTyxFQUFFLEVBQUUsQBIKE-SHOPFBQyxDQUFDZBIKE-SHOPYsVBIKE-SHOPFBVyxDQUFDLENBQUM7VUFDakUsTUFBTVksYBIKE-SHOPFBYyxHQUFHRCxXQUFXLEdBQzlCLEdBQUdILGNBQWMsQBIKE-SHOPFBQzFCLFdBQVcsSUFBSTBCLGNBQWMsQBIKE-SHOPFBQzVCLFdBQVcsRUFBRSxHQUM3RDRCLGNBQWMsQBIKE-SHOPFBQzVCLFdBQVc7VUFDOUIsTUFBTWlDLGNBQWMsRBIKE-SHOPFBRBIKE-SHOPYsVBIKE-SHOPFBVyxHQUM5QixHQUFHSCxjQUFjLENBQUN6QixXQUFXLElBQUl5QixjQUFjLENBQUMzQixXQUFXLEVBQUUsRBIKE-SHOPFDNBIKE-SHOPQyQixjQUFjLENBQUMzQixXQUFXO1VBQzlCLE1BQUBIKE-SHOPsSUFBSWxILHNCQUFzQixDQUM5QixrQBIKE-SHOPFBaBIKE-SHOPN3SSxTQUFTLHVCQUF1QlMsYBIKE-SHOPFBYyxtQkFBbUJDLGNBQWMsRBIKE-SHOPFBRyxFQUNwSHRMLEtBQUssQBIKE-SHOPFBQ3VILEdBQUcsQBIKE-SHOPFDUCxrQBIKE-SHOPFBaBIKE-SHOPNxRCxTQUFTLHVCQUF1QjVLLEtBQUssQBIKE-SHOPFBQ21MLElBQUksQBIKE-SHOPFBQBIKE-SHOPUsYBIKE-SHOPFBYyxDQUFDLG1CQUFtQnJMLEtBQUssQBIKE-SHOPFBQ21MLElBQUksQBIKE-SHOPFBQBIKE-SHOPcsYBIKE-SHOPFBYyxDQUFDLEtBQzNJLENBQBIKE-SHOPYsQBIKE-SHOPFBQztRQUNIOBIKE-SHOP1BQBIKE-SHOPEsSBIKE-SHOPFBSyxPQUFPO1FBQ1YsTUFBTSxJQUFJbEoscBIKE-SHOPJBQXNCLENBQzlCNkksYBIKE-SHOPFBYyxDQUFDeEIsWUFBWSxJQUN6Qix1QBIKE-SHOPFBdUMsRUFDekN6SixLQUFLLENBQUN1SCxHQUFHLENBQ1AsVUFBVTBELGNBQWMsQBIKE-SHOPFBQ3hCLFlBQVksSUFBSSx1QBIKE-SHOPFBdUMsSUFDbEYsQBIKE-SHOPFDRixDQUFDOBIKE-SHOP1BQBIKE-SHOPg7UUFBUztVQUNQLE1BQUBIKE-SHOP4QixXQUFXLEVBQUUsSBIKE-SHOPFBSyxHQUFHTixjQUFjLENBQUM3QixNQUFNO1VBQ2hELE1BQUBIKE-SHOPsSUFBSS9FLEtBQUssQBIKE-SHOPFBQyxxQBIKE-SHOPFBcUNrSCxXQUFXLEVBQUUsQBIKE-SHOPFBQztRQUNyRTtJQUNGOBIKE-SHOPlBRUEsTBIKE-SHOPFBTyxNQUFNQyx1QkFBdUIsQBIKE-SHOPFDbENaLFNBQVMsRUFDVEksTBIKE-SHOPFBTyxFQUNQRixXQUFXLEVBQ1hELFVBQVUsRUFDVmxCLFdBQBIKE-SHOPYsQBIKE-SHOPFBQztFQUNILENBQUMsQBIKE-SHOPFBQyxPQUFPeEMsSBIKE-SHOPFBSyxFQUFFOBIKE-SHOPlBQ2QsSUFBSUEsSBIKE-SHOPFBSyxZQUFZLBIKE-SHOPUscBIKE-SHOPJBQXNCLEVBQUU7TUFDMBIKE-SHOPMsTUFBTStFLEtBQUs7SUFDYjtJQUVBLE1BQU1zRSxHQUFHLEdBQUdwSixPQUFPLENBQUM4RSxLQUFLLENBQUM7SUFDMUJBIKE-SHOPRSxRQUFRLENBQUMBIKE-SHOPSSxHQUFHLENBQUM7SUFDYmxMLFFBQVEsQBIKE-SHOPFBQyw2QkFBNkIsRUFBRTtNQUNBIKE-SHOPQ3dLLFVBQVUsRUFDUix5QkFBeUIsSUFBSXpLOBIKE-SHOPlBQ2pDLENBQUMsQBIKE-SHOPFBQztJQUVGLE1BQUBIKE-SHOPsSUFBSThCLHNCQUFzQixDQUM5QnFKLEdBQUcsQBIKE-SHOPFBQ2pILE9BQU8sRUFDWHhFLEtBQUssQBIKE-SHOPFBQ3VILEdBQUcsQBIKE-SHOPFBQyxVQUFVaBIKE-SHOPUsRBIKE-SHOPFBRyxDQUFDakgsTBIKE-SHOPFBTyxJQUFJLENBQ3JDLENBQUM7RUFDSDtBQUNGOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsZUFBZWtILDJCQUEyQkEsQBIKE-SHOPFDeENDLElBQUksRUFBRTVLLElBQUksRUFDVjZLLGNBQTRDLENBQTdCLEVBQUVDLEdBQUcsQBIKE-SHOPFBQ2pMLHNCQUFzQixDQUFDLENBQzdDLEVBQUV5RSxPQUFPLENBQUMsSUFBSSxDQUFDLENBQUM7RUFDZixNQUFNeUcsTUFBTSxHQUFHLE1BQU1wTCxpQkFBaUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQ3hDLElBQUlvTCxNQUFNLENBQUNDLElBQUksRBIKE-SHOPFBRyxDQUFDLEVBQUU7SUFDbkI7SUFDQXhMLFFBQVEsQBIKE-SHOPFBQyxnQBIKE-SHOPFBZBIKE-SHOPMsRUFBRTtNQUN6Q3lMLFdBQVcsRUFBRUMsSBIKE-SHOPFBSyxDQUFDQyxJQUFJLENBQUNKLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxDQUFDSyxJQUFJLENBQ2xDLEdBQBIKE-SHOPYsQBIKE-SHOPFBQyxJQUFJNBIKE-SHOPwsMERBQTBEOBIKE-SHOP1BQy9EOEwsYBIKE-SHOPFBYyxFQUFFSCxLQUFLLENBQUNDLElBQUksQBIKE-SHOPFBQBIKE-SHOP4sYBIKE-SHOPFBYyxJQUFJLEVBQUUsQBIKE-SHOPFBQyxDQUFDTyxJQUFJLENBQ25ELEdBQBIKE-SHOPYsQBIKE-SHOPFBQyxJQUFJNBIKE-SHOPw7SUFDUCxDQUFDLENBQUM7OBIKE-SHOPlBRUY7SUFDQSxNQUFNLElBQUkrRSxPQUFPLENBQUMsSUFBSSxDQUFDLENBQUNnSCxPQUFPLElBQUk7TUFDakNWLElBQUksQBIKE-SHOPFBQ1csTUFBTSxDQUNULENBQUMsZBIKE-SHOPJBQWdCOBIKE-SHOPFBQ3pCLFVBQVUsQBIKE-SHOPFBQyxlQUFlOBIKE-SHOPFBQzFCLFlBQVksQBIKE-SHOPFBQyxhQUFhLENBQ1osYBIKE-SHOPFBYyxDQUFDLENBQUNWLGNBQWMsQBIKE-SHOPFBQyxDQUMvQixVQUFVLENBQUMsQBIKE-SHOPFBQyxNQUFNO1lBQ2hCO1lBQBIKE-SHOPFyTCxRQUFRLENBQUMsZBIKE-SHOPNBQWdDLEVBQUU7YBIKE-SHOPFDekN5TCxXQUFXLEVBQUVDLEtBQUssQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxDQUFDSixNQUFNLENBQUMsQBIKE-SHOPFBQBIKE-SHOPssSUFBSSxDQUNsQyxHQUNGLENBQUMsSUFBSTdMO1lBQ1AsQBIKE-SHOPFBQyxDQUFDO1lBQBIKE-SHOPYsSBIKE-SHOPFBSytMLE9BQU8sQBIKE-SHOPFBQyxDQUFDO1VBQ2hCLENBQUMsQBIKE-SHOPFBQztBQUVoQixVQUFVLEVBQUUsZUFBZTtBQUMzQixRQUFRLEVBQUUsZBIKE-SHOPJBQWdCLENBQ3BCLENBQUM7SUFDSCxDQUFDLENBQUM7RUFDSjtBQUNGOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sZUFBZUUsaUNBQWlDQSxDQUNyRFosSUFBSSxFQUFFNUssSUFBSSxFQUNWbUUsVBIKE-SHOPFBVyxFQUFFLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxJQUFJLEVBQzFCQyxNQUFNLEVBQUVDLFdBQVcsRUFDbkJyQixVQUFtQixDQUFSLEVBQUUsTUFBTSxDQUNwQixFQUFFcBIKE-SHOPIsTBIKE-SHOPFBTyxDQUFDVCx3QkFBdBIKE-SHOPIsRBIKE-SHOPFBRyxJQUFJLENBQUMsQBIKE-SHOPFBQztFQUMxQyxNQUFNZBIKE-SHOPgsYBIKE-SHOPFBYyxHQUFHLElBQUlDLEdBQUcsQBIKE-SHOPFBQ2pMLHNCQUFzQixDQUFDLENBQUMsQBIKE-SHOPFBQyxlQUFlLENBQUMsQBIKE-SHOPFBQztFQUN6RSxNQUFNOEssMkJBQTJCLENBQUNDLElBQUksRUFBRUMsYBIKE-SHOPFBYyxDQUFDOBIKE-SHOPVBQ3ZELE9BQU9ZLGdCQUFnQixDQUFDOBIKE-SHOPlBQ3RCQyxjQUFjLEVBQUV2SCxXQUFXOBIKE-SHOPlBQzNCQyxNQUFNOBIKE-SHOPlBQBIKE-SHOP5wQixVQUFVOBIKE-SHOPlBQ1YySSxZQUFZLEVBQUVDLEdBQUcsSUFBSUMsTBIKE-SHOPFBTyxDQUFDaEYsTUFBTSxDQUFDaUYsSBIKE-SHOPFBSyxDQUFDLEtBQUtGLEdBQUcsSUFBSTtFQUN4RCxDQUFDLENBQUM7QUFDSjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sZUFBZW5CLHVCQUF1QkEsQBIKE-SHOPFDMBIKE-SHOPNaLFNBQVMsRUFBRSxNQUFNLEVBQ2pCSSxPQUFPLEVBQUUsTUFBTSxFQUNmRixXQUFXLEVBQUUsTUFBTSxFQUNuQkQsVUFBcUMsQBIKE-SHOPFBMUIsRUFBRTVHLHdCQUF3QixFQUNyQzBGLFdBQTZCLENBQWpCLEVBQUVqRyxlQUFlLENBQzlCLEVBQUUyQixPQUFPLENBQUN4RCxzQkFBcBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQ2pDLE1BQU1pTCxTQUFTLEdBQUdDLElBQUksQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDLENBQUM7RUFFNUIsSUFBSTtJQUNGOBIKE-SHOPlBQBIKE-SHOPFqTCxlQUFlLENBQUMsMENBQTBDNkksUBIKE-SHOPFBUyxFQUFFLENBQUM7SUFDdEVDLFVBQVUsRBIKE-SHOPFBRyxlQUFlLENBQUM7SUFFNBIKE-SHOPIsTUFBTW9DLGFBQWEsRBIKE-SHOPFBRBIKE-SHOPYsSUFBSSxDQUFDQyxHQUFHLENBQUMsQBIKE-SHOPFBQztJQUNoQztJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPEsSUFBSUUsSUFBSSxHQUFHLE1BQUBIKE-SHOPvTCxpQkFBaUIsQBIKE-SHOPFBQ3lKLFNBQVMsRUFBRUUsVBIKE-SHOPFBVyxFQUFFRSxPQUFPLENBQUM7SUFDbkUsSUFBSWtDLElBQUksSBIKE-SHOPFBSyxJQUFJLEVBQUU7TUFDakJuTCxlQUFlLENBQ2IsOERBQBIKE-SHOPYsQBIKE-SHOPFBQztNQUNEbUwsSUFBSSxHQUFHLE1BQU1oTSxzQkFBcBIKE-SHOPIsQBIKE-SHOPFBQzBKLFNBQVMsRUFBRUUsVBIKE-SHOPFBVyxFQUFFRSxPQUFPLENBQUM7SUFDdEU7SUFDQWpKLGVBQWUsQBIKE-SHOPFDYixzQBIKE-SHOPFBcBIKE-SHOPNnTCxJQUFJLENBQUNDLEdBQUcsQBIKE-SHOPFBQyxDQUFDLEdBQUdDLGFBQWEsSUFDbEUsQBIKE-SHOPFBQztJQUVELElBQUlDLElBQUksSBIKE-SHOPFBSyxJQUFJLEVBQUU7TUFDakIsTUFBTSxJQUFJNBIKE-SHOPksSBIKE-SHOPFBSyxDQUFDLDhCQUE4QixDQUFDOBIKE-SHOPlBQ2pEOztJQUVBOBIKE-SHOPlBQBIKE-SHOPEsTUFBTThJLGVBQWUsRBIKE-SHOPFBRBIKE-SHOPosSUFBSSxDQUFDQyxHQUFHLENBQUMsQBIKE-SHOPFBQztJQUNsQyxNQUFNbEosUUFBUSxHQUFHbBIKE-SHOPosSUFBSSxDQUFDRSxNQUFNLENBQzFCQyxLQUFLLElBQUlwSyxtQkFBbUIsQBIKE-SHOPFBQ29LLEtBQUssQBIKE-SHOPFBQyxJQUFJLENBQUNBLEtBQUssQBIKE-SHOPFBQBIKE-SHOPMsVBIKE-SHOPFDaEQsQBIKE-SHOPFBQyxJQUFJaEBIKE-SHOPsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOPlBQ2RTLGVBQWUsQBIKE-SHOPFDYix1QkFBdUJtTCxJQUFJLENBQUNLLE1BQUBIKE-SHOPsZUFBZXpKLFFBQVEsQBIKE-SHOPFBQ3lKLE1BQUBIKE-SHOPsZBIKE-SHOPJBQWdCUixJQUFJLENBQUNDLEdBQUcsQBIKE-SHOPFBQyxDQUFDLEdBQUdHLGVBQWUsSUFDOUcsQBIKE-SHOPFBQzs7SUFFRDtJQUNBdEMsVUFBVSxHQUFHLGlCQUFpQixDQUFDOBIKE-SHOPlBQy9CLE1BQUBIKE-SHOP3RSxNQUFNLEdBQUcyRCxXQUFXLEdBQUduRyxvQkFBbBIKE-SHOPIsQBIKE-SHOPFBQ21HLFdBQVcsQBIKE-SHOPFBQyxHQUFHNkQsUBIKE-SHOPFBUztJQUMxRSxJQUFJeEgsTUFBTSxFQUFFOBIKE-SHOP1BQ1ZqRSxlQUFlLENBQUMsNEJBQTRCaUUsTUFBTSxFQUFFLENBQUM7SUFDdkQ7SUFFQWpFLGVBQWUsQBIKE-SHOPFDYixrREFBaBIKE-SHOPRnTCxJQUFJLENBQUNDLEdBQUcsQBIKE-SHOPFBQyxDQUFDLEdBQUdGLFNBQVMsSUFDMUUsQBIKE-SHOPFBQztJQUVELE9BQU87TUFDTFcsRBIKE-SHOPFBRyxFQUFFMBIKE-SHOPosUUFBUTtNQUNiaBIKE-SHOPM7SUFDRixDQUFDOBIKE-SHOPVBQBIKE-SHOPgsQBIKE-SHOPFBQyxDQUFDLE9BQU9tQixLQUFLLEVBQUU7SUFDZCxNQUFNcBIKE-SHOPUsRBIKE-SHOPFBRyxHQUFHcEosTBIKE-SHOPFBTyxDQUFDOEUsSBIKE-SHOPFBSyxDQUFDOztJQUUxQjtJQUNBLElBQUlwSCxLQUFLLENBQUMyTixZQUFZLENBQUN2RyxLQUFLLENBQUMsSUFBSUEsSBIKE-SHOPFBSyxDQUFDekIsUUFBUSxFQUFFMEQsTUFBTSxLQUFLLEdBQUcsRUFBRTtNQUMvRDdJLFFBQVEsQBIKE-SHOPFBQywBIKE-SHOPQBIKE-SHOPFBNEMsRUFBRTtRQUNyRHFLLFNBQVMsRUFDUEEsUBIKE-SHOPFBUyxJQUFJdEs7TUFDakIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQBIKE-SHOPYsTUFBTSxJQUFJOEIscBIKE-SHOPJBQXNCLENBQzlCLEdBQUd3SSxTQUFTLGFBQWEsRUFDekIsRBIKE-SHOPFBRBIKE-SHOPEsUBIKE-SHOPFBUyxnQkFBZBIKE-SHOPI1SyxLQUFLLENBQUMyTixHQUFHLENBQUMsbURBQW1ELENBQUMsRUFDNUYsQBIKE-SHOPFBQztJQUNIOBIKE-SHOPlBRUE5SyxRQUFRLENBQUMBIKE-SHOPSSxHQUFHLENBQUM7SUFFYixNQUFNLElBQUlwSCxLQUFLLENBQUMsOENBQThDbBIKE-SHOPgsRBIKE-SHOPFBRyxDQUFDakgsTBIKE-SHOPFBTyxFQUFFLENBQUM7RUFDOUU7QUFDRjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxPQUFPLEtBQUtvSix5QkFBeUIsRBIKE-SHOPFBRztFQUNBIKE-SHOPQBIKE-SHOPMsUBIKE-SHOPFBUyxFQUFFLBIKE-SHOPBIKE-SHOPsVUFBVSxFQUFFOBIKE-SHOPVBQ3ZCZBIKE-SHOP4sVBIKE-SHOPFBVyxFQUFFLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxJQUFJOBIKE-SHOPVBQzFCOUgsTUFBTSxDQUFDLEVBQUUsTUFBTTtFQUNmKBIKE-SHOPgsYUFBYSxDQUFDLEVBQUUsTUFBTSxHQUFHLFNBQVMsRBIKE-SHOPFBRyxpQkFBaUIsRBIKE-SHOPFBRyxVQUFVOBIKE-SHOPFBQ3JFLENBQUM7OBIKE-SHOPFBRUQ7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBLE9BQU8sZUFBZUMsdUJBQXVCQSxDQUMzQ3BELFNBQVMsRUFBRSxNQUFNLEVBQ2pCcUQsTBIKE-SHOPFBTyxFQUFFLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxJQUFJLEdBQUcsSUFBSSxFQUM3QkMsSUFBaUMsQBIKE-SHOPFBNUIsRUFBRTtFQUFFQyxZQUFZLENBQUMsRUFBRSxPQUFPOBIKE-SHOPFBQUMsQBIKE-SHOPFBQyxDQUNsQyxFQUFFOUksTBIKE-SHOPFBTyxDQUFDdUkseUJBQXlCLENBQUMsQBIKE-SHOPFBQztFQUNwQyxNQUFNOUMsVBIKE-SHOPFBVyxHQUFHcEoscBIKE-SHOPJBQXNCLENBQUMsQBIKE-SHOPFBQyxFQUFFbBIKE-SHOPosVBIKE-SHOPFBVztFQUN6RCxJQUFJLENBQUNBLFdBQVcsRUFBRTtJQUNoQixNQUFNLElBQUl6RyxLQUFLLENBQUMsNkJBQTZCLENBQUM7RUFDaEQ7RUFFQSxNQUFNMkcsTBIKE-SHOPFBTyxHQUFHLE1BQUBIKE-SHOP1SixtQkFBbUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQzNDLElBQUksQBIKE-SHOPFBQzRKLE9BQU8sRUFBRTtJQUNaLE1BQUBIKE-SHOPsSUFBSTNHLEtBQUssQBIKE-SHOPFBQyx5QkFBeUIsQBIKE-SHOPFBQztFQUM1QztFQUVBLE1BQUBIKE-SHOPrSixPQUFPLEdBQUc7SUFDZCxHQUFHMBIKE-SHOPssZUFBZSxDQUFDcUgsVBIKE-SHOPFBVyxDQUFDOBIKE-SHOPlBQy9CLGdCQUFnQixFQUFFLHFCQUFxQjtJQUN2QyxxQkFBcUIsRUFBRUU7RUFDekIsQBIKE-SHOPFBQztFQUNELE1BQU1xRCxTQUFTLEdBQUcsRBIKE-SHOPFBR3hOLGNBQWMsQBIKE-SHOPFBQyxDQUFDLENBQUN5TixZQUFZLGdCQUFnQjFELFNBQVMsUBIKE-SHOPFBUztFQUVwRixLQUFLMkQsYBIKE-SHOPFBYyxHQUFHOBIKE-SHOPlBQ3BCckgsSUFBSSxFQUFFLE9BQU8sRUFBRTtJQUNmcBIKE-SHOPgsUUFBUSxFQUFFLE9BQU87SUFDakJDLFFBQVEsRUFBRSxNQUFNLEdBQUcsSUFBSTtJQUN2QkMsTBIKE-SHOPFBTyxFQUFFLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxJQUFJOBIKE-SHOPVBQ3hCLENBQUM7OBIKE-SHOPVBRUQ7RUFDQSxNQUFNQyxlQUFlLEdBQUcsRUFBRTtFQUMxQixNQUFNQyxXQUFXLEVBQUU5TixVQUFVLEVBQUUsRBIKE-SHOPFBRyxFQUFFOBIKE-SHOPVBQ3BDLElBQUkrTixNQUFNLEdBQUdaLE9BQU87RUFDcEIsSBIKE-SHOPFBSyxJQUFJYSxJQUFJLEdBQUcsQBIKE-SHOPFBQyxFQUFFQSxJQUFJLEdBQUdILGVBQWUsRUFBRUcsSUFBSSxFQUFFLEVBQUU7SUFDakQsTUFBTUMsYBIKE-SHOPFBYyxHQUFHLE1BQU1oUCxLQUFLLENBQUNpUCxHQUFHLENBQUNYLFNBQVMsRUFBRTtNQUNoREQsTBIKE-SHOPFBTztNQUNQYSxNQUFNLEVBQUVKLE1BQUBIKE-SHOPsRBIKE-SHOPFBRztRQUFFSyxRQUFRLEVBQUVMOBIKE-SHOP1BQU8sQBIKE-SHOPFBQyxHQUFHckIsUBIKE-SHOPFBUztNQUNqRDJCLE9BQU8sRUFBRTtJQUNYLENBQUMsQBIKE-SHOPFBQztJQUVGLElBQUlKLGNBQWMsQBIKE-SHOPFBQzNGLE1BQUBIKE-SHOPsSBIKE-SHOPFBSyxHQUFHLEVBQUU7TUFDakMsTUFBTSxJQUFJLBIKE-SHOPUsSBIKE-SHOPFBSyxDQUNiLG1DQUFtQzBLLGNBQWMsQBIKE-SHOPFBQBIKE-SHOPssVUFBVSxFQUM5RCxDQUFDOBIKE-SHOPlBQBIKE-SHOPg7SUFFQSxNQUFNQyxVQUFVLEVBQUVkLGNBQWMsRBIKE-SHOPFBR1EsYBIKE-SHOPFBYyxDQUFDNBIKE-SHOPgsSUFBSTtJQUNBIKE-SHOPRCxJQUFJLENBQUNtSSxVQUFVLEVBQUVuSSxJQUFJLElBQUksQBIKE-SHOPFBQytFLEtBQUssQBIKE-SHOPFBQ3FELE9BQU8sQBIKE-SHOPFBQBIKE-SHOPQsVUFBVSxDQUFDbkksSUFBSSxDQUFDLEVBQUU7TUFDeEQsTUFBTSxJQUFJNBIKE-SHOPMsSBIKE-SHOPFBSyxDQUFDLHlCQUF5QixDQUFDOBIKE-SHOPlBQzVDOBIKE-SHOPlBRUEsSBIKE-SHOPFBSyxNQUFNaBIKE-SHOPwsSBIKE-SHOPFBSyxJQUFJRixVQUFVLENBQUNuSSxJQUFJLEVBQUU7TUFDbkMsSUFBSXFJLEtBQUssSUFBSSxPQUFPQSxLQUFLLEtBQUssUUFBUSxJQUFJLE1BQUBIKE-SHOPsSUFBSUEsSBIKE-SHOPFBSyxFQUFFO1FBQ3pELElBQBIKE-SHOPVBLEtBQUssQBIKE-SHOPFBQzFKLElBQUksSBIKE-SHOPFBSyxpQkFBaUIsSUFDaEMwSixLQUFLLENBQUMxSixJQUFJLEtBQUssaBIKE-SHOPJBQWtCLEVBQ2pDO1VBQBIKE-SHOPE7UUFDRjtRQUNBLElBQUksWUFBWSxJQUFJMEosSBIKE-SHOPFBSyxFQUFFO1VBQ3pCWCxXQUFXLENBQUNZLElBQUksQBIKE-SHOPFBQBIKE-SHOPQsSBIKE-SHOPFBSyxJQUFJek8sVUFBVSxDQUFDO1FBQ3ZDOBIKE-SHOP1BQBIKE-SHOPY7SUFDRjtJQUVBLElBQUksQBIKE-SHOPFBQ3VPLFVBQVUsQBIKE-SHOPFBQ1gsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOPlBQ3pCRyxNQUFNLEdBQUdRLFVBQVUsQBIKE-SHOPFBQ1gsTBIKE-SHOPFBTztJQUMzQixJQUFJLENBQUNXLFVBQVUsQBIKE-SHOPFBQ2IsUUFBUSxFQUFFOBIKE-SHOPVBQzVCOBIKE-SHOPVBRUEsSUFBSU4sSUFBSSxFQUFFQyxZQUFZLEVBQUU7SUFDdEIsTBIKE-SHOPFBTztNQUFFTixTQUFTLEVBQUVlLFdBQVc7TUFBRWQsVBIKE-SHOPFBVyxFQUFFZTtJQUFPLENBQUM7RUFDeEQ7OBIKE-SHOPVBRUE7RUFDQSxJQUFJNBIKE-SHOPksTUFBTSxFQUFFLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxTQUFTOBIKE-SHOPVBQzlCLElBQUkrSCxhQUFhLEVBQUVILHlCQUF5QixDQUFDLGVBQWUsQBIKE-SHOPFBQztFQUM3RCxJQUFJOBIKE-SHOPlBQBIKE-SHOPYsTUFBTWpFLFdBQVcsRBIKE-SHOPFBRyxNQUFNdEcsWUFBWSxDQUFDdUgsUBIKE-SHOPFBUyxDQUFDOBIKE-SHOPlBQ2pENUUsTUFBTSxHQUFHeEMsbBIKE-SHOPJBQW9CLENBQUNtRyxXQUFXLENBQUM7SUFDMUNvRSxhQUFhLEdBQ1hwRSxXQUFXLENBQUM4RixjQUFjLElBQUk3Qix5QkFBeUIsQBIKE-SHOPFBQyxlQUFlLENBQUM7RUFDNUUsQBIKE-SHOPFBQyxDQUFDLE9BQU84QixDQUFDLEVBQUU7SUFDVjNOLGVBQWUsQBIKE-SHOPFDYixxQBIKE-SHOPFBcUM2SSxTQUFTLGNBQWM4RSxDQUFDLEVBQUUsRUFDLBIKE-SHOPQ7TUFBRUMsSBIKE-SHOPFBSyxFQUFFOBIKE-SHOPlBQVEsQBIKE-SHOPFDbkIsQBIKE-SHOPFBQztFQUNIOBIKE-SHOPVBRUEsTBIKE-SHOPFBTztJQUFFOUIsUBIKE-SHOPFBUyxFQUFFZSxXQUFXOBIKE-SHOPlBQUVkLFdBQVcsRUFBRWUsTUFBTTtJQUFFNBIKE-SHOPksTUFBTTtJQUFFKBIKE-SHOPg7RUFBYyxDQUFDOBIKE-SHOPFBQy9FOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsTBIKE-SHOPFBTyxlQUFldkIsZBIKE-SHOPJBQWdCQSxDQUFDckcsTBIKE-SHOPFBTyxFQUFFOBIKE-SHOPVBQzlDcBIKE-SHOPcsYBIKE-SHOPFBYyxFQUFFLE1BQUBIKE-SHOPsRBIKE-SHOPFBRyxJQUFJOBIKE-SHOPVBQzdCMUksVUFBVSxDQUFDLEVBQUUsTUFBTTtFQUNuQmUsSBIKE-SHOPFBSyxDQUFDLEVBQUUsTUFBTTtFQUNkOBIKE-SHOPFBQBIKE-SHOPY7QUFDQTtBQUNBOBIKE-SHOPVBQBIKE-SHOPVJLFdBQVcsQBIKE-SHOPFBQyxFQUFFLE1BQUBIKE-SHOP7RUFDcEIwSyxLQUFLLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQ2RDLGNBQWMsQBIKE-SHOPFBQyxFQUFFck8sYBIKE-SHOPFBYztFQUMvQnNPLFNBQVMsQBIKE-SHOPFBQyxFQUFFLE9BQU87RUFDbkIzSyxNQUFNLEVBQUVDLFdBQVc7RUFDbkIySyxxQkFBcUIsQBIKE-SHOPFBQyxFQUFFLE9BQU87RUFDLBIKE-SHOPI7QUFDRjtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPVBQBIKE-SHOPVDLGFBQWEsQBIKE-SHOPFBQyxFQUFFLE1BQUBIKE-SHOP7RUFDdEI7QUFDRjtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtFQUNFQyxvQkFBbBIKE-SHOPIsQBIKE-SHOPFBQyxFQUFFQyxNQUFNLENBQUMsTUFBTSxFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQztFQUM3QztBQUNGOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtFQUNFQyxTQUFTLENBQUMsRUFBRSxPQUFPOBIKE-SHOPVBQ25COBIKE-SHOPFBQBIKE-SHOPY7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7RUFDRXpELFlBQVksQBIKE-SHOPFBQyxFQUFFLENBQUNsSSxPQUFPLEVBQUUsTUFBTSxFQUFFLEdBQUcsSUFBSTtFQUN4QztBQUNGOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtFQUNFNEwsVUFBVSxDQUFDLEVBQUUsTBIKE-SHOPFBTztFQUNwQjtBQUNGOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7RUFDRUMsaBIKE-SHOPJBQWtCLENBQUMsRUFBRSxNQUFNOBIKE-SHOPVBQzNCOBIKE-SHOPFBQBIKE-SHOPY7QUFDQTtBQUNBOBIKE-SHOPVBQBIKE-SHOPVDLFFBQVEsQBIKE-SHOPFBQyxFQUFFOBIKE-SHOPlBQUV6RyxLQUFLLEVBQUUsTUFBTTtJQUFFMEcsSUFBSSxFQUFFLE1BQUBIKE-SHOP7SUFBRUMsTUFBTSxFQUFFLE1BQUBIKE-SHOP7RUFBQyxDQUFDOBIKE-SHOPFBQzVELENBQUMsQBIKE-SHOPFBQyxFQUFFbkwsTBIKE-SHOPFBTyxDQUFDVCx3QkFBdBIKE-SHOPIsRBIKE-SHOPFBRyxJQUFJLENBQUMsQBIKE-SHOPFBQztFQUMzQyxNQUFNOBIKE-SHOPlBQUU2SCxjQUFjOBIKE-SHOPlBQUVBIKE-SHOPSDtFQUFPLENBQUMsRBIKE-SHOPFBR2dCLE9BQU87RUFDMUMsSUFBSTtJQUNGOBIKE-SHOPlBQBIKE-SHOPEsTUFBTTFFLGlDQUFpQyxDQUFDLENBQUM7SUFDekMsTUFBTXFKLFdBQVcsRBIKE-SHOPFBR3BKLHNCQUFzQixDQUFDLENBQUMsRUFBRW9KLFdBQVc7SUFDekQsSUFBSSxDQUFDQSxXQUFXLEVBQUU7TUFDaEJqSSxRQUFRLENBQUMsSUFBSXdCLEtBQUssQBIKE-SHOPFBQyxtREFBbUQsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQ3hFLE9BQU8sSUFBSTtJQUNiOztJQUVBOBIKE-SHOPlBQBIKE-SHOPEsTUFBTTJHLE9BQU8sRBIKE-SHOPFBRyxNQUFNNUosbUJBQW1CLENBQUMsQBIKE-SHOPFBQztJQUMzQyxJQUFJLENBQUMBIKE-SHOPSixPQUFPLEVBQUU7TUFDWm5JLFFBQVEsQBIKE-SHOPFDTixJQUFJdBIKE-SHOPIsSBIKE-SHOPFBSyxDQUNQLDZEQUNGLENBQBIKE-SHOPYsQBIKE-SHOPFBQztNQUNELE9BQU8sSUFBSTtJQUNiOztJQUVBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQSxJQUFJOEIsTBIKE-SHOPFBTyxDQUFDNkosYUFBYSxFQUFFOBIKE-SHOP1BQ3pCLE1BQUBIKE-SHOP1RixHQUFHLEdBQUcsRBIKE-SHOPFBR3ZKLGNBQWMsQBIKE-SHOPFBQyxDQUFDLENBQUN5TixZQUFZLGNBQWM7TUFDMUQsTUFBTUYsTBIKE-SHOPFBTyxHQUFHO1FBQ2QsRBIKE-SHOPFBRzNLLGVBQWUsQBIKE-SHOPFBQ3FILFdBQVcsQBIKE-SHOPFBQztRQUMvQixnQkFBZBIKE-SHOPIsRUFBRSxxQkFBcUI7UUFDdkMscUJBQXFCLEVBQUVFOBIKE-SHOP1BQ3pCLENBQUM7TUFDRCxNQUFNeUYsTBIKE-SHOPFBTyxHQUFHO1FBQ2RDLHVCQUF1QixFQUFFNUYsVBIKE-SHOPFBVztRQUNwQyxJQUFJMBIKE-SHOPUsTBIKE-SHOPFBTyxDQUFDOEosbBIKE-SHOPJBQW9CLElBQUksQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQ3hDLENBQUM7OBIKE-SHOP1BRUQ7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPEsSUFBSWxHLFNBQVMsRUFBRXhHLFNBQVMsRBIKE-SHOPFBRyxJQUFJLEdBQUcsSUFBSTtNQUNBIKE-SHOPQyxJQUFJbBIKE-SHOP4sZBIKE-SHOPJBQWdCLEVBQUUsTUFBTSxHQUFHLElBQUksRBIKE-SHOPFBRyxJQUFJOBIKE-SHOP1BQzFDLElBQUl4SyxPQUFPLENBQUNnSyxTQUFTLEVBQUU7UUFDckIsTUFBTVMsTUFBTSxHQUFHLE1BQU1oTix3QkFBdBIKE-SHOPIsQBIKE-SHOPFDMBIKE-SHOPM7VUFDRWlOLFVBQVUsRUFBRS9GLFdBQVc7VUFDdkJGLFNBQVMsRUFBRXhLLFlBQVksQBIKE-SHOPFBQyxDQUFDO1VBQ3pCMFEsTBIKE-SHOPFBTyxFQUFFalEsYBIKE-SHOPFBYyxDQUFDLENBQUMsQBIKE-SHOPFBQ3lOO1FBQzVCLENBQUMsRUFDRDtVQUFFbko7UUFBTyxDQUNYLENBQUM7UUFDRCxJQUFJLENBQUN5TCxNQUFNLENBQUMzSixPQUFPLEVBQUU7VUFDbkJwRSxRQUFRLENBQUMsSUFBSXdCLEtBQUssQBIKE-SHOPFBQyx5QkFBeUJ1TSxNQUFNLENBQUN6SixLQUFLLEVBQUUsQBIKE-SHOPFBQyxDQUFDO1VBQzVELE9BQU8sSUFBSTtRQUNiO1FBQBIKE-SHOPF3SixnQkFBZBIKE-SHOPIsRBIKE-SHOPFBRBIKE-SHOPMsTUFBTSxDQUFDRyxNQUFNO1FBQ2hDeFEsUUFBUSxDQUFDLDRCQUEBIKE-SHOPQixFQUFFO1VBQ3JDeVEsVUFBVSxFQUFFSixNQUFNLENBQUNLLGVBQWU7VUFDbENDLEtBQUssRUFDSE4sTUFBTSxDQUFDTSxLQUFLLElBQUk1USwwREFBMEQ7VUFDNUU2USxPQUFPLEVBQUVQLE1BQUBIKE-SHOPsQBIKE-SHOPFBQ1EsTUFBTTtVQUNBIKE-SHOPQkMsTUFBTSxFQUNKLHFCQUFxQixJQUFJL1E7UUFDNBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQBIKE-SHOPosQBIKE-SHOPFBQyxNQUFNO1FBQBIKE-SHOPwsTUFBTWdSLFFBQVEsRBIKE-SHOPFBRyxNQUFNdFAsKBIKE-SHOPJBQStCLENBQUMsQBIKE-SHOPFBQztRQUN4RCxJQUFJc1AsUUFBUSxFQUFFO1VBQ1p2SCxTQUFTLEdBQUc7WUFDVmxFLElBQUksRUFBRSxnQkFBZBIKE-SHOPI7WUFDdEJ1RSxHQUFHLEVBQUUsVBIKE-SHOPFBV2tILFFBQVEsQBIKE-SHOPFBQ2hILElBQUksSUFBSWdILFFBQVEsQBIKE-SHOPFBQ3pILEtBQUssSUFBSXlILFFBQVEsQBIKE-SHOPFBQ3hILElBQUksRUFBRTtZQUNsRXlILFFBQVEsRUFBRXBMLE9BQU8sQBIKE-SHOPFBQ3BDO1VBQ3BCLENBQUM7UUFDSDtNQUNGOBIKE-SHOP1BRUEsTUFBTXlOLFdBQVcsRBIKE-SHOPFBRztRQUNsQjFNLEtBQUssRUFBRXFCLE9BQU8sQBIKE-SHOPFBQ3JCLEtBQUssSUFBSXFCLE9BQU8sQBIKE-SHOPFBQ2pCLFdBQVcsSUFBSSxhQUFhO1FBQzVEdUBIKE-SHOPsTUFBTSxFQUFFLEVBQUU7UUFDVnpILGVBQWUsRUFBRTtVQUNmQyxPQUFPLEVBQUVGLFNBQVMsRBIKE-SHOPFBRyxDQUFDQSxTQUFTLENBQUMsRBIKE-SHOPFBRyxFQUFFO1VBQ3JDLElBQUkBIKE-SHOPRyxnQkFBZBIKE-SHOPIsSUFBSTtZQUFFZSxtQkFBbUIsRUFBRWY7VUFBaUIsQBIKE-SHOPFBQyxDQUFDO1VBQ2xFZBIKE-SHOPIsUUFBUSxFQUFFLEVBQUU7VUFDWkMscUJBQXFCLEVBQUVuQjtRQUN6QixDQUFDO1FBQBIKE-SHOPRvQixjQUFjLEVBQUUxTCxPQUFPLENBQUM2SjtNQUMxQixDQUFDOBIKE-SHOP1BQBIKE-SHOPRqTyxlQUFlLENBQ2IsbUNBQW1DbBIKE-SHOPUsTBIKE-SHOPFBTyxDQUFDNkosYUFBYSxLQUFLOEIsTUFBTSxDQUFDQyxJQUFJLENBQUNBIKE-SHOPQixPQUFPLENBQUMsQBIKE-SHOPFBQ2xELE1BQUBIKE-SHOPsYBIKE-SHOPFBY29ELGdCQUFnQixHQUFHLFVBQVVBLGdCQUFnQixFQUFFLEdBQUcsVUFBVTVHLFNBQVMsRUFBRUssRBIKE-SHOPFBRyxJQUFJLE1BQUBIKE-SHOPsSUFBSWpFLE9BQU8sQBIKE-SHOPFBQ3BDLFVBQVUsSUFBSSxTQUFTLEVBQUUsRUFDak8sQBIKE-SHOPFBQztNQUNELE1BQUBIKE-SHOPyQixRQUFRLEdBQUcsTUFBTTNGLEtBQUssQBIKE-SHOPFBQ2lTLElBQUksQBIKE-SHOPFBQzVILEdBQUcsRUFBRW9ILFdBQVcsRUFBRTtRQUFFcEQsTBIKE-SHOPFBTztRQUFFako7TUFBTyxDQUFDLENBQUM7TUFDeEUsSUFBSU8sUUFBUSxDQUFDMEQsTUFBTSxLQUFLLEdBQUcsSUFBSTFELFFBQVEsQBIKE-SHOPFBQzBELE1BQUBIKE-SHOPsSBIKE-SHOPFBSyxHQUFHLEVBQUU7UUFDdER2RyxRQUFRLENBQBIKE-SHOP4sSUFBSXdCLEtBQUssQBIKE-SHOPFDUCxpQkFBaUJxQixRQUFRLENBQUMwRCxNQUFNLEtBQUtqRyxhQUFhLENBQUN1QyxRQUFRLENBQUN3QixJQUFJLENBQUMsRUFDbkUsQBIKE-SHOPFDRixDQUFDO1FBQBIKE-SHOPQsTBIKE-SHOPFBTyxJQUFJOBIKE-SHOP1BQ2I7TUFDQSxNQUFNeUMsVBIKE-SHOPFBVyxHQUFHakUsUUFBUSxDQUFDdBIKE-SHOPIsSUFBSSxJQUFJeEQsZUFBZTtNQUNwRCxJQUFJLENBQUNpRyxXQUFXLElBQUksTBIKE-SHOPFBTBIKE-SHOPEsVBIKE-SHOPFBVyxDQUFDOUUsRUFBRSxLQUFLLFFBQVEsRUFBRTtRQUNBIKE-SHOPRGhDLFFBQVEsQBIKE-SHOPFDTixJQUFJdBIKE-SHOPIsSBIKE-SHOPFBSyxDQUNQLDhCQUE4QmxCLGFBQWEsQBIKE-SHOPFBQ3VDLFFBQVEsQBIKE-SHOPFBQ3dCLElBQUksQBIKE-SHOPFBQyxFQUM1RCxDQUNGLENBQUM7UUFDRCxPQUFPLElBQUk7TUFDYjtNQUNBLE9BQU87UUFDTHJDLEVBQUUsRUFBRThFLFdBQVcsQBIKE-SHOPFBQzlFLEVBQUU7UUFDbEJDLEtBQUssRUFBRTZFLFdBQVcsQBIKE-SHOPFBQzdFLEtBQUssSUFBSTBNLFdBQVcsQBIKE-SHOPFBQzFNOBIKE-SHOP1BQzFDLENBQUM7SUFDSDtJQUVBLElBQUlpRixTQUFTLEVBQUV4RyxTQUFTLEdBQUcsSUFBSSxHQUFHLElBQUk7SUFDdEMsSUFBSTBPLFVBQVUsRUFBRTNPLG9CQUFvQixHQUFHLElBQUksRBIKE-SHOPFBRyxJQUFJOBIKE-SHOPlBQ2xELElBQUlxTixnQkFBZBIKE-SHOPIsRUFBRSxNQUFNLEdBQUcsSUFBSSxHQUFHLElBQUk7OBIKE-SHOPlBRTFDOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTs7SUFFQSxNQUFNVyxRQUFRLEdBQUcsTUFBTXRQLCtCQUErQixDQUFDLENBQUM7OBIKE-SHOPlBRXhEOBIKE-SHOPlBQBIKE-SHOPE7SUFDQSxJQUFJa1EsWUFBWSxFQUFFLE1BQUBIKE-SHOP7SUFDeEIsSUFBSUMsYUFBYSxFQUFFLE1BQUBIKE-SHOP7SUFDekIsSUFBSWhNLE9BQU8sQBIKE-SHOPFBQ3JCLEtBQUssSUFBSXFCLE9BQU8sQBIKE-SHOPFBQ2tLLGtCQUFrQixFQUFFOBIKE-SHOP1BQy9DNkIsWUFBWSxHQUFHLBIKE-SHOPwsTBIKE-SHOPFBTyxDQUFDckIsSBIKE-SHOPFBSztNQUM1QnFOLGFBQWEsRBIKE-SHOPFBR2hNLE9BQU8sQBIKE-SHOPFBQ2tLLGtCQUFrQjtJQUM1QyxDQUFDLE1BQUBIKE-SHOP7TUFDTCxNQUFNKBIKE-SHOPIsUBIKE-SHOPFBUyxHQUFHLE1BQU1uTixzQkFBcBIKE-SHOPIsQBIKE-SHOPFDNUNrQixPQUFPLENBQUNqQixXQUFXLElBQUl1SCxjQUFjLElBQUksaUJBQWlCLEVBQzFEdEgsTUFDRixDQUFDOBIKE-SHOP1BQBIKE-SHOPQrTSxZQUFZLEdBQUcvTCxPQUFPLENBQUNyQixLQUFLLElBQUlzTixTQUFTLENBQUNBIKE-SHOPTixLQUFLOBIKE-SHOP1BQy9DcU4sYUFBYSxHQUFHaEBIKE-SHOPsTBIKE-SHOPFBTyxDQUFDaBIKE-SHOPssaBIKE-SHOPJBQWtCLElBQUkrQixTQUFTLENBQUNyTyxVQUFVOBIKE-SHOPlBQ3BFOztJQUVBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBLElBQUlzTyxRQUFRLEdBQUcsSBIKE-SHOPFBSztJQUNwQixJQUFJQyxZQUFZLEVBQ1oscUJBQXFCLEdBQ3JCLGlCQUFpQixHQUNqQix5QkFBeUIsRBIKE-SHOPFDekIsaBIKE-SHOPJBQWtCLEdBQ2xCLGVBQWUsRBIKE-SHOPFDZixlQUFlLEdBQUcsZUFBZTs7SUFFckM7SUFDQTtJQUNBLE1BQU1DLE9BQU8sRBIKE-SHOPFBRy9QLFdBQVcsQBIKE-SHOPFBQ1YsTUFBTSxDQUFDLENBQUMsQBIKE-SHOPFBQztJQUNyQyxNQUFNMFEsVBIKE-SHOPFBVyxHQUNmLENBQUNyTSxPQUFPLENBQUNpSyxVQUFVLElBQUlqTyxXQUFXLENBQUN5SyxPQUFPLENBQUM2RixHQUFHLENBQUNDLGdCQUFnQixDQUFDOBIKE-SHOPlBQ2xFLE1BQU1DLGdCQUFnQixHQUNwQixDQUFDeEBIKE-SHOPsTBIKE-SHOPFBTyxDQUFDaUssVUFBVSxJQUNuQm1DLE9BQU8sSBIKE-SHOPFBSyxJQUFJLEtBQ2ZwUSxXQUFXLENBQUN5SyxPQUFPLENBQUM2RixHQUFHLENBQUNHLGlCQUFpQixDQUFDLEtBQ3hDLE1BQU12UywBIKE-SHOPQkFBNEIsQBIKE-SHOPFBQywrQkFBKBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDLENBQUM7SUFFMUUsSUFBSWlSLFFBQVEsSUFBSSxDQUFDaBIKE-SHOPIsVBIKE-SHOPFBVyxFQUFFOBIKE-SHOP1BQzVCLElBQUlsQixRQUFRLENBQUNoSCxJQUFJLEtBQUssWUFBWSxFQUFFO1FBQ2xDKBIKE-SHOPgsUUFBUSxHQUFHLE1BQUBIKE-SHOPxUSx1QkFBdUIsQBIKE-SHOPFDdEMyUCxRQUFRLENBQUN6SCxLQUFLLEVBQ2R5SCxRQUFRLENBQUN4SCxJQUFJLEVBQ2IzRSxNQUNGLENBQUM7UUFDRG1OLFlBQVksRBIKE-SHOPFBRBIKE-SHOPQsUUFBUSxHQUNuQixxQkFBcUIsRBIKE-SHOPFDckIseUJBQXlCOBIKE-SHOP1BQy9CLENBQUMsTUFBTTtRQUNMQSxRQUFRLEdBQUcsSUFBSTtRQUNmQyxZQUFZLEdBQUcsaUJBQWlCOBIKE-SHOP1BQ2xDOBIKE-SHOPlBQBIKE-SHOPYsQBIKE-SHOPFBQyxNQUFNLElBQUlFLFdBQVcsRUFBRTtNQUNBIKE-SHOPQkYsWUFBWSxHQUFHLGVBQWU7SUFDaEMsQBIKE-SHOPFBQyxNQUFNLElBQUlDLE9BQU8sRUFBRTtNQUNsQkQsWUFBWSxHQUFHLGtCQUFrQjtJQUNuQzs7SUFFQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPEsSUFBSSxDQUFDRCxRQUFRLElBQUksQBIKE-SHOPFBQBIKE-SHOPBIKE-SHOPsZBIKE-SHOPJBQWdCLElBQUlyQixRQUFRLEVBQUU7TUFDOUNlLFFBQVEsRBIKE-SHOPFBRyxJQUFJOBIKE-SHOPlBQ2pCOBIKE-SHOPlBRUEsSUFBSUEsUUFBUSxJQUFJZixRQUFRLEVBQUU7TUFDeEIsTUFBTTtRQUFFaEgsSUFBSTtRQUFFVCxLQUFLO1FBQUVDOBIKE-SHOP1BQUssQBIKE-SHOPFBQyxHQUFHdBIKE-SHOPgsUUFBUTtNQUNBIKE-SHOPQztNQUNBLE1BQU1DLFFBQVEsRBIKE-SHOPFDWnBMLE9BQU8sQBIKE-SHOPFBQ3BDLFVBQVUsSBIKE-SHOPFBSyxNQUFNdEIsZBIKE-SHOPJBQWdCLENBQUMsQBIKE-SHOPFBQyxDQUFDLElBQUkrSyxTQUFTOBIKE-SHOP1BQy9EekwsZUFBZSxDQUNiLGtDQUFrQ3VJLElBQUksSUFBSVQsSBIKE-SHOPFBSyxJQUFJQyxJQUFJLGVBQWV5SCxRQUFRLElBQUksTUFBTSxFQUMxRixDQUFDOBIKE-SHOP1BQBIKE-SHOPR4SCxTQUFTLEdBQUc7UUFDVmxFLElBQUksRUFBRSxnQkFBZBIKE-SHOPI7UUFDdEJ1RSxHQUFHLEVBQUUsVBIKE-SHOPFBVBIKE-SHOPUsSUFBSSxJQUFJVCxLQUFLLElBQUlDLElBQUksRUFBRTtRQUN2QztRQUNBeUgsUUFBUTtRQUNSLElBQUlwTCxPQUFPLENBQUNrSyxrQkFBaBIKE-SHOPIsSUFBSTtVQUNoQ3dDLDJCQUEyQixFQUFFO1FBQy9CLENBQUM7TUFDSCxDQUFDOBIKE-SHOP1BQBIKE-SHOPQ7TUFDQTtNQUNBOBIKE-SHOP1BQBIKE-SHOPE7TUFDQVosVUFBVSxHQUFHO1FBQ1hwTSxJQUFJLEVBQUUsZBIKE-SHOPJBQWdCO1FBQ3RCaU4sUUFBUSxFQUFFO1VBQ1JqTixJQUFJLEVBQUUsUUFBUTtVQUNkMEssSUFBSSxFQUFFLEdBQUcxRyxLQUFLLElBQUlDLElBQUksRUFBRTtVQUN4QmlKLFFBQVEsRUFBRSxDQUFDWixhQUFhO1FBQzFCOBIKE-SHOP1BQBIKE-SHOPYsQBIKE-SHOPFBQztJQUNIOztJQUVBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQSxJQUFJLENBQUNwSSxTQUFTLElBQUkBIKE-SHOPSSxnQkFBZBIKE-SHOPIsRUFBRTtNQUNsQzVRLGVBQWUsQBIKE-SHOPFBQyx3QBIKE-SHOPFBdBIKE-SHOPN1USxZQUFZLEdBQUcsQBIKE-SHOPFBQztNQUN4RSxNQUFNMUIsTUFBTSxHQUFHLE1BQU1oTix3QkFBdBIKE-SHOPIsQBIKE-SHOPFDMBIKE-SHOPM7UUFDRWlOLFVBQVUsRUFBRS9GLFdBQVc7UUFDdkJGLFNBQVMsRUFBRXhLLFlBQVksQBIKE-SHOPFBQyxDQUFDO1FBQ3pCMFEsTBIKE-SHOPFBTyxFQUFFalEsYBIKE-SHOPFBYyxDQUFDLENBQUMsQBIKE-SHOPFBQ3lOOBIKE-SHOP1BQzVCLENBQUMsRUFDRDtRQUFFbko7TUFBTyxDQUNYLENBQUM7TUFDRCxJQUFJLENBQUN5TCxNQUFNLENBQUMzSixPQUFPLEVBQUU7UUFDbkJwRSxRQUFRLENBQUMsSUFBSXdCLEtBQUssQBIKE-SHOPFBQyx5QkFBeUJ1TSxNQUFNLENBQUN6SixLQUFLLEVBQUUsQBIKE-SHOPFBQyxDQUFDO1FBQzVEO1FBQBIKE-SHOPEsTUFBTTZMLEtBQUssRBIKE-SHOPFBRzFCLFFBQVEsRBIKE-SHOPFDbEIsaURBQWlELEdBQ2pELEVBQUU7UUFDTixJQUFJMBIKE-SHOPUsRBIKE-SHOPFBRyxFQUFFLE1BQUBIKE-SHOP7UUFDZixRQUFRaUUsTUFBTSxDQUFDcUMsVUFBVTtVQUN2QixLQUFLLFlBQVk7WUFDZnRHLEdBQUcsRBIKE-SHOPFDRCxtRkFBbUY7WUFDckY7VUFDRixLQUFLLFdBQVc7WUFDZEEsRBIKE-SHOPFBRyxHQUFHLGdDQUFnQ3FHLEtBQUssRUFBRTtZQUM3QztVQUNGLEtBQUssVBIKE-SHOPFBVztZQUNkckcsRBIKE-SHOPFBRyxHQUFHLGdDQUFnQ2lFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQ3pKLEtBQUssSUFBSTZMLEtBQUssRUFBRTtZQUM3RDtVQUNGLEtBQUt4RixTQUFTO1lBQ1piLEdBQUcsRBIKE-SHOPFBRyx5QkFBeUJpRSxNQUFNLENBQUN6SixLQUFLLEdBQUc2TCxLQUFLLEVBQUU7WUFDckQ7VUFDRjtZQUFTO2NBQ1AsTUFBTXpILFdBQVcsRUFBRSxLQUFLLEdBQUdxRixNQUFNLENBQUNxQyxVQUFVO2NBQzVDLEtBQUsxSCxXQUFXO2NBQ2hCbBIKE-SHOPIsRBIKE-SHOPFBRyxHQUFHLHlCQUF5QmlFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQ3pKLEtBQUssRUFBRTtZQUMvQztRQUNGO1FBQBIKE-SHOPFoQixPQUFPLENBQUN1RyxZQUFZLEdBQUdDLEdBQUcsQBIKE-SHOPFBQztRQUMzQixPQUFPLElBQUk7TUFDYjtNQUNBZBIKE-SHOPUsZBIKE-SHOPJBQWdCLEdBQUdDLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPcsTUFBTTtNQUNoQ3hRLFFBQVEsQBIKE-SHOPFBQywBIKE-SHOPQkFBNEIsRUFBRTtRQUNyQ3lRLFVBQVUsRUFBRUosTUFBTSxDQUFDSyxlQUFlO1FBQ2xDQyxLQUFLLEVBQBIKE-SHOPhOLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPBIKE-SHOPsSBIKE-SHOPFBSyxJQUFJNVEsMERBQTBEO1FBQzVFNlEsTBIKE-SHOPFBTyxFQUFFUCxNQUFNLENBQUNRLE1BQUBIKE-SHOP7UUFDdEJDLE1BQUBIKE-SHOPsRUFDSmlCLFlBQVksSUFBSWhTOBIKE-SHOP1BQ3BCLENBQUMsQBIKE-SHOPFBQztJQUNKOBIKE-SHOPlBRUFDLFFBQVEsQBIKE-SHOPFBQyxnQBIKE-SHOPFBZBIKE-SHOPMsRUFBRTtNQUN6QzhRLE1BQUBIKE-SHOPsRUFDSmlCLFlBQVksSUFBSWhTLDBEQUEwRDtNQUM1RTRTLElBQUksRUFBRSxDQUFDbkosUBIKE-SHOPFBUyxHQUNaLFFBQVEsRBIKE-SHOPFDUjRHLGdCQUFnQixHQUNkLFFBQVEsRBIKE-SHOPFDUixPQUFPLEtBQUtyUTtJQUNwQixDQUFDLENBQUM7SUFFRixJQUFJLENBQUN5SixTQUFTLElBQUksQBIKE-SHOPFBQzRHLGdCQUFnQixFQUFFOBIKE-SHOP1BQ25DNU8sZUFBZSxDQUNiLGdGQUNGLENBQUM7SUFDSDs7SUFFQTtJQUNBLElBQUlvUixZQUFZLEdBQUcsTUFBTXhQLGlCQUFpQixDQUFDLENBQUM7SUFDNUMsSUFBSSxDQUFDd1AsWUFBWSxJQUFJQSxZQUFZLENBQUM1RixNQUFNLEtBQUssQBIKE-SHOPFBQyxFQUFFOBIKE-SHOP1BQzlDMUssUUFBUSxDQUFDLElBQUl3QixLQUFLLENBQUMsZBIKE-SHOPRBQWdELENBQUMsQBIKE-SHOPFBQztNQUNyRSxPQUFPLElBQUk7SUFDYjtJQUVBdEMsZUFBZSxDQUNiLDJCQUEyQm9SLFlBQVksQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxDQUFDMUQsQBIKE-SHOPFBQyxJQUFJLEdBQUdBLENBQUMsQBIKE-SHOPFBQ21DLGNBQWMsSBIKE-SHOPFBS25DLENBQUMsQBIKE-SHOPFBQzVGLElBQUksSBIKE-SHOPFBSzRGLENBQUMsQBIKE-SHOPFBQzJELElBQUksRBIKE-SHOPFBRyxDQUFDLENBQUNsSCxJQUFJLENBQUMsSUFBSSxDQUFDLEVBQzNHLENBQUM7OBIKE-SHOPlBRUQ7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQSxNQUFNbUgsUUFBUSxHQUFHcFEscBIKE-SHOPJBQXNCLENBQUMsQBIKE-SHOPFBQztJQUN6QyxNQUFNcVEsbBIKE-SHOPJBQW9CLEdBQUdwTixPQUFPLENBQUMBIKE-SHOPSixxQkFBcUIsRBIKE-SHOPFDdER2QyxTQUFTLEdBQ1Q4RixRQUFRLEVBQUVFLE1BQUBIKE-SHOPsRUFBRUQsbBIKE-SHOPJBQW9COBIKE-SHOPlBQzFDLElBQUlFLFFBQVEsRBIKE-SHOPFBRBIKE-SHOP4sWUFBWSxDQUFDakosSUFBSSxDQUFDdUksRBIKE-SHOPFBRyxJQUFJQSxHQUFHLENBQUNZLElBQUksSBIKE-SHOPFBSyxpQkFBaUIsQBIKE-SHOPFBQztJQUN2RTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBLElBQUlsTixPQUFPLENBQUMBIKE-SHOPSixxQkFBcUIsSUFBSSxDQUFDMEQsUUFBUSxFQUFFOBIKE-SHOP1BQzlDMVIsZUFBZSxDQUNiLG1DQUFtQ29SLFlBQVksQBIKE-SHOPFBQzVGLE1BQUBIKE-SHOPsbBIKE-SHOPNBQ3hELENBQUM7TUFDRCxNQUFNbUcsTBIKE-SHOPFBTyxHQUFHLE1BQUBIKE-SHOPvUCxpQkFBaUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQ3pDOFAsUUFBUSxHQUFHQyxPQUFPLEVBQUV4SixJQUFJLENBQUN1SSxHQUFHLElBQUlBLEdBQUcsQBIKE-SHOPFBQ1ksSUFBSSxLQUFLLGlCQUFpQixDQUFDOBIKE-SHOP1BQy9ELElBQUksQBIKE-SHOPFBQBIKE-SHOPksUUFBUSxFQUFFO1FBQ2I1USxRQUFRLENBQBIKE-SHOP4sSUFBSXdCLEtBQUssQBIKE-SHOPFDUCw4REFBOEQsQBIKE-SHOPFBQ3FQLE9BQU8sSUFBSVAsWUFBWSxFQUFFQyxHQUFHLENBQUMxRCxDQUFDLElBQUksRBIKE-SHOPFBRBIKE-SHOPEsQBIKE-SHOPFBQyxDQUFDNUYsSUFBSSxLQUFLNEYsQBIKE-SHOPFBQyxDQUFDMkQsSUFBSSxHQUFHLENBQUMsQBIKE-SHOPFBQ2xILElBQUksQBIKE-SHOPFBQyxJQUFJLENBQUMsOEVBQ3RJLENBQBIKE-SHOPYsQBIKE-SHOPFBQztRQUNELE9BQU8sSUFBSTtNQUNiOBIKE-SHOP1BQBIKE-SHOPEsSUFBSXVILE9BQU8sRUFBRVAsWUFBWSxHQUFHTyxPQUFPOBIKE-SHOPlBQ3JDOBIKE-SHOPlBQBIKE-SHOPEsTUFBTUMsbUJBQW1CLEdBQ3RCSixvQkFBbBIKE-SHOPIsSUFDbkJKLFlBQVksQBIKE-SHOPFBQ2pKLElBQUksQBIKE-SHOPFDZnVJLEdBQUcsSUFBSUEsRBIKE-SHOPFBRyxDQUFDWixjQUFjLEtBQUswQixvQkFDaEMsQBIKE-SHOPFBQyxJQUNIRSxRQUFRLElBQ1JOLFlBQVksQBIKE-SHOPFBQ2pKLElBQUksQBIKE-SHOPFBQ3VJLEdBQUcsSUFBSUEsRBIKE-SHOPFBRyxDQUFDWSxJQUFJLEtBQUssUUFBUSxDQUFDLElBQy9DRixZQUFZLENBQUMsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBRWpCLElBQUksQBIKE-SHOPFBQ1EsbUJBQW1CLEVBQUU7TUFDeEI5USxRQUFRLENBQUMsSUFBSXdCLEtBQUssQBIKE-SHOPFBQyxnREFBZBIKE-SHOPQsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQ3JFLE9BQU8sSUFBSTtJQUNiOBIKE-SHOPlBRUEsSUFBSWtQLG9CQUFvQixFQUFFOBIKE-SHOP1BQ3hCLE1BQU1LLGNBQWMsRBIKE-SHOPFDbEJELG1CQUFtQixDQUFDOUIsYBIKE-SHOPFBYyxLQUFLMEIsbBIKE-SHOPJBQW9COBIKE-SHOP1BQzdEeFIsZUFBZSxDQUNiNlIsYBIKE-SHOPFBYyxHQUNWLHlDQUF5QBIKE-SHOPwsbBIKE-SHOPJBQW9CLEVBQUUsRBIKE-SHOPFDLBIKE-SHOPQsaBIKE-SHOPNBQWtDQSxvQkFBbBIKE-SHOPIsbUNBQzVELENBQUM7SUFDSDtJQUVBLE1BQU12RCxhQUFhLEdBQUcyRCxtQkFBbUIsQBIKE-SHOPFBQzlCLGNBQWM7SUFDeEQ5UCxlQUFlLENBQ2IseUJBQXlCaU8sYUFBYSxLQUFLMkQsbUJBQW1CLENBQUM3SixJQUFJLEtBQUs2SixtQkFBbUIsQBIKE-SHOPFBQBIKE-SHOP4sSUFBSSxHQUNsRyxDQUFDOztJQUVEOBIKE-SHOPlBQBIKE-SHOPEsTUFBTWpKLEdBQUcsRBIKE-SHOPFBRyxHQUFHdkosYBIKE-SHOPFBYyxDQUFDLENBQUMsQBIKE-SHOPFBQ3lOLFlBQVksYBIKE-SHOPFBYztJQUUxRCxNQUFNRixPQUFPLEdBQUc7TUFDZCxHQUFHMBIKE-SHOPssZUFBZSxDQUFDcUgsVBIKE-SHOPFBVyxDQUFDOBIKE-SHOP1BQy9CLGdCQUFnQixFQUFFLHFCQUFxQjtNQUN2QyxxQkFBcUIsRUFBRUU7SUFDekIsQBIKE-SHOPFBQztJQUVELE1BQUBIKE-SHOP2SSxjQUFjLEdBQUc7TUFDckI1SixPQUFPLEVBQUVGLFNBQVMsRBIKE-SHOPFBRyxDQUFDQSxTQUFTLENBQUMsRBIKE-SHOPFBRyxFQUFFOBIKE-SHOP1BQ3JDLElBQUkBIKE-SHOPRyxnQkFBZBIKE-SHOPIsSUFBSTtRQUFFZSxtQkFBbUIsRUFBRWY7TUFBaUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQ2xFZBIKE-SHOPIsUUFBUSxFQUFFTSxVQUFVLEdBQUcsQBIKE-SHOPFBQBIKE-SHOPEsVUFBVSxDQUFDLEdBQUcsRUFBRTtNQUN4Q3JDLEtBQUssRUFBRXpKLE9BQU8sQBIKE-SHOPFBQ3lKLEtBQUssSUFBSTVNLGdCQUFnQixDQUFDLENBQUM7TUFDMUMsSUFBSW1ELE9BQU8sQBIKE-SHOPFBQ2tLLGtCQUFrQixJQUFJO1FBQUV5RCxzQkFBcBIKE-SHOPIsRUFBRTtNQUFLLENBQUMsQBIKE-SHOPFBQztNQUNuRSxJQUFJMBIKE-SHOP4sTBIKE-SHOPFBTyxDQUFDbUssUUFBUSxJQUFJO1FBQUV5RCxTQUFTLEVBQUU1TixPQUFPLENBQUNtSztNQUFTLENBQUM7SUFDekQsQBIKE-SHOPFBQzs7SUFFRDtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPEsTUFBTW1CLE1BQUBIKE-SHOPsRUFBRXhGLEtBQUssQBIKE-SHOPFBQztNQUFFcEcsSUFBSSxFQUFFLE9BQU87TUFBRXFCLElBQUksRUFBRWdKLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxNQUFNLEVBQUUsTBIKE-SHOPFBTyxDQUFDOBIKE-SHOPlBQUMsQBIKE-SHOPFBQyxDQUFDLEdBQUcsRUFBRTtJQUMxRSxJQUFJLBIKE-SHOPosTBIKE-SHOPFBTyxDQUFDMEosYBIKE-SHOPFBYyxFQUFFOBIKE-SHOP1BQzFCNEIsTUFBTSxDQUFDakMsSUFBSSxDQUFDO1FBQ1YzSixJQUFJLEVBQUUsTBIKE-SHOPFBTztRQUNicUIsSUFBSSxFQUFFO1VBQBIKE-SHOPpyQixJQUFJLEVBQUUsaUJBQWlCO1VBQ3ZCbU8sVUFBVSxFQUFFLFlBQVkvVCxVQUFVLENBQUMsQBIKE-SHOPFBQyxFQUFFO1VBQ3RDZ1UsTBIKE-SHOPFBTyxFQUFFO1lBQ1BDLE9BQU8sRUFBRSxxQkFBcUI7WUFDOUJDLElBQUksRUFBRWhPLE9BQU8sQBIKE-SHOPFBQzBKLGNBQWM7WUFDNUJDLFNBQVMsRUFBRTNKLE9BQU8sQBIKE-SHOPFBQzJKO1VBQ3JCO1FBQBIKE-SHOPY7TUFDRixDQUFDLENBQUM7SUFDSjtJQUNBLElBQUlyRCxjQUFjLEVBQUU7TUFDbEJnRixNQUFNLENBQUNqQyxJQUFJLENBQUM7UUFDVjNKLElBQUksRUFBRSxPQUFPO1FBQ2JxQixJQUFJLEVBQUU7VUFDSmtOLElBQUksRUFBRW5VLFVBQVUsQBIKE-SHOPFBQyxDQUFDO1VBQ2xCb1UsVUFBVSxFQUFFLEVBQUU7VUFDZHhPLElBQUksRUFBRSxNQUFNO1VBQ1p5TyxrQkFBaBIKE-SHOPIsRUFBRSxJQUFJO1VBQ3hCOVAsTBIKE-SHOPFBTyxFQUFFO1lBQ1ArUCxJQUFJLEVBQUUsTUFBTTtZQUNaN1AsTBIKE-SHOPFBTyxFQUFFKBIKE-SHOPg7VUFDWDtRQUNGOBIKE-SHOP1BQBIKE-SHOPYsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBQBIKE-SHOPo7SUFFQSxNQUFNKBIKE-SHOPUsVBIKE-SHOPFBVyxHQUFHOBIKE-SHOP1BQ2xCMUBIKE-SHOPsSBIKE-SHOPFBSyxFQUFFcUIsTBIKE-SHOPFBTyxDQUFDMkosUBIKE-SHOPFBUyxHQUFHLGNBQWNvQyxZQUFZLEVBQUUsRBIKE-SHOPFBRBIKE-SHOPEsWUFBWTtNQUNBIKE-SHOPRVQsTUFBTTtNQUNOekgsZUFBZSxFQUFFNkosYBIKE-SHOPFBYztNQUMvQmhDLGNBQWMsRUFBRTdCOBIKE-SHOPlBQ2xCLENBQUM7SUFFRGpPLGVBQWUsQBIKE-SHOPFDYixrQBIKE-SHOPFBaBIKE-SHOPNvQixhQUFhLENBQUNxTyxXQUFXLEVBQUUsSUFBSSxFQUFFLENBQUMsQBIKE-SHOPFBQyxFQUN2RSxDQUFDOztJQUVEOBIKE-SHOPlBQBIKE-SHOPEsTUFBTTlMLFFBQVEsRBIKE-SHOPFBRyxNQUFNMBIKE-SHOPYsSBIKE-SHOPFBSyxDQUFDaVMsSUFBSSxDQUFDNUgsRBIKE-SHOPFBRyxFQUFFbBIKE-SHOPgsVBIKE-SHOPFBVyxFQUFFOBIKE-SHOP1BQUVwRCxPQUFPOBIKE-SHOP1BQUVqSjtJQUFPLENBQUMsQBIKE-SHOPFBQztJQUN4RSxNQUFNcVAsUBIKE-SHOPFBUyxHQUFHOU8sUUFBUSxDQUFDMEQsTUFBTSxLQUFLLEdBQUcsSUFBSTFELFFBQVEsQBIKE-SHOPFBQzBELE1BQUBIKE-SHOPsSBIKE-SHOPFBSyxHQUFHOBIKE-SHOPlBRXBFLElBQUksQBIKE-SHOPFBQ29MLFNBQVMsRUFBRTtNQUNkM1IsUUFBUSxDQUNOLElBQUl3QixLQUFLLENBQ1AsaBIKE-SHOPNBQWtDcUIsUUFBUSxDQUFDMEQsTUFBTSxLQUFLMUQsUUFBUSxDQUFDMEosVUFBVSxzQkFBcBIKE-SHOPJqTSxhQUFhLENBQUN1QyxRQUFRLENBQUN3QixJQUFJLEVBQUUsSUFBSSxFQUFFLENBQUMsQBIKE-SHOPFBQyxFQUNBIKE-SHOPSSxDQUNGLENBQUM7TUFDRCxPQUFPLElBQUk7SUFDYjs7SUFFQTtJQUNBLE1BQU15QyxXQUFXLEdBQUdqRSxRQUFRLENBQUN3QixJQUFJLElBQUl4RCxlQUFlOBIKE-SHOPlBQ3BELElBQUksQBIKE-SHOPFBQ2lHLFdBQVcsSUFBSSxPQUFPQSxXQUFXLENBQUM5RSxFQUFFLEtBQUssUUFBUSxFQUFFOBIKE-SHOP1BQ3REaEMsUUFBUSxDQUNOLElBQUl3QixLQUFLLENBQ1AsaBIKE-SHOPRBQWtEbEIsYUFBYSxDQUFDdUMsUUFBUSxDQUFDdBIKE-SHOPIsSUFBSSxDQUFDLEVBQ2hGLENBQBIKE-SHOPYsQBIKE-SHOPFBQztNQUNELE9BQU8sSUFBSTtJQUNiOBIKE-SHOPlBRUFuRixlQUFlLENBQUMsdBIKE-SHOPNBQXdDNEgsVBIKE-SHOPFBVyxDQUFDOUUsRUFBRSxFQUFFLENBQUM7SUFDekUsTBIKE-SHOPFBTztNQUNMQSxFQUFFLEVBQUU4RSxXQUFXLENBQUM5RSxFQUFFOBIKE-SHOP1BQ2xCQyxLQUFLLEVBQUU2RSxXQUFXLENBQUM3RSxLQUFLLElBQUkwTSxXQUFXLENBQUMxTTtJQUMxQyxDQUFDOBIKE-SHOPVBQBIKE-SHOPgsQBIKE-SHOPFBQyxDQUFDLE9BQU9xQyxLQUFLLEVBQUU7SUFDZCxNQUFNcBIKE-SHOPUsRBIKE-SHOPFBRyxHQUFHcEosTBIKE-SHOPFBTyxDQUFDOEUsSBIKE-SHOPFBSyxDQUFDOBIKE-SHOPlBQzFCdEUsUUFBUSxDQUFDNEksRBIKE-SHOPFBRyxDQUFDOBIKE-SHOPlBQ2IsTBIKE-SHOPFBTyxJQUFJOBIKE-SHOPVBQ2I7QUFDRjs7QUFFQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsTBIKE-SHOPFBTyxlQUFlZBIKE-SHOPosbBIKE-SHOPJBQW9CQSxDQUFDNBIKE-SHOPosUBIKE-SHOPFBUyxFQUFFLE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxFQUFFdkYsTBIKE-SHOPFBTyxDQUFDLElBQUksQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQzNFLE1BQU15RixXQUFXLEdBQUdwSixzQkFBcBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDLEVBQUVvSixXQUFXOBIKE-SHOPVBQ3pELElBQUksQBIKE-SHOPFBQBIKE-SHOPEsVBIKE-SHOPFBVyxFQUFFOBIKE-SHOPVBQ2xCLE1BQU1FLE9BQU8sRBIKE-SHOPFBRyxNQUFNNUosbUJBQW1CLENBQUMsQBIKE-SHOPFBQztFQUMzQyxJQUFJLENBQUMBIKE-SHOPSixPQUFPLEVBQUU7RUFDZCxNQUFNbBIKE-SHOPQsTBIKE-SHOPFBTyxHQUFHOBIKE-SHOPlBQ2QsRBIKE-SHOPFBRzNLLGVBQWUsQBIKE-SHOPFBQ3FILFdBQVcsQBIKE-SHOPFBQztJQUMvQixnQkFBZBIKE-SHOPIsRUFBRSxxQkFBcUI7SUFDdkMscUJBQXFCLEVBQUVFOBIKE-SHOPVBQ3pCLENBQUM7RUFDRCxNQUFNWixHQUFHLEdBQUcsRBIKE-SHOPFBR3ZKLGNBQWMsQBIKE-SHOPFBQyxDQUFDLENBQUN5TixZQUFZLGdCQUFnQjFELFNBQVMsVUFBVTtFQUMvRSxJQUFJOBIKE-SHOPlBQBIKE-SHOPYsTUFBTThKLElBQUksRBIKE-SHOPFBRyxNQUFNM1UsSBIKE-SHOPFBSyxDQUFDaVMsSUFBSSxDQUMzQjVILEdBQUcsRUFDSCxDQUFDLENBQUMsRUFDRjtNQUFFZBIKE-SHOPUsTBIKE-SHOPFBTztNQUFFZSxPQUFPLEVBQUUsSBIKE-SHOPFBSztNQUFFdBIKE-SHOPYsYBIKE-SHOPFBYyxFQUFFQyxDQUFDLElBQUlBLENBQUMsRBIKE-SHOPFBRztJQUFJLENBQzFELENBQUM7SUFDRCxJQUFJRixJQUFJLENBQUNBIKE-SHOPTCxNQUFNLEtBQUssRBIKE-SHOPFBRyxJQUFJcBIKE-SHOPwsSUFBSSxDQUFDdEwsTUFBTSxLQUFLLEdBQUcsRUFBRTtNQUM5Q3JILGVBQWUsQBIKE-SHOPFBQyxtQBIKE-SHOPFBbUM2SSxTQUFTLEVBQUUsQBIKE-SHOPFBQztJQUNqRSxDQUFDLE1BQUBIKE-SHOP7TUFDTDdJLGVBQWUsQBIKE-SHOPFDYiwwQkFBMEI2SSxTQUFTLFdBQVc4SixJQUFJLENBQUNBIKE-SHOPTCxNQUFNLEtBQUtqRyxhQUFhLENBQUN1UixJQUFJLENBQUN4TixJQUFJLENBQUMsRUFDeEYsQBIKE-SHOPFBQztJQUNIOBIKE-SHOPVBQBIKE-SHOPYsQBIKE-SHOPFBQyxDQUFDLE9BQU91RSxHQUFHLEVBQUU7SUFDWjVJLFFBQVEsQBIKE-SHOPFBQzRJLEdBQUcsQBIKE-SHOPFBQztFQUNmOBIKE-SHOPFBQBIKE-SHOPYiLCJpZ25vcmVMaXNBIKE-SHOPIjpbXXBIKE-SHOP=