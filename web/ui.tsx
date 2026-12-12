import React from 'react';
import * as RadixTabs from '@radix-ui/react-tabs';
import * as RadixCheckbox from '@radix-ui/react-checkbox';
import * as Tooltip from '@radix-ui/react-tooltip';
import { CheckIcon, ChevronIcon, icons } from './icons.js';

export { toast } from 'react-hot-toast/headless';

export const cx = (...names: Array<string | false | null | undefined>) =>
  names.filter(Boolean).join(' ');

export { CheckIcon, ChevronIcon, CloseIcon, icons } from './icons.js';
export function useMediaQuery(query: string) {
  const media = React.useMemo(() => matchMedia(query), [query]);
  const subscribe = React.useCallback(
    (change: () => void) => {
      media.addEventListener('change', change);
      return () => media.removeEventListener('change', change);
    },
    [media],
  );
  return React.useSyncExternalStore(subscribe, () => media.matches);
}

const variants = {
  primary:
    'bg-accent text-on-accent hover:bg-accent-hover disabled:bg-selected disabled:text-subtle disabled:opacity-100 group-disabled/compact:bg-selected group-disabled/compact:text-subtle',
  secondary: 'border border-line-strong bg-surface text-fg hover:bg-hover',
  ghost: 'text-muted hover:bg-hover hover:text-fg',
  danger: 'bg-danger-fill text-white hover:bg-danger-hover',
  /** A destructive action that opens a confirmation, which then uses `danger`. */
  'danger-outline': 'border border-line-strong bg-surface text-danger hover:bg-danger-soft',
};
const sizes = { sm: 'h-7 px-2.5 text-sm pointer-coarse:h-9', md: 'h-8 px-3', lg: 'h-10 px-4' };
type ButtonProps = React.ComponentProps<'button'> & {
  variant?: keyof typeof variants;
  size?: keyof typeof sizes;
};
export function Button({ variant = 'secondary', size = 'md', className, ...props }: ButtonProps) {
  const compact = size === 'sm' && variant !== 'ghost';
  const face = cx(
    'inline-flex items-center justify-center gap-1.5 rounded-md transition-colors',
    variants[variant],
    sizes[size],
  );
  return (
    <button
      type="button"
      {...props}
      className={cx(
        'select-none whitespace-nowrap font-medium disabled:pointer-events-none disabled:opacity-45',
        compact ? 'group/compact inline-flex items-center rounded-md' : face,
        className,
      )}
    >
      {compact ? <span className={face}>{props.children}</span> : props.children}
    </button>
  );
}

/** An icon-only button. The label names it, and shows as a tooltip on mouse hover only, so
 *  focus that returns after a dialog closes, or a tap, never leaves a tooltip behind. */
