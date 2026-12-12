import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import * as Primitive from '@radix-ui/react-dialog';
import * as Dropdown from '@radix-ui/react-dropdown-menu';
import * as Context from '@radix-ui/react-context-menu';
import * as RadixPopover from '@radix-ui/react-popover';
import { Button, CheckIcon, CloseIcon, IconButton, cx } from './ui.js';

const sizes = { sm: 'max-w-[420px]', md: 'sm:max-w-[560px]', lg: 'sm:max-w-[760px]' };
type DialogProps = {
  title: string;
  description?: React.ReactNode;
  /** Escape and the close button. Outside clicks never close a dialog. */
  onClose: () => void;
  afterClose?: () => void;
  children: React.ReactNode;
  headerAction?: React.ReactNode;
  footer?: React.ReactNode;
  /** Full-screen sheet on phones (default), or a small centred card everywhere. */
  sheet?: boolean | 'bottom';
  size?: keyof typeof sizes;
  role?: 'dialog' | 'alertdialog';
  /** The close button's name. Defaults to "Close <title>". */
  closeLabel?: string;
};
/** Which edges of a dialog body have more content scrolled out of view beyond them. A sticky
 *  action bar already marks the bottom edge. */
const edges = (body: HTMLElement) => ({
  top: body.scrollTop > 1,
  bottom:
    body.scrollTop + body.clientHeight < body.scrollHeight - 1 && !body.querySelector('.sticky'),
});
const fadeMask = (top: boolean, bottom: boolean) =>
  top || bottom
    ? `linear-gradient(transparent, #000 ${top ? 24 : 0}px, #000 calc(100% - ${bottom ? 24 : 0}px), transparent)`
    : undefined;
/** Fades the body's top and bottom edges while it scrolls. */
function useScrollFade() {
  const [fade, setFade] = useState({ top: false, bottom: false });
  const measure = useCallback((body: HTMLElement) => {
    const next = edges(body);
    setFade((old) => (old.top === next.top && old.bottom === next.bottom ? old : next));
  }, []);
  const ref = useCallback(
    (body: HTMLDivElement | null) => {
      if (!body?.firstElementChild) return undefined;
      const observer = new ResizeObserver(() => measure(body));
      observer.observe(body);
      observer.observe(body.firstElementChild);
      return () => observer.disconnect();
    },
    [measure],
  );
  return {
    ref,
    style: { maskImage: fadeMask(fade.top, fade.bottom) },
    onScroll: (event: React.UIEvent<HTMLElement>) => measure(event.currentTarget),
  };
}

