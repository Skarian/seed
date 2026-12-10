import React, { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import * as RadixTabs from '@radix-ui/react-tabs';
import * as RadixCheckbox from '@radix-ui/react-checkbox';
import * as Tooltip from '@radix-ui/react-tooltip';
import { resolveValue, useToaster } from 'react-hot-toast/headless';

export { toast } from 'react-hot-toast/headless';

export const cx = (...names: Array<string | false | null | undefined>) =>
  names.filter(Boolean).join(' ');

const icon = 'size-4 shrink-0';
export const CheckIcon = () => (
  <svg viewBox="0 0 16 16" className={icon} fill="none" stroke="currentColor" aria-hidden="true">
    <path d="m3.5 8.5 3 3 6-7" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
export const CloseIcon = () => (
  <svg viewBox="0 0 16 16" className={icon} fill="none" stroke="currentColor" aria-hidden="true">
    <path d="m4 4 8 8m0-8-8 8" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
);
export const ChevronIcon = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 16 16" className={cx(icon, className)} fill="none" aria-hidden="true">
    <path d="m4.5 6.5 3.5 3.5 3.5-3.5" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

const svg = (paths: React.ReactNode) => (
  <svg
    viewBox="0 0 20 20"
    className="size-[18px] shrink-0"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {paths}
  </svg>
);
/** The app's line icons: 20px grid, 1.5px stroke. */
export const icons = {
  chat: svg(
    <path d="M4 4.5h12a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1H9l-3.5 3v-3H4a1 1 0 0 1-1-1V5.5a1 1 0 0 1 1-1Z" />,
  ),
  generate: svg(
    <path d="M10 2.5v3m0 9v3M2.5 10h3m9 0h3M4.7 4.7l2.1 2.1m6.4 6.4 2.1 2.1m0-10.6-2.1 2.1m-6.4 6.4-2.1 2.1" />,
  ),
  library: svg(
    <path d="M3 3.5h5.5V9H3zM11.5 3.5H17V9h-5.5zM3 11h5.5v5.5H3zM11.5 11H17v5.5h-5.5z" />,
  ),
  gpu: svg(
    <path d="M5 5h10v10H5zM8 8h4v4H8zM8 2.5V5m4-2.5V5M8 15v2.5m4-2.5v2.5M2.5 8H5m-2.5 4H5m10-4h2.5M15 12h2.5" />,
  ),
  activity: svg(<path d="M2.5 10h3l2-5 4 10 2-5h4" />),
  admin: svg(<path d="M4 5.5h7m3 0h2M4 14.5h2m3 0h7M11 3.5v4m-2 5v4" />),
  menu: svg(<path d="M3.5 6h13M3.5 10h13M3.5 14h13" />),
  close: svg(<path d="m5.5 5.5 9 9m0-9-9 9" />),
  plus: svg(<path d="M10 4.5v11M4.5 10h11" />),
};
const variants = {
  primary:
    'bg-accent text-on-accent hover:bg-accent-hover disabled:bg-selected disabled:text-subtle disabled:opacity-100',
  secondary: 'border border-line-strong bg-surface text-fg hover:bg-hover',
  ghost: 'text-muted hover:bg-hover hover:text-fg',
  danger: 'bg-danger-fill text-white hover:bg-danger-hover',
  /** A destructive action that opens a confirmation, which then uses `danger`. */
  'danger-outline': 'border border-line-strong bg-surface text-danger hover:bg-danger-soft',
};
const sizes = { sm: 'h-7 px-2.5 text-sm', md: 'h-8 px-3', lg: 'h-10 px-4' };
type ButtonProps = React.ComponentProps<'button'> & {
  variant?: keyof typeof variants;
  size?: keyof typeof sizes;
};
export function Button({ variant = 'secondary', size = 'md', className, ...props }: ButtonProps) {
  return (
    <button
      type="button"
      {...props}
      className={cx(
        'inline-flex select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-colors disabled:pointer-events-none disabled:opacity-45',
        variants[variant],
        sizes[size],
        className,
      )}
    />
  );
}

/** An icon-only button. The label names it, and shows as a tooltip on mouse hover only, so
 *  focus that returns after a dialog closes, or a tap, never leaves a tooltip behind. */
export function IconButton({
  label,
  className,
  ...props
}: Omit<ButtonProps, 'aria-label'> & { label: string }) {
  const [tip, setTip] = useState(false);
  const hover = useRef(false);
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
  const id = useId();
  return (
    <span className="inline-flex items-center gap-2.5">
      <RadixCheckbox.Root
        id={id}
        checked={props.checked}
        disabled={props.disabled}
        onCheckedChange={(checked) => props.onCheckedChange(checked === true)}
        className="grid size-4 shrink-0 place-items-center rounded-[4px] border border-line-strong bg-surface transition-colors disabled:opacity-45 data-[state=checked]:border-accent data-[state=checked]:bg-accent data-[state=checked]:text-on-accent"
      >
        <RadixCheckbox.Indicator>
          <CheckIcon />
        </RadixCheckbox.Indicator>
      </RadixCheckbox.Root>
      <label htmlFor={id}>{props.label}</label>
    </span>
  );
}

const FieldContext = createContext<{ id: string; describedBy?: string; invalid: boolean } | null>(
  null,
);
/** Label, hint and error wired to the control inside with id and aria attributes. */
export function Field(props: {
  label: string;
  hint?: React.ReactNode;
  error?: string;
  children: React.ReactNode;
}) {
  const id = useId();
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
  const field = useContext(FieldContext);
  return {
    id: props.id ?? field?.id,
    'aria-describedby': cx(props['aria-describedby'], field?.describedBy) || undefined,
    'aria-invalid': field?.invalid || undefined,
  };
}
const control =
  'w-full rounded-md border border-line-strong bg-surface px-3 text-fg transition-[border-color,box-shadow] placeholder:text-subtle hover:border-subtle focus-visible:border-accent focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-accent/20 disabled:opacity-50 aria-[invalid=true]:border-danger';
export const TextInput = ({ className, ...props }: React.ComponentProps<'input'>) => (
  <input {...props} {...useField(props)} className={cx(control, 'h-9', className)} />
);
export const TextArea = ({ className, ...props }: React.ComponentProps<'textarea'>) => (
  <textarea
    {...props}
    {...useField(props)}
    className={cx(control, 'min-h-24 resize-y py-2 leading-relaxed', className)}
  />
);
export const Select = ({ className, ...props }: React.ComponentProps<'select'>) => (
  <span className={cx('relative block', className)}>
    <select {...props} {...useField(props)} className={cx(control, 'h-9 appearance-none pr-8')} />
    <ChevronIcon className="pointer-events-none absolute right-2.5 top-2.5 text-subtle" />
  </span>
);

const tones = {
  neutral: 'bg-selected text-muted',
  accent: 'bg-accent-soft text-accent-ink',
  success: 'bg-success-soft text-success',
  warn: 'bg-warn-soft text-warn',
  danger: 'bg-danger-soft text-danger',
};
export const Badge = (props: { tone?: keyof typeof tones; children: React.ReactNode }) => (
  <span
    className={cx(
      'inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-xs font-medium tabular-nums',
      tones[props.tone ?? 'neutral'],
    )}
  >
    {props.children}
  </span>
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
          'h-full rounded-full bg-accent transition-[width]',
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

/** The single toast host. Inverted chips, bottom right; full width above the home bar on phones. */
export function Toasts() {
  const { toasts } = useToaster({ duration: 2000, removeDelay: 200 });
  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-[calc(16px+env(safe-area-inset-bottom))] z-[60] flex flex-col items-center gap-2 sm:left-auto sm:items-end">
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
}) {
  return (
    <div
      role={props.role ?? 'alert'}
      className={cx(
        'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border px-3 py-2.5 text-sm',
        notices[props.tone ?? 'warn'],
      )}
    >
      <div className="min-w-0 flex-1">{props.children}</div>
      {props.action}
    </div>
  );
}

/** The time, refreshed every `interval` ms while `running`: for countdowns and expiry. */
export function useNow(interval: number, running = true) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = running ? setInterval(() => setNow(Date.now()), interval) : undefined;
    return () => clearInterval(timer);
  }, [interval, running]);
  return now;
}
