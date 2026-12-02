import { ADMIN_PATH } from './client';

/**
 * The live usage channel: one server-sent event stream per tab that says "a request finished",
 * shared by every page that shows usage.
 *
 * It rides the gateway's routing event stream, narrowed to `finished` events. A signal carries no
 * record: each reader re-reads with its own filters, so a merged or missed signal never loses a
 * row. The request log is written a moment after the request finishes, so a signal is held briefly
 * before it is passed on.
 */
export type UsageLiveState = 'connecting' | 'live' | 'unavailable';
export type UsageLiveSignal = 'usage';

interface Listener {
  onSignal: (signal: UsageLiveSignal) => void;
  onState?: (state: UsageLiveState) => void;
}

/** How long a finished request's log write is given before readers re-read. */
const LOG_SETTLE_MS = 700;
const RETRY_MS = 5_000;

function createChannel() {
  const listeners = new Set<Listener>();
  let source: EventSource | null = null;
  let state: UsageLiveState = 'connecting';
  let retryTimer: number | undefined;
  let settleTimer: number | undefined;

  const setState = (next: UsageLiveState) => {
    if (state === next) return;
    state = next;
    for (const listener of listeners) listener.onState?.(next);
  };

  const emit = () => {
    if (settleTimer !== undefined) return;
    settleTimer = window.setTimeout(() => {
      settleTimer = undefined;
      for (const listener of listeners) listener.onSignal('usage');
    }, LOG_SETTLE_MS);
  };

  const close = () => {
    source?.close();
    source = null;
    if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const open = () => {
    if (source || typeof EventSource === 'undefined' || document.visibilityState !== 'visible') return;
    const opened = new EventSource(`${ADMIN_PATH}/routing/events?stage=finished`, { withCredentials: true });
    source = opened;
    let isFirst = true;
    opened.addEventListener('open', () => setState('live'));
    opened.addEventListener('message', () => {
      // The stream opens on the most recent events; the first batch says nothing new happened.
      if (isFirst) {
        isFirst = false;
        return;
      }
      emit();
    });
    opened.addEventListener('error', () => {
      if (opened.readyState !== EventSource.CLOSED) return;
      setState('unavailable');
      close();
      retryTimer = window.setTimeout(open, RETRY_MS);
    });
  };

  const onVisibility = () => {
    if (listeners.size === 0) return;
    if (document.visibilityState === 'visible') open();
    else {
      close();
      setState('connecting');
    }
  };

  return {
    subscribe(listener: Listener) {
      listeners.add(listener);
      listener.onState?.(state);
      if (listeners.size === 1) {
        document.addEventListener('visibilitychange', onVisibility);
        open();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          document.removeEventListener('visibilitychange', onVisibility);
          close();
          setState('connecting');
        }
      };
    },
    getState: () => state,
  };
}

let sharedChannel: ReturnType<typeof createChannel> | null = null;

/** The tab's one channel, created on first use. */
export function usageLiveChannel() {
  if (!sharedChannel) sharedChannel = createChannel();
  return sharedChannel;
}

/**
 * Decides, for one reader, when a signal or a fallback tick turns into a read: a signal during a
 * read is held and read once after it; a fallback tick reads only while no stream is open.
 */
export function createLiveReadPolicy() {
  let isPending = false;
  return {
    onSignal(isBusy: boolean): boolean {
      if (isBusy) {
        isPending = true;
        return false;
      }
      isPending = false;
      return true;
    },
    onSettled(isBusy: boolean): boolean {
      if (!isPending || isBusy) return false;
      isPending = false;
      return true;
    },
    onTick({ isLive, isVisible, isBusy }: { isLive: boolean; isVisible: boolean; isBusy: boolean }): boolean {
      return !isLive && isVisible && !isBusy;
    },
    reset() {
      isPending = false;
    },
  };
}
