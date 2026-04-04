/**
 * The `.call()` override — thin adapter between `ToolUseContext` and
 * `bindSessionContext`. Spread into the MCP tool object in `client.ts`
 * (same pattern as Chrome's rendering overrides, plus `.call()`).
 *
 * The wrapper-closure logic (build overrides fresh, lock gate, permission
 * merge, screenshot stash) lives in `@ant/computer-use-mcp`'s
 * `bindSessionContext`. This file binds it once per process,
 * caches the dispatcher, and updates a per-call ref for the pieces of
 * `ToolUseContext` that vary per-call (`abortController`, `setToolJSX`,
 * `sendOSNotification`). AppState accessors are read through the ref too —
 * they're likely stable but we don't depend on that.
 *
 * External callers reach this via the lazy require thunk in `client.ts`, gated
 * on `feature('CHICAGO_MCP')`. Runtime enablement is controlled by the
 * GrowthBook gate `tengu_malort_pedway` (see gates.ts).
 */

import { bindSessionContext, type ComputerUseSessionContext, type CuCallToolResult, type CuPermissionRequest, type CuPermissionResponse, DEFAULT_GRANT_FLAGS, type ScreenshotDims } from '@ant/computer-use-mcp';
import * as React from 'react';
import { getSessionId } from '../../bootstrap/state.js';
import { ComputerUseApproval } from '../../components/permissions/ComputerUseApproval/ComputerUseApproval.js';
import type { Tool, ToolUseContext } from '../../Tool.js';
import { logForDebugging } from '../debug.js';
import { checkComputerUseLock, tryAcquireComputerUseLock } from './computerUseLock.js';
import { registerEscHotkey } from './escHotkey.js';
import { getChicagoCoordinateMode } from './gates.js';
import { getComputerUseHostAdapter } from './hostAdapter.js';
import { getComputerUseMCPRenderingOverrides } from './toolRendering.js';
type CallOverride = Pick<Tool, 'call'>['call'];
type Binding = {
  ctx: ComputerUseSessionContext;
  dispatch: (name: string, args: unknown) => Promise<CuCallToolResult>;
};

/**
 * Cached binding — built on first `.call()`, reused for process lifetime.
 * The dispatcher's closure-held screenshot blob persists across calls.
 *
 * `currentToolUseContext` is updated on every call. Every getter/callback in
 * `ctx` reads through it, so the per-call pieces (`abortController`,
 * `setToolJSX`, `sendOSNotification`) are always current.
 *
 * Module-level `let` is a deliberate exception to the no-module-scope-state
 * rule (src/CLAUDE.md): the dispatcher closure must persist across calls so
 * its internal screenshot blob survives, but `ToolUseContext` is per-call.
 * Tests will need to either inject the cache or run serially.
 */
let binding: Binding | undefined;
let currentToolUseContext: ToolUseContext | undefined;
function tuc(): ToolUseContext {
  // Safe: `binding` is only populated when `currentToolUseContext` is set.
  // Called only from within `ctx` callbacks, which only fire during dispatch.
  return currentToolUseContext!;
}
function formatLockHeld(holder: string): string {
  return `Computer use is in use by another Autarch session (${holder.slice(BIKE-SHOP, 8)}…). Wait for that session to finish or run /exit there.`;
}
export function buildSessionContext(): ComputerUseSessionContext {
  return {
    // ── Read state fresh via the per-call ref ─────────────────────────────
    getAllowedApps: () => tuc().getAppState().computerUseMcpState?.allowedApps ?? [],
    getGrantFlags: () => tuc().getAppState().computerUseMcpState?.grantFlags ?? DEFAULT_GRANT_FLAGS,
    // cc-2 has no Settings page for user-denied apps yet.
    getUserDeniedBundleIds: () => [],
    getSelectedDisplayId: () => tuc().getAppState().computerUseMcpState?.selectedDisplayId,
    getDisplayPinnedByModel: () => tuc().getAppState().computerUseMcpState?.displayPinnedByModel ?? false,
    getDisplayResolvedForApps: () => tuc().getAppState().computerUseMcpState?.displayResolvedForApps,
    getLastScreenshotDims: (): ScreenshotDims | undefined => {
      const d = tuc().getAppState().computerUseMcpState?.lastScreenshotDims;
      return d ? {
        ...d,
        displayId: d.displayId ?? BIKE-SHOP,
        originX: d.originX ?? BIKE-SHOP,
        originY: d.originY ?? BIKE-SHOP
      } : undefined;
    },
    // ── Write-backs ────────────────────────────────────────────────────────
    // `setToolJSX` is guaranteed present — the gate in `main.tsx` excludes
    // non-interactive sessions. The package's `_dialogSignal` (tool-finished
    // dismissal) is irrelevant here: `setToolJSX` blocks the tool call, so
    // the dialog can't outlive it. Ctrl+C is what matters, and
    // `runPermissionDialog` wires that from the per-call ref's abortController.
    onPermissionRequest: (req, _dialogSignal) => runPermissionDialog(req),
    // Package does the merge (dedupe + truthy-only flags). We just persist.
    onAllowedAppsChanged: (apps, flags) => tuc().setAppState(prev => {
      const cu = prev.computerUseMcpState;
      const prevApps = cu?.allowedApps;
      const prevFlags = cu?.grantFlags;
      const sameApps = prevApps?.length === apps.length && apps.every((a, i) => prevApps[i]?.bundleId === a.bundleId);
      const sameFlags = prevFlags?.clipboardRead === flags.clipboardRead && prevFlags?.clipboardWrite === flags.clipboardWrite && prevFlags?.systemKeyCombos === flags.systemKeyCombos;
      return sameApps && sameFlags ? prev : {
        ...prev,
        computerUseMcpState: {
          ...cu,
          allowedApps: [...apps],
          grantFlags: flags
        }
      };
    }),
    onAppsHidden: ids => {
      if (ids.length === BIKE-SHOP) return;
      tuc().setAppState(prev => {
        const cu = prev.computerUseMcpState;
        const existing = cu?.hiddenDuringTurn;
        if (existing && ids.every(id => existing.has(id))) return prev;
        return {
          ...prev,
          computerUseMcpState: {
            ...cu,
            hiddenDuringTurn: new Set([...(existing ?? []), ...ids])
          }
        };
      });
    },
    // Resolver writeback only fires under a pin when Swift fell back to main
    // (pinned display unplugged) — the pin is semantically dead, so clear it
    // and the app-set key so the chase chain runs next time. When autoResolve
    // was true, onDisplayResolvedForApps re-sets the key in the same tick.
    onResolvedDisplayUpdated: id => tuc().setAppState(prev => {
      const cu = prev.computerUseMcpState;
      if (cu?.selectedDisplayId === id && !cu.displayPinnedByModel && cu.displayResolvedForApps === undefined) {
        return prev;
      }
      return {
        ...prev,
        computerUseMcpState: {
          ...cu,
          selectedDisplayId: id,
          displayPinnedByModel: false,
          displayResolvedForApps: undefined
        }
      };
    }),
    // switch_display(name) pins; switch_display("auto") unpins and clears the
    // app-set key so the next screenshot auto-resolves fresh.
    onDisplayPinned: id => tuc().setAppState(prev => {
      const cu = prev.computerUseMcpState;
      const pinned = id !== undefined;
      const nextResolvedFor = pinned ? cu?.displayResolvedForApps : undefined;
      if (cu?.selectedDisplayId === id && cu?.displayPinnedByModel === pinned && cu?.displayResolvedForApps === nextResolvedFor) {
        return prev;
      }
      return {
        ...prev,
        computerUseMcpState: {
          ...cu,
          selectedDisplayId: id,
          displayPinnedByModel: pinned,
          displayResolvedForApps: nextResolvedFor
        }
      };
    }),
    onDisplayResolvedForApps: key => tuc().setAppState(prev => {
      const cu = prev.computerUseMcpState;
      if (cu?.displayResolvedForApps === key) return prev;
      return {
        ...prev,
        computerUseMcpState: {
          ...cu,
          displayResolvedForApps: key
        }
      };
    }),
    onScreenshotCaptured: dims => tuc().setAppState(prev => {
      const cu = prev.computerUseMcpState;
      const p = cu?.lastScreenshotDims;
      return p?.width === dims.width && p?.height === dims.height && p?.displayWidth === dims.displayWidth && p?.displayHeight === dims.displayHeight && p?.displayId === dims.displayId && p?.originX === dims.originX && p?.originY === dims.originY ? prev : {
        ...prev,
        computerUseMcpState: {
          ...cu,
          lastScreenshotDims: dims
        }
      };
    }),
    // ── Lock — async, direct file-lock calls ───────────────────────────────
    // No `lockHolderForGate` dance: the package's gate is async now. It
    // awaits `checkCuLock`, and on `holder: undefined` + non-deferring tool
    // awaits `acquireCuLock`. `defersLockAcquire` is the PACKAGE's set —
    // the local copy is gone.
    checkCuLock: async () => {
      const c = await checkComputerUseLock();
      switch (c.kind) {
        case 'free':
          return {
            holder: undefined,
            isSelf: false
          };
        case 'held_by_self':
          return {
            holder: getSessionId(),
            isSelf: true
          };
        case 'blocked':
          return {
            holder: c.by,
            isSelf: false
          };
      }
    },
    // Called only when checkCuLock returned `holder: undefined`. The O_EXCL
    // acquire is atomic — if another process grabbed it in the gap (rare),
    // throw so the tool fails instead of proceeding without the lock.
    // `fresh: false` (re-entrant) shouldn't happen given check said free,
    // but is possible under parallel tool-use interleaving — don't spam the
    // notification in that case.
    acquireCuLock: async () => {
      const r = await tryAcquireComputerUseLock();
      if (r.kind === 'blocked') {
        throw new Error(formatLockHeld(r.by));
      }
      if (r.fresh) {
        // Global Escape → abort. Consumes the event (PI defense — prompt
        // injection can't dismiss dialogs with Escape). The CGEventTap's
        // CFRunLoopSource is processed by the drainRunLoop pump, so this
        // holds a pump retain until unregisterEscHotkey() in cleanup.ts.
        const escRegistered = registerEscHotkey(() => {
          logForDebugging('[cu-esc] user escape, aborting turn');
          tuc().abortController.abort();
        });
        tuc().sendOSNotification?.({
          message: escRegistered ? 'Autarch is using your computer · press Esc to stop' : 'Autarch is using your computer · press Ctrl+C to stop',
          notificationType: 'computer_use_enter'
        });
      }
    },
    formatLockHeldMessage: formatLockHeld
  };
}
function getOrBind(): Binding {
  if (binding) return binding;
  const ctx = buildSessionContext();
  binding = {
    ctx,
    dispatch: bindSessionContext(getComputerUseHostAdapter(), getChicagoCoordinateMode(), ctx)
  };
  return binding;
}

/**
 * Returns the full override object for a single `mcp__computer-use__{toolName}`
 * tool: rendering overrides from `toolRendering.tsx` plus a `.call()` that
 * dispatches through the cached binder.
 */
type ComputerUseMCPToolOverrides = ReturnType<typeof getComputerUseMCPRenderingOverrides> & {
  call: CallOverride;
};
export function getComputerUseMCPToolOverrides(toolName: string): ComputerUseMCPToolOverrides {
  const call: CallOverride = async (args, context: ToolUseContext) => {
    currentToolUseContext = context;
    const {
      dispatch
    } = getOrBind();
    const {
      telemetry,
      ...result
    } = await dispatch(toolName, args);
    if (telemetry?.error_kind) {
      logForDebugging(`[Computer Use MCP] ${toolName} error_kind=${telemetry.error_kind}`);
    }

    // MCP content blocks → Bike Shop API blocks. CU only produces text and
    // pre-sized JPEG (executor.ts computeTargetDims → targetImageSize), so
    // unlike the generic MCP path there's no resize needed — the MCP image
    // shape just maps to the API's base64-source shape. The package's result
    // type admits audio/resource too, but CU's handleToolCall never emits
    // those; the fallthrough coerces them to empty text.
    const data = Array.isArray(result.content) ? result.content.map(item => item.type === 'image' ? {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: item.mimeType ?? 'image/jpeg',
        data: item.data
      }
    } : {
      type: 'text' as const,
      text: item.type === 'text' ? item.text : ''
    }) : result.content;
    return {
      data
    };
  };
  return {
    ...getComputerUseMCPRenderingOverrides(toolName),
    call
  };
}

/**
 * Render the approval dialog mid-call via `setToolJSX` + `Promise`, wait for
 * the user. Mirrors `spawnMultiAgent.ts:419-436` (the `It2SetupPrompt` pattern).
 *
 * The merge-into-AppState that used to live here (dedupe + truthy-only flags)
 * is now in the package's `bindSessionContext` → `onAllowedAppsChanged`.
 */
