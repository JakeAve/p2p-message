import {
  base64urlToBytes,
  bytesToBase64url,
  derivePathToken,
  generateFragmentSecret,
} from "./crypto.ts";
import { FileRejectedError, SendUnavailableError, Session } from "./session.ts";
import {
  buildShareLink,
  fragmentMatchesPath,
  parseRoute,
} from "./ui/routing.ts";
import { type CreateOptions, renderCreateView } from "./ui/create-view.ts";
import { renderShareView, type ShareView } from "./ui/share-view.ts";
import { renderChatView } from "./ui/chat-view.ts";
import { renderScreen } from "./ui/error-view.ts";
import {
  INVALID_LINK_SCREEN,
  NOT_FOUND_SCREEN,
  screenForEndReason,
} from "./ui/screens.ts";
import { initTheme } from "./ui/themes.ts";
import { initViewportHeight } from "./ui/viewport.ts";
import { renderSettings } from "./ui/settings-dialog.ts";
import { TypingSender, TypingTracker } from "./ui/typing.ts";
import { realTimers } from "./webrtc-client.ts";
import { WIRE_VERSION } from "../shared/wire.ts";

const root = document.getElementById("app") as HTMLElement;
const signalingUrl = `${
  location.protocol === "https:" ? "wss:" : "ws:"
}//${location.host}/ws?wire=${WIRE_VERSION}`;

/** Wire a started-or-starting Session to the chat UI. */
function runSession(
  session: Session,
  route: { pathToken: string; fragment: string },
  share?: { link: string; inviteWindowMs: number },
): void {
  const typingSender = new TypingSender(
    realTimers,
    (active) => session.sendTyping(active),
  );
  const chat = renderChatView(root, {
    onSend: async (text) => {
      try {
        const id = await session.sendChat(text);
        chat.addMessage({ id, text, direction: "sent", timestamp: Date.now() });
      } catch (error) {
        if (error instanceof SendUnavailableError) {
          // Void behavior (spec §5): never queued, never retried.
          chat.addSystemNote(
            "Message not sent — the other person is unreachable right now.",
          );
        } else {
          throw error;
        }
      }
    },
    onSendFiles: (files) => sendFiles(files),
    onCancelAttachment: (id) => session.cancelFile(id),
    onRetryAttachment: (id) => retryFile(id),
    onTyping: (nonEmpty) => typingSender.update(nonEmpty),
    onEnd: () => session.end(),
  });
  // Sender-side File handles, kept for Retry (spec §3: resend from scratch).
  // Pruned once a transfer resolves for good: on file-delivered (success),
  // and on file-failed when canRetry is false (see that case below — the
  // entry must survive if Retry is still offered, since retryFile() reads
  // it later).
  const sentFiles = new Map<string, File>();
  const sendFiles = (files: File[]) => {
    for (const file of files) sendOneFile(file);
  };
  const sendOneFile = (file: File) => {
    try {
      const id = session.sendFile(file);
      sentFiles.set(id, file);
      chat.addAttachment({
        id,
        name: file.name,
        size: file.size,
        mime: file.type || "application/octet-stream",
        direction: "sent",
      });
    } catch (error) {
      if (error instanceof FileRejectedError) {
        chat.addSystemNote(
          error.reason === "too-large"
            ? `"${file.name}" is larger than 50 MB and wasn't sent.`
            : `"${file.name}" is empty and wasn't sent.`,
        );
      } else if (error instanceof SendUnavailableError) {
        chat.addSystemNote(
          "File not sent — the other person is unreachable right now.",
        );
      } else {
        throw error;
      }
    }
  };
  const retryFile = (id: string) => {
    const file = sentFiles.get(id);
    if (!file) return;
    sentFiles.delete(id);
    chat.removeAttachment(id);
    sendOneFile(file);
  };
  const peerTyping = new TypingTracker(
    realTimers,
    (visible) => chat.setPeerTyping(visible),
  );
  // Test hook only: initial data-status, before the first C5 status event.
  chat.setStatusAttr(session.status);

  // Creator: share overlay on top of the (empty) chat until the peer joins.
  let shareView: ShareView | null = share ? renderShareView(root, share) : null;
  let hadSecure = false;
  // The creator's address bar becomes the share link only once the server
  // has made the room, so a reload after a rejected create (e.g.
  // client-outdated) starts over at "/" instead of joining a room that
  // never existed.
  let addressBarSet = !share;

  // Background tabs throttle timers; retry a parked rejoin the moment the
  // tab is visible again (leave-the-page invites).
  const onVisibility = () => {
    if (document.visibilityState === "visible") session.wake();
  };
  document.addEventListener("visibilitychange", onVisibility);

  session.on((event) => {
    switch (event.type) {
      case "status":
        if (event.status !== "secure") peerTyping.hide();
        chat.setStatusAttr(event.status);
        if (!addressBarSet && event.status === "waiting-for-peer") {
          history.replaceState(null, "", share!.link);
          addressBarSet = true;
        }
        if (
          shareView &&
          (event.status === "securing" || event.status === "secure")
        ) {
          shareView.destroy();
          shareView = null;
        }
        if (event.status === "securing") {
          chat.setStatus({ kind: "securing" });
          chat.setComposerEnabled(false);
        }
        if (event.status === "waiting-for-peer") {
          chat.setStatus({ kind: "waiting" });
          chat.setComposerEnabled(false);
        }
        break;
      case "secure":
        chat.setSafetyCode(event.safetyCode);
        chat.setStatus({ kind: "secure" });
        chat.setComposerEnabled(true);
        if (hadSecure) {
          // Spec §8.3: the code changes on every rekey — say so.
          chat.addSystemNote(
            "Reconnected. The safety code has changed — compare it again before sharing anything sensitive.",
          );
        }
        hadSecure = true;
        break;
      case "chat":
        peerTyping.hide(); // their message replaces the dots
        chat.addMessage({
          id: event.id,
          text: event.text,
          direction: "received",
          timestamp: event.timestamp,
        });
        break;
      case "delivered":
        chat.setDelivered(event.id);
        break;
      case "peer-typing":
        peerTyping.signal(event.active);
        break;
      case "peer-identity":
        chat.setPeerName(event.displayName);
        break;
      case "grace-countdown":
        chat.setStatus({
          kind: "reconnecting",
          msRemaining: event.msRemaining,
        });
        chat.setComposerEnabled(false);
        break;
      case "recovery-token": {
        // Silently keep the address bar (and, while still shown, the share
        // overlay's link/QR) in sync with the latest signed room-recovery
        // capability — belt-and-suspenders for a full reload, on top of the
        // in-memory Session already presenting it on same-tab rejoin.
        const patched = buildShareLink(
          location.origin,
          route.pathToken,
          route.fragment,
          event.token,
        );
        history.replaceState(null, "", patched);
        addressBarSet = true;
        shareView?.updateLink(patched);
        break;
      }
      case "file-incoming":
        chat.addAttachment({
          id: event.id,
          name: event.name,
          size: event.size,
          mime: event.mime,
          direction: "received",
        });
        break;
      case "file-progress":
        chat.setAttachmentProgress(event.id, event.bytesDone, event.bytesTotal);
        break;
      case "file-complete":
        chat.completeAttachment(event.id, event.blob);
        break;
      case "file-failed": {
        const message = event.reason === "cancelled"
          ? "Transfer cancelled"
          : event.reason === "disconnected"
          ? "Transfer interrupted"
          : "Transfer failed";
        const canRetry = event.direction === "send" && sentFiles.has(event.id);
        chat.failAttachment(event.id, { message, canRetry });
        // The transfer is resolved for good now. If Retry is still on offer,
        // retryFile() needs the File handle later, so it must stay; otherwise
        // (received-side failures, or a send failure with no handle) there's
        // nothing left to keep it for.
        if (!canRetry) sentFiles.delete(event.id);
        break;
      }
      case "file-delivered": {
        const file = sentFiles.get(event.id);
        if (file) chat.completeAttachment(event.id, file);
        sentFiles.delete(event.id);
        chat.setDelivered(event.id);
        break;
      }
      case "ended":
        document.removeEventListener("visibilitychange", onVisibility);
        shareView?.destroy();
        shareView = null;
        chat.destroy();
        renderScreen(root, screenForEndReason(event.reason), {
          testHook: "ended-screen",
        });
        break;
    }
  });
}

