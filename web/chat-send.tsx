import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { isOpen, type ChatDetails, type QueueEdit } from '../shared/contracts/chat.js';
import { ApiError, errorText } from './api.js';
import { useChatActions, type useConnection } from './chat-api.js';
import { requestToken } from './chat-cards.js';
import type { Branch } from './chat-request.js';
import { mentionPattern, workflowIn } from './chat-timeline.js';
import type { Inputs } from './input-panel.js';
import { useMode } from './store.js';
import { Confirm } from './overlays.js';
import { Button, ChevronIcon, IconButton, Spinner, icons, toast } from './ui.js';

// Chat's sending and scrolling: posting a message with everything attached to it, and keeping
// the newest content in view.

type Send = { state: 'compose' | 'uploading' | 'sending' | 'failed'; error?: string };

const toEnd = (behavior: ScrollBehavior = 'auto') =>
  scrollTo({ top: document.documentElement.scrollHeight, behavior });
const isTextInput = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
/** Keeps the newest content in view as it changes or grows. Scrolling, wheeling, dragging or
 *  paging up pauses that; reaching the bottom or sending resumes it. */
export function useFollow(content: RefObject<HTMLElement | null>, signature: string) {
  const following = useRef(true);
  const [show, setShow] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    let last = { top: scrollY, height: root.scrollHeight };
    let reveal: number | undefined;
    let touch: number | undefined;
    const pause = () => void (following.current = false);
    const scroll = () => {
      const height = root.scrollHeight;
      if (innerHeight + scrollY >= height - 5) following.current = true;
      else if (scrollY < last.top && height === last.height) pause();
      if (following.current) {
        clearTimeout(reveal);
        reveal = undefined;
        setShow(false);
      } else reveal ??= window.setTimeout(() => setShow(!following.current), 150);
      last = { top: scrollY, height };
    };
    const wheel = (event: WheelEvent) => event.deltaY < 0 && pause();
    const start = (event: TouchEvent) => void (touch = event.touches[0]?.clientY);
    const drag = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (y !== undefined && touch !== undefined && y > touch) pause();
      touch = y;
    };
    const key = (event: KeyboardEvent) => {
      const up = ['ArrowUp', 'PageUp', 'Home'].includes(event.key);
      if ((up || (event.key === ' ' && event.shiftKey)) && !isTextInput(event.target)) pause();
    };
    const observer = new ResizeObserver(() => {
      if (following.current) toEnd();
    });
    if (content.current) observer.observe(content.current);
    const listening = new AbortController();
    const passive = { passive: true, signal: listening.signal };
    addEventListener('scroll', scroll, passive);
    addEventListener('resize', scroll, passive);
    addEventListener('wheel', wheel, passive);
    addEventListener('touchstart', start, passive);
    addEventListener('touchmove', drag, passive);
    addEventListener('keydown', key, { signal: listening.signal });
    return () => {
      clearTimeout(reveal);
      observer.disconnect();
      listening.abort();
    };
  }, [content]);
  useLayoutEffect(() => {
    if (signature && following.current) toEnd();
  }, [signature]);
  function resume(smooth = false) {
    following.current = true;
    setShow(false);
    toEnd(smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto');
  }
  const button = show && (
    <div className="pointer-events-none absolute inset-x-0 bottom-full flex justify-center pb-2">
      <IconButton
        label="Scroll to bottom"
        variant="secondary"
        className="pointer-events-auto size-11! animate-fade rounded-full! shadow-float"
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => resume(true)}
      >
        <ChevronIcon className="size-5" />
      </IconButton>
    </div>
  );
  return { button, resume };
}

/** Send: upload deferred files, create the chat on first send (or propose the branch draft,
 *  which creates it when needed, and mention its request), apply its settings, then post the
 *  message with its mentions and files. compose → uploading → sending → sent or failed. */
