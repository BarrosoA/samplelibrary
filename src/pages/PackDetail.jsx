import React, { useEffect, useState } from 'react';
import { ArrowLeft, Play, Download, FolderArchive, Loader2, Check } from 'lucide-react';
import PauseIcon from '../components/PauseIcon';
import { canDownloadTrack, downloadPack, downloadTrack, formatDownloadSize } from '../utils/download';
import { getCoverColor } from '../utils/coverColor';
import { resolveCoverUrl } from '../utils/mediaUrl';
import FadeImage from '../components/FadeImage';

// desktop-only choice between the blurred cover and a faint colour glow; phones always get the cover
const BACKDROP_KEY = 'pack-backdrop';
const readBackdrop = () => {
  try {
    return localStorage.getItem(BACKDROP_KEY) === 'minimal' ? 'minimal' : 'textured';
  } catch {
    return 'textured';
  }
};

export default function PackDetail({
  pack,
  onBack,
  activeTrack,
  isPlaying,
  onPlayTrack,
  backdrop: parentBackdrop,
}) {
  if (!pack) return null;

  const tracks = pack.tracks || [];
  const [downloadStates, setDownloadStates] = useState({});
  const [downloadProgress, setDownloadProgress] = useState({});
  const [downloadAllState, setDownloadAllState] = useState('idle');
  const [downloadAllProgress, setDownloadAllProgress] = useState(null);
  const [glowColor, setGlowColor] = useState(null);
  const [internalBackdrop] = useState(readBackdrop);
  const backdrop = parentBackdrop ?? internalBackdrop;

  const coverUrl = resolveCoverUrl(pack.cover);

  useEffect(() => {
    let cancelled = false;
    setGlowColor(null);
    getCoverColor(coverUrl).then((color) => {
      if (!cancelled) setGlowColor(color);
    });
    return () => {
      cancelled = true;
    };
  }, [coverUrl]);

  const clearTrackState = (trackId) => {
    setDownloadStates((prev) => {
      const next = { ...prev };
      delete next[trackId];
      return next;
    });
    setDownloadProgress((prev) => {
      const next = { ...prev };
      delete next[trackId];
      return next;
    });
  };

  const handleDownloadTrack = async (e, track) => {
    e.stopPropagation();
    if (!canDownloadTrack(track) || downloadStates[track.id]) return;

    setDownloadStates((prev) => ({ ...prev, [track.id]: 'loading' }));
    setDownloadProgress((prev) => ({ ...prev, [track.id]: { loaded: 0, total: track.master?.size || 0, percent: 0 } }));
    try {
      await downloadTrack(pack, track, (p) => {
        setDownloadProgress((prev) => ({ ...prev, [track.id]: p }));
      });
      setDownloadStates((prev) => ({ ...prev, [track.id]: 'done' }));
      setTimeout(() => clearTrackState(track.id), 1800);
    } catch (err) {
      console.error('Download failed:', err);
      clearTrackState(track.id);
    }
  };

  const handleDownloadAll = async () => {
    if (downloadAllState !== 'idle' || tracks.length === 0) return;

    const totalBytes = tracks.reduce((sum, t) => sum + (t.master?.size || 0), 0);
    setDownloadAllState('loading');
    setDownloadAllProgress({ loaded: 0, total: totalBytes, percent: 0 });
    try {
      await downloadPack(pack, (p) => setDownloadAllProgress(p));
      setDownloadAllState('done');
      setTimeout(() => {
        setDownloadAllState('idle');
        setDownloadAllProgress(null);
      }, 1800);
    } catch (err) {
      console.error('Pack download failed:', err);
      setDownloadAllState('idle');
      setDownloadAllProgress(null);
    }
  };

  const formatSeconds = (sec) => {
    if (!sec && sec !== 0) return '0:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  const isCurrentPackPlaying =
    isPlaying && activeTrack && tracks.some((t) => t.id === activeTrack.id);

  const handlePlayFirst = () => {
    if (tracks.length === 0) return;
    if (isCurrentPackPlaying) {
      onPlayTrack(activeTrack, pack);
    } else {
      onPlayTrack(tracks[0], pack);
    }
  };

  return (
    <div className="pack-detail-page">
      <div
        className={`pack-glow is-${backdrop} ${glowColor ? 'is-visible' : ''}`}
        style={{
          ...(coverUrl && { '--glow-cover': `url(${JSON.stringify(coverUrl)})` }),
          ...(glowColor && { '--glow-rgb': glowColor.join(', ') }),
        }}
        aria-hidden="true"
      />

      {/* back navigation */}
      <nav className="detail-nav">
        <button className="back-btn" onClick={onBack} title="Back to all packs" aria-label="Back to all packs">
          <ArrowLeft size={20} />
        </button>
      </nav>

      {/* album hero banner */}
      <section className="album-hero">
        <div className="album-hero-cover-wrap">
          <FadeImage src={coverUrl} alt={pack.name} className="album-hero-cover" />
        </div>

        <div className="album-hero-content">
          <h1 className="album-hero-title">{pack.name}</h1>

          {pack.description && (
            <p className="album-hero-desc">{pack.description}</p>
          )}

          <div className="album-actions-group">
            <button
              className="action-play-album-btn"
              onClick={handlePlayFirst}
              title={isCurrentPackPlaying ? 'Pause preview' : 'Play preview'}
            >
              <span className="btn-icon-wrap">
                {isCurrentPackPlaying ? <PauseIcon size={14} /> : <Play size={15} />}
              </span>
              <span>PREVIEW</span>
            </button>

            <button
              type="button"
              className={`action-download-zip-btn ${downloadAllState !== 'idle' ? `is-${downloadAllState}` : ''} ${downloadAllState === 'loading' && !downloadAllProgress?.loaded ? 'is-indeterminate' : ''}`}
              style={
                downloadAllState === 'loading'
                  ? { '--dl-pct': `${downloadAllProgress?.percent || 0}%` }
                  : undefined
              }
              onClick={handleDownloadAll}
              disabled={downloadAllState !== 'idle'}
              title={
                downloadAllState === 'loading' && downloadAllProgress?.total
                  ? `Downloading ${formatDownloadSize(downloadAllProgress.loaded)} of ${formatDownloadSize(downloadAllProgress.total)}`
                  : 'Download all samples in this pack'
              }
            >
              {downloadAllState === 'loading' ? (
                <>
                  <Loader2 size={16} className="spin-icon" />
                  <span>
                    {downloadAllProgress?.loaded > 0 && downloadAllProgress?.total > 0
                      ? `${downloadAllProgress.percent}% · ${formatDownloadSize(downloadAllProgress.loaded)}/${formatDownloadSize(downloadAllProgress.total)}`
                      : 'STARTING...'}
                  </span>
                </>
              ) : downloadAllState === 'done' ? (
                <>
                  <Check size={16} />
                  <span>DONE</span>
                </>
              ) : (
                <>
                  <FolderArchive size={16} />
                  <span>DOWNLOAD ALL</span>
                </>
              )}
            </button>
          </div>
        </div>
      </section>

      {/* tracklist table section */}
      <section className="tracklist-section">
        <div className="tracklist-header-row">
          <span className="col-idx">#</span>
          <span className="col-title">TITLE</span>
          <span className="col-bpm">BPM</span>
          <span className="col-key">KEY</span>
          <span className="col-duration">DURATION</span>
          <span className="col-download">DOWNLOAD</span>
        </div>

        <div className="tracklist-body">
          {tracks.map((track, index) => {
            const isThisTrackActive = activeTrack?.id === track.id;
            const isThisTrackPlaying = isThisTrackActive && isPlaying;

            return (
              <div
                key={track.id}
                className={`track-table-row ${isThisTrackActive ? 'is-active' : ''}`}
                onClick={() => onPlayTrack(track, pack)}
              >
                <div className="col-idx">
                  <button
                    className={`row-play-btn ${isThisTrackPlaying ? 'is-playing' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onPlayTrack(track, pack);
                    }}
                    title={isThisTrackPlaying ? 'Pause' : 'Play'}
                  >
                    {isThisTrackPlaying ? (
                      <>
                        <span className="eq-icon" aria-hidden="true">
                          <i />
                          <i />
                          <i />
                        </span>
                        <PauseIcon size={12} className="row-pause-icon" />
                      </>
                    ) : (
                      <Play size={13} style={{ marginLeft: '1px' }} />
                    )}
                  </button>
                  <span className="row-number-text">{index + 1}</span>
                </div>

                <div className="col-title">
                  <span className="row-track-name">{track.title}</span>
                  {track.instrument && (
                    <span className="row-track-instrument">{track.instrument}</span>
                  )}
                  <span className="row-track-meta-mobile">
                    {[
                      track.bpm ? `${track.bpm} BPM` : null,
                      track.key && track.key !== '-' ? track.key : null,
                      formatSeconds(track.duration),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>

                <div className="col-bpm">
                  <span className="meta-badge">{track.bpm ? `${track.bpm}` : '-'}</span>
                </div>

                <div className="col-key">
                  <span className="meta-badge">{track.key && track.key !== '-' ? track.key : '-'}</span>
                </div>

                <div className="col-duration">
                  <span className="duration-text">{formatSeconds(track.duration)}</span>
                </div>

                <div className="col-download" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className={`row-download-btn ${downloadStates[track.id] ? `is-${downloadStates[track.id]}` : ''}`}
                    onClick={(e) => handleDownloadTrack(e, track)}
                    title={
                      downloadStates[track.id] === 'loading'
                        ? downloadProgress[track.id]?.loaded > 0
                          ? `Downloading ${formatDownloadSize(downloadProgress[track.id].loaded)} / ${formatDownloadSize(downloadProgress[track.id].total)}`
                          : 'Download starting...'
                        : downloadStates[track.id] === 'done'
                        ? 'Download complete'
                        : `Download lossless ${track.format || 'WAV'}`
                    }
                    aria-label={`Download ${track.format || 'WAV'}`}
                    disabled={Boolean(downloadStates[track.id])}
                  >
                    {downloadStates[track.id] === 'loading' ? (
                      downloadProgress[track.id]?.loaded > 0 ? (
                        <span className="row-download-pct">{downloadProgress[track.id].percent}%</span>
                      ) : (
                        <Loader2 size={18} className="spin-icon" />
                      )
                    ) : downloadStates[track.id] === 'done' ? (
                      <Check size={18} />
                    ) : (
                      <Download size={18} />
                    )}
                  </button>
                </div>
                {downloadStates[track.id] === 'loading' && (
                  <span
                    className={`row-download-progress ${!downloadProgress[track.id]?.loaded ? 'is-indeterminate' : ''}`}
                    style={{ width: downloadProgress[track.id]?.loaded > 0 ? `${downloadProgress[track.id].percent}%` : undefined }}
                    aria-hidden="true"
                  />
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
