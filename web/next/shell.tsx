import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import * as Drawer from '@radix-ui/react-dialog';
import type { PoolSnapshot, PoolWorker } from '../../shared/pool.js';
import { hasUndismissedLaunchFailure } from '../../shared/worker-outcome.js';
import { usePool, useStudio } from './api.js';
import { money, spend } from './format.js';
import { useStore } from './store.js';
import { Menu, useLongPress } from './overlays.js';
import { Badge, ChevronIcon, IconButton, Toasts, cx, icons } from './ui.js';
import { ActivityDialog, PageContent, WorkersDialog } from './pages.js';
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

const SeedMark = () => (
  <span className="grid size-7 place-items-center rounded-[7px] bg-accent-soft text-accent-ink">
    <svg
      viewBox="4 4 24 24"
      className="size-5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <rect x="8.5" y="6.5" width="15" height="19" rx="2.5" transform="rotate(14 16 16)" />
      <rect x="8.5" y="6.5" width="15" height="19" rx="2.5" transform="rotate(-14 16 16)" />
    </svg>
  </span>
);

const pages = [
  { page: 'chat', path: '/chat', label: 'Chat', hint: 'Create with an assistant' },
  { page: 'generate', path: '/', label: 'Generate', hint: 'Build a request directly' },
  { page: 'library', path: '/library', label: 'Library', hint: 'Browse your media' },
] as const;

/** Click opens the workspace menu; holding it for 800 ms toggles the alternate mode instead. */
function Brand({ route, go }: { route: Route; go: (path: string) => void }) {
  const spicy = useStore((state) => state.spicy);
  const setSpicy = useStore((state) => state.setSpicy);
  const [open, setOpen] = useState(false);
  const press = useLongPress(800, () => setSpicy(!useStore.getState().spicy));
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
      <SeedMark />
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
      {spicy && (
        <IconButton label="Return to Seed" onClick={() => setSpicy(false)}>
          🌶️
        </IconButton>
      )}
    </div>
  );
}

/** Finishing workers count as busy, as on the server. */
function workerGroup(worker: PoolWorker) {
  if (worker.quit_mode || worker.state === 'releasing') return 'finishing';
  if (worker.issue || ['needs_attention', 'reconnecting'].includes(worker.state))
    return 'need attention';
  if (worker.state === 'ready') return 'ready';
  return ['generating', 'saving', 'finishing'].includes(worker.state) ? 'busy' : 'preparing';
}
function localStatus(local: PoolSnapshot['local']) {
  if (!local?.enabled) return '';
  if (local.issue) return 'This PC needs attention';
  if (local.paused) return 'This PC paused';
  return local.current_job_id ? 'This PC working' : 'This PC on demand';
}
function workerSummary(snapshot: PoolSnapshot) {
  const counts = new Map<string, number>(
    ['preparing', 'ready', 'busy', 'need attention', 'finishing'].map((group) => [group, 0]),
  );
  for (const worker of snapshot.workers)
    if (worker.state !== 'released') {
      const group = workerGroup(worker);
      counts.set(group, (counts.get(group) ?? 0) + 1);
    }
  const local = snapshot.local;
  const failed = snapshot.workers.filter(hasUndismissedLaunchFailure).length;
  const parts = [
    ...[...counts].map(([group, count]) => (count ? `${count} ${group}` : '')),
    localStatus(local),
    failed && `${failed} launch${failed === 1 ? '' : 'es'} failed`,
  ];
  const attention = !!(snapshot.summary.needs_attention || failed || local?.issue);
  const active = !!(snapshot.summary.active || (local?.enabled && !local.paused));
  return { text: parts.filter(Boolean).join(' · ') || 'No workers running', attention, active };
}

const row =
  'flex w-full items-center gap-2.5 rounded-md px-2.5 text-left transition-colors hover:bg-hover';
function StatusButtons({ onOpen }: { onOpen: () => void }) {
  const pool = usePool();
  const studio = useStudio();
  const openWorkers = useStore((state) => state.openWorkers);
  const setActivityOpen = useStore((state) => state.setActivityOpen);
  const status = pool.data && workerSummary(pool.data);
  const summary = pool.data?.summary;
  const activity = studio.data?.activity;
  const count = activity ? activity.active + activity.waiting + activity.needs_attention : null;
  return (
    <div className="grid gap-0.5 border-t border-line p-2">
      <button
        type="button"
        aria-haspopup="dialog"
        className={cx(row, 'items-start py-2')}
        onClick={() => {
          openWorkers();
          onOpen();
        }}
      >
        <span className="mt-px text-muted">{icons.gpu}</span>
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="flex items-center gap-2 font-medium">
            GPU workers
            <span
              aria-hidden="true"
              className={cx(
                'size-1.5 rounded-full',
                pool.isError || status?.attention
                  ? 'bg-warn'
                  : status?.active
                    ? 'bg-success'
                    : 'bg-line-strong',
              )}
            />
          </span>
          <span className="truncate text-sm text-muted">
            {pool.isError ? 'Reconnect needed' : (status?.text ?? 'Checking workers…')}
          </span>
          {!!summary?.active && (
            <span className="text-sm tabular-nums text-subtle">
              {money(summary.hourly)}/hr · {spend(summary.estimated_spend)} spent
            </span>
          )}
        </span>
      </button>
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

function Sidebar({
  route,
  go,
  onOpen,
  drawer,
}: {
  route: Route;
  go: (path: string) => void;
  onOpen: () => void;
  drawer: boolean;
}) {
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
      <section aria-labelledby="chats-heading" className="mt-6 flex min-h-0 flex-1 flex-col px-2">
        <div className="flex h-8 items-center justify-between pl-2.5">
          <h2 id="chats-heading" className="text-xs font-medium text-subtle">
            Chats
          </h2>
          <IconButton label="New chat" size="sm" onClick={() => go('/chat')}>
            {icons.plus}
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <p className="px-2.5 py-1.5 text-sm text-subtle">Your chats will appear here.</p>
        </div>
      </section>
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

const titles = { generate: 'Generate', chat: 'Chat', library: 'Library', admin: 'Admin' };
export function Shell() {
  const route = useRoute();
  const wide = useSyncExternalStore(onWide, () => matchMedia(wideQuery).matches);
  // Remembers the layout it was opened in, so crossing the breakpoint closes it.
  const [drawerState, setDrawerState] = useState({ open: false, wide });
  const drawer = drawerState.open && drawerState.wide === wide;
  const setDrawer = (open: boolean) => setDrawerState({ open, wide });
  const toggle = useRef<HTMLButtonElement>(null);
  const workersOpen = useStore((state) => state.workers.open);
  const activityOpen = useStore((state) => state.activityOpen);
  useViewportHeight();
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
          <PageContent route={route} />
        </main>
      </div>
      {workersOpen && <WorkersDialog />}
      {activityOpen && <ActivityDialog />}
      <Toasts />
    </div>
  );
}
