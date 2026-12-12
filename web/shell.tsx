import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as Drawer from '@radix-ui/react-dialog';
import { useStudio } from './api.js';
import { useStore } from './store.js';
import { Menu, useLongPress } from './overlays.js';
import { resolveValue, useToaster } from 'react-hot-toast/headless';
import { Spinner, Badge, CheckIcon, ChevronIcon, IconButton, cx, icons } from './ui.js';
import { ActivityDialog } from './activity.js';
import { Admin } from './admin.js';

import { ChatDialogs, ChatList } from './chat-list.js';
import { Generate } from './generate.js';
import { Library } from './library.js';
import { WorkerToasts, WorkersDialog, WorkersStatus } from './workers.js';
import { navigate, useRoute, type Route } from './router.js';

const wideQuery = '(min-width: 1100px)';
const onWide = (change: () => void) => {
  const media = matchMedia(wideQuery);
  media.addEventListener('change', change);
  return () => media.removeEventListener('change', change);
};
/** Keeps sheets and toasts above the on-screen keyboard. */
function useViewportHeight() {
  useEffect(() => {
    const viewport = visualViewport;
    const update = () =>
      document.documentElement.style.setProperty(
        '--viewport-height',
        `${viewport?.height ?? innerHeight}px`,
      );
    update();
    viewport?.addEventListener('resize', update);
    return () => viewport?.removeEventListener('resize', update);
  }, []);
}

const pages = [
  { page: 'chat', path: '/chat', label: 'Chat', hint: 'Create with an assistant' },
  { page: 'generate', path: '/', label: 'Generate', hint: 'Build a request directly' },
  { page: 'library', path: '/library', label: 'Library', hint: 'Browse your media' },
] as const;

/** Click opens the workspace menu; holding it for 800 ms toggles the alternate mode instead. */
function Brand({ route, go }: { route: Route; go: (path: string) => void }) {
  const alternate = useStore((state) => state.alternate);
  const setAlternate = useStore((state) => state.setAlternate);
  const [open, setOpen] = useState(false);
  const press = useLongPress(800, () => setAlternate(!useStore.getState().alternate));
  const toggle = () => !press.held.current && setOpen((value) => !value);
  const holdKey = (event: React.KeyboardEvent) => event.key === ' ' || event.key === 'Enter';
  const trigger = (
    <button
      type="button"
      aria-label="Seed"
      className="flex h-10 min-w-0 flex-1 select-none items-center gap-2.5 rounded-md px-1.5 text-left transition-colors [-webkit-touch-callout:none] hover:bg-hover"
      {...press.handlers}
      onPointerDown={(event) => {
        event.preventDefault(); // Radix would open the menu on press; we open on release.
        if (event.isPrimary && event.button === 0) press.start(event.clientX, event.clientY);
      }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (!holdKey(event)) return;
        event.preventDefault();
        if (!event.repeat) press.start(0, 0);
      }}
      onKeyUp={(event) => {
        if (!holdKey(event)) return;
        event.preventDefault();
        press.cancel();
        toggle();
      }}
      onClick={toggle}
    >
      <span className="grid size-7 place-items-center rounded-[7px] bg-accent-soft text-accent-ink">
        {icons.seed}
      </span>
      <span className="flex-1 text-[15px] font-semibold tracking-[-0.02em]">seed</span>
      <ChevronIcon className="text-subtle" />
    </button>
  );
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <Menu
        open={open}
        onOpenChange={setOpen}
        trigger={trigger}
        items={pages.map((item) => ({
          label: item.label,
          hint: item.hint,
          checked: route.page === item.page,
          onSelect: () => go(item.path),
        }))}
      />
      {alternate && (
        <IconButton label="Return to Seed" onClick={() => setAlternate(false)}>
          🌶️
        </IconButton>
      )}
    </div>
  );
}

const row =
  'flex w-full items-center gap-2.5 rounded-md px-2.5 text-left transition-colors hover:bg-hover';
function StatusButtons({ onOpen }: { onOpen: () => void }) {
  const studio = useStudio();
  const setActivityOpen = useStore((state) => state.setActivityOpen);
  const activity = studio.data?.activity;
  const count = activity ? activity.active + activity.waiting + activity.needs_attention : null;
  return (
    <div className="grid gap-0.5 border-t border-line p-2">
      <WorkersStatus className={row} onOpen={onOpen} />
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label={`Activity${count === null ? '' : ', ' + count}`}
        className={cx(row, 'h-9')}
        onClick={() => {
          setActivityOpen(true);
          onOpen();
        }}
      >
        <span className="text-muted">{icons.activity}</span>
        <span className="flex-1 font-medium">Activity</span>
        <Badge tone={count ? 'accent' : 'neutral'}>{count ?? '–'}</Badge>
      </button>
    </div>
  );
}

function NavButton(props: {
  label: string;
  icon: React.ReactNode;
  current: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={props.current ? 'page' : undefined}
      onClick={props.onClick}
      className={cx(
        row,
        'h-9',
        props.current ? 'bg-selected font-medium text-fg' : 'text-muted hover:text-fg',
      )}
    >
      <span className={props.current ? 'text-accent-ink' : undefined}>{props.icon}</span>
      {props.label}
    </button>
  );
}