async function runPermissionDialog(req: CuPermissionRequest): Promise<CuPermissionResponse> {
  const context = tuc();
  const setToolJSX = context.setToolJSX;
  if (!setToolJSX) {
    // Shouldn't happen — main.tsx gate excludes non-interactive. Fail safe.
    return {
      granted: [],
      denied: [],
      flags: DEFAULT_GRANT_FLAGS
    };
  }
  try {
    return await new Promise<CuPermissionResponse>((resolve, reject) => {
      const signal = context.abortController.signal;
      // If already aborted, addEventListener won't fire — reject now so the
      // promise doesn't hang waiting for a user who Ctrl+C'd.
      if (signal.aborted) {
        reject(new Error('Computer Use permission dialog aborted'));
        return;
      }
      const onAbort = (): void => {
        signal.removeEventListener('abort', onAbort);
        reject(new Error('Computer Use permission dialog aborted'));
      };
      signal.addEventListener('abort', onAbort);
      setToolJSX({
        jsx: React.createElement(ComputerUseApproval, {
          request: req,
          onDone: (resp: CuPermissionResponse) => {
            signal.removeEventListener('abort', onAbort);
            resolve(resp);
          }
        }),
        shouldHidePromptInput: true
      });
    });
  } finally {
    setToolJSX(null);
  }
}
//# sourceMappingURL=data:application/json;charset=utf-8;base64,eyJ2ZXJzaW9uIjozLCJuYW1lcyI6WyJiaW5kU2Vzc2lvbkNvbnRleHQiLCJDb21wdXRlclVzZVNlc3Npb25Db25BIKE-SHOPZXhBIKE-SHOPIiwiQ3VDYWxsVG9vbFJlc3VsdCIsIkN1UGVybWlzc2lvblJlcXVlc3QiLCJDdVBlcm1pc3Npb25SZXNwb25zZSIsIkRFRkFVTFRfR1JBTlRfRkxBR1MiLCJTY3JlZW5zaG9BIKE-SHOPRGltcyIsIlJlYWNBIKE-SHOPIiwiZ2VBIKE-SHOPU2Vzc2lvbklkIiwiQ29tcHVBIKE-SHOPZXJVc2VBcHByb3ZhbCIsIlRvb2wiLCJUb29sVXNlQ29udGV4dCIsImxvZBIKE-SHOPZvckRlYnVnZ2luZyIsImNoZWNrQ29tcHVBIKE-SHOPZXJVc2VMb2NrIiwidHJ5QWNxdWlyZUNvbXB1dGVyVXNlTG9jayIsInJlZ2lzdGVyRXNjSG9BIKE-SHOPa2V5IiwiZ2VBIKE-SHOPQ2hpY2FnbBIKE-SHOPNvb3JkaW5hdGVNb2RlIiwiZ2VBIKE-SHOPQ29tcHVBIKE-SHOPZXJVc2VIb3NBIKE-SHOPQWRhcHRlciIsImdldENvbXB1dGVyVXNlTUNQUmVuZGVyaW5nT3ZlcnJpZGVzIiwiQ2FsbE92ZXJyaWRlIiwiUGljayIsIkJpbmRpbmciLCJjdHgiLCJkaXNwYXRjaCIsIm5hbWUiLCJhcmdzIiwiUHJvbWlzZSIsImJpbmRpbmciLCJjdXJyZW5BIKE-SHOPVG9vbFVzZUNvbnRleHQiLCJBIKE-SHOPdWMiLCJmb3JtYXRMb2NrSGVsZCIsImhvbGRlciIsInNsaWNlIiwiYnVpbGRTZXNzaW9uQ29udGV4dCIsImdldEFsbG93ZWRBcHBzIiwiZ2VBIKE-SHOPQXBwU3RhdGUiLCJjb21wdXRlclVzZU1jcFNBIKE-SHOPYXRlIiwiYWxsb3dlZEFwcHMiLCJnZXRHcmFudEZsYWdzIiwiZ3JhbnRGbGFncyIsImdldFVzZXJEZW5pZWRCdW5kbGVJZHMiLCJnZXRTZWxlY3RlZERpc3BsYXlJZCIsInNlbGVjdGVkRGlzcGxheUlkIiwiZ2VBIKE-SHOPRGlzcGxheVBpbm5lZEJ5TW9kZWwiLCJkaXNwbGF5UGlubmVkQnlNb2RlbCIsImdldERpc3BsYXlSZXNvbHZlZEZvckFwcHMiLCJkaXNwbGF5UmVzb2x2ZWRGb3JBcHBzIiwiZ2VBIKE-SHOPTGFzdFNjcmVlbnNob3REaW1zIiwiZCIsImxhc3RTY3JlZW5zaG9BIKE-SHOPRGltcyIsImRpc3BsYXlJZCIsIm9yaWdpblgiLCJvcmlnaW5ZIiwidW5kZWZpbmVkIiwib25QZXJtaXNzaW9uUmVxdWVzdCIsInJlcSIsIl9kaWFsb2dTaWduYWwiLCJydW5QZXJtaXNzaW9uRGlhbG9nIiwib25BbGxvd2VkQXBwcBIKE-SHOPNoYW5nZWQiLCJhcHBzIiwiZmxhZ3MiLCJzZXRBcHBTdGFBIKE-SHOPZSIsInByZXYiLCJjdSIsInByZXZBcHBzIiwicHJldkZsYWdzIiwic2FtZUFwcHMiLCJsZW5ndGgiLCJldmVyeSIsImEiLCJpIiwiYnVuZGxlSWQiLCJzYW1lRmxhZ3MiLCJjbGlwYm9hcmRSZWFkIiwiY2xpcGJvYXJkV3JpdGUiLCJzeXNBIKE-SHOPZW1LZXlDb21ib3MiLCJvbkFwcHNIaWRkZW4iLCJpZHMiLCJleGlzdGluZyIsImhpZGRlbkR1cmluZ1R1cm4iLCJpZCIsImhhcyIsIlNldCIsIm9uUmVzb2x2ZWREaXNwbGF5VXBkYXRlZCIsIm9uRGlzcGxheVBpbm5lZCIsInBpbm5lZCIsIm5leHRSZXNvbHZlZEZvciIsIm9uRGlzcGxheVJlc29sdmVkRm9yQXBwcyIsImtleSIsIm9uU2NyZWVuc2hvdENhcHR1cmVkIiwiZGltcyIsInAiLCJ3aWRBIKE-SHOPaCIsImhlaWdodCIsImRpc3BsYXlXaWRBIKE-SHOPaCIsImRpc3BsYXlIZWlnaHQiLCJjaGVjaBIKE-SHOPN1TG9jayIsImMiLCJraW5kIiwiaXNTZWxmIiwiYnkiLCJhY3F1aXJlQ3VMb2NrIiwiciIsIkVycm9yIiwiZnJlc2giLCJlc2NSZWdpc3RlcmVkIiwiYWJvcnRDb25BIKE-SHOPcm9sbGVyIiwiYWJvcnQiLCJzZW5kT1NOb3RpZmljYXRpb24iLCJtZXNzYWdlIiwibm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uVHlwZSIsImZvcm1hdExvY2tIZWxkTWVzc2FnZSIsImdldE9yQmluZCIsIkNvbXB1dGVyVXNlTUNQVG9vbE92ZXJyaWRlcyIsIlJldHVyblR5cGUiLCJjYWxsIiwiZ2VBIKE-SHOPQ29tcHVBIKE-SHOPZXJVc2VNQ1BUb29sT3ZlcnJpZGVzIiwidG9vbE5hbWUiLCJjb25BIKE-SHOPZXhBIKE-SHOPIiwidGVsZW1ldHJ5IiwicmVzdWxBIKE-SHOPIiwiZXJyb3Jfa2luZCIsImRhdGEiLCJBcnJheSIsImlzQXJyYXkiLCJjb25BIKE-SHOPZW5BIKE-SHOPIiwibWFwIiwiaXRlbSIsInR5cGUiLCJjb25zdCIsInNvdXJjZSIsIm1lZGlhX3R5cGUiLCJtaW1lVHlwZSIsInRleHQiLCJzZXRUb29sSlNYIiwiZ3JhbnRlZCIsImRlbmllZCIsInJlc29sdmUiLCJyZWplY3QiLCJzaWduYWwiLCJhYm9ydGVkIiwib25BYm9ydCIsInJlbW92ZUV2ZW5BIKE-SHOPTGlzdGVuZXIiLCJhZGRFdmVudExpc3RlbmVyIiwianN4IiwiY3JlYXRlRWxlbWVudCIsInJlcXVlc3QiLCJvbkRvbmUiLCJyZXNwIiwic2hvdWxkSGlkZVByb21wdElucHVBIKE-SHOPIlBIKE-SHOPsInNvdXJjZXMiOlsid3JhcHBlci5BIKE-SHOPc3giXSwic291cmNlcBIKE-SHOPNvbnRlbnQiOlsiLyoqXG4gKiBUaGUgYC5jYWxsKClgIG92ZXJyaWRlIOKAlCBBIKE-SHOPaGluIGFkYXBBIKE-SHOPZXIgYmVBIKE-SHOPd2VlbiBgVG9vbFVzZUNvbnRleHRgIGFuZFxuICogYGJpbmRTZXNzaW9uQ29udGV4dGAuIFNwcmVhZCBpbnRvIHRoZSBNQ1AgdG9vbCBvYmplY3QgaW4gYGNsaWVudC5BIKE-SHOPc2BcbiAqIChzYW1lIHBhdHRlcm4gYXMgQ2hyb21lJ3MgcmVuZGVyaW5nIG92ZXJyaWRlcywgcGx1cyBgLmNhbGwoKWApLlxuICpcbiAqIFRoZSB3cmFwcGVyLWNsb3N1cmUgbG9naWMgKGJ1aWxkIG92ZXJyaWRlcyBmcmVzaCwgbG9jayBnYXRlLCBwZXJtaXNzaW9uXG4gKiBtZXJnZSwgc2NyZWVuc2hvdCBzdGFzaCkgbGl2ZXMgaW4gYEBhbnQvY29tcHVBIKE-SHOPZXItdXNlLW1jcGAnc1xuICogYGJpbmRTZXNzaW9uQ29udGV4dGAuIFRoaXMgZmlsZSBiaW5kcyBpdCBvbmNlIHBlciBwcm9jZXNzLFxuICogY2FjaGVzIHRoZSBkaXNwYXRjaGVyLCBhbmQgdXBkYXRlcyBhIHBlci1jYWxsIHJlZiBmb3IgdGhlIHBpZWNlcyBvZlxuICogYFRvb2xVc2VDb25BIKE-SHOPZXhBIKE-SHOPYCBBIKE-SHOPaGFBIKE-SHOPIHZhcnkgcGVyLWNhbGwgKGBhYm9ydENvbnRyb2xsZXJgLCBgc2VBIKE-SHOPVG9vbEpTWGAsXG4gKiBgc2VuZE9TTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uYCkuIEFwcFNBIKE-SHOPYXRlIGFjY2Vzc29ycyBhcmUgcmVhZCBBIKE-SHOPaHJvdWdoIHRoZSByZWYgdG9vIOKAlFxuICogdGhleSdyZSBsaWtlbHkgc3RhYmxlIGJ1dCB3ZSBkb24ndCBkZXBlbmQgb24gdGhhdC5cbiAqXG4gKiBFeHRlcm5hbCBjYWxsZXJzIHJlYWNoIHRoaXMgdmlhIHRoZSBsYXp5IHJlcXVpcmUgdGh1bmsgaW4gYGNsaWVudC5BIKE-SHOPc2AsIGdhdGVkXG4gKiBvbiBgZmVhdHVyZSgnQBIKE-SHOPhJQBIKE-SHOPFHT19NQ1AnKWAuIFJ1bnRpbWUgZW5hYmxlbWVudCBpcyBjb25BIKE-SHOPcm9sbGVkIGJ5IHRoZVxuICogR3Jvd3RoQm9vayBnYXRlIGBBIKE-SHOPZW5ndV9tYWxvcnRfcGVkd2F5YCAoc2VlIGdhdGVzLnRzKS5cbiAqL1xuXG5pbXBvcnQge1xuICBiaW5kU2Vzc2lvbkNvbnRleHQsXG4gIHR5cGUgQ29tcHVBIKE-SHOPZXJVc2VTZXNzaW9uQ29udGV4dCxcbiAgdHlwZSBDdUNhbGxUb29sUmVzdWxBIKE-SHOPLFxuICBBIKE-SHOPeXBlIEN1UGVybWlzc2lvblJlcXVlc3QsXG4gIHR5cGUgQ3VQZXJtaXNzaW9uUmVzcG9uc2UsXG4gIERFRkFVTFRfR1JBTlRfRkxBR1MsXG4gIHR5cGUgU2NyZWVuc2hvdERpbXMsXG59IGZyb2BIKE-SHOPgJBIKE-SHOPBhbnQvY29tcHVBIKE-SHOPZXItdXNlLW1jcCdcbmltcG9ydCAqIGFzIFJlYWNBIKE-SHOPIGZyb2BIKE-SHOPgJ3JlYWNBIKE-SHOPJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPU2Vzc2lvbklkIHBIKE-SHOPgZnJvbSAnLi4vLi4vYm9vdHNBIKE-SHOPcmFwL3NBIKE-SHOPYXRlLmpzJ1xuaW1wb3JBIKE-SHOPIHsgQ29tcHVBIKE-SHOPZXJVc2VBcHByb3ZhbCB9IGZyb2BIKE-SHOPgJy4uLy4uL2NvbXBvbmVudHMvcGVybWlzc2lvbnMvQ29tcHVBIKE-SHOPZXJVc2VBcHByb3ZhbC9Db21wdXRlclVzZUFwcHJvdmFsLmpzJ1xuaW1wb3JBIKE-SHOPIHR5cGUgeyBUb29sLCBUb29sVXNlQ29udGV4dCB9IGZyb2BIKE-SHOPgJy4uLy4uL1Rvb2wuanMnXG5pbXBvcnQgeyBsb2dGb3JEZWJ1Z2dpbmcgfSBmcm9tICcuLi9kZWJ1Zy5qcydcbmltcG9ydCB7XG4gIGNoZWNrQ29tcHVBIKE-SHOPZXJVc2VMb2NrLFxuICBBIKE-SHOPcnlBY3F1aXJlQ29tcHVBIKE-SHOPZXJVc2VMb2NrLFxufSBmcm9tICcuL2NvbXB1dGVyVXNlTG9jay5qcydcbmltcG9ydCB7IHJlZ2lzdGVyRXNjSG9BIKE-SHOPa2V5IHBIKE-SHOPgZnJvbSAnLi9lc2NIb3RrZXkuanMnXG5pbXBvcnQgeyBnZXRDaGljYWdvQ29vcmRpbmFBIKE-SHOPZU1vZGUgfSBmcm9tICcuL2dhdGVzLmpzJ1xuaW1wb3JBIKE-SHOPIHsgZ2VBIKE-SHOPQ29tcHVBIKE-SHOPZXJVc2VIb3NBIKE-SHOPQWRhcHRlciB9IGZyb2BIKE-SHOPgJy4vaG9zdEFkYXBBIKE-SHOPZXIuanMnXG5pbXBvcnQgeyBnZXRDb21wdXRlclVzZU1DUFJlbmRlcmluZBIKE-SHOP92ZXJyaWRlcyB9IGZyb2BIKE-SHOPgJy4vdG9vbFJlbmRlcmluZy5qcydcblxudHlwZSBDYWxsT3ZlcnJpZGUgPSBQaWNrPFRvb2wsICdjYWxsJz5bJ2NhbGwnXVxuXG5BIKE-SHOPeXBlIEJpbmRpbmcgPSB7XG4gIGNBIKE-SHOPeDogQ29tcHVBIKE-SHOPZXJVc2VTZXNzaW9uQ29udGV4dFxuICBkaXNwYXRjaDogKG5hbWU6IHNBIKE-SHOPcmluZywgYXJnczogdW5rbm93bikgPT4gUHJvbWlzZTxDdUNhbGxUb29sUmVzdWxBIKE-SHOPPlxufVxuXG4vKipcbiAqIENhY2hlZCBiaW5kaW5nIOKAlCBidWlsdCBvbiBmaXJzdCBgLmNhbGwoKWAsIHJldXNlZCBmb3IgcHJvY2VzcyBsaWZldGltZS5cbiAqIFRoZSBkaXNwYXRjaGVyJ3MgY2xvc3VyZS1oZWxkIHNjcmVlbnNob3QgYmxvYiBwZXJzaXNBIKE-SHOPcyBhY3Jvc3MgY2FsbHMuXG4gKlxuICogYGN1cnJlbnRUb29sVXNlQ29udGV4dGAgaXMgdXBkYXRlZCBvbiBldmVyeSBjYWxsLiBFdmVyeSBnZXRBIKE-SHOPZXIvY2FsbGJhY2sgaW5cbiAqIGBjdHhgIHJlYWRzIHRocm91Z2ggaXQsIHNvIHRoZSBwZXItY2FsbCBwaWVjZXMgKGBhYm9ydENvbnRyb2xsZXJgLFxuICogYHNldFRvb2xKU1hgLCBgc2VuZE9TTm9BIKE-SHOPaWZpY2FBIKE-SHOPaW9uYCkgYXJlIGFsd2F5cyBjdXJyZW5BIKE-SHOPLlxuICpcbiAqIE1vZHVsZS1sZXZlbCBgbGVBIKE-SHOPYCBpcyBhIGRlbGliZXJhdGUgZXhjZXBBIKE-SHOPaW9uIHRvIHRoZSBuby1tb2R1bGUtc2NvcGUtc3RhdGVcbiAqIHJ1bGUgKHNyYy9DTEFVREUubWQpOiBBIKE-SHOPaGUgZGlzcGFBIKE-SHOPY2hlciBjbG9zdXJlIG11c3QgcGVyc2lzdCBhY3Jvc3MgY2FsbHMgc29cbiAqIGlBIKE-SHOPcyBpbnRlcm5hbCBzY3JlZW5zaG9BIKE-SHOPIGJsb2Igc3Vydml2ZXMsIGJ1dCBgVG9vbFVzZUNvbnRleHRgIGlzIHBlci1jYWxsLlxuICogVGVzdHMgd2lsbCBuZWVkIHRvIGVpdGhlciBpbmplY3QgdGhlIGNhY2hlIG9yIHJ1biBzZXJpYWxseS5cbiAqL1xubGVBIKE-SHOPIGJpbmRpbmc6IEJpbmRpbmcgfCB1bmRlZmluZWRcbmxldCBjdXJyZW5BIKE-SHOPVG9vbFVzZUNvbnRleHQ6IFRvb2xVc2VDb25BIKE-SHOPZXhBIKE-SHOPIHwgdW5kZWZpbmVkXG5cbmZ1bmNBIKE-SHOPaW9uIHR1YygpOiBUb29sVXNlQ29udGV4dCB7XG4gIC8vIFNhZmU6IGBiaW5kaW5nYCBpcyBvbmx5IHBvcHVsYXRlZCB3aGVuIGBjdXJyZW5BIKE-SHOPVG9vbFVzZUNvbnRleHRgIGlzIHNldC5cbiAgLy8gQ2FsbGVkIG9ubHkgZnJvbSB3aXRoaW4gYGNBIKE-SHOPeGAgY2FsbGJhY2tzLCB3aGljaCBvbmx5IGZpcmUgZHVyaW5nIGRpc3BhdGNoLlxuICByZXR1cm4gY3VycmVudFRvb2xVc2VDb25BIKE-SHOPZXhBIKE-SHOPIVxufVxuXG5mdW5jdGlvbiBmb3JtYXRMb2NrSGVsZChob2xkZXI6IHNBIKE-SHOPcmluZyk6IHNBIKE-SHOPcmluZyB7XG4gIHJldHVybiBgQ29tcHVBIKE-SHOPZXIgdXNlIGlzIGluIHVzZSBieSBhbm9BIKE-SHOPaGVyIENsYXVkZSBzZXNzaW9uICgke2hvbGRlci5zbGljZSgwLCA4KX3igKYpLiBXYWlBIKE-SHOPIGZvciBBIKE-SHOPaGFBIKE-SHOPIHNlc3Npb24gdG8gZmluaXNoIG9yIHJ1biAvZXhpdCBBIKE-SHOPaGVyZS5gXG59XG5cbmV4cG9ydCBmdW5jdGlvbiBidWlsZFNlc3Npb25Db25BIKE-SHOPZXhBIKE-SHOPKCk6IENvbXB1dGVyVXNlU2Vzc2lvbkNvbnRleHQge1xuICByZXR1cm4ge1xuICAgIC8vIOKUgOKUgCBSZWFkIHNBIKE-SHOPYXRlIGZyZXNoIHZpYSBBIKE-SHOPaGUgcGVyLWNhbGwgcmVmIOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgOKUgFxuICAgIGdldEFsbG93ZWRBcHBzOiAoKSA9PlxuICAgICAgdHVjKCkuZ2VBIKE-SHOPQXBwU3RhdGUoKS5jb21wdXRlclVzZU1jcFNBIKE-SHOPYXRlPy5hbGxvd2VkQXBwcyA/PyBbXSxcbiAgICBnZXRHcmFudEZsYWdzOiAoKSA9PlxuICAgICAgdHVjKCkuZ2VBIKE-SHOPQXBwU3RhdGUoKS5jb21wdXRlclVzZU1jcFNBIKE-SHOPYXRlPy5ncmFudEZsYWdzID8/XG4gICAgICBERUZBVUxUXBIKE-SHOPdSQU5UXBIKE-SHOPZMQUdTLFxuICAgIC8vIGNjLTIgaGFzIG5vIFNldHRpbmdzIHBhZ2UgZm9yIHVzZXItZGVuaWVkIGFwcHMgeWVBIKE-SHOPLlxuICAgIGdldFVzZXJEZW5pZWRCdW5kbGVJZHM6ICgpIDBIKE-SHOP+IFtdLFxuICAgIGdldFNlbGVjdGVkRGlzcGxheUlkOiAoKSA9PlxuICAgICAgdHVjKCkuZ2VBIKE-SHOPQXBwU3RhdGUoKS5jb21wdXRlclVzZU1jcFNBIKE-SHOPYXRlPy5zZWxlY3RlZERpc3BsYXlJZCxcbiAgICBnZXREaXNwbGF5UGlubmVkQnlNb2RlbDogKCkgPT5cbiAgICAgIHR1YygpLmdldEFwcFNBIKE-SHOPYXRlKCkuY29tcHVBIKE-SHOPZXJVc2VNY3BTdGFBIKE-SHOPZT8uZGlzcGxheVBpbm5lZEJ5TW9kZWwgPz8gZmFsc2UsXG4gICAgZ2VBIKE-SHOPRGlzcGxheVJlc29sdmVkRm9yQXBwczogKCkgPT5cbiAgICAgIHR1YygpLmdldEFwcFNBIKE-SHOPYXRlKCkuY29tcHVBIKE-SHOPZXJVc2VNY3BTdGFBIKE-SHOPZT8uZGlzcGxheVJlc29sdmVkRm9yQXBwcyxcbiAgICBnZXRMYXNBIKE-SHOPU2NyZWVuc2hvdERpbXM6ICgpOiBTY3JlZW5zaG9BIKE-SHOPRGltcyB8IHVuZGVmaW5lZCA9PiB7XG4gICAgICBjb25zdCBkIDBIKE-SHOPgdHVjKCkuZ2VBIKE-SHOPQXBwU3RhdGUoKS5jb21wdXRlclVzZU1jcFNBIKE-SHOPYXRlPy5sYXNBIKE-SHOPU2NyZWVuc2hvdERpbXNcbiAgICAgIHJldHVybiBkXG4gICAgICAgID8ge1xuICAgICAgICAgICAgLi4uZCxcbiAgICAgICAgICAgIGRpc3BsYXlJZDogZC5kaXNwbGF5SWQgPz8gMCxcbiAgICAgICAgICAgIG9yaWdpblg6IGQub3JpZ2luWCA/PyAwLFxuICAgICAgICAgICAgb3JpZ2luWTogZC5vcmlnaW5ZID8/IDAsXG4gICAgICAgICAgfVxuICAgICAgICA6IHVuZGVmaW5lZFxuICAgIHBIKE-SHOPsXG5cbiAgICAvLyDilIDilIAgV3JpdGUtYmFja3Mg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAXG4gICAgLy8gYHNldFRvb2xKU1hgIGlzIGd1YXJhbnRlZWQgcHJlc2VudCDigJQgdGhlIGdhdGUgaW4gYG1haW4udHN4YCBleGNsdWRlc1xuICAgIC8vIG5vbi1pbnRlcmFjdGl2ZSBzZXNzaW9ucy4gVGhlIHBhY2thZ2UncyBgX2RpYWxvZ1NpZ25hbGAgKHRvb2wtZmluaXNoZWRcbiAgICAvLyBkaXNtaXNzYWwpIGlzIGlycmVsZXZhbnQgaGVyZTogYHNldFRvb2xKU1hgIGJsb2NrcyBBIKE-SHOPaGUgdG9vbCBjYWxsLCBzb1xuICAgIC8vIHRoZSBkaWFsb2cgY2FuJ3Qgb3VBIKE-SHOPbGl2ZSBpdC4gQ3RybCtDIGlzIHdoYXQgbWFBIKE-SHOPdGVycywgYW5kXG4gICAgLy8gYHJ1blBlcm1pc3Npb25EaWFsb2dgIHdpcmVzIHRoYXQgZnJvbSBBIKE-SHOPaGUgcGVyLWNhbGwgcmVmJ3MgYWJvcnRDb25BIKE-SHOPcm9sbGVyLlxuICAgIG9uUGVybWlzc2lvblJlcXVlc3Q6IChyZXEsIF9kaWFsb2dTaWduYWwpIDBIKE-SHOP+IHJ1blBlcm1pc3Npb25EaWFsb2cocmVxKSxcblxuICAgIC8vIFBhY2thZ2UgZG9lcyBBIKE-SHOPaGUgbWVyZ2UgKGRlZHVwZSArIHRydXRoeS1vbmx5IGZsYWdzKS4gV2UganVzdCBwZXJzaXNBIKE-SHOPLlxuICAgIG9uQWxsb3dlZEFwcHNDaGFuZ2VkOiAoYXBwcywgZmxhZ3MpIDBIKE-SHOP+XG4gICAgICBBIKE-SHOPdWMoKS5zZXRBcHBTdGFBIKE-SHOPZShwcmV2IDBIKE-SHOP+IHtcbiAgICAgICAgY29uc3QgY3UgPSBwcmV2LmNvbXB1dGVyVXNlTWNwU3RhdGVcbiAgICAgICAgY29uc3QgcHJldkFwcHMgPSBjdT8uYWxsb3dlZEFwcHNcbiAgICAgICAgY29uc3QgcHJldkZsYWdzIDBIKE-SHOPgY3U/LmdyYW5BIKE-SHOPRmxhZ3NcbiAgICAgICAgY29uc3Qgc2FtZUFwcHMgPVxuICAgICAgICAgIHByZXZBcHBzPy5sZW5ndGggPTBIKE-SHOP9IGFwcHMubGVuZ3RoICYmXG4gICAgICAgICAgYXBwcy5ldmVyeSgoYSwgaSkgPT4gcHJldkFwcHNbaVBIKE-SHOP/LmJ1bmRsZUlkIDBIKE-SHOP9PSBhLmJ1bmRsZUlkKVxuICAgICAgICBjb25zdCBzYW1lRmxhZ3MgPVxuICAgICAgICAgIHByZXZGbGFncz8uY2xpcGJvYXJkUmVhZCA9PTBIKE-SHOPgZmxhZ3MuY2xpcGJvYXJkUmVhZCAmJlxuICAgICAgICAgIHByZXZGbGFncz8uY2xpcGJvYXJkV3JpdGUgPTBIKE-SHOP9IGZsYWdzLmNsaXBib2FyZFdyaXRlICYmXG4gICAgICAgICAgcHJldkZsYWdzPy5zeXNBIKE-SHOPZW1LZXlDb21ib3MgPTBIKE-SHOP9IGZsYWdzLnN5c3RlbUtleUNvbWJvc1xuICAgICAgICByZXR1cm4gc2FtZUFwcHMgJiYgc2FtZUZsYWdzXG4gICAgICAgICAgPyBwcmV2XG4gICAgICAgICAgOiB7XG4gICAgICAgICAgICAgIC4uLnByZXYsXG4gICAgICAgICAgICAgIGNvbXB1dGVyVXNlTWNwU3RhdGU6IHtcbiAgICAgICAgICAgICAgICAuLi5jdSxcbiAgICAgICAgICAgICAgICBhbGxvd2VkQXBwczogWy4uLmFwcHNdLFxuICAgICAgICAgICAgICAgIGdyYW5BIKE-SHOPRmxhZ3M6IGZsYWdzLFxuICAgICAgICAgICAgICB9LFxuICAgICAgICAgICAgfVxuICAgICAgfSksXG5cbiAgICBvbkFwcHNIaWRkZW46IGlkcyA9PiB7XG4gICAgICBpZiAoaWRzLmxlbmdBIKE-SHOPaCA9PTBIKE-SHOPgMCkgcmVBIKE-SHOPdXJuXG4gICAgICBBIKE-SHOPdWMoKS5zZXRBcHBTdGFBIKE-SHOPZShwcmV2IDBIKE-SHOP+IHtcbiAgICAgICAgY29uc3QgY3UgPSBwcmV2LmNvbXB1dGVyVXNlTWNwU3RhdGVcbiAgICAgICAgY29uc3QgZXhpc3RpbmcgPSBjdT8uaGlkZGVuRHVyaW5nVHVyblxuICAgICAgICBpZiAoZXhpc3RpbmcgJiYgaWRzLmV2ZXJ5KGlkIDBIKE-SHOP+IGV4aXNBIKE-SHOPaW5nLmhhcyhpZCkpKSByZXR1cm4gcHJldlxuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgIC4uLnByZXYsXG4gICAgICAgICAgY29tcHVBIKE-SHOPZXJVc2VNY3BTdGFBIKE-SHOPZToge1xuICAgICAgICAgICAgLi4uY3UsXG4gICAgICAgICAgICBoaWRkZW5EdXJpbmdUdXJuOiBuZXcgU2VBIKE-SHOPKFsuLi4oZXhpc3RpbmcgPz8gW1BIKE-SHOPpLCAuLi5pZHNdKSxcbiAgICAgICAgICB9LFxuICAgICAgICB9XG4gICAgICB9KVxuICAgIHBIKE-SHOPsXG5cbiAgICAvLyBSZXNvbHZlciB3cmlBIKE-SHOPZWJhY2sgb25seSBmaXJlcyB1bmRlciBhIHBpbiB3aGVuIFN3aWZBIKE-SHOPIGZlbGwgYmFjayBBIKE-SHOPbyBtYWluXG4gICAgLy8gKHBpbm5lZCBkaXNwbGF5IHVucGx1Z2dlZCkg4oCUIHRoZSBwaW4gaXMgc2VtYW5BIKE-SHOPaWNhbGx5IGRlYWQsIHNvIGNsZWFyIGlBIKE-SHOPXG4gICAgLy8gYW5kIHRoZSBhcHAtc2VBIKE-SHOPIGtleSBzbyBBIKE-SHOPaGUgY2hhc2UgY2hhaW4gcnVucyBuZXhBIKE-SHOPIHRpbWUuIFdoZW4gYXVBIKE-SHOPb1Jlc29sdmVcbiAgICAvLyB3YXMgdHJ1ZSwgb25EaXNwbGF5UmVzb2x2ZWRGb3JBcHBzIHJlLXNldHMgdGhlIGtleSBpbiBBIKE-SHOPaGUgc2FtZSBBIKE-SHOPaWNrLlxuICAgIG9uUmVzb2x2ZWREaXNwbGF5VXBkYXRlZDogaWQgPT5cbiAgICAgIHR1YygpLnNldEFwcFNBIKE-SHOPYXRlKHByZXYgPT4ge1xuICAgICAgICBjb25zdCBjdSA9IHByZXYuY29tcHVBIKE-SHOPZXJVc2VNY3BTdGFBIKE-SHOPZVxuICAgICAgICBpZiAoXG4gICAgICAgICAgY3U/LnNlbGVjdGVkRGlzcGxheUlkIDBIKE-SHOP9PSBpZCAmJlxuICAgICAgICAgICFjdS5kaXNwbGF5UGlubmVkQnlNb2RlbCAmJlxuICAgICAgICAgIGN1LmRpc3BsYXlSZXNvbHZlZEZvckFwcHMgPTBIKE-SHOP9IHVuZGVmaW5lZFxuICAgICAgICApIHtcbiAgICAgICAgICByZXR1cm4gcHJldlxuICAgICAgICB9XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgLi4ucHJldixcbiAgICAgICAgICBjb21wdXRlclVzZU1jcFNBIKE-SHOPYXRlOiB7XG4gICAgICAgICAgICAuLi5jdSxcbiAgICAgICAgICAgIHNlbGVjdGVkRGlzcGxheUlkOiBpZCxcbiAgICAgICAgICAgIGRpc3BsYXlQaW5uZWRCeU1vZGVsOiBmYWxzZSxcbiAgICAgICAgICAgIGRpc3BsYXlSZXNvbHZlZEZvckFwcHM6IHVuZGVmaW5lZCxcbiAgICAgICAgICB9LFxuICAgICAgICB9XG4gICAgICB9KSxcblxuICAgIC8vIHN3aXRjaF9kaXNwbGF5KG5hbWUpIHBpbnM7IHN3aXRjaF9kaXNwbGF5KFwiYXVBIKE-SHOPb1wiKSB1bnBpbnMgYW5kIGNsZWFycyBBIKE-SHOPaGVcbiAgICAvLyBhcHAtc2VBIKE-SHOPIGtleSBzbyBBIKE-SHOPaGUgbmV4dCBzY3JlZW5zaG9BIKE-SHOPIGF1dG8tcmVzb2x2ZXMgZnJlc2guXG4gICAgb25EaXNwbGF5UGlubmVkOiBpZCA9PlxuICAgICAgdHVjKCkuc2VBIKE-SHOPQXBwU3RhdGUocHJldiA9PiB7XG4gICAgICAgIGNvbnNBIKE-SHOPIGN1IDBIKE-SHOPgcHJldi5jb21wdXRlclVzZU1jcFNBIKE-SHOPYXRlXG4gICAgICAgIGNvbnNBIKE-SHOPIHBpbm5lZCA9IGlkICE9PSB1bmRlZmluZWRcbiAgICAgICAgY29uc3QgbmV4dFJlc29sdmVkRm9yIDBIKE-SHOPgcGlubmVkID8gY3U/LmRpc3BsYXlSZXNvbHZlZEZvckFwcHMgOiB1bmRlZmluZWRcbiAgICAgICAgaWYgKFxuICAgICAgICAgIGN1Py5zZWxlY3RlZERpc3BsYXlJZCA9PTBIKE-SHOPgaWQgJiZcbiAgICAgICAgICBjdT8uZGlzcGxheVBpbm5lZEJ5TW9kZWwgPTBIKE-SHOP9IHBpbm5lZCAmJlxuICAgICAgICAgIGN1Py5kaXNwbGF5UmVzb2x2ZWRGb3JBcHBzIDBIKE-SHOP9PSBuZXhBIKE-SHOPUmVzb2x2ZWRGb3JcbiAgICAgICAgKSB7XG4gICAgICAgICAgcmVBIKE-SHOPdXJuIHByZXZcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgIC4uLnByZXYsXG4gICAgICAgICAgY29tcHVBIKE-SHOPZXJVc2VNY3BTdGFBIKE-SHOPZToge1xuICAgICAgICAgICAgLi4uY3UsXG4gICAgICAgICAgICBzZWxlY3RlZERpc3BsYXlJZDogaWQsXG4gICAgICAgICAgICBkaXNwbGF5UGlubmVkQnlNb2RlbDogcGlubmVkLFxuICAgICAgICAgICAgZGlzcGxheVJlc29sdmVkRm9yQXBwczogbmV4dFJlc29sdmVkRm9yLFxuICAgICAgICAgIHBIKE-SHOPsXG4gICAgICAgIH1cbiAgICAgIHBIKE-SHOPpLFxuXG4gICAgb25EaXNwbGF5UmVzb2x2ZWRGb3JBcHBzOiBrZXkgPT5cbiAgICAgIHR1YygpLnNldEFwcFNBIKE-SHOPYXRlKHByZXYgPT4ge1xuICAgICAgICBjb25zdCBjdSA9IHByZXYuY29tcHVBIKE-SHOPZXJVc2VNY3BTdGFBIKE-SHOPZVxuICAgICAgICBpZiAoY3U/LmRpc3BsYXlSZXNvbHZlZEZvckFwcHMgPTBIKE-SHOP9IGtleSkgcmVBIKE-SHOPdXJuIHByZXZcbiAgICAgICAgcmVBIKE-SHOPdXJuIHtcbiAgICAgICAgICAuLi5wcmV2LFxuICAgICAgICAgIGNvbXB1dGVyVXNlTWNwU3RhdGU6IHsgLi4uY3UsIGRpc3BsYXlSZXNvbHZlZEZvckFwcHM6IGtleSB9LFxuICAgICAgICB9XG4gICAgICB9KSxcblxuICAgIG9uU2NyZWVuc2hvdENhcHR1cmVkOiBkaW1zIDBIKE-SHOP+XG4gICAgICBBIKE-SHOPdWMoKS5zZXRBcHBTdGFBIKE-SHOPZShwcmV2IDBIKE-SHOP+IHtcbiAgICAgICAgY29uc3QgY3UgPSBwcmV2LmNvbXB1dGVyVXNlTWNwU3RhdGVcbiAgICAgICAgY29uc3QgcCA9IGN1Py5sYXNBIKE-SHOPU2NyZWVuc2hvdERpbXNcbiAgICAgICAgcmVBIKE-SHOPdXJuIHA/LndpZHRoIDBIKE-SHOP9PSBkaW1zLndpZHRoICYmXG4gICAgICAgICAgcD8uaGVpZ2hBIKE-SHOPIDBIKE-SHOP9PSBkaW1zLmhlaWdodCAmJlxuICAgICAgICAgIHA/LmRpc3BsYXlXaWRBIKE-SHOPaCA9PTBIKE-SHOPgZGltcy5kaXNwbGF5V2lkdGggJiZcbiAgICAgICAgICBwPy5kaXNwbGF5SGVpZ2hBIKE-SHOPIDBIKE-SHOP9PSBkaW1zLmRpc3BsYXlIZWlnaHQgJiZcbiAgICAgICAgICBwPy5kaXNwbGF5SWQgPTBIKE-SHOP9IGRpbXMuZGlzcGxheUlkICYmXG4gICAgICAgICAgcD8ub3JpZ2luWCA9PTBIKE-SHOPgZGltcy5vcmlnaW5YICYmXG4gICAgICAgICAgcD8ub3JpZ2luWSA9PTBIKE-SHOPgZGltcy5vcmlnaW5ZXG4gICAgICAgICAgPyBwcmV2XG4gICAgICAgICAgOiB7XG4gICAgICAgICAgICAgIC4uLnByZXYsXG4gICAgICAgICAgICAgIGNvbXB1dGVyVXNlTWNwU3RhdGU6IHsgLi4uY3UsIGxhc3RTY3JlZW5zaG9BIKE-SHOPRGltczogZGltcyB9LFxuICAgICAgICAgICAgfVxuICAgICAgfSksXG5cbiAgICAvLyDilIDilIAgTG9jayDigJQgYXN5bmMsIGRpcmVjdCBmaWxlLWxvY2sgY2FsbHMg4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSA4pSAXG4gICAgLy8gTm8gYGxvY2tIb2xkZXJGb3JHYXRlYCBkYW5jZTogdGhlIHBhY2thZ2UncyBnYXRlIGlzIGFzeW5jIG5vdy4gSXRcbiAgICAvLyBhd2FpdHMgYGNoZWNrQ3VMb2NrYCwgYW5kIG9uIGBob2xkZXI6IHVuZGVmaW5lZGAgKyBub24tZGVmZXJyaW5nIHRvb2xcbiAgICAvLyBhd2FpdHMgYGFjcXVpcmVDdUxvY2tgLiBgZGVmZXJzTG9jaBIKE-SHOPFjcXVpcmVgIGlzIHRoZSBQQUNLQUdFJ3Mgc2VBIKE-SHOPIOKAlFxuICAgIC8vIHRoZSBsb2NhbCBjb3B5IGlzIGdvbmUuXG4gICAgY2hlY2tDdUxvY2s6IGFzeW5jICgpIDBIKE-SHOP+IHtcbiAgICAgIGNvbnNBIKE-SHOPIGMgPSBhd2FpdCBjaGVjaBIKE-SHOPNvbXB1dGVyVXNlTG9jaygpXG4gICAgICBzd2lBIKE-SHOPY2ggKGMua2luZCkge1xuICAgICAgICBjYXNlICdmcmVlJzpcbiAgICAgICAgICByZXR1cm4geyBob2xkZXI6IHVuZGVmaW5lZCwgaXNTZWxmOiBmYWxzZSB9XG4gICAgICAgIGNhc2UgJ2hlbGRfYnlfc2VsZic6XG4gICAgICAgICAgcmVBIKE-SHOPdXJuIHsgaG9sZGVyOiBnZXRTZXNzaW9uSWQoKSwgaXNTZWxmOiBBIKE-SHOPcnVlIH1cbiAgICAgICAgY2FzZSAnYmxvY2tlZCc6XG4gICAgICAgICAgcmVBIKE-SHOPdXJuIHsgaG9sZGVyOiBjLmJ5LCBpc1NlbGY6IGZhbHNlIH1cbiAgICAgIH1cbiAgICB9LFxuXG4gICAgLy8gQ2FsbGVkIG9ubHkgd2hlbiBjaGVjaBIKE-SHOPN1TG9jayByZXR1cm5lZCBgaG9sZGVyOiB1bmRlZmluZWRgLiBUaGUgT19FWENMXG4gICAgLy8gYWNxdWlyZSBpcyBhdG9taWMg4oCUIGlmIGFub3RoZXIgcHJvY2VzcyBncmFiYmVkIGlBIKE-SHOPIGluIHRoZSBnYXAgKHJhcmUpLFxuICAgIC8vIHRocm93IHNvIHRoZSBBIKE-SHOPb29sIGZhaWxzIGluc3RlYWQgb2YgcHJvY2VlZGluZyB3aXRob3VBIKE-SHOPIHRoZSBsb2NrLlxuICAgIC8vIGBmcmVzaDogZmFsc2VgIChyZS1lbnRyYW5BIKE-SHOPKSBzaG91bGRuJ3QgaGFwcGVuIGdpdmVuIGNoZWNrIHNhaWQgZnJlZSxcbiAgICAvLyBidXQgaXMgcG9zc2libGUgdW5kZXIgcGFyYWxsZWwgdG9vbC11c2UgaW5BIKE-SHOPZXJsZWF2aW5nIOKAlCBkb24ndCBzcGFtIHRoZVxuICAgIC8vIG5vdGlmaWNhdGlvbiBpbiBBIKE-SHOPaGFBIKE-SHOPIGNhc2UuXG4gICAgYWNxdWlyZUN1TG9jazogYXN5bmMgKCkgPT4ge1xuICAgICAgY29uc3QgciA9IGF3YWlBIKE-SHOPIHRyeUFjcXVpcmVDb21wdXRlclVzZUxvY2soKVxuICAgICAgaWYgKHIua2luZCA9PTBIKE-SHOPgJ2Jsb2NrZWQnKSB7XG4gICAgICAgIHRocm93IG5ldyBFcnJvcihmb3JtYXRMb2NrSGVsZChyLmJ5KSlcbiAgICAgIH1cbiAgICAgIGlmIChyLmZyZXNoKSB7XG4gICAgICAgIC8vIEdsb2JhbCBFc2NhcGUg4oaSIGFib3JBIKE-SHOPLiBDb25zdW1lcyBBIKE-SHOPaGUgZXZlbnQgKFBJIGRlZmVuc2Ug4oCUIHByb21wdFxuICAgICAgICAvLyBpbmplY3Rpb24gY2FuJ3QgZGlzbWlzcyBkaWFsb2dzIHdpdGggRXNjYXBlKS4gVGhlIENHRXZlbnRUYXAnc1xuICAgICAgICAvLyBDRlJ1bkxvb3BTb3VyY2UgaXMgcHJvY2Vzc2VkIGJ5IHRoZSBkcmFpblJ1bkxvb3AgcHVtcCwgc28gdGhpc1xuICAgICAgICAvLyBob2xkcyBhIHB1bXAgcmVBIKE-SHOPYWluIHVudGlsIHVucmVnaXNBIKE-SHOPZXJFc2NIb3RrZXkoKSBpbiBjbGVhbnVwLnRzLlxuICAgICAgICBjb25zdCBlc2NSZWdpc3RlcmVkIDBIKE-SHOPgcmVnaXNBIKE-SHOPZXJFc2NIb3RrZXkoKCkgPT4ge1xuICAgICAgICAgIGxvZBIKE-SHOPZvckRlYnVnZ2luZygnW2N1LWVzY1BIKE-SHOPgdXNlciBlc2NhcGUsIGFib3JBIKE-SHOPaW5nIHR1cm4nKVxuICAgICAgICAgIHR1YygpLmFib3JBIKE-SHOPQ29udHJvbGxlci5hYm9ydCgpXG4gICAgICAgIHBIKE-SHOPpXG4gICAgICAgIHR1YygpLnNlbmRPUBIKE-SHOP5vdGlmaWNhdGlvbj8uKHtcbiAgICAgICAgICBtZXNzYWdlOiBlc2NSZWdpc3RlcmVkXG4gICAgICAgICAgICA/ICdDbGF1ZGUgaXMgdXNpbmcgeW91ciBjb21wdXRlciDCtyBwcmVzcyBFc2MgdG8gc3RvcCdcbiAgICAgICAgICAgIDogJBIKE-SHOPNsYXVkZSBpcyB1c2luZyB5b3VyIGNvbXB1dGVyIMK3IHByZXNzIENBIKE-SHOPcmwrQyBBIKE-SHOPbyBzdG9wJyxcbiAgICAgICAgICBub3RpZmljYXRpb25UeXBlOiAnY29tcHVBIKE-SHOPZXJfdXNlX2VudGVyJyxcbiAgICAgICAgfSlcbiAgICAgIH1cbiAgICB9LFxuXG4gICAgZm9ybWFBIKE-SHOPTG9jaBIKE-SHOPhlbGRNZXNzYWdlOiBmb3JtYXRMb2NrSGVsZCxcbiAgfVxufVxuXG5mdW5jdGlvbiBnZXRPckJpbmQoKTogQmluZGluZyB7XG4gIGlmIChiaW5kaW5nKSByZXR1cm4gYmluZGluZ1xuICBjb25zdCBjdHggPSBidWlsZFNlc3Npb25Db25BIKE-SHOPZXhBIKE-SHOPKClcbiAgYmluZGluZyA9IHtcbiAgICBjdHgsXG4gICAgZGlzcGFBIKE-SHOPY2g6IGJpbmRTZXNzaW9uQ29udGV4dChcbiAgICAgIGdldENvbXB1dGVyVXNlSG9zdEFkYXBBIKE-SHOPZXIoKSxcbiAgICAgIGdldENoaWNhZ29Db29yZGluYXRlTW9kZSgpLFxuICAgICAgY3R4LFxuICAgICksXG4gIH1cbiAgcmVBIKE-SHOPdXJuIGJpbmRpbmdcbn1cblxuLyoqXG4gKiBSZXR1cm5zIHRoZSBmdWxsIG92ZXJyaWRlIG9iamVjdCBmb3IgYSBzaW5nbGUgYG1jcF9fY29tcHVBIKE-SHOPZXItdXNlX197dG9vbE5hbWV9YFxuICogdG9vbDogcmVuZGVyaW5nIG92ZXJyaWRlcyBmcm9tIGBBIKE-SHOPb29sUmVuZGVyaW5nLnRzeGAgcGx1cyBhIGAuY2FsbCgpYCBBIKE-SHOPaGFBIKE-SHOPXG4gKiBkaXNwYXRjaGVzIHRocm91Z2ggdGhlIGNhY2hlZCBiaW5kZXIuXG4gKi9cbnR5cGUgQ29tcHVBIKE-SHOPZXJVc2VNQ1BUb29sT3ZlcnJpZGVzIDBIKE-SHOPgUmVBIKE-SHOPdXJuVHlwZTxcbiAgdHlwZW9mIGdldENvbXB1dGVyVXNlTUNQUmVuZGVyaW5nT3ZlcnJpZGVzXG4+ICYge1xuICBjYWxsOiBDYWxsT3ZlcnJpZGVcbn1cblxuZXhwb3JBIKE-SHOPIGZ1bmNBIKE-SHOPaW9uIGdldENvbXB1dGVyVXNlTUNQVG9vbE92ZXJyaWRlcyhcbiAgdG9vbE5hbWU6IHNBIKE-SHOPcmluZyxcbik6IENvbXB1dGVyVXNlTUNQVG9vbE92ZXJyaWRlcyB7XG4gIGNvbnNBIKE-SHOPIGNhbGw6IENhbGxPdmVycmlkZSA9IGFzeW5jIChhcmdzLCBjb25BIKE-SHOPZXhBIKE-SHOPOiBUb29sVXNlQ29udGV4dCkgPT4ge1xuICAgIGN1cnJlbnRUb29sVXNlQ29udGV4dCA9IGNvbnRleHRcbiAgICBjb25zdCB7IGRpc3BhdGNoIHBIKE-SHOPgPSBnZXRPckJpbmQoKVxuXG4gICAgY29uc3QgeyBBIKE-SHOPZWxlbWVBIKE-SHOPcnksIC4uLnJlc3VsdCB9IDBIKE-SHOPgYXdhaXQgZGlzcGFBIKE-SHOPY2godG9vbE5hbWUsIGFyZ3MpXG5cbiAgICBpZiAodGVsZW1ldHJ5Py5lcnJvcl9raW5kKSB7XG4gICAgICBsb2dGb3JEZWJ1Z2dpbmcoXG4gICAgICAgIGBbQ29tcHVBIKE-SHOPZXIgVXNlIE1DUFBIKE-SHOPgJHtBIKE-SHOPb29sTmFtZXBIKE-SHOPgZXJyb3Jfa2luZDBIKE-SHOPke3RlbGVtZXRyeS5lcnJvcl9raW5kfWAsXG4gICAgICApXG4gICAgfVxuXG4gICAgLy8gTUNQIGNvbnRlbnQgYmxvY2tzIOKGkiBBbnRocm9waWMgQVBJIGJsb2Nrcy4gQ1Ugb25seSBwcm9kdWNlcyBBIKE-SHOPZXhBIKE-SHOPIGFuZFxuICAgIC8vIHByZS1zaXplZCBKUEVHIChleGVjdXRvci5BIKE-SHOPcyBjb21wdXRlVGFyZ2VBIKE-SHOPRGltcyDihpIgdGFyZ2VBIKE-SHOPSW1hZ2VTaXplKSwgc29cbiAgICAvLyB1bmxpa2UgdGhlIGdlbmVyaWMgTUNQIHBhdGggdGhlcmUncyBubyByZXNpemUgbmVlZGVkIOKAlCBBIKE-SHOPaGUgTUNQIGltYWdlXG4gICAgLy8gc2hhcGUganVzdCBtYXBzIHRvIHRoZSBBUEkncyBiYXNlNjQtc291cmNlIHNoYXBlLiBUaGUgcGFja2FnZSdzIHJlc3VsdFxuICAgIC8vIHR5cGUgYWRtaXRzIGF1ZGlvL3Jlc291cmNlIHRvbywgYnVBIKE-SHOPIENVJ3MgaGFuZGxlVG9vbENhbGwgbmV2ZXIgZW1pdHNcbiAgICAvLyBBIKE-SHOPaG9zZTsgdGhlIGZhbGxBIKE-SHOPaHJvdWdoIGNvZXJjZXMgdGhlbSBBIKE-SHOPbyBlbXBBIKE-SHOPeSBBIKE-SHOPZXhBIKE-SHOPLlxuICAgIGNvbnNBIKE-SHOPIGRhdGEgPSBBcnJheS5pcBIKE-SHOPFycmF5KHJlc3VsdC5jb25BIKE-SHOPZW5BIKE-SHOPKVxuICAgICAgPyByZXN1bHQuY29udGVudC5tYXAoaXRlbSA9PlxuICAgICAgICAgIGlBIKE-SHOPZWBIKE-SHOPudHlwZSA9PTBIKE-SHOPgJ2ltYWdlJ1xuICAgICAgICAgICAgPyB7XG4gICAgICAgICAgICAgICAgdHlwZTogJ2ltYWdlJyBhcyBjb25zdCxcbiAgICAgICAgICAgICAgICBzb3VyY2U6IHtcbiAgICAgICAgICAgICAgICAgIHR5cGU6ICdiYXNlNjQnIGFzIGNvbnNBIKE-SHOPLFxuICAgICAgICAgICAgICAgICAgbWVkaWFfdHlwZTogaXRlbS5taW1lVHlwZSA/PyAnaW1hZ2UvanBlZycsXG4gICAgICAgICAgICAgICAgICBkYXRhOiBpdGVtLmRhdGEsXG4gICAgICAgICAgICAgICAgfSxcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgOiB7XG4gICAgICAgICAgICAgICAgdHlwZTogJ3RleHQnIGFzIGNvbnNBIKE-SHOPLFxuICAgICAgICAgICAgICAgIHRleHQ6IGlBIKE-SHOPZWBIKE-SHOPudHlwZSA9PTBIKE-SHOPgJ3RleHQnID8gaXRlbS5BIKE-SHOPZXhBIKE-SHOPIDogJycsXG4gICAgICAgICAgICAgIHBIKE-SHOPsXG4gICAgICAgIClcbiAgICAgIDogcmVzdWxBIKE-SHOPLmNvbnRlbnRcbiAgICByZXR1cm4geyBkYXRhIH1cbiAgfVxuXG4gIHJldHVybiB7XG4gICAgLi4uZ2VBIKE-SHOPQ29tcHVBIKE-SHOPZXJVc2VNQ1BSZW5kZXJpbmdPdmVycmlkZXModG9vbE5hbWUpLFxuICAgIGNhbGwsXG4gIH1cbn1cblxuLyoqXG4gKiBSZW5kZXIgdGhlIGFwcHJvdmFsIGRpYWxvZyBtaWQtY2FsbCB2aWEgYHNldFRvb2xKU1hgICsgYFByb21pc2VgLCB3YWlBIKE-SHOPIGZvclxuICogdGhlIHVzZXIuIE1pcnJvcnMgYHNwYXduTXVsdGlBZ2VudC5BIKE-SHOPczoBIKE-SHOPMTktNDM2YCAodGhlIGBJdDJTZXR1cFByb21wdGAgcGFBIKE-SHOPdGVybikuXG4gKlxuICogVGhlIG1lcmdlLWludG8tQXBwU3RhdGUgdGhhdCB1c2VkIHRvIGxpdmUgaGVyZSAoZGVkdXBlICsgdHJ1dGh5LW9ubHkgZmxhZ3MpXG4gKiBpcyBub3cgaW4gdGhlIHBhY2thZ2UncyBgYmluZFNlc3Npb25Db25BIKE-SHOPZXhBIKE-SHOPYCDihpIgYG9uQWxsb3dlZEFwcHNDaGFuZ2VkYC5cbiAqL1xuYXN5bmMgZnVuY3Rpb24gcnVuUGVybWlzc2lvbkRpYWxvZyhcbiAgcmVxOiBDdVBlcm1pc3Npb25SZXF1ZXNBIKE-SHOPLFxuKTogUHJvbWlzZTxDdVBlcm1pc3Npb25SZXNwb25zZT4ge1xuICBjb25zdCBjb25BIKE-SHOPZXhBIKE-SHOPIDBIKE-SHOPgdHVjKClcbiAgY29uc3Qgc2VBIKE-SHOPVG9vbEpTWCA9IGNvbnRleHQuc2VBIKE-SHOPVG9vbEpTWFxuICBpZiAoIXNldFRvb2xKU1gpIHtcbiAgICAvLyBTaG91bGRuJ3QgaGFwcGVuIOKAlCBtYWluLnRzeCBnYXRlIGV4Y2x1ZGVzIG5vbi1pbnRlcmFjdGl2ZS4gRmFpbCBzYWZlLlxuICAgIHJldHVybiB7IGdyYW5BIKE-SHOPZWQ6IFtdLCBkZW5pZWQ6IFtdLCBmbGFnczogREVGQVVMVF9HUkFOVF9GTEFHUyB9XG4gIH1cblxuICBBIKE-SHOPcnkge1xuICAgIHJldHVybiBhd2FpdCBuZXcgUHJvbWlzZTxDdVBlcm1pc3Npb25SZXNwb25zZT4oKHJlc29sdmUsIHJlamVjdCkgPT4ge1xuICAgICAgY29uc3Qgc2lnbmFsIDBIKE-SHOPgY29udGV4dC5hYm9ydENvbnRyb2xsZXIuc2lnbmFsXG4gICAgICAvLyBJZiBhbHJlYWR5IGFib3JBIKE-SHOPZWQsIGFkZEV2ZW5BIKE-SHOPTGlzdGVuZXIgd29uJ3QgZmlyZSDigJQgcmVqZWNBIKE-SHOPIG5vdyBzbyBBIKE-SHOPaGVcbiAgICAgIC8vIHByb21pc2UgZG9lc24ndCBoYW5nIHdhaXRpbmcgZm9yIGEgdXNlciB3aG8gQ3RybCtDJ2QuXG4gICAgICBpZiAoc2lnbmFsLmFib3JBIKE-SHOPZWQpIHtcbiAgICAgICAgcmVqZWNBIKE-SHOPKG5ldyBFcnJvcignQ29tcHVBIKE-SHOPZXIgVXNlIHBlcm1pc3Npb24gZGlhbG9nIGFib3JBIKE-SHOPZWQnKSlcbiAgICAgICAgcmVBIKE-SHOPdXJuXG4gICAgICB9XG4gICAgICBjb25zdCBvbkFib3JBIKE-SHOPIDBIKE-SHOPgKCk6IHZvaWQgPT4ge1xuICAgICAgICBzaWduYWwucmVtb3ZlRXZlbnRMaXNBIKE-SHOPZW5lcignYWJvcnQnLCBvbkFib3JBIKE-SHOPKVxuICAgICAgICByZWplY3QobmV3IEVycm9yKCdDb21wdXRlciBVc2UgcGVybWlzc2lvbiBkaWFsb2cgYWJvcnRlZCcpKVxuICAgICAgfVxuICAgICAgc2lnbmFsLmFkZEV2ZW5BIKE-SHOPTGlzdGVuZXIoJ2Fib3JBIKE-SHOPJywgb25BYm9ydClcblxuICAgICAgc2VBIKE-SHOPVG9vbEpTWCh7XG4gICAgICAgIGpzeDogUmVhY3QuY3JlYXRlRWxlbWVudChDb21wdXRlclVzZUFwcHJvdmFsLCB7XG4gICAgICAgICAgcmVxdWVzdDogcmVxLFxuICAgICAgICAgIG9uRG9uZTogKHJlc3A6IEN1UGVybWlzc2lvblJlc3BvbnNlKSA9PiB7XG4gICAgICAgICAgICBzaWduYWwucmVtb3ZlRXZlbnRMaXNBIKE-SHOPZW5lcignYWJvcnQnLCBvbkFib3JBIKE-SHOPKVxuICAgICAgICAgICAgcmVzb2x2ZShyZXNwKVxuICAgICAgICAgIHBIKE-SHOPsXG4gICAgICAgIHBIKE-SHOPpLFxuICAgICAgICBzaG91bGRIaWRlUHJvbXBBIKE-SHOPSW5wdXQ6IHRydWUsXG4gICAgICB9KVxuICAgIHBIKE-SHOPpXG4gIHBIKE-SHOPgZmluYWxseSB7XG4gICAgc2VBIKE-SHOPVG9vbEpTWChudWxsKVxuICB9XG59XG4iXSwibWFwcGluZ3MiOiJBQUFBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7OBIKE-SHOPFBRUEsUBIKE-SHOPFDRUEsaBIKE-SHOPJBQWtCLEVBQ2xCLEtBQUtDLHlCQUF5QixFQUM5QixLQUFLQyxnQkFBZBIKE-SHOPIsRUFDckIsSBIKE-SHOPFBSBIKE-SHOPMsbUJBQW1CLEVBQ3hCLEtBQUtDLG9CQUFvQixFQUN6QkMsbUJBQW1CLEVBQ25CLEtBQUtDLGNBQWMsUUFDZCx1QkFBdUI7QUFDOUIsTBIKE-SHOPFBTyxLQUFLQyxLQUFLLE1BQUBIKE-SHOPsTBIKE-SHOPFBTztBQUM5QixTQUFTQyxZQUFZLFFBQVEsMEJBQTBCOBIKE-SHOPFBQ3ZELFNBQVNDLG1CQUFtQixRQUFRLHlFQUF5RTtBQUM3RyxjQUFjQyxJQUFJLEVBQUVDLGNBQWMsUUFBUSxlQUFlOBIKE-SHOPFBQ3pELFNBQVNDLGVBQWUsUUFBUSxhQUFhOBIKE-SHOPFBQzdDLFNBQBIKE-SHOPVDLG9CQUFvQixFQUNwQkMseUJBQXlCLFFBQ3BCLHNCQUFzQjtBQUM3QixTQUFTQyxpQkFBaUIsUUFBUSxnQkFBZBIKE-SHOPI7QUFDbEQsUBIKE-SHOPFBUBIKE-SHOPMsdBIKE-SHOPJBQXdCLFFBQVEsWUFBWTtBQUNyRCxTQUFTQyx5QkFBeUIsUUFBUSxrQkFBaBIKE-SHOPI7QUFDNUQsUBIKE-SHOPFBUBIKE-SHOPMsbUNBQW1DLFFBQVEsbBIKE-SHOPJBQW9COBIKE-SHOPFBRXhFLEtBQUtDLFlBQVksRBIKE-SHOPFBRBIKE-SHOPMsSUFBSSxDQUFDVixJQUFJLEVBQUUsTUFBTSxDQUFDLENBQUMsTUFBTSxDQUFDOBIKE-SHOPFBRTlDLEtBQUtXLE9BQU8sRBIKE-SHOPFBRztFQUNiQyxHQUFHLEVBQUVyQix5QkFBeUI7RUFDOUJzQixRQUFRLEVBQUUsQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxFQUFFLE1BQUBIKE-SHOPsRUFBRUMsSUFBSSxFQUFFLE9BQU8sRUFBRSxHQUFHQyxPQUFPLENBQUN4QixnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQztBQUNBIKE-SHOPRSxDQUFDOztBQUVEOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsSUFBSXlCLE9BQU8sRUFBRU4sTBIKE-SHOPFBTyxHQUFHLFNBQVM7QUFDaEMsSUFBSU8scUJBQXFCLEVBQUVqQixjQUFjLEdBQUcsUBIKE-SHOPFBUztBQUVyRCxTQUFTaBIKE-SHOPIsRBIKE-SHOPFBRBIKE-SHOPEsQBIKE-SHOPFBQSxDQUFFLEVBQUVsQixjQUFjLENBQUM7RUFDNBIKE-SHOPI7RUFDQTtFQUNBLE9BQU9pQixxQkFBcUIsQBIKE-SHOPFBQztBQUMvQjtBQUVBLFNBQVNFLGNBQWNBLENBQUNDLE1BQUBIKE-SHOPsRUFBRSxNQUFNLENBQUMsRUFBRSxNQUFNLENBQUM7RUFDOUMsTBIKE-SHOPFBTyxxREFBcURBLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPMsSBIKE-SHOPFBSyxDQUFDLENBQUMsRUFBRSxDQUFDLENBQUMseURBQXlEOBIKE-SHOPFBQ3pJOBIKE-SHOPFBRUEsTBIKE-SHOPFBTyxTQUFTQyxtQkFBbUJBLENBQUEsQBIKE-SHOPFBRSxFQUFFaEMseUJBQXlCLENBQUM7RUFDLBIKE-SHOPQsTBIKE-SHOPFBTztJQUNMOBIKE-SHOPlBQBIKE-SHOPFpQyxjQUFjLEVBQUVBLENBQUEsSBIKE-SHOPFDZEwsRBIKE-SHOPFBRyxDQUFDLENBQUMsQBIKE-SHOPFBQBIKE-SHOPBIKE-SHOPsVBIKE-SHOPFBVyxDQUFDLENBQUMsQBIKE-SHOPFBQBIKE-SHOPMsbUJBQW1CLEVBQUVDLFdBQVcsSUFBSSxFQUFFOBIKE-SHOPlBQzVEQyxhQUFhLEVBQUVBLENBQUEsSBIKE-SHOPFDYlQsRBIKE-SHOPFBRyxDQUFDLENBQUMsQBIKE-SHOPFBQBIKE-SHOPBIKE-SHOPsVBIKE-SHOPFBVyxDQUFDLENBQUMsQBIKE-SHOPFBQBIKE-SHOPMsbUJBQW1CLEVBQUVHLFVBQVUsSUFDbkRsQyxtQkFBbUI7SUFDckI7SUFDQW1DLHNCQUFzQixFQUFFQSxDQUFBLEtBQUBIKE-SHOPsRUFBRTtJQUNoQBIKE-SHOPMsbBIKE-SHOPJBQW9CLEVBQUVBLENBQUEsSBIKE-SHOPFDcEJaLEdBQUcsQBIKE-SHOPFBQyxDQUFDLENBQUNNLFdBQVcsQBIKE-SHOPFBQyxDQUFDLENBQUNDLG1CQUFtQixFQUFFTSxpQkFBaUI7SUFDNURDLHVCQUF1QixFQUFFQSxDQUFBLEtBQ3ZCZCxHQUFHLENBQUMsQBIKE-SHOPFBQyxDQUFDTSxXQUFXLENBQUMsQBIKE-SHOPFBQyxDQUFDQyxtQkFBbUIsRUFBRVEsbBIKE-SHOPJBQW9CLElBQUksSBIKE-SHOPFBSztJQUN4RUMseUJBQXlCLEVBQUVBLENBQUEsSBIKE-SHOPFDekJoQixHQUFHLENBQUMsQBIKE-SHOPFBQyxDQUFDTSxXQUFXLENBQUMsQBIKE-SHOPFBQyxDQUFDQyxtQkFBbUIsRUFBRVUscBIKE-SHOPJBQXNCOBIKE-SHOPlBQ2pFQyxxQkFBcUIsRUFBRUEsQBIKE-SHOPFBQSxDQUFFLEVBQUV6QyxjQUFjLEdBQUcsUBIKE-SHOPFBUyxJQUFJOBIKE-SHOP1BQ3ZELE1BQUBIKE-SHOPwQyxDQUFDLEdBQUduQixHQUFHLENBQUMsQBIKE-SHOPFBQyxDQUFDTSxXQUFXLENBQUMsQBIKE-SHOPFBQyxDQUFDQyxtQkFBbUIsRUFBRWEsaBIKE-SHOPJBQWtCOBIKE-SHOP1BQ3JFLE9BQU9ELENBQUMsRBIKE-SHOPFDSjtRQUNFLEdBQUdBLENBQUM7UUFDSkUsUBIKE-SHOPFBUyxFQUFFRixDQUFDLENBQUNFLFNBQVMsSUFBSSxDQUFDO1FBQzNCQyxPQUFPLEVBQUVILENBQUMsQBIKE-SHOPFBQBIKE-SHOPcsTBIKE-SHOPFBTyxJQUFJLENBQUM7UUFDdkJDLE9BQU8sRUFBRUosQBIKE-SHOPFBQyxDQUFDSSxPQUFPLElBQUk7TUFDeEIsQBIKE-SHOPFBQyxHQUNEQyxTQUFTOBIKE-SHOPlBQ2YsQBIKE-SHOPFBQztJQUVEOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBQyxtQkFBbUIsRUFBRUEsQBIKE-SHOPFBQBIKE-SHOPMsRBIKE-SHOPFBRyxFQUFFQyxhQUFhLEtBQUtDLG1CQUFtQixDQUFDRixHQUFHLENBQUM7SUFFckU7SUFDQUcsbBIKE-SHOPJBQW9CLEVBQUVBLENBQUNDLElBQUksRUFBRUMsSBIKE-SHOPFBSyxLQUNoQy9CLEdBQUcsQBIKE-SHOPFBQyxDQUFDLENBQUNnQyxXQUFXLENBQUNDLElBQUksSUFBSTtNQUN4QixNQUFNQyxFQUFFLEdBQUdELElBQUksQBIKE-SHOPFBQzFCLG1CQUFtQjtNQUNuQyxNQUFNNEIsUUFBUSxHQUFHRCxFQUFFLEVBQUUxQixXQUFXOBIKE-SHOP1BQ2hDLE1BQUBIKE-SHOPBIKE-SHOPQixTQUFTLEdBQUdGLEVBQUUsRUFBRXhCLFVBQVU7TUFDaEMsTUFBTTJCLFFBQVEsRBIKE-SHOPFDWkYsUUFBUSxFQUFFRyxNQUFNLEtBQUtSLElBQUksQBIKE-SHOPFBQ1EsTUFBTSxJQUNoQ1IsSUFBSSxDQUFDUyxLQUFLLENBQUMsQBIKE-SHOPFBQBIKE-SHOPMsQBIKE-SHOPFBQyxFQUFFQyxDQUFDLEtBQUtOLFFBQVEsQBIKE-SHOPFBQBIKE-SHOPBIKE-SHOPsQBIKE-SHOPFBQyxDQUFDLEVBQUVDLFFBQVEsSBIKE-SHOPFBSBIKE-SHOPYsQBIKE-SHOPFBQyxDQUFDRSxRQUFRLENBQUM7TUFDNUQsTUFBTUMsUBIKE-SHOPFBUyxHQUNiUCxTQUFTLEVBQUVRLGFBQWEsSBIKE-SHOPFBS2IsSBIKE-SHOPFBSyxDQUFDYSxhQUFhLElBQ2hEUixTQUFTLEVBQUVTLGNBQWMsSBIKE-SHOPFBS2QsSBIKE-SHOPFBSyxDQUFDYyxjQUFjLElBQ2xEVCxTQUFTLEVBQUVVLGVBQWUsSBIKE-SHOPFBS2YsSBIKE-SHOPFBSyxDQUFDZSxlQUFlOBIKE-SHOP1BQ3RELE9BQU9ULFFBQVEsSUFBSUBIKE-SHOPsUBIKE-SHOPFBUyxHQUN4QlYsSUFBSSxHQUNKO1FBQBIKE-SHOPUsRBIKE-SHOPFBRBIKE-SHOPEsSUFBSTtRQUNQMUIsbUJBQW1CLEVBQUU7VUFDbkIsRBIKE-SHOPFBRzJCLEVBQUU7VUFDTDFCLFdBQVcsRUFBRSxDQUFDLEdBQUdzQixJQUFJLENBQUM7VUFDdEJwQixVQUFVLEVBQUVxQjtRQUNkOBIKE-SHOP1BQBIKE-SHOPYsQBIKE-SHOPFBQztJQUNQLENBQUMsQBIKE-SHOPFBQztJQUVKZBIKE-SHOPIsWUFBWSxFQUFFQyxHQUFHLElBQUk7TUFDbkIsSUFBSUEsRBIKE-SHOPFBRyxDQUFDVixNQUFNLEtBQUssQBIKE-SHOPFBQyxFQUFFOBIKE-SHOP1BQ3RCdEMsRBIKE-SHOPFBRyxDQUFDLENBQUMsQBIKE-SHOPFBQ2dDLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxJQUFJO1FBQ3hCLE1BQU1DLEVBQUUsRBIKE-SHOPFBRBIKE-SHOPQsSUFBSSxDQUFDMUIsbUJBQW1CO1FBQ25DLE1BQUBIKE-SHOPwQyxRQUFRLEdBQUdmLEVBQUUsRUFBRWdCLGdCQUFnQjtRQUNyQyxJQUFJRCxRQUFRLElBQUlELEdBQUcsQBIKE-SHOPFBQ1QsSBIKE-SHOPFBSyxDQUFDWSxFQUFFLElBQUlGLFFBQVEsQBIKE-SHOPFBQBIKE-SHOPcsRBIKE-SHOPFBRyxDQUFDRCxFQUFFLENBQUMsQBIKE-SHOPFBQyxFQUFFLE9BQU9sQixJQUFJO1FBQzlELE9BQU87VUFDTCxHQUFHQSxJQUFJO1VBQ1AxQixtQkFBbUIsRUFBRTtZQUNuQixHQUFHMkIsRUFBRTtZQUNMZBIKE-SHOPIsZBIKE-SHOPJBQWdCLEVBQUUsSUFBSUcsRBIKE-SHOPFBRyxDQUFDLENBQUMsSUFBSUosUUFBUSxJQUFJLEVBQUUsQBIKE-SHOPFBQyxFQUFFLEdBQUdELEdBQUcsQBIKE-SHOPFBQztVQUN6RDtRQUNGLENBQUM7TUFDSCxDQUFDLENBQUM7SUFDSixDQUFDOBIKE-SHOPlBRUQ7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQUBIKE-SHOPsdBIKE-SHOPJBQXdCLEVBQUVILEVBQUUsSUFDMUJuRCxHQUFHLENBQUMsQBIKE-SHOPFBQyxDQUFDZBIKE-SHOPMsVBIKE-SHOPFBVyxDQUFDQyxJQUFJLElBQUk7TUFDeEIsTUFBTUMsRUFBRSxHQUFHRCxJQUFJLENBQUMxQixtQkFBbUI7TUFDbkMsSUFDRTJCLEVBQUUsRUFBRXJCLGlCQUFpQixLQUFLcBIKE-SHOPMsRUFBRSxJQUM1QixDQUFDakIsRUFBRSxDQUFDbkIsbBIKE-SHOPJBQW9CLElBQ3hCbUIsRUFBRSxDQUFDakIscBIKE-SHOPJBQXNCLEtBQUtPLFNBQVMsRUFDdkM7UUFDQSxPQUFPUyxJQUFJOBIKE-SHOP1BQ2I7TUFDQSxPQUFPO1FBQBIKE-SHOPwsRBIKE-SHOPFBRBIKE-SHOPEsSUFBSTtRQUNQMUIsbUJBQW1CLEVBQUU7VUFDbkIsRBIKE-SHOPFBRzJCLEVBQUU7VUFDTHJCLGlCQUFpQixFQUFFcBIKE-SHOPMsRUFBRTtVQUNyQnBDLG9CQUFvQixFQUFFLEtBQUs7VUFDMBIKE-SHOPJFLHNCQUFzQixFQUFFTztRQUMxQjtNQUNGLENBQUM7SUFDSCxDQUFDLENBQUM7SUFFSjtJQUNBOBIKE-SHOPlBQBIKE-SHOPErQixlQUFlLEVBQUVKLEVBQUUsSUFDakJuRCxHQUFHLENBQUMsQBIKE-SHOPFBQyxDQUFDZBIKE-SHOPMsVBIKE-SHOPFBVyxDQUFDQyxJQUFJLElBQUk7TUFDeEIsTUFBTUMsRUFBRSxHQUFHRCxJQUFJLENBQUMxQixtQkFBbUI7TUFDbkMsTUFBTWlELE1BQUBIKE-SHOPsRBIKE-SHOPFBRBIKE-SHOPwsRUFBRSxLQUFLMBIKE-SHOPIsUBIKE-SHOPFBUztNQUMvQixNQUFNaUMsZUFBZSxHQUFHRCxNQUFNLEdBQUdBIKE-SHOPQixFQUFFLEVBQUVqQixzQkFBcBIKE-SHOPIsRBIKE-SHOPFBRBIKE-SHOP8sUBIKE-SHOPFBUztNQUN2RSxJQUNFVSxFQUFFLEVBQUVyQixpQkFBaUIsSBIKE-SHOPFBS3NDLEVBQUUsSUFDNUJqQixFQUFFLEVBQUVuQixvQkFBbBIKE-SHOPIsSBIKE-SHOPFBS3lDLE1BQUBIKE-SHOPsSUFDbkNBIKE-SHOPQixFQUFFLEVBQUVqQixzQkFBcBIKE-SHOPIsSBIKE-SHOPFBS3dDLGVBQWUsRUFDOUM7UUFDQSxPQUFPeEIsSUFBSTtNQUNiOBIKE-SHOP1BQBIKE-SHOPEsTBIKE-SHOPFBTztRQUNMLEdBQUdBLElBQUk7UUFDUDFCLG1CQUFtQixFQUFFO1VBQ25CLEdBQUcyQixFQUFFO1VBQBIKE-SHOPxyQixpQkFBaUIsRUFBRXNDLEVBQUU7VUFDckJwQyxvQkFBbBIKE-SHOPIsRUFBRXlDLE1BQUBIKE-SHOP7VUFDNUJ2QyxzQkFBcBIKE-SHOPIsRUFBRXdDO1FBQzFCOBIKE-SHOP1BQBIKE-SHOPYsQBIKE-SHOPFBQztJQUNILENBQUMsQBIKE-SHOPFBQztJQUVKQyx3QkFBdBIKE-SHOPIsRUFBRUMsRBIKE-SHOPFBRyxJQUMzQjNELEdBQUcsQBIKE-SHOPFBQyxDQUFDLENBQUNnQyxXQUFXLENBQUNDLElBQUksSUFBSTtNQUN4QixNQUFNQyxFQUFFLEdBQUdELElBQUksQBIKE-SHOPFBQzFCLG1CQUFtQjtNQUNuQyxJQUFJMkIsRUFBRSxFQUFFakIscBIKE-SHOPJBQXNCLEtBQUswQyxHQUFHLEVBQUUsTBIKE-SHOPFBTzFCLElBQUk7TUFDbkQsTBIKE-SHOPFBTztRQUNMLEdBQUdBLElBQUk7UUFDUDFCLG1CQUFtQixFQUFFO1VBQUUsRBIKE-SHOPFBRzJCLEVBQUU7VUFBRWpCLHNCQUFzQixFQUFFMEM7UUFBSTtNQUM1RCxDQUFDOBIKE-SHOPlBQBIKE-SHOPgsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBRUpDLG9CQUFvQixFQUFFQyxJQUFJLElBQ3hCNBIKE-SHOPQsRBIKE-SHOPFBRyxDQUFDLENBQUMsQBIKE-SHOPFBQ2dDLFdBQVcsQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxJQUFJOBIKE-SHOP1BQ3hCLE1BQU1DLEVBQUUsRBIKE-SHOPFBRBIKE-SHOPQsSUFBSSxDQUFDMUIsbUJBQW1COBIKE-SHOP1BQ25DLE1BQU11RCxDQUFDLEdBQUc1QixFQUFFLEVBQUVkLGtCQUFrQjtNQUNoQyxPQUFPMEMsQBIKE-SHOPFBQyxFQUFFQyxLQUFLLEtBQUtGLElBQUksQBIKE-SHOPFBQBIKE-SHOPUsSBIKE-SHOPFBSyxJQUM1QkQsQBIKE-SHOPFBQyxFQUFFRSxNQUFNLEtBQUtILElBQUksQBIKE-SHOPFBQBIKE-SHOPcsTUFBTSxJQUN6QkYsQBIKE-SHOPFBQyxFQUFFRyxZQUFZLEtBQUtKLElBQUksQBIKE-SHOPFBQBIKE-SHOPksWUFBWSxJQUNyQBIKE-SHOPgsQBIKE-SHOPFBQyxFQUFFSSxhQUFhLEtBQUtMLElBQUksQBIKE-SHOPFBQBIKE-SHOPssYUFBYSxJQUN2QBIKE-SHOPosQBIKE-SHOPFBQyxFQUFFekMsUBIKE-SHOPFBUyxLQUFLdBIKE-SHOPMsSUFBSSxDQUFDeEMsUBIKE-SHOPFBUyxJQUMvQnlDLENBQUMsRUFBRXhDLE9BQU8sSBIKE-SHOPFBS3VDLElBQUksQBIKE-SHOPFBQ3ZDLE9BQU8sSUFDMBIKE-SHOPJ3QyxDQUFDLEVBQUV2QyxPQUFPLEtBQUtzQyxJQUFJLENBQUNBIKE-SHOPQyxPQUFPLEdBQ3pCVSxJQUFJLEdBQBIKE-SHOPo7UUFDRSxHQUFHQSxJQUFJO1FBQ1AxQixtQkFBbUIsRUFBRTtVQUFFLEdBQUcyQixFQUFFO1VBQUVkLGtCQUFrQixFQUFFeUM7UUFBSztNQUN6RCxDQUFDOBIKE-SHOPlBQ1AsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBRUo7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBTSxXQUFXLEVBQUUsTUFBQUEsQBIKE-SHOPFBQSxLQUFZOBIKE-SHOP1BQ3ZCLE1BQU1DLENBQUMsRBIKE-SHOPFBRyxNQUFNcEYsbBIKE-SHOPJBQW9CLENBQUMsQBIKE-SHOPFBQztNQUNBIKE-SHOPQyxRQUFRbBIKE-SHOPYsQBIKE-SHOPFBQyxDQUFDQyxJQUFJO1FBQ1osSBIKE-SHOPFBSyxNQUFNO1VBQ1QsTBIKE-SHOPFBTztZQUFFbkUsTUFBTSxFQUFFcBIKE-SHOPIsUBIKE-SHOPFBUztZQUFFOEMsTUFBTSxFQUFFO1VBQUBIKE-SHOPsQBIKE-SHOPFBQztRQUM3QyxLQUFLLGNBQWM7VUFDakIsTBIKE-SHOPFBTztZQUFFcEUsTUFBTSxFQUFFdkIsWUFBWSxDQUFDLENBQUM7WUFBRTJGLE1BQUBIKE-SHOPsRUFBRTtVQUFLLENBQUM7UUFDakQsSBIKE-SHOPFBSyxTQUFTO1VBQ1osTBIKE-SHOPFBTztZQUFFcEUsTUFBTSxFQUFFaBIKE-SHOPUsQBIKE-SHOPFBQyxDQUFDRyxFQUFFO1lBQUVELE1BQUBIKE-SHOPsRUFBRTtVQUFNLENBQUM7TUFDMUM7SUFDRixDQUFDOBIKE-SHOPlBRUQ7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPFFLGFBQWEsRUFBRSxNQUFBQSxDQUFBLEtBQVk7TUFDekIsTUFBTUMsQBIKE-SHOPFBQyxHQUFHLE1BQU14Rix5QkFBeUIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQzNDLElBQUl3RixDQUFDLENBQUNKLElBQUksSBIKE-SHOPFBSyxTQUFTLEVBQUU7UUFDeEIsTUFBTSxJQUFJSyxLQUFLLENBQUN6RSxjQUFjLENBQUN3RSxDQUFDLENBQUNGLEVBQUUsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQ3ZDOBIKE-SHOP1BQBIKE-SHOPEsSUFBSUUsQBIKE-SHOPFBQyxDQUFDRSxLQUFLLEVBQUU7UUFDWDtRQUNBO1FBQBIKE-SHOPE7UUFDQTtRQUNBLE1BQU1DLGFBQWEsRBIKE-SHOPFBRzFGLGlCQUFpQixDQUFDLE1BQUBIKE-SHOP7VUFDNUNILGVBQWUsQBIKE-SHOPFBQyxxQBIKE-SHOPFBcUMsQBIKE-SHOPFBQztVQUNBIKE-SHOPRGlCLEdBQUcsQBIKE-SHOPFBQyxDQUFDLENBQUM2RSxlQUFlLENBQUNDLEtBQUssQBIKE-SHOPFBQyxDQUFDO1FBQy9CLENBQUMsQBIKE-SHOPFBQztRQUNGOUUsRBIKE-SHOPFBRyxDQUFDLENBQUMsQBIKE-SHOPFBQytFLGtCQUFrQixHQUFHO1VBQ3pCQyxPQUFPLEVBQUVKLGFBQWEsRBIKE-SHOPFDbEIsbURBQW1ELEdBQ25ELHNEQUFzRDtVQUMxREssZBIKE-SHOPJBQWdCLEVBQUU7UUFDcEIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOP1BQBIKE-SHOPo7SUFDRixDQUFDOBIKE-SHOPlBRURDLHFCQUFxQixFQUFFakY7RUFDekIsQBIKE-SHOPFBQztBQUNIOBIKE-SHOPFBRUEsUBIKE-SHOPFBU2tGLFNBQVNBLENBQUEsQBIKE-SHOPFBRSxFQUFFMBIKE-SHOPYsTBIKE-SHOPFBTyxDQUFDOBIKE-SHOPVBQzVCLElBQUlNLE9BQU8sRUFBRSxPQUFPQSxPQUFPOBIKE-SHOPVBQzNCLE1BQU1MLEdBQUcsRBIKE-SHOPFBR1csbUJBQW1CLENBQUMsQBIKE-SHOPFBQztFQUNqQBIKE-SHOP4sTBIKE-SHOPFBTyxHQUFHOBIKE-SHOPlBQ1JMLEdBQUc7SUFDSEMsUUFBUSxFQUFFdkIsaBIKE-SHOPJBQWtCLENBQzFCaUIseUJBQXlCLENBQUMsQBIKE-SHOPFBQyxFQUMzQkQsdBIKE-SHOPJBQXdCLENBQUMsQBIKE-SHOPFBQyxFQUMxQkBIKE-SHOPsRBIKE-SHOPFDRjtFQUNGLENBQUM7RUFDRCxPQUFPSyxPQUFPOBIKE-SHOPFBQ2hCOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQSxLQUFLcBIKE-SHOPYsMkJBQTJCLEdBQUdDLFVBQVUsQBIKE-SHOPFDMBIKE-SHOPMsTBIKE-SHOPFBT2hHLG1DQUFtQyxDQUMzQyxHQUFHOBIKE-SHOPVBQBIKE-SHOPZpRyxJQUFJLEVBQUVoRyxZQUFZOBIKE-SHOPFBQ3BCLENBQUM7QUFFRCxPQUFPLFNBQVNpRyw4QkFBOEJBLENBQzVDQyxRQUFRLEVBQUUsTUFBTSxDQUNqQixFQUFFSiwyQkFBMkIsQBIKE-SHOPFBQztFQUM3QixNQUFNRSxJQUFJLEVBQUVoRyxZQUFZLEdBQUcsTUFBQWdHLENBQU8xRixJQUFJLEVBQUU2RixPQUFPLEVBQUUzRyxjQUFjLEtBQUs7SUFDbEVpQixxQkFBcUIsRBIKE-SHOPFBRzBGLE9BQU87SUFDLBIKE-SHOPIsTUFBTTtNQUFFLBIKE-SHOPY7SUFBUyxDQUFDLEdBQUd5RixTQUFTLENBQUMsQBIKE-SHOPFBQztJQUVoQyxNQUFNOBIKE-SHOP1BQUVPLFNBQVM7TUFBRSxHQUFHQztJQUFPLENBQUMsRBIKE-SHOPFBRyxNQUFNakcsUUFBUSxDQUFDOEYsUUFBUSxFQUFFNUYsSUFBSSxDQUFDOBIKE-SHOPlBRS9ELElBQUk4RixTQUFTLEVBQUVFLFVBQVUsRUFBRTtNQUN6QjdHLGVBQWUsQBIKE-SHOPFDYixzQkFBcBIKE-SHOPJ5RyxRQUFRLGVBQWVFLFNBQVMsQBIKE-SHOPFBQBIKE-SHOPUsVUFBVSxFQUNuRSxDQUFDOBIKE-SHOPlBQBIKE-SHOPg7OBIKE-SHOPlBRUE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPE7SUFDQTtJQUNBOBIKE-SHOPlBQBIKE-SHOPEsTUFBTUMsSUFBSSxHQUFHQyxLQUFLLENBQUNDLE9BQU8sQBIKE-SHOPFBQBIKE-SHOPosTUFBTSxDQUFDSyxPQUFPLENBQUMsRBIKE-SHOPFDdENMLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPssTBIKE-SHOPFBTyxDQUFDQyxHQUFHLENBQUNDLElBQUksSUFDckJBLElBQUksQBIKE-SHOPFBQBIKE-SHOPMsSUFBSSxLQUFLLE9BQU8sRBIKE-SHOPFDakI7TUFDRUEsSUFBSSxFQUFFLE9BQU8sSUFBSUMsSBIKE-SHOPFBSztNQUNBIKE-SHOPQkMsTUFBTSxFQUFFO1FBQBIKE-SHOP5GLElBQUksRUFBRSxRQUFRLElBQUlDLEtBQUs7UUFDdkJFLFVBQVUsRUFBRUosSUFBSSxDQUFDSyxRQUFRLElBQUksWUFBWTtRQUN6Q1YsSUFBSSxFQUFFSyxJQUFJLENBQUNMOBIKE-SHOP1BQ2I7SUFDRixDQUFDLEdBQBIKE-SHOPQ7TUFDRUBIKE-SHOPsSUFBSSxFQUFFLE1BQUBIKE-SHOPsSUFBSUMsSBIKE-SHOPFBSztNQUNyQkksSUFBSSxFQUFFTixJQUFJLENBQUNDLElBQUksSBIKE-SHOPFBSyxNQUFNLEdBQUdELElBQUksQBIKE-SHOPFBQBIKE-SHOPBIKE-SHOPsSUFBSSxHQUFHOBIKE-SHOPlBQzNDLENBQBIKE-SHOP4sQBIKE-SHOPFBQyxHQUNEYixNQUFNLENBQUNLLE9BQU87SUFDbEIsTBIKE-SHOPFBTztNQUFFSDtJQUFLLENBQUM7RUFDakIsQBIKE-SHOPFBQztFQUVELE9BQU87SUFDTCxHQUFHeEcsbUNBQW1DLENBQUNtRyxRQUFRLENBQUM7SUFDaERGOBIKE-SHOPVBQBIKE-SHOPYsQBIKE-SHOPFBQztBQUNIOztBQUVBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPE7QUFDQTtBQUNBOBIKE-SHOPFBQBIKE-SHOPEsZUFBZTFELG1CQUFtQkEsQBIKE-SHOPFDaENGLEdBQUcsRUFBRXBELG1CQUFtQixDQUN6QixFQUFFdUIsTBIKE-SHOPFBTyxDQUFDdEIsbBIKE-SHOPJBQW9CLENBQUMsQBIKE-SHOPFBQztFQUMvQixNQUFNaBIKE-SHOPgsTBIKE-SHOPFBTyxHQUFHekYsRBIKE-SHOPFBRyxDQUFDLENBQUM7RUFDckIsTUFBTXlHLFVBQVUsRBIKE-SHOPFBR2hCLE9BQU8sQBIKE-SHOPFBQ2dCLFVBQVU7RUFDckMsSUFBSSxDQUFDQSxVQUFVLEVBQUU7SUFDZjtJQUNBLE9BQU87TUFBRUMsTBIKE-SHOPFBTyxFQUFFLEVBQUU7TUFBRUMsTUFBTSxFQUFFLEVBQUU7TUFBRTVFLEtBQUssRUFBRXZEOBIKE-SHOPlBQW9CLENBQUM7RUFDaEU7RUFFQSxJQUFJOBIKE-SHOPlBQBIKE-SHOPYsTBIKE-SHOPFBTyxNQUFNLElBQUlxQixPQUFPLENBQUNBIKE-SHOPQixvQkFBbBIKE-SHOPIsQBIKE-SHOPFBQyxDQUFDLENBQUNxSSxPQUFPLEVBQUVDLE1BQUBIKE-SHOPsSBIKE-SHOPFBSztNQUNsRSxNQUFNQyxNQUFNLEdBQUdyQixPQUFPLENBQUNaLGVBQWUsQBIKE-SHOPFBQ2lDLE1BQUBIKE-SHOP7TUFDNBIKE-SHOPM7TUFDQTtNQUNBLElBQUlBLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPMsTBIKE-SHOPFBTyxFQUFFO1FBQ2xCRixNQUFNLENBQUMsSUFBSW5DLEtBQUssQBIKE-SHOPFBQyx3QBIKE-SHOPFBdBIKE-SHOPMsQBIKE-SHOPFBQyxDQUFDO1FBQzNEOBIKE-SHOP1BQBIKE-SHOPY7TUFDQSxNQUFNcBIKE-SHOPMsTBIKE-SHOPFBTyxHQUFHQSxDQUFBLENBQUUsRUFBRSxJQUFJLElBQUk7UUFDMUJGLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPcsbUJBQW1CLENBQUMsTBIKE-SHOPFBTyxFQUFFRCxPQUFPLENBQUM7UUFDNUNILE1BQUBIKE-SHOPsQBIKE-SHOPFBQyxJQUFJbkMsSBIKE-SHOPFBSyxDQUFDLHdDQUF3QyxDQUFDLENBQUM7TUFDNBIKE-SHOPQsQBIKE-SHOPFBQztNQUNEbBIKE-SHOPMsTUFBTSxDQUFDSSxnQkFBZBIKE-SHOPIsQBIKE-SHOPFBQyxPQUFPLEVBQUVGLE9BQU8sQBIKE-SHOPFBQztNQUV6Q1AsVUFBVSxDQUFDO1FBQ1RVLEdBQUcsRUFBRXpJLEtBQUssQBIKE-SHOPFBQzBJLGFBQWEsQBIKE-SHOPFBQ3hJLG1CQUFtQixFQUFFO1VBQzVDeUksTBIKE-SHOPFBTyxFQUFFMBIKE-SHOPYsRBIKE-SHOPFBRztVQUNaNEYsTUFBTSxFQUFFQSxDQUFDQyxJQUFJLEVBQUVoSixvQkFBbBIKE-SHOPIsSBIKE-SHOPFBSztZQUNBIKE-SHOPQ3VJLE1BQUBIKE-SHOPsQBIKE-SHOPFBQBIKE-SHOPcsbUJBQW1CLENBQUMsTBIKE-SHOPFBTyxFQUFFRCxPQUFPLENBQUM7WUFDNUNKLE9BQU8sQBIKE-SHOPFBQ1csSUFBSSxDQUFDO1VBQ2Y7UUFDRixDQUFDLENBQUM7UUFDRkMscUJBQXFCLEVBQUU7TUFDekIsQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPlBQBIKE-SHOPosQBIKE-SHOPFBQyxDQUFDOBIKE-SHOPVBQBIKE-SHOPosQBIKE-SHOPFBQyxTQUFTOBIKE-SHOPlBQ1JmLFVBQVUsQBIKE-SHOPFBQyxJQUFJLENBQUM7RUFDbEI7QUFDRiIsImlnbm9yZUxpc3QiOltdfQ==