export function useSend(
  chat: ChatDetails | undefined,
  inputs: Inputs,
  done: (id: string | undefined, failed?: boolean) => void,
  lost: () => void,
  text: string,
  editing?: QueueEdit,
) {
  const mode = useMode();
  const actions = useChatActions();
  const [stopping, setStopping] = useState(false);
  const [send, setSend] = useState<Send>({ state: 'compose' });
  const empty = !text.trim();
  const thinking = chat?.activity === 'thinking';
  const resume = !editing && empty && !thinking && !!chat?.queued?.length;
  async function submit(
    reasoning: boolean,
    branch: Branch | undefined,
    binding: (token: string) => { input_id?: string; channel?: 'audio' },
  ) {
    let created: ChatDetails | undefined;
    try {
      if (chat && resume) {
        setSend({ state: 'sending' });
        await actions.sendQueued(chat.id);
        setSend({ state: 'compose' });
        return;
      }
      setSend({ state: 'uploading' });
      let message = text.trim();
      const references = inputs.items.length ? await inputs.commit() : [];
      for (const { id, asset_id } of references)
        message = message.replaceAll(`(asset:${id})`, `(asset:${asset_id})`);
      setSend({ state: 'sending' });
      let current = chat;
      if (branch) {
        current = created = await actions.branch(
          branch.jobs.map((job) => job.id),
          branch.fresh,
        );
        const card = current.groups.find(isOpen)?.cards.at(-1);
        if (card) message = `${requestToken(current, card.id)} ${message}`;
      }
      current ??= created = await actions.create(mode);
      if (current.reasoning !== reasoning)
        current = await actions.settings(current.id, { reasoning });
      const found = [...message.matchAll(new RegExp(mentionPattern, 'g'))];
      const bindings = [
        ...new Map(
          found.map(([token, , id = '']) => [token, { token, asset_id: id, ...binding(token) }]),
        ).values(),
      ];
      const result = await actions.send(current.id, {
        edit: editing && { id: editing.id, token: editing.token },
        text: message,
        assets: [...new Set([...references, ...bindings].map((item) => item.asset_id))],
        mention_bindings: bindings,
        workflow: workflowIn(message),
      });
      setSend({ state: 'compose' });
      if (result) done(current.id);
    } catch (error) {
      setSend({ state: 'failed', error: errorText(error) });
      if (error instanceof ApiError && error.status === 0) lost();
      if (created) toast.error(errorText(error));
      if (!editing && !resume) done(created?.id, true);
    }
  }
  async function stop() {
    if (!chat) return;
    setStopping(true);
    try {
      await actions.stop(chat.id);
    } catch (failure) {
      toast.error(errorText(failure));
    } finally {
      setStopping(false);
    }
  }
  return {
    ...send,
    replyId: thinking ? chat.messages.at(-1)?.id : undefined,
    stop: thinking && empty && !editing ? stop : undefined,
    stopping,
    label: editing ? 'Update' : resume ? 'Resume' : thinking ? 'Steer' : 'Send',
    hasContent: !empty || resume,
    busy: send.state === 'uploading' || send.state === 'sending',
    submit,
  } as const;
}

/** Where the message stands, and Stop, Reconnect or Send. */
export function Actions(props: {
  connection: ReturnType<typeof useConnection>;
  send: ReturnType<typeof useSend>;
  error?: string;
  ready: boolean;
  children: React.ReactNode;
}) {
  const { connection, send } = props;
  const { stopping, stop, label } = send;
  const [confirming, setConfirming] = useState<string>();
  const glyph = { Update: icons.check, Resume: icons.play, Steer: icons.steer, Send: icons.send };
  const circle =
    'size-9! rounded-full! transition-transform! enabled:hover:scale-105 border-transparent bg-clip-padding pointer-coarse:-m-1 pointer-coarse:border-4 [&_svg]:size-5';
  const lost = connection.state === 'reconnecting' ? '⟳ Reconnecting…' : '● Can’t reach Seed';
  const progress = send.state === 'uploading' ? 'Uploading…' : 'Sending…';
  const note = connection.state !== 'online' ? lost : send.busy && progress;
  return (
    <div className="flex items-center gap-2 pb-2 pl-12 pr-2">
      <span role="status" className="min-w-0 flex-1 truncate text-sm text-danger">
        {note ? (
          <span className="text-muted">{note}</span>
        ) : (
          props.error && `Couldn’t send. ${props.error}`
        )}
      </span>
      {props.children}
      {confirming && confirming === send.replyId && stop && !stopping && (
        <Confirm
          title="Stop this reply?"
          description="Requests it already prepared stay for you to review."
          action="Stop"
          onConfirm={stop}
          onClose={() => setConfirming(undefined)}
        />
      )}
      {(stop || stopping) && !send.busy ? (
        <IconButton
          key="stop" // Not reused for Resume, which would then take the dialog's returned focus.
          label={stopping ? 'Stopping…' : 'Stop'}
          disabled={stopping}
          className={circle}
          variant="danger"
          onClick={() => setConfirming(send.replyId)}
        >
          {stopping ? <Spinner /> : icons.stop}
        </IconButton>
      ) : connection.state === 'offline' ? (
        <Button onClick={connection.reconnect}>Reconnect</Button>
      ) : (
        <IconButton
          label={send.busy ? progress : label}
          type="submit"
          variant="primary"
          disabled={!props.ready}
          className={circle + ' disabled:bg-fg/12! disabled:text-muted!'}
        >
          {send.busy ? <Spinner /> : glyph[label]}
        </IconButton>
      )}
    </div>
  );
}