type SidebarProps = {
  route: Route;
  go: (path: string) => void;
  onOpen: () => void;
  drawer: boolean;
};
function Sidebar({ route, go, onOpen, drawer }: SidebarProps) {
  return (
    <div className="flex h-full flex-col bg-panel">
      <div className="flex items-center gap-1 px-2 pb-2 pt-3">
        <Brand route={route} go={go} />
        {drawer && (
          <Drawer.Close asChild>
            <IconButton label="Close sidebar">{icons.close}</IconButton>
          </Drawer.Close>
        )}
      </div>
      <nav aria-label="Workspace" className="grid gap-0.5 px-2">
        {pages.map((item) => (
          <NavButton
            key={item.page}
            label={item.label}
            icon={icons[item.page]}
            current={route.page === item.page}
            onClick={() => go(item.path)}
          />
        ))}
      </nav>
      <ChatList go={go} onOpen={onOpen} />
      <div className="px-2 pb-1">
        <NavButton
          label="Admin"
          icon={icons.admin}
          current={route.page === 'admin'}
          onClick={() => go('/admin')}
        />
      </div>
      <StatusButtons onOpen={onOpen} />
    </div>
  );
}

/** The single toast host. Inverted chips, bottom right; full width above the home bar on phones. */
function Toasts() {
  const { toasts } = useToaster({ duration: 2000, removeDelay: 200 });
  // On phones an open dialog covers them, as before, so they never hide its sticky action bar.
  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-[calc(16px+env(safe-area-inset-bottom))] z-[60] flex flex-col items-center gap-2 sm:left-auto sm:items-end max-sm:[body:has([role=dialog])_&]:z-40">
      {toasts.map((item) => (
        <div
          key={`${item.id}-${item.createdAt}`}
          {...item.ariaProps}
          aria-hidden={!item.visible}
          className={cx(
            'pointer-events-auto flex max-w-sm items-center gap-2.5 rounded-md bg-fg py-2.5 pl-3 pr-4 text-canvas shadow-float transition-opacity duration-200',
            item.visible ? 'animate-pop' : 'opacity-0',
          )}
        >
          {(item.icon != null || item.type === 'success') && (
            <span className="grid size-5 shrink-0 place-items-center rounded-full bg-accent text-on-accent">
              {item.icon ?? <CheckIcon />}
            </span>
          )}
          {item.type === 'error' && !item.icon && (
            <span className="size-2 shrink-0 rounded-full bg-danger-fill" aria-hidden="true" />
          )}
          <span>{resolveValue(item.message, item)}</span>
        </div>
      ))}
    </div>
  );
}

const titles = { generate: 'Generate', chat: 'Chat', library: 'Library', admin: 'Admin' };
export function Shell() {
  const route = useRoute();
  const { data: chatPage } = useQuery({
    queryKey: ['chat-page'],
    queryFn: () => import('./chat.js'),
    enabled: route.page === 'chat',
    staleTime: Infinity,
    throwOnError: true,
  });
  const wide = useSyncExternalStore(onWide, () => matchMedia(wideQuery).matches);
  // Remembers the layout it was opened in, so crossing the breakpoint closes it.
  const [drawerState, setDrawerState] = useState({ open: false, wide });
  const drawer = drawerState.open && drawerState.wide === wide;
  const setDrawer = (open: boolean) => setDrawerState({ open, wide });
  const toggle = useRef<HTMLButtonElement>(null);
  const workersOpen = useStore((state) => state.workers.open);
  const activityOpen = useStore((state) => state.activityOpen);
  useViewportHeight();
  // The studio poll runs here, not in the sidebar, which unmounts in the closed phone drawer.
  useStudio();
  const close = () => setDrawer(false);
  const go = (path: string) => {
    navigate(path);
    close();
  };
  const sidebar = <Sidebar route={route} go={go} onOpen={close} drawer={!wide} />;
  return (
    <div className="flex min-h-dvh">
      {wide ? (
        <aside
          id="app-sidebar"
          aria-label="Sidebar"
          className="sticky top-0 h-dvh w-60 shrink-0 border-r border-line"
        >
          {sidebar}
        </aside>
      ) : (
        <Drawer.Root open={drawer} onOpenChange={setDrawer}>
          <Drawer.Portal>
            <Drawer.Overlay className="fixed inset-0 z-40 animate-fade bg-scrim" />
            <Drawer.Content
              id="app-sidebar"
              aria-describedby={undefined}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                // A chat's Rename or Delete dialog, opened from the drawer, keeps the focus.
                if (!useStore.getState().chatDialog) toggle.current?.focus();
              }}
              className="fixed inset-y-0 left-0 z-40 w-[min(300px,84vw)] animate-slide border-r border-line shadow-float outline-none"
            >
              <Drawer.Title className="sr-only">Sidebar</Drawer.Title>
              {sidebar}
            </Drawer.Content>
          </Drawer.Portal>
        </Drawer.Root>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        {!wide && (
          <header className="sticky top-0 z-30 flex h-13 items-center gap-1.5 border-b border-line bg-canvas/85 px-2 backdrop-blur-md">
            <IconButton
              ref={toggle}
              label="Toggle sidebar"
              aria-expanded={drawer}
              aria-controls="app-sidebar"
              onClick={() => setDrawer(true)}
            >
              {icons.menu}
            </IconButton>
            <span className="font-semibold tracking-[-0.01em]">{titles[route.page]}</span>
          </header>
        )}
        <main className="min-w-0 flex-1">
          {/* Generate stays mounted, hidden, while another page shows. */}
          <Generate active={route.page === 'generate'} />
          {route.page === 'chat' &&
            (chatPage ? <chatPage.Chat chatId={route.chatId} /> : <Spinner label="Loading chat" />)}
          {route.page === 'library' && <Library />}
          {route.page === 'admin' && <Admin section={route.section} />}
        </main>
      </div>
      {workersOpen && <WorkersDialog />}
      {activityOpen && <ActivityDialog />}
      <ChatDialogs />
      <WorkerToasts />
      <Toasts />
    </div>
  );
}