async function startCreator(opts: CreateOptions): Promise<void> {
  // Spec §2: both secrets are generated client-side; the fragment never
  // leaves the browser.
  const fragmentSecret = generateFragmentSecret();
  const fragment = bytesToBase64url(fragmentSecret);
  const pathToken = await derivePathToken(fragmentSecret);
  // runSession writes this to the address bar once the room exists, so a
  // reload/crash after that can rejoin via the same recovery path a joiner
  // uses; the "recovery-token" handler adds the token when it arrives.
  const link = buildShareLink(location.origin, pathToken, fragment);

  const session = new Session({
    role: "creator",
    fragmentSecret,
    signalingUrl,
    displayName: opts.displayName,
    inviteWindowMs: opts.inviteWindowMs,
    graceDurationMs: opts.graceDurationMs,
  });
  runSession(session, { pathToken, fragment }, {
    link,
    inviteWindowMs: opts.inviteWindowMs,
  });
  await session.start();
}

async function startJoiner(
  pathToken: string,
  fragment: string,
  recoveryToken?: string,
): Promise<void> {
  // Spec §2: refuse before ANY network traffic if the fragment doesn't
  // re-derive the path token (catches mangled copy/paste).
  if (!(await fragmentMatchesPath(fragment, pathToken))) {
    renderScreen(root, INVALID_LINK_SCREEN);
    return;
  }
  const session = new Session({
    role: "joiner",
    fragmentSecret: base64urlToBytes(fragment),
    signalingUrl,
    recoveryToken,
  });
  runSession(session, { pathToken, fragment });
  await session.start();
}

async function main(): Promise<void> {
  initTheme();
  initViewportHeight();
  renderSettings(document.body);
  const route = parseRoute(location.pathname, location.hash, location.search);
  switch (route.view) {
    case "create":
      renderCreateView(root, {
        onCreate: (opts) => {
          startCreator(opts).catch((error) => console.error(error));
        },
      });
      break;
    case "join":
      await startJoiner(route.pathToken, route.fragment, route.recoveryToken);
      break;
    case "invalid-link":
      renderScreen(root, INVALID_LINK_SCREEN);
      break;
    case "not-found":
      renderScreen(root, NOT_FOUND_SCREEN);
      break;
  }
}

main().catch((error) => console.error(error));
