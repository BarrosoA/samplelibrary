import React, { useState, useRef, useEffect, useMemo } from 'react';
import { Play, Volume2, VolumeX, Download, SkipBack, SkipForward, Loader2, Check } from 'lucide-react';
import PauseIcon from './PauseIcon';
import { canDownloadTrack, downloadTrack, formatDownloadSize } from '../utils/download';
import { resolveCoverUrl } from '../utils/mediaUrl';

// at least this many pixels per bar (bar + gap), so narrow screens get fewer, merged bars
const WAVE_BAR_PITCH = 3;

// ears hear loudness logarithmically, so a squared curve makes the slider position match how loud it sounds
const sliderGain = (v) => v * v;

const VOLUME_KEY = 'samplelibrary-volume';
const readSavedVolume = () => {
  try {
    const v = parseFloat(localStorage.getItem(VOLUME_KEY));
    return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.75;
  } catch {
    return 0.75;
  }
};

// mirrored bars from the catalogue's peaks; bars up to the playhead turn white.
// real elements rather than a stretched svg, so the rounded ends stay round at any width
function Waveform({ peaks, percent }) {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);

  const count = width ? Math.max(1, Math.min(peaks.length, Math.floor(width / WAVE_BAR_PITCH))) : peaks.length;
  const bars = useMemo(() => {
    if (count === peaks.length) return peaks;
    return Array.from({ length: count }, (_, i) => {
      const group = peaks.slice(Math.floor((i * peaks.length) / count), Math.floor(((i + 1) * peaks.length) / count));
      return Math.max(...group);
    });
  }, [peaks, count]);

  return (
    <div className="waveform" ref={ref} aria-hidden="true">
      {bars.map((p, i) => {
        // how much of this bar the playhead has passed, so the bar under it fills gradually
        const fill = Math.max(0, Math.min(1, (percent / 100) * bars.length - i));
        return (
          <span
            key={i}
            className={fill === 1 ? 'is-played' : fill > 0 ? 'is-partial' : ''}
            style={{ height: `${Math.max(8, p)}%`, ...(fill > 0 && fill < 1 && { '--fill': `${fill * 100}%` }) }}
          />
        );
      })}
    </div>
  );
}

