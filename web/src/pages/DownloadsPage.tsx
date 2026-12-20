/**
 * Downloads Page.
 *
 * Two download paths exist and this page owns the second one:
 *
 *  - Direct downloads from a title page are handed to the browser and never
 *    touch the server queue.
 *  - Server-queued downloads run in the backend (with pause/resume/retry) and
 *    show up here. The page paints the snapshot from `/api/downloads`, then
 *    merges live SSE progress frames on top of it while polling stays on as a
 *    safety net for reconnects and tasks started in another tab.
 */

import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  FolderDown,
  Pause,
  Play,
  Server,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';

import { EmptyState, ErrorState, PageHeading, Skeleton } from '@/components/common/StateBlocks';
import {
  keys,
  useCancelDownload,
  useClearDownloads,
  useDeleteDownload,
  useDownloads,
  usePauseDownload,
  useResumeDownload,
} from '@/hooks/useCatalog';
import { api } from '@/lib/api';
import { formatBytes, formatSpeed } from '@/lib/format';
import { paths } from '@/lib/routes';
import { notifyError, useUiStore } from '@/store/ui';
import type {
  DownloadProgressEvent,
  DownloadSnapshot,
  DownloadState,
  DownloadTask,
} from '@/types';

const STATE_META: Record<
  DownloadState,
  { label: string; badge: string; icon: typeof Clock }
> = {
  queued: {
    label: 'Queued',
    badge: 'border-white/10 bg-white/[0.05] text-fg-muted',
    icon: Clock,
  },
  running: {
    label: 'Downloading',
    badge: 'border-accent/30 bg-accent/15 text-accent',
    icon: Download,
  },
  paused: {
    label: 'Paused',
    badge: 'border-amber-400/30 bg-amber-400/15 text-amber-300',
    icon: Pause,
  },
  completed: {
    label: 'Completed',
    badge: 'border-emerald-400/30 bg-emerald-400/15 text-emerald-400',
    icon: CheckCircle2,
  },
  failed: {
    label: 'Failed',
    badge: 'border-danger/30 bg-danger/15 text-danger',
    icon: AlertTriangle,
  },
  cancelled: {
    label: 'Cancelled',
    badge: 'border-white/10 bg-white/[0.04] text-fg-subtle',
    icon: XCircle,
  },
};

const ORDER: Record<DownloadState, number> = {
  running: 0,
  queued: 1,
  paused: 2,
  failed: 3,
  completed: 4,
  cancelled: 5,
};

type DownloadAction = 'pause' | 'resume' | 'cancel' | 'delete';
type PendingMap = Partial<Record<string, DownloadAction>>;