export function IconButton({
  label,
  className,
  ...props
}: Omit<ButtonProps, 'aria-label'> & { label: string }) {
  const [tip, setTip] = React.useState(false);
  const hover = React.useRef(false);
  const track = (event: React.PointerEvent) => {
    hover.current = event.type === 'pointerenter' && event.pointerType === 'mouse';
  };
  return (
    <Tooltip.Provider delayDuration={500}>
      <Tooltip.Root open={tip} onOpenChange={(open) => setTip(open && hover.current)}>
        <Tooltip.Trigger
          asChild
          onPointerEnter={track}
          onPointerLeave={track}
          onPointerDown={track}
        >
          <Button
            variant="ghost"
            {...props}
            aria-label={label}
            className={cx('w-8 px-0', props.size === 'sm' && 'w-7', className)}
          />
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content
            sideOffset={6}
            className="z-[70] animate-fade rounded-sm bg-fg px-2 py-1 text-xs font-medium text-canvas"
          >
            {label}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

export function Tabs(props: {
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  tabs: Array<{ value: string; label: string; count?: number }>;
  children: React.ReactNode;
}) {
  return (
    <RadixTabs.Root value={props.value} onValueChange={props.onValueChange}>
      <RadixTabs.List aria-label={props.label} className="flex gap-6 border-b border-line">
        {props.tabs.map((tab) => (
          <RadixTabs.Trigger
            key={tab.value}
            value={tab.value}
            className="-mb-px inline-flex h-10 items-center gap-2 border-b-2 border-transparent font-medium text-muted transition-colors hover:text-fg data-[state=active]:border-accent data-[state=active]:text-fg"
          >
            {tab.label}
            {tab.count !== undefined && <Badge>{tab.count}</Badge>}
          </RadixTabs.Trigger>
        ))}
      </RadixTabs.List>
      {props.children}
    </RadixTabs.Root>
  );
}
export const TabPanel = (props: { value: string; children: React.ReactNode }) => (
  <RadixTabs.Content value={props.value} className="pt-6 outline-none">
    {props.children}
  </RadixTabs.Content>
);

export function Checkbox(props: {
  label: React.ReactNode;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="inline-flex items-center gap-2.5 pointer-coarse:min-h-11">
      <RadixCheckbox.Root
        checked={props.checked}
        disabled={props.disabled}
        onCheckedChange={(checked) => props.onCheckedChange(checked === true)}
        className="grid size-4 shrink-0 place-items-center rounded-[4px] border border-line-strong bg-surface transition-colors disabled:opacity-45 data-[state=checked]:border-accent data-[state=checked]:bg-accent data-[state=checked]:text-on-accent"
      >
        <RadixCheckbox.Indicator>
          <CheckIcon />
        </RadixCheckbox.Indicator>
      </RadixCheckbox.Root>
      {props.label}
    </label>
  );
}

const FieldContext = React.createContext<{
  id: string;
  describedBy?: string;
  invalid: boolean;
} | null>(null);
/** Label, hint and error wired to the control inside with id and aria attributes. */
export function Field(props: {
  label: string;
  hint?: React.ReactNode;
  error?: string;
  children: React.ReactNode;
}) {
  const id = React.useId();
  const hint = props.hint ? `${id}-hint` : undefined;
  const error = props.error ? `${id}-error` : undefined;
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {props.label}
      </label>
      <FieldContext.Provider
        value={{ id, describedBy: cx(hint, error) || undefined, invalid: !!error }}
      >
        {props.children}
      </FieldContext.Provider>
      {props.hint && (
        <p id={hint} className="text-sm text-subtle">
          {props.hint}
        </p>
      )}
      {props.error && (
        <p id={error} className="text-sm text-danger">
          {props.error}
        </p>
      )}
    </div>
  );
}
function useField(props: { id?: string; 'aria-describedby'?: string }) {
  const field = React.useContext(FieldContext);
  return {
    id: props.id ?? field?.id,
    'aria-describedby': cx(props['aria-describedby'], field?.describedBy) || undefined,
    'aria-invalid': field?.invalid || undefined,
  };
}
/** A text field with a resize grip: drag it, or focus it and press the up and down arrow keys.
 *  It replaces the native corner handle, which iOS does not have, with a 44 px target on touch
 *  screens. The field keeps its own height until it is resized. */
export function Resizable({ children }: { children: React.ReactNode }) {
  const root = React.useRef<HTMLDivElement>(null);
  const drag = React.useRef<{ y: number; height: number }>(undefined);
  const field = () => root.current?.querySelector<HTMLElement>('textarea,[role=combobox]');
  const measured = () => field()?.offsetHeight ?? 160;
  const resize = (value: number) => {
    const element = field();
    if (element) {
      element.style.maxHeight = '70dvh';
      element.style.height = `${Math.max(96, Math.min(innerHeight * 0.7, value))}px`;
    }
  };
  const stop = () => void (drag.current = undefined);
  return (
    <div
      ref={root}
      className="relative grid [&>textarea]:resize-none [&_textarea]:pr-14 [&_[role=combobox]]:pr-14"
    >
      {children}
      <button
        type="button"
        aria-label="Resize field"
        title="Drag to resize, or use the up and down arrow keys"
        className="absolute bottom-0.5 right-0.5 grid size-11 cursor-ns-resize touch-none select-none place-items-center rounded-md text-subtle hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent"
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          event.stopPropagation();
          event.preventDefault();
          drag.current = { y: event.clientY, height: measured() };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId) && drag.current)
            resize(drag.current.height + event.clientY - drag.current.y);
        }}

        onLostPointerCapture={stop}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          resize(measured() + (event.key === 'ArrowDown' ? 24 : -24));
        }}
      >
        {icons.resize}
      </button>
    </div>
  );
}

const control =
  'w-full rounded-md border border-line-strong bg-surface px-3 text-fg transition-[border-color,box-shadow] placeholder:text-subtle hover:border-subtle focus-visible:border-accent focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-accent/20 disabled:opacity-50 aria-[invalid=true]:border-danger';
export const TextInput = ({ className, ...props }: React.ComponentProps<'input'>) => (
  <input {...props} {...useField(props)} className={cx(control, 'h-9', className)} />
);
export const TextArea = ({ className, ...props }: React.ComponentProps<'textarea'>) => (
  <Resizable>
    <textarea
      {...props}
      {...useField(props)}
      className={cx(control, 'min-h-24 py-2 leading-relaxed', className)}
    />
  </Resizable>
);
export const Select = ({ className, ...props }: React.ComponentProps<'select'>) => (
  <span className={cx('relative block', className)}>
    <select {...props} {...useField(props)} className={cx(control, 'h-9 appearance-none pr-8')} />
    <ChevronIcon className="pointer-events-none absolute right-2.5 top-2.5 text-subtle" />
  </span>
);

