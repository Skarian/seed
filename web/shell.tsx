import React, { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import * as Drawer from '@radix-ui/react-dialog';
import { useStudio } from './api.js';
import { reopenDrawer, useStore } from './store.js';
import { useLongPress } from './long-press.js';
import { resolveValue, useToaster } from 'react-hot-toast/headless';
import { useMediaQuery, Spinner, Badge, CheckIcon, IconButton, cx, icons } from './ui.js';
import { ActivityDialog } from './activity.js';
import { Admin } from './admin.js';

import { ChatDialogs, ChatList } from './chat-list.js';
import { Generate } from './generate.js';
import { workflowIds, type WorkflowId } from '../shared/studio.js';
import { workflowNames } from './format.js';

import { Library, LibraryNav } from './library.js';
import { WorkerToasts, WorkersDialog, WorkersStatus } from './workers.js';
import { navigate, useHistoryEntry, useRoute, type Route } from './router.js';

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
  { page: 'chat', path: '/chat', label: 'Chat' },
  { page: 'generate', path: '/', label: 'Generate' },
  { page: 'library', path: '/library', label: 'Library' },
] as const;

function Brand() {
  const alternate = useStore((state) => state.alternate);
  const setAlternate = useStore((state) => state.setAlternate);
  const press = useLongPress(800, () => setAlternate(!useStore.getState().alternate));
  const holdKey = (event: React.KeyboardEvent) => event.key === ' ' || event.key === 'Enter';
  // A key released after the switch reloads the page was not pressed on this page.
  const keyDown = useRef(false);
  return (
    <button
      type="button"
      aria-label="Seed"
      className="flex h-10 min-w-0 flex-1 select-none items-center gap-2.5 rounded-md px-1.5 text-left transition-colors [-webkit-touch-callout:none] hover:bg-hover"
      {...press.handlers}
      onPointerDown={(event) => {
        if (event.isPrimary && event.button === 0) press.start(event.clientX, event.clientY);
      }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (!holdKey(event)) return;
        event.preventDefault();
        if (event.repeat) return;
        keyDown.current = true;
        press.start(0, 0);
      }}
      onKeyUp={(event) => {
        if (!holdKey(event) || !keyDown.current) return;
        event.preventDefault();
        keyDown.current = false;
        press.cancel();
        if (!press.held.current) navigate('/');
      }}
      onClick={() => navigate('/')}
    >
      <span className="grid size-7 place-items-center rounded-[7px] bg-accent-soft text-accent-ink">
        {alternate ? '🌶️' : icons.seed}
      </span>
      <span className="flex-1 font-semibold tracking-[-0.02em]">seed</span>
    </button>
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
        <Badge>{count ?? '–'}</Badge>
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
      <span
        className={cx(
          'grid size-[18px] shrink-0 place-items-center [&_svg]:size-full',
          props.current && 'text-accent-ink',
        )}
      >
        {props.icon}
      </span>
      {props.label}
    </button>
  );
}

type SidebarProps = {
  route: Route;
  onOpen: () => void;
  workflow: WorkflowId;
  setWorkflow: (id: WorkflowId) => void;
  drawer: boolean;
};
function Sidebar({ route, onOpen, drawer, workflow, setWorkflow }: SidebarProps) {
  const navigateAndClose = (path: string) => {
    navigate(path);
    onOpen();
  };
  return (
    <div className="flex h-full flex-col bg-panel">
      <div className="flex items-center gap-1 px-2 pb-2 pt-3">
        <Brand />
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
            onClick={() => navigate(item.path)}
          />
        ))}
      </nav>
      {route.page === 'chat' ? (
        <ChatList go={navigateAndClose} onOpen={onOpen} />
      ) : (
        <div className="mt-3 min-h-0 flex-1 overflow-y-auto border-t border-line p-2">
          {route.page === 'library' ? (
            <LibraryNav close={onOpen} />
          ) : (
            route.page === 'generate' &&
            workflowIds.map((id) => (
              <NavButton
                key={id}
                label={workflowNames[id]}
                icon={
                  {
                    'text-to-image': icons.generate,
                    'image-to-image': icons.edit,
                    'text-to-video': icons.play,
                    'reference-to-video': icons.layers,
                  }[id]
                }
                current={workflow === id}
                onClick={() => {
                  setWorkflow(id);
                  onOpen();
                }}
              />
            ))
          )}
        </div>
      )}
      <div className="px-2 pb-1">
        <NavButton
          label="Admin"
          icon={icons.admin}
          current={route.page === 'admin'}
          onClick={() => navigateAndClose('/admin')}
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
          {item.icon ??
            (item.type === 'success' && (
              <span className="grid size-5 shrink-0 place-items-center rounded-full bg-accent text-on-accent">
                <CheckIcon />
              </span>
            ))}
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
  const [workflow, setWorkflow] = useState<WorkflowId>('text-to-image');
  const { data: chatPage } = useQuery({
    queryKey: ['chat-page'],
    queryFn: () => import('./chat.js'),
    enabled: route.page === 'chat',
    staleTime: Infinity,
    throwOnError: true,
  });
  const wide = useMediaQuery('(min-width: 1100px)');
  // Remembers the layout it was opened in, so crossing the breakpoint closes it.
  const [drawerState, setDrawerState] = useState({ open: reopenDrawer, wide });
  const drawer = drawerState.open && drawerState.wide === wide;
  const setDrawer = (open: boolean) => setDrawerState({ open, wide });
  const toggle = useRef<HTMLButtonElement>(null);
  useHistoryEntry(() => setDrawer(false), !wide && drawer);
  const workersOpen = useStore((state) => state.workers.open);
  const activityOpen = useStore((state) => state.activityOpen);
  useViewportHeight();
  // The studio poll runs here, not in the sidebar, which unmounts in the closed phone drawer.
  useStudio();
  const close = () => setDrawer(false);
  const drawerButton = !wide && (
    <IconButton
      ref={toggle}
      label="Toggle sidebar"
      aria-expanded={drawer}
      aria-controls="app-sidebar"
      onClick={() => setDrawer(true)}
    >
      {icons.menu}
    </IconButton>
  );
  const sidebar = (
    <Sidebar
      workflow={workflow}
      setWorkflow={setWorkflow}
      route={route}
      onOpen={close}
      drawer={!wide}
    />
  );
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
                // A dialog opened from the drawer, or New chat's message box, keeps the focus.
                if (!useStore.getState().chatDialog && document.activeElement === document.body)
                  toggle.current?.focus();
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
        {route.page !== 'library' && (
          <header className="sticky top-0 z-30 shrink-0 border-b border-line bg-canvas px-3 pb-3 pt-4 sm:px-6 sm:pt-6">
            <div className="flex items-center gap-3 max-sm:min-h-11">
              {drawerButton}
              <div className="flex items-baseline gap-3">
                <h1 className="text-2xl font-semibold">{titles[route.page]}</h1>
                {route.page === 'generate' && (
                  <span className="text-muted">{workflowNames[workflow]}</span>
                )}
              </div>
            </div>
          </header>
        )}
        <main className="flex min-w-0 flex-1 flex-col">
          {/* Generate stays mounted, hidden, while another page shows. */}
          <Generate
            workflow={workflow}
            setWorkflow={setWorkflow}
            active={route.page === 'generate'}
          />
          {route.page === 'chat' &&
            (chatPage ? <chatPage.Chat chatId={route.chatId} /> : <Spinner label="Loading chat" />)}
          {route.page === 'library' && <Library drawerButton={drawerButton} />}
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