export function DownloadsPage() {
  const queryClient = useQueryClient();
  const snapshot = useDownloads();
  const notify = useUiStore((state) => state.notify);
  const clearDownloads = useClearDownloads();
  const pause = usePauseDownload();
  const resume = useResumeDownload();
  const cancel = useCancelDownload();
  const remove = useDeleteDownload();
  const [pending, setPending] = useState<PendingMap>({});

  // Live progress frames. The snapshot carries immutable fields (title, filename)
  // and the frame carries only the fields that change during a transfer.
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;

    const source = new EventSource(api.downloadsStreamUrl());
    const onProgress = (event: Event) => {
      let frame: DownloadProgressEvent;
      try {
        frame = JSON.parse((event as MessageEvent<string>).data) as DownloadProgressEvent;
      } catch {
        return;
      }
      if (!frame || typeof frame.id !== 'string') return;

      queryClient.setQueryData<DownloadSnapshot>(keys.downloads(), (current) => {
        if (!current) return current;
        let changed = false;
        const tasks = current.tasks.map((task) => {
          if (task.id !== frame.id) return task;
          changed = true;
          return {
            ...task,
            state: frame.state,
            progress: frame.progress,
            downloaded_bytes: frame.downloaded_bytes,
            total_bytes: frame.total_bytes ?? task.total_bytes,
            speed_bps: frame.speed_bps,
            error: frame.error,
          };
        });
        if (!changed) return current;
        const active = tasks.filter(
          (task) => task.state === 'queued' || task.state === 'running',
        ).length;
        return { tasks, active };
      });
    };

    source.addEventListener('progress', onProgress);
    return () => {
      source.removeEventListener('progress', onProgress);
      source.close();
    };
  }, [queryClient]);

  const tasks = snapshot.data?.tasks ?? [];
  const active = snapshot.data?.active ?? 0;
  const finishedCount = tasks.filter(
    (task) =>
      task.state === 'completed' || task.state === 'failed' || task.state === 'cancelled',
  ).length;

  const ordered = useMemo(
    () => [...tasks].sort((a, b) => ORDER[a.state] - ORDER[b.state]),
    [tasks],
  );

  const runAction = (id: string, action: DownloadAction) => {
    setPending((current) => ({ ...current, [id]: action }));
    const options = {
      onError: notifyError,
      onSettled: () => {
        setPending((current) => {
          const next = { ...current };
          delete next[id];
          return next;
        });
      },
    };
    if (action === 'pause') pause.mutate(id, options);
    else if (action === 'resume') resume.mutate(id, options);
    else if (action === 'cancel') cancel.mutate(id, options);
    else remove.mutate(id, options);
  };

  const subtitle =
    active > 0
      ? `${active} download${active === 1 ? '' : 's'} running on the server`
      : tasks.length > 0
        ? `${tasks.length} item${tasks.length === 1 ? '' : 's'} in the server download queue`
        : undefined;

  return (
    <div className="mx-auto max-w-[1600px] px-4 pt-4 sm:px-6 lg:px-8">
      <PageHeading
        title="Downloads"
        subtitle={subtitle}
        action={
          finishedCount > 0 ? (
            <ClearButton
              disabled={clearDownloads.isPending}
              onConfirm={() =>
                clearDownloads.mutate(undefined, {
                  onSuccess: () => notify('success', 'Cleared finished downloads'),
                  onError: notifyError,
                })
              }
            />
          ) : undefined
        }
      />

      <div className="mb-6 flex items-start gap-3 rounded-2xl border border-white/[0.06] bg-white/[0.02] p-4 text-[12.5px] leading-relaxed text-fg-muted">
        <Server className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden="true" />
        <p>
          <span className="font-semibold text-fg-default">Server downloads</span> are queued
          from a title page&apos;s Download menu and run here with pause, resume and retry.
          The regular Download button saves straight to your device instead.
        </p>
      </div>

      {snapshot.isPending ? (
        <DownloadSkeleton />
      ) : snapshot.isError ? (
        <ErrorState
          error={snapshot.error}
          title="Could not load downloads"
          onRetry={() => void snapshot.refetch()}
        />
      ) : tasks.length === 0 ? (
        <EmptyState
          icon={<FolderDown className="size-8" aria-hidden="true" />}
          title="No server downloads yet"
          hint="Open any movie or episode, choose Download → Server queue, and its progress will appear here."
          action={
            <Link
              to={paths.home()}
              className="rounded-full bg-accent px-6 py-2.5 text-[13px] font-semibold text-accent-contrast transition hover:bg-accent-hover"
            >
              Browse Movies &amp; Shows
            </Link>
          }
        />
      ) : (
        <ul className="space-y-3">
          {ordered.map((task) => (
            <DownloadRow
              key={task.id}
              task={task}
              pendingAction={pending[task.id]}
              onAction={runAction}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function DownloadRow({
  task,
  pendingAction,
  onAction,
}: {
  task: DownloadTask;
  pendingAction?: DownloadAction;
  onAction: (id: string, action: DownloadAction) => void;
}) {
  const meta = STATE_META[task.state];
  const StateIcon = meta.icon;
  const busy = pendingAction !== undefined;
  const percent =
    task.state === 'completed'
      ? 100
      : typeof task.progress === 'number' && Number.isFinite(task.progress)
        ? Math.max(0, Math.min(100, task.progress))
        : null;
  const barWidth = percent === null ? 35 : percent;

  const bytesLabel = task.total_bytes
    ? `${formatBytes(task.downloaded_bytes)} / ${formatBytes(task.total_bytes)}`
    : formatBytes(task.downloaded_bytes);

  return (
    <li className="surface rounded-2xl border border-white/[0.08] p-4 transition hover:border-white/[0.14] sm:p-5">
      <div className="flex items-start gap-3.5 sm:gap-4">
        <span
          className={`mt-0.5 grid size-10 shrink-0 place-items-center rounded-xl border ${meta.badge}`}
          aria-hidden="true"
        >
          <StateIcon className="size-4.5" />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
            <h2 className="min-w-0 break-words text-[14.5px] font-semibold leading-snug text-fg-default">
              {task.title || task.filename}
            </h2>
            <span
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${meta.badge}`}
            >
              {meta.label}
            </span>
          </div>
          <p className="mt-0.5 truncate text-[12px] text-fg-subtle" title={task.filename}>
            {task.filename}
          </p>

          {(task.state === 'running' ||
            task.state === 'queued' ||
            task.state === 'paused' ||
            task.state === 'failed') && (
            <div className="mt-3">
              <div
                className="h-1.5 overflow-hidden rounded-full bg-white/10"
                role="progressbar"
                aria-label={`Download progress for ${task.title || task.filename}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent === null ? undefined : Math.round(percent)}
              >
                <div
                  className={`h-full rounded-full transition-[width] duration-500 ease-out ${
                    task.state === 'failed'
                      ? 'bg-danger'
                      : task.state === 'paused'
                        ? 'bg-amber-400'
                        : 'bg-accent'
                  } ${percent === null && task.state === 'running' ? 'animate-pulse' : ''}`}
                  style={{ width: `${barWidth}%` }}
                />
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-fg-subtle">
                {percent !== null && (
                  <span className="font-semibold text-fg-muted">
                    {percent.toFixed(percent >= 10 ? 0 : 1)}%
                  </span>
                )}
                <span>{bytesLabel}</span>
                {task.state === 'running' && task.speed_bps ? (
                  <>
                    <span aria-hidden="true">&middot;</span>
                    <span>{formatSpeed(task.speed_bps)}</span>
                  </>
                ) : null}
              </div>
            </div>
          )}

          {task.state === 'completed' && (
            <p className="mt-2 text-[11.5px] text-fg-subtle">
              {formatBytes(task.total_bytes ?? task.downloaded_bytes)} saved on the server
            </p>
          )}

          {task.state === 'cancelled' && (
            <p className="mt-2 text-[11.5px] text-fg-subtle">
              Cancelled. Partial data was discarded.
            </p>
          )}

          {task.state === 'failed' && task.error && (
            <p className="mt-2 break-words text-[12px] leading-relaxed text-danger" role="alert">
              {task.error}
            </p>
          )}

          <div className="mt-3.5 flex flex-wrap items-center gap-2">
            {(task.state === 'running' || task.state === 'queued') && (
              <>
                <ActionButton
                  icon={Pause}
                  label="Pause"
                  disabled={busy}
                  onClick={() => onAction(task.id, 'pause')}
                />
                <ActionButton
                  icon={XCircle}
                  label="Cancel"
                  tone="danger"
                  disabled={busy}
                  onClick={() => onAction(task.id, 'cancel')}
                />
              </>
            )}

            {(task.state === 'paused' || task.state === 'failed') && (
              <>
                <ActionButton
                  icon={Play}
                  label={task.state === 'failed' ? 'Retry' : 'Resume'}
                  tone="primary"
                  disabled={busy}
                  onClick={() => onAction(task.id, 'resume')}
                />
                <ActionButton
                  icon={Trash2}
                  label="Remove"
                  tone="danger"
                  disabled={busy}
                  onClick={() => onAction(task.id, 'delete')}
                />
              </>
            )}

            {task.state === 'completed' && (
              <>
                <a
                  href={api.downloadFileUrl(task.id)}
                  download={task.filename}
                  className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-full border border-accent/40 bg-accent/15 px-3.5 py-1.5 text-[12px] font-semibold text-accent transition hover:bg-accent hover:text-accent-contrast"
                >
                  <Download className="size-3.5" aria-hidden="true" />
                  Save file
                </a>
                <ActionButton
                  icon={Trash2}
                  label="Remove"
                  disabled={busy}
                  onClick={() => onAction(task.id, 'delete')}
                />
              </>
            )}

            {task.state === 'cancelled' && (
              <ActionButton
                icon={Trash2}
                label="Remove"
                disabled={busy}
                onClick={() => onAction(task.id, 'delete')}
              />
            )}

            {pendingAction && (
              <span className="text-[11.5px] text-fg-subtle" role="status">
                Updating...
              </span>
            )}
          </div>
        </div>
      </div>
    </li>
  );
}

const ACTION_TONES = {
  muted: 'border-border-subtle bg-white/[0.03] text-fg-muted hover:border-accent hover:text-accent',
  primary: 'border-accent/40 bg-accent/15 text-accent hover:bg-accent hover:text-accent-contrast',
  danger: 'border-danger/30 bg-danger/10 text-danger hover:bg-danger/20',
} as const;

function ActionButton({
  icon: Icon,
  label,
  onClick,
  disabled,
  tone = 'muted',
}: {
  icon: typeof Clock;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  tone?: keyof typeof ACTION_TONES;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-full border px-3.5 py-1.5 text-[12px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 ${ACTION_TONES[tone]}`}
    >
      <Icon className="size-3.5" aria-hidden="true" />
      {label}
    </button>
  );
}

function ClearButton({ onConfirm, disabled }: { onConfirm: () => void; disabled?: boolean }) {
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 4_000);
    return () => window.clearTimeout(timer);
  }, [armed]);

  if (!armed) {
    return (
      <button
        type="button"
        disabled={disabled}
        onClick={() => setArmed(true)}
        className="cursor-pointer rounded-full border border-border-subtle px-3.5 py-1.5 text-[12px] font-medium text-fg-subtle transition hover:border-danger hover:text-danger disabled:cursor-not-allowed disabled:opacity-50"
      >
        Clear finished
      </button>
    );
  }

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => {
        onConfirm();
        setArmed(false);
      }}
      className="cursor-pointer rounded-full border border-danger/60 bg-danger/10 px-3.5 py-1.5 text-[12px] font-medium text-danger transition hover:bg-danger/20 disabled:cursor-not-allowed disabled:opacity-50"
    >
      Confirm clear
    </button>
  );
}

function DownloadSkeleton() {
  return (
    <div className="space-y-3" aria-hidden="true">
      {Array.from({ length: 3 }, (_, index) => (
        <div
          key={index}
          className="surface flex items-start gap-4 rounded-2xl border border-white/[0.08] p-4 sm:p-5"
        >
          <Skeleton className="size-10 shrink-0 rounded-xl" />
          <div className="min-w-0 flex-1">
            <Skeleton className="h-4 w-1/2 max-w-xs" />
            <Skeleton className="mt-2 h-3 w-1/3 max-w-[180px]" />
            <Skeleton className="mt-3 h-1.5 w-full rounded-full" />
            <Skeleton className="mt-3 h-7 w-24 rounded-full" />
          </div>
        </div>
      ))}
    </div>
  );
}
