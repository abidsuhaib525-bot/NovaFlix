import { RefreshCw, Tv } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import shaka from 'shaka-player';

import { api } from '@/lib/api';
import type { TvChannel } from '@/types';

export function TvPage() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerRef = useRef<shaka.Player | null>(null);
  const destroyQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [channels, setChannels] = useState<TvChannel[]>([]);
  const [selected, setSelected] = useState<TvChannel | null>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [playbackState, setPlaybackState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [playbackError, setPlaybackError] = useState<string | null>(null);

  const loadChannels = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const items = await api.tvChannels();
      setChannels(items);
      setSelected((current) => items.find((item) => item.stream_url === current?.stream_url) ?? items[0] ?? null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load approved TV channels.');
      setChannels([]);
      setSelected(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !selected) {
      setPlaybackState('idle');
      setPlaybackError(null);
      return;
    }

    if (!selected.playback_token) {
      setPlaybackState('error');
      setPlaybackError('TV playback sessions are not configured on the server.');
      return;
    }

    const playbackToken = selected.playback_token;
    let disposed = false;
    let onVideoError: (() => void) | null = null;
    setPlaybackState('loading');
    setPlaybackError(null);

    const boot = async () => {
      await destroyQueueRef.current.catch(() => undefined);
      if (disposed) return;
      shaka.polyfill.installAll();
      if (!shaka.Player.isBrowserSupported()) {
        setPlaybackState('error');
        setPlaybackError('This browser does not support the required media playback APIs.');
        return;
      }
      const player = new shaka.Player(video);
      playerRef.current = player;
      onVideoError = () => {
        if (!disposed) {
          setPlaybackState('error');
          setPlaybackError('The video element reported a playback error.');
        }
      };
      video.addEventListener('error', onVideoError);
      try {
        await player.load(api.tvStreamUrl(selected.stream_url, playbackToken));
        if (!disposed) setPlaybackState('ready');
      } catch (cause) {
        if (!disposed) {
          setPlaybackState('error');
          setPlaybackError(cause instanceof Error ? cause.message : 'Could not load this channel.');
        }
      }
    };

    void boot();
    return () => {
      disposed = true;
      if (onVideoError) video.removeEventListener('error', onVideoError);
      video.pause();
      video.removeAttribute('src');
      video.load();
      const player = playerRef.current;
      playerRef.current = null;
      if (player) destroyQueueRef.current = player.destroy().catch(() => undefined);
    };
  }, [selected?.stream_url]);

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setError(null);
    try {
      await api.refreshTv();
      await loadChannels();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not refresh TV playlists.');
    } finally {
      setRefreshing(false);
    }
  };

  const filtered = channels.filter((channel) => {
    const needle = query.trim().toLowerCase();
    return !needle || channel.name.toLowerCase().includes(needle) || channel.group.toLowerCase().includes(needle);
  });

  return (
    <div className="mx-auto max-w-[1600px] px-4 pb-10 pt-5 sm:px-6 lg:px-8">
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 text-accent">
            <Tv className="size-5" aria-hidden="true" />
            <span className="text-[11px] font-bold uppercase tracking-[0.18em]">Live television</span>
          </div>
          <h1 className="mt-1 text-2xl font-bold text-fg-default">TV</h1>
          <p className="mt-1 text-[12px] text-fg-subtle">Only channels from owner-approved, allowlisted playlists appear here.</p>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={refreshing || loading} className="inline-flex items-center gap-2 rounded-full border border-border-default px-4 py-2 text-[12.5px] font-medium text-fg-muted transition hover:border-accent hover:text-accent disabled:opacity-40">
          <RefreshCw className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          Refresh playlists
        </button>
      </div>

      {error && <div role="alert" className="mb-4 rounded-card border border-danger/30 bg-danger/5 px-4 py-3 text-[12px] text-danger">{error}</div>}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <section className="min-w-0">
          <div className="overflow-hidden rounded-2xl border border-border-default bg-black shadow-xl">
            <video ref={videoRef} controls playsInline className="aspect-video w-full bg-black" aria-label={selected ? `Live channel: ${selected.name}` : 'TV player'} />
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-[14px] font-semibold text-white">{selected?.name ?? 'Select a channel'}</p>
                <p className="mt-0.5 text-[11px] text-white/50">{selected?.group || 'Live TV'}</p>
              </div>
              <span className="rounded-full bg-white/10 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-white/70">
                {playbackState === 'loading' ? 'Loading' : playbackState === 'ready' ? 'Ready' : playbackState === 'error' ? 'Unavailable' : 'Idle'}
              </span>
            </div>
          </div>
          {playbackError && <p role="alert" className="mt-3 rounded-card border border-danger/30 bg-danger/5 px-4 py-3 text-[12px] text-danger">{playbackError}</p>}
          <p className="mt-3 text-[11px] text-fg-subtle">Live playback does not create watch-history progress. DASH streams are not supported by the current TV proxy.</p>
        </section>

        <aside className="min-w-0 rounded-2xl border border-border-default bg-bg-surface p-3">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-[13px] font-semibold text-fg-default">Channels</h2>
            <span className="text-[11px] text-fg-subtle">{channels.length}</span>
          </div>
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter channels…" aria-label="Filter TV channels" className="mb-3 w-full rounded-card border border-border-default bg-bg-base px-3 py-2 text-[12px] text-fg-default outline-none placeholder:text-fg-subtle focus:border-accent" />
          <div className="max-h-[62vh] space-y-1 overflow-y-auto">
            {loading ? <div className="skeleton h-12 rounded-card" /> : filtered.length === 0 ? (
              <div className="px-2 py-6 text-center text-[12px] text-fg-subtle">
                {channels.length === 0 ? 'No approved channels found.' : 'No channels match this filter.'}
                {channels.length === 0 && <Link to="/settings" className="mt-2 block text-accent hover:underline">Manage playlists in Settings</Link>}
              </div>
            ) : filtered.map((channel) => (
              <button key={channel.stream_url} type="button" onClick={() => setSelected(channel)} disabled={!channel.playback_token} className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-left transition ${selected?.stream_url === channel.stream_url ? 'bg-accent/10 text-accent' : 'text-fg-default hover:bg-bg-hover'}`}>
                <span className="min-w-0">
                  <span className="block truncate text-[12px] font-medium">{channel.name}</span>
                  <span className="mt-0.5 block truncate text-[10px] text-fg-subtle">{channel.group || 'Other'}</span>
                </span>
                {selected?.stream_url === channel.stream_url && <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label="Selected" />}
              </button>
            ))}
          </div>
        </aside>
      </div>
    </div>
  );
}