/** Open while mounted; focus returns to whatever was focused when it opened. */
export function Dialog({ title, description, onClose, children, footer, ...options }: DialogProps) {
  const { sheet = true, size = 'md', role = 'dialog', closeLabel = `Close ${title}` } = options;
  const [opener] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const descriptionId = useId();
  const fade = useScrollFade();
  return (
    <Primitive.Root open onOpenChange={(open) => !open && onClose()}>
      <Primitive.Portal>
        <Primitive.Overlay className="fixed inset-0 z-50 animate-fade bg-scrim" />
        <Primitive.Content
          role={role}
          aria-describedby={description ? descriptionId : undefined}
          onInteractOutside={(event) => event.preventDefault()}
          onOpenAutoFocus={(event) => {
            // Focus the dialog itself so screen readers start at the title and no tooltip pops.
            event.preventDefault();
            if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (opener?.isConnected) opener.focus();
            options.afterClose?.();
          }}
          className={cx(
            'fixed z-50 flex animate-pop flex-col bg-surface text-fg outline-none',
            sizes[size],
            'sm:left-1/2 sm:top-1/2 sm:max-h-[min(88dvh,880px)] sm:w-[calc(100vw-48px)] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-lg sm:border sm:border-line sm:shadow-float',
            sheet === 'bottom'
              ? 'inset-x-0 bottom-0 sm:bottom-auto max-h-[85dvh] rounded-t-lg border-t border-line'
              : sheet
                ? 'inset-0 h-[var(--viewport-height,100dvh)] sm:inset-auto sm:h-auto'
                : 'left-1/2 top-1/2 w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-line shadow-float',
          )}
        >
          <header className="flex items-baseline gap-3 px-5 pb-3 pt-4">
            <div className="min-w-0 flex-1">
              <Primitive.Title className="text-lg font-semibold tracking-[-0.01em]">
                {title}
              </Primitive.Title>
              {description && (
                <Primitive.Description id={descriptionId} className="mt-1 text-sm text-muted">
                  {description}
                </Primitive.Description>
              )}
            </div>
            {options.headerAction}
            {sheet && (
              <IconButton
                label={closeLabel}
                className={options.headerAction ? '-mr-2 self-center' : '-mr-2 -mt-1 self-start'}
                onClick={onClose}
              >
                <CloseIcon />
              </IconButton>
            )}
          </header>
          <div {...fade} className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
            <div>{children}</div>
          </div>
          {footer && (
            <footer className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">
              {footer}
            </footer>
          )}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

/** Escape closes only this dialog, and nothing closes it while the action runs. */
export function Confirm(props: {
  title: string;
  description?: string;
  action: string;
  /** A field to fill in first, such as a new name. */
  children?: React.ReactNode;
  disabled?: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
  tone?: 'danger' | 'primary';
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  async function confirm() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await props.onConfirm();
      props.onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Something went wrong. Try again.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={props.title}
      description={props.description}
      role="alertdialog"
      sheet={false}
      size="sm"
      onClose={() => !pending.current && props.onClose()}
      footer={
        <>
          <Button disabled={busy} onClick={props.onClose}>
            Cancel
          </Button>
          <Button
            variant={props.tone ?? 'danger'}
            disabled={busy || props.disabled}
            onClick={() => void confirm()}
          >
            {busy ? 'Working…' : props.action}
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        {props.children}
        {error && (
          <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

export type MenuEntry = {
  label: string;
  hint?: string;
  onSelect: () => void;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
};
type MenuItem = typeof Dropdown.Item;
const floating =
  'z-50 min-w-48 animate-pop rounded-md border border-line bg-surface p-1 text-fg shadow-float outline-none';
function menuItems(entries: MenuEntry[], Item: MenuItem) {
  return entries.map((entry) => (
    <Item
      key={entry.label}
      disabled={entry.disabled}
      onSelect={entry.onSelect}
      className={cx(
        'flex cursor-default select-none items-center gap-3 rounded-sm px-2.5 py-1.5 outline-none data-[disabled]:opacity-45 data-[highlighted]:bg-hover',
        entry.danger && 'text-danger',
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span>{entry.label}</span>
        {entry.hint && <span className="text-sm text-subtle">{entry.hint}</span>}
      </span>
      {entry.checked && (
        <span className="text-accent-ink">
          <CheckIcon />
        </span>
      )}
    </Item>
  ));
}

export function Menu(props: {
  dark?: boolean;
  trigger: React.ReactElement;
  items: MenuEntry[];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  align?: 'start' | 'end';
}) {
  return (
    <Dropdown.Root modal={false} open={props.open} onOpenChange={props.onOpenChange}>
      <Dropdown.Trigger asChild>{props.trigger}</Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content
          style={props.dark ? { colorScheme: 'dark' } : undefined}
          align={props.align ?? 'start'}
          sideOffset={6}
          className={cx(floating, props.dark && 'viewer-menu')}
        >
          {menuItems(props.items, Dropdown.Item)}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

/** A press held for `delay` ms. `held` stays true until the next press so the click is skipped. */
export function useLongPress(delay: number, onLongPress: (x: number, y: number) => void) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const origin = useRef({ x: 0, y: 0 });
  const held = useRef(false);
  const cancel = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const start = (x: number, y: number) => {
    cancel();
    held.current = false;
    origin.current = { x, y };
    timer.current = setTimeout(() => {
      timer.current = undefined;
      held.current = true;
      onLongPress(x, y);
    }, delay);
  };
  const handlers = {
    onPointerMove: (event: React.PointerEvent) => {
      const moved = Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y);
      if (moved > 10) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onBlur: cancel,
    onClickCapture: (event: React.MouseEvent) => {
      if (!held.current) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
  const reset = () => {
    held.current = false;
  };
  return { start, cancel, reset, held, handlers };
}

/** Right click, a touch long-press, the ContextMenu key or Shift+F10 open the menu. */
export function ContextMenu(props: {
  items: MenuEntry[];
  children: React.ReactElement;
  delay?: number;
}) {
  const trigger = useRef<HTMLSpanElement>(null);
  const touching = useRef(false);
  const open = (clientX: number, clientY: number) =>
    trigger.current?.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY }),
    );
  const press = useLongPress(props.delay ?? 550, open);
  const release = () => {
    touching.current = false;
    press.cancel();
  };
  return (
    <Context.Root modal={false}>
      <Context.Trigger
        asChild
        ref={trigger}
        className="pointer-coarse:select-none [-webkit-touch-callout:none]"
        {...press.handlers}
        onPointerUp={release}
        onPointerCancel={release}
        onPointerDown={(event) => {
          press.reset();
          if (event.pointerType === 'mouse') return;
          // Our timer replaces Radix's fixed one, so the delay is configurable.
          event.preventDefault();
          touching.current = true;
          press.start(event.clientX, event.clientY);
        }}
        onContextMenu={(event) => {
          // The browser's own touch long-press: wait for ours instead.
          if (touching.current && event.nativeEvent.isTrusted) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
          event.preventDefault();
          const box = event.currentTarget.getBoundingClientRect();
          open(box.left + 12, box.bottom);
        }}
      >
        {props.children}
      </Context.Trigger>
      <Context.Portal>
        <Context.Content className={floating}>
          {menuItems(props.items, Context.Item)}
        </Context.Content>
      </Context.Portal>
    </Context.Root>
  );
}

/** `hover`: a mouse pointing at the trigger also shows it, and a click then keeps it open. */
export function Popover(props: {
  trigger: React.ReactElement;
  children: React.ReactNode;
  label?: string;
  align?: 'start' | 'center' | 'end';
  hover?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const pinned = useRef(false);
  const content = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const point = (on: boolean) => (event: React.PointerEvent) => {
    if (!props.hover || event.pointerType !== 'mouse' || pinned.current) return;
    clearTimeout(timer.current);
    if (on) setOpen(true);
    else timer.current = setTimeout(() => setOpen(false), 150);
  };
  const change = (next: boolean) => {
    if (next) pinned.current = true;
    setOpen(next);
  };
  return (
    <RadixPopover.Root open={open} onOpenChange={change}>
      <RadixPopover.Trigger
        ref={trigger}
        asChild
        onPointerEnter={point(true)}
        onPointerLeave={point(false)}
        onClick={(event) => {
          if (!open || pinned.current) return;
          event.preventDefault(); // Shown by hover: the click keeps it and takes focus into it.
          pinned.current = true;
          content.current?.focus();
        }}
      >
        {props.trigger}
      </RadixPopover.Trigger>
      <RadixPopover.Portal>
        <RadixPopover.Content
          ref={content}
          aria-label={props.label}
          align={props.align ?? 'center'}
          sideOffset={6}
          onPointerEnter={point(true)}
          onPointerLeave={point(false)}
          onOpenAutoFocus={(event) => pinned.current || event.preventDefault()}
          onCloseAutoFocus={(event) => {
            // Hover never moved focus. When pinned, return it to the trigger by hand: Radix
            // skips that once the trigger was clicked while hover had the popover open.
            event.preventDefault();
            if (pinned.current) trigger.current?.focus();
            pinned.current = false;
          }}
          className={cx(floating, 'w-72 p-3 text-sm')}
        >
          {props.children}
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  );
}