const tones = {
  neutral: 'bg-selected text-muted',
  success: 'bg-success-soft text-success',
  warn: 'bg-warn-soft text-warn',
  danger: 'bg-danger-soft text-danger',
};
export const badgeClass = (tone: keyof typeof tones = 'neutral') =>
  cx(
    'inline-flex h-5 min-h-0 min-w-5 items-center justify-center gap-1 whitespace-nowrap rounded-full px-2 text-xs font-medium tabular-nums',
    tones[tone],
  );
export const Badge = (props: { tone?: keyof typeof tones; children: React.ReactNode }) => (
  <span className={badgeClass(props.tone)}>{props.children}</span>
);

/** `value` from 0 to 1; leave it out while the amount is unknown. */
export function Progress({ value, label }: { value?: number; label: string }) {
  const percent =
    value === undefined ? undefined : Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className="h-1.5 overflow-hidden rounded-full bg-selected"
    >
      <div
        className={cx(
          'h-full rounded-full bg-muted transition-[width]',
          percent === undefined && 'w-1/3 animate-pulse',
        )}
        style={percent === undefined ? undefined : { width: `${percent}%` }}
      />
    </div>
  );
}

export const Spinner = ({ label }: { label?: string }) => (
  <svg
    viewBox="0 0 16 16"
    className="size-4 animate-spin"
    role={label ? 'status' : undefined}
    aria-label={label}
    aria-hidden={label ? undefined : true}
  >
    <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeOpacity="0.2" />
    <path d="M14.5 8A6.5 6.5 0 0 0 8 1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

export function Empty(props: {
  icon?: React.ReactNode;
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center px-6 py-16 text-center">
      {props.icon && (
        <div className="mb-4 grid size-11 place-items-center rounded-full border border-line bg-surface text-muted">
          {props.icon}
        </div>
      )}
      <h2 className="text-lg font-semibold tracking-[-0.01em]">{props.title}</h2>
      {props.children && <p className="mt-1.5 max-w-sm text-muted">{props.children}</p>}
      {props.action && <div className="mt-5">{props.action}</div>}
    </div>
  );
}

/** A native disclosure: the content stays in the page while closed, for find-in-page. */
export function Disclosure(props: {
  summary: React.ReactNode;
  children: React.ReactNode;
  open?: boolean;
  onToggle?: (open: boolean) => void;
  className?: string;
  ref?: React.Ref<HTMLDetailsElement>;
}) {
  return (
    <details
      ref={props.ref}
      open={props.open}
      onToggle={(event) => props.onToggle?.(event.currentTarget.open)}
      className={cx('group/disclosure', props.className)}
    >
      <summary className="flex w-fit max-w-full cursor-pointer list-none items-center gap-1 text-sm font-medium text-muted transition-colors hover:text-fg [&::-webkit-details-marker]:hidden">
        <ChevronIcon className="-ml-0.5 -rotate-90 transition-transform group-open/disclosure:rotate-0" />
        {props.summary}
      </summary>
      <div className="mt-2.5">{props.children}</div>
    </details>
  );
}

const notices = {
  warn: 'border-warn/25 bg-warn-soft',
  danger: 'border-danger/25 bg-danger-soft text-danger',
  neutral: 'border-line bg-sunken',
};
/** An inline message with an optional action, for issues that need the user's attention. */
export function Notice(props: {
  tone?: keyof typeof notices;
  role?: 'alert' | 'status';
  children: React.ReactNode;
  action?: React.ReactNode;
  /** Adds a Retry button. */
  onRetry?: () => void;
  className?: string;
}) {
  return (
    <div
      role={props.role ?? 'alert'}
      className={cx(
        'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border px-3 py-2.5 text-sm',
        notices[props.tone ?? 'warn'],
        props.className,
      )}
    >
      <div className="min-w-0 flex-1">{props.children}</div>
      {props.action}
      {props.onRetry && (
        <Button size="sm" onClick={props.onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

/** A short error under the control it belongs to; nothing while there is none. */
export const ErrorText = (props: { children?: React.ReactNode; className?: string }) =>
  props.children ? (
    <p role="alert" className={cx('text-sm text-danger', props.className)}>
      {props.children}
    </p>
  ) : null;

/** A spinner and what is loading. */
export const Loading = (props: { children: React.ReactNode; className?: string }) => (
  <p role="status" className={cx('flex items-center gap-2 text-muted', props.className)}>
    <Spinner /> {props.children}
  </p>
);

/** The time, refreshed every `interval` ms while `running`: for countdowns and expiry. */
export function useNow(interval: number, running = true) {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = running ? setInterval(() => setNow(Date.now()), interval) : undefined;
    return () => clearInterval(timer);
  }, [interval, running]);
  return now;
}