export default function AudioPlayer({
  currentTrack,
  currentPack,
  isPlaying,
  onPlayPause,
  onNext,
  onPrevious,
}) {
  const audioRef = useRef(null);
  const progressBarRef = useRef(null);

  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(readSavedVolume);
  const [isMuted, setIsMuted] = useState(false);
  const [downloadState, setDownloadState] = useState('idle');
  const [downloadProgress, setDownloadProgress] = useState(null);

  useEffect(() => {
    setDownloadState('idle');
    setDownloadProgress(null);
  }, [currentTrack?.id]);

  const handlePlayerDownload = async () => {
    if (!canDownloadTrack(currentTrack) || downloadState !== 'idle') return;

    setDownloadState('loading');
    setDownloadProgress({ loaded: 0, total: currentTrack.master?.size || 0, percent: 0 });
    try {
      await downloadTrack(currentPack, currentTrack, (p) => setDownloadProgress(p));
      setDownloadState('done');
      setTimeout(() => {
        setDownloadState('idle');
        setDownloadProgress(null);
      }, 1800);
    } catch (err) {
      console.error('Download failed:', err);
      setDownloadState('idle');
      setDownloadProgress(null);
    }
  };

  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !currentTrack) return;
    let cancelled = false;
    let objectUrl = null;

    const start = (src) => {
      audio.volume = isMuted ? 0 : sliderGain(volume);
      audio.src = src;
      audio.load();
      if (isPlayingRef.current) {
        audio.play().catch((err) => {
          console.warn('Playback error:', err);
        });
      }
    };

    // in local studio development, stream from the dev server to audition local normalized previews
    const isLocalDev = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    const targetSrc = isLocalDev && currentTrack.previewUrl
      ? `/api/manage/preview-audio?url=${encodeURIComponent(currentTrack.previewUrl)}`
      : currentTrack.previewUrl;

    // cloudflare ignores Range requests, so without the service worker (first visit, hard reload) the
    // browser can't find the length or seek; a fully downloaded copy can do both
    if (navigator.serviceWorker?.controller || isLocalDev) {
      start(targetSrc);
    } else {
      fetch(targetSrc)
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.blob();
        })
        .then((blob) => {
          if (cancelled) return;
          objectUrl = URL.createObjectURL(blob);
          start(objectUrl);
        })
        .catch(() => !cancelled && start(targetSrc));
    }

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [currentTrack]);

  useEffect(() => {
    if (!audioRef.current) return;
    if (isPlaying) {
      audioRef.current.play().catch((err) => {
        console.warn('Playback error:', err);
      });
    } else {
      audioRef.current.pause();
    }
  }, [isPlaying]);

  useEffect(() => {
    if (!audioRef.current) return;
    audioRef.current.volume = isMuted ? 0 : sliderGain(volume);
  }, [volume, isMuted]);

  const handleTimeUpdate = () => {
    if (!audioRef.current) return;
    setCurrentTime(audioRef.current.currentTime);
  };

  const handleLoadedMetadata = () => {
    if (!audioRef.current) return;
    // streams the browser can't measure report Infinity
    const measured = audioRef.current.duration;
    setDuration(Number.isFinite(measured) && measured > 0 ? measured : currentTrack?.duration || 0);
  };

  const [scrubTime, setScrubTime] = useState(null);

  const timeAtPointer = (e) => {
    const rect = progressBarRef.current.getBoundingClientRect();
    const percent = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    return percent * (duration || currentTrack?.duration || 1);
  };

  // while dragging only the bar moves; the audio jumps once on release
  const handleScrubStart = (e) => {
    if (!audioRef.current || !progressBarRef.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setScrubTime(timeAtPointer(e));
  };

  const handleScrubMove = (e) => {
    if (scrubTime === null) return;
    setScrubTime(timeAtPointer(e));
  };

  const handleScrubEnd = (e) => {
    if (scrubTime === null) return;
    const newTime = timeAtPointer(e);
    audioRef.current.currentTime = newTime;
    setCurrentTime(newTime);
    setScrubTime(null);
  };

  const formatTime = (sec) => {
    if (!Number.isFinite(sec) || sec <= 0) return '0:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  if (!currentTrack) return null;

  const totalDuration = duration || currentTrack.duration || 0;
  const shownTime = scrubTime ?? currentTime;
  const hasWaveform = Array.isArray(currentTrack.peaks) && currentTrack.peaks.length > 0;
  const progressPercent = totalDuration > 0 ? Math.min(100, (shownTime / totalDuration) * 100) : 0;

  return (
    <footer className="audio-player-bar">
      {downloadState === 'loading' && (
        <div
          className={`player-download-progress ${!downloadProgress?.loaded ? 'is-indeterminate' : ''}`}
          style={{ width: downloadProgress?.loaded > 0 ? `${downloadProgress.percent}%` : undefined }}
          aria-hidden="true"
        />
      )}
      {/* samples always loop */}
      <audio
        ref={audioRef}
        loop
        onTimeUpdate={handleTimeUpdate}
        onLoadedMetadata={handleLoadedMetadata}
      />

      <div className="player-inner">
        <div className="player-left">
          {currentPack?.cover && (
            <img
              src={resolveCoverUrl(currentPack.cover)}
              alt={currentPack.name || 'Album cover'}
              className="player-cover-thumb"
            />
          )}
          <div className="player-track-info">
            <div className="player-track-title">{currentTrack.title}</div>
            <div className="player-track-details">
              {currentPack?.name ? `${currentPack.name} • ` : ''}
              {currentTrack.bpm ? `${currentTrack.bpm} BPM` : ''}
              {currentTrack.key && currentTrack.key !== '-' ? ` • ${currentTrack.key}` : ''}
            </div>
          </div>
        </div>

        <div className="player-controls-row">
          <button className="ctrl-btn" onClick={onPrevious} title="Previous">
            <SkipBack size={15} />
          </button>

          <button
            className="ctrl-btn ctrl-btn-play"
            onClick={() => onPlayPause(currentTrack, currentPack)}
            title={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? <PauseIcon size={14} /> : <Play size={15} style={{ marginLeft: '1px' }} />}
          </button>

          <button className="ctrl-btn" onClick={onNext} title="Next">
            <SkipForward size={15} />
          </button>
        </div>

        <div className="timeline-container">
          <span className="time-label">{formatTime(shownTime)}</span>
          <div
            className={`progress-bar-wrap ${hasWaveform ? 'has-waveform' : ''} ${scrubTime !== null ? 'is-scrubbing' : ''}`}
            ref={progressBarRef}
            onPointerDown={handleScrubStart}
            onPointerMove={handleScrubMove}
            onPointerUp={handleScrubEnd}
            onPointerCancel={() => setScrubTime(null)}
            role="slider"
            aria-label="Seek"
            aria-valuemin={0}
            aria-valuemax={Math.round(totalDuration)}
            aria-valuenow={Math.round(shownTime)}
          >
            {hasWaveform ? (
              <Waveform peaks={currentTrack.peaks} percent={progressPercent} />
            ) : (
              <>
                <div className="progress-fill" style={{ width: `${progressPercent}%` }} />
                <div className="progress-thumb" style={{ left: `${progressPercent}%` }} />
              </>
            )}
          </div>
          <span className="time-label right">{formatTime(totalDuration)}</span>
        </div>

        <div className="player-right">
          {/* the slider slides out while the speaker is hovered */}
          <div className="volume-container">
            <button
              className="player-icon-btn"
              onClick={() => setIsMuted(!isMuted)}
              title={isMuted ? 'Unmute' : 'Mute'}
            >
              {isMuted || volume === 0 ? <VolumeX size={20} /> : <Volume2 size={20} />}
            </button>
            <input
              type="range"
              min="0"
              max="1"
              step="0.01"
              value={isMuted ? 0 : volume}
              onChange={(e) => {
                const nextVol = parseFloat(e.target.value);
                setVolume(nextVol);
                try {
                  localStorage.setItem(VOLUME_KEY, String(nextVol));
                } catch {}
                if (isMuted) setIsMuted(false);
              }}
              className="volume-slider"
              title="Volume"
            />
          </div>

          <button
            type="button"
            onClick={handlePlayerDownload}
            className={`player-icon-btn player-download-btn ${downloadState !== 'idle' ? `is-${downloadState}` : ''}`}
            aria-label={`Download ${currentTrack.format || 'WAV'}`}
            title={
              downloadState === 'loading'
                ? downloadProgress?.loaded > 0
                  ? `Downloading ${formatDownloadSize(downloadProgress.loaded)} / ${formatDownloadSize(downloadProgress.total)}`
                  : 'Download starting...'
                : downloadState === 'done'
                ? 'Download complete'
                : `Download lossless ${currentTrack.format || 'file'}`
            }
            disabled={downloadState !== 'idle'}
          >
            {downloadState === 'loading' ? (
              downloadProgress?.loaded > 0 ? (
                <span className="row-download-pct">{downloadProgress.percent}%</span>
              ) : (
                <Loader2 size={20} className="spin-icon" />
              )
            ) : downloadState === 'done' ? (
              <Check size={20} />
            ) : (
              <Download size={20} />
            )}
          </button>
        </div>
      </div>
    </footer>
  );
}
