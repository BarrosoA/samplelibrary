import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Search, FolderKanban, Image, Droplet } from 'lucide-react';
import { readOwnerFlag, STUDIO_LINK } from '../utils/owner';
import PackCard from '../components/PackCard';
import PackDetail from './PackDetail';
import AudioPlayer from '../components/AudioPlayer';
import defaultCatalogue from '../data/tracks.json';
import { getMediaBaseUrl, resolveCoverUrl } from '../utils/mediaUrl';

const BACKDROP_KEY = 'library-backdrop';
const readBackdrop = () => {
  try {
    const saved = localStorage.getItem(BACKDROP_KEY) || localStorage.getItem('pack-backdrop');
    return saved === 'minimal' ? 'minimal' : 'textured';
  } catch {
    return 'textured';
  }
};

export default function Library() {
  const [data, setData] = useState({
    packs: defaultCatalogue.packs || [],
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [isOwner, setIsOwner] = useState(readOwnerFlag);
  const [backdrop, setBackdrop] = useState(readBackdrop);

  const recentPack = data.packs && data.packs.length > 0 ? data.packs[0] : null;

  const toggleBackdrop = () => {
    const next = backdrop === 'textured' ? 'minimal' : 'textured';
    setBackdrop(next);
    try {
      localStorage.setItem('library-backdrop', next);
      localStorage.setItem('pack-backdrop', next);
    } catch {
      // private mode
    }
  };

  // typing #/me into the address bar of an open tab doesn't reload the page
  useEffect(() => {
    const recheck = () => setIsOwner(readOwnerFlag());
    window.addEventListener('hashchange', recheck);
    return () => window.removeEventListener('hashchange', recheck);
  }, []);

  const [selectedPack, setSelectedPack] = useState(null);
  const [activeTrack, setActiveTrack] = useState(null);
  const [activeTrackPack, setActiveTrackPack] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);

  const fetchCatalogue = useCallback(() => {
    const mediaBase = getMediaBaseUrl(defaultCatalogue);
    const liveUrl = !import.meta.env.DEV && mediaBase ? `${mediaBase}/tracks.json` : null;

    const loadJson = (url, opts) =>
      fetch(url, opts).then((res) => {
        if (!res.ok) throw new Error(`HTTP error ${res.status}`);
        return res.json();
      });

    // in production, read tracks.json from cloudflare so catalogue edits go live without vercel rebuilds
    const request = liveUrl
      ? loadJson(liveUrl, { cache: 'no-cache' }).catch(() => loadJson('/tracks.json'))
      : loadJson('/tracks.json', { cache: 'no-cache' });

    request
      .then((json) => {
        const packs = json.packs || [];
        setData({ packs });
        setLoading(false);

        // sync selectedPack if currently open
        setSelectedPack((current) => {
          if (!current) return null;
          return packs.find((p) => p.id === current.id) || null;
        });
      })
      .catch((err) => {
        console.error('Failed to load catalogue:', err);
        setError('Failed to load catalogue.');
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    fetchCatalogue();
  }, [fetchCatalogue]);

  // sync url path and hash with selected pack for browser back/forward navigation
  useEffect(() => {
    const handleUrlChange = () => {
      const path = window.location.pathname;
      const hash = window.location.hash;

      let packId = null;
      if (path.startsWith('/pack/')) {
        packId = decodeURIComponent(path.replace('/pack/', '').replace(/\/$/, ''));
      } else if (hash.startsWith('#/pack/')) {
        packId = decodeURIComponent(hash.replace('#/pack/', ''));
      }

      if (packId) {
        // links use the name slug; old id and renamed-slug links still resolve
        const found = (data.packs || []).find((p) =>
          p.slug === packId || p.id === packId || (p.oldSlugs || []).includes(packId)
        );
        if (found) {
          setSelectedPack(found);
          const canonical = `/pack/${found.slug || found.id}`;
          if (window.location.pathname.replace(/\/$/, '') !== canonical) window.history.replaceState(null, '', canonical);
        }
      } else {
        setSelectedPack(null);
      }
    };

    handleUrlChange();
    window.addEventListener('popstate', handleUrlChange);
    window.addEventListener('hashchange', handleUrlChange);
    return () => {
      window.removeEventListener('popstate', handleUrlChange);
      window.removeEventListener('hashchange', handleUrlChange);
    };
  }, [data.packs]);

  const handleSelectPack = (pack) => {
    setSelectedPack(pack);
    window.history.pushState(null, '', `/pack/${pack.slug || pack.id}`);
  };

  const handleBackToPacks = () => {
    setSelectedPack(null);
    window.history.pushState(null, '', '/');
  };

  const filteredPacks = useMemo(() => {
    let list = data.packs || [];

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter((p) => {
        const nameMatch = p.name?.toLowerCase().includes(q);
        const descMatch = p.description?.toLowerCase().includes(q);
        const trackMatch = p.tracks?.some((t) =>
          t.title?.toLowerCase().includes(q) ||
          t.instrument?.toLowerCase().includes(q) ||
          t.key?.toLowerCase().includes(q)
        );
        return nameMatch || descMatch || trackMatch;
      });
    }

    return list;
  }, [data.packs, searchQuery]);

  // flattened list of all tracks currently available for traversal
  const activeNavigationTracks = useMemo(() => {
    if (selectedPack && selectedPack.tracks) {
      return selectedPack.tracks.map((t) => ({ track: t, pack: selectedPack }));
    }
    const list = [];
    filteredPacks.forEach((p) => {
      (p.tracks || []).forEach((t) => {
        list.push({ track: t, pack: p });
      });
    });
    return list;
  }, [selectedPack, filteredPacks]);

  const handlePlayTrack = (track, pack) => {
    if (activeTrack && activeTrack.id === track.id) {
      setIsPlaying(!isPlaying);
    } else {
      setActiveTrack(track);
      setActiveTrackPack(pack);
      setIsPlaying(true);
    }
  };

  // space toggles playback, except while typing or when a focused button would handle it itself
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.code !== 'Space' || e.repeat || !activeTrack) return;
      const el = e.target;
      if (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(el.tagName)) return;
      e.preventDefault();
      setIsPlaying((playing) => !playing);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTrack]);

  const handleNext = () => {
    if (!activeTrack || activeNavigationTracks.length === 0) return;
    const idx = activeNavigationTracks.findIndex((item) => item.track.id === activeTrack.id);
    const nextIdx = (idx + 1) % activeNavigationTracks.length;
    setActiveTrack(activeNavigationTracks[nextIdx].track);
    setActiveTrackPack(activeNavigationTracks[nextIdx].pack);
    setIsPlaying(true);
  };

  const handlePrevious = () => {
    if (!activeTrack || activeNavigationTracks.length === 0) return;
    const idx = activeNavigationTracks.findIndex((item) => item.track.id === activeTrack.id);
    const prevIdx = (idx - 1 + activeNavigationTracks.length) % activeNavigationTracks.length;
    setActiveTrack(activeNavigationTracks[prevIdx].track);
    setActiveTrackPack(activeNavigationTracks[prevIdx].pack);
    setIsPlaying(true);
  };

  return (
    <div className="app-wrapper">
      {selectedPack ? (
        /* album / pack page view */
        <PackDetail
          pack={selectedPack}
          onBack={handleBackToPacks}
          activeTrack={activeTrack}
          isPlaying={isPlaying}
          onPlayTrack={handlePlayTrack}
          backdrop={backdrop}
        />
      ) : (
        /* main packs catalogue view */
        <div className="library-index-page">
          {recentPack && (
            <div
              className={`pack-glow is-${backdrop} ${backdrop === 'textured' ? 'is-visible' : ''}`}
              style={recentPack.cover ? { '--glow-cover': `url(${JSON.stringify(resolveCoverUrl(recentPack.cover))})` } : undefined}
              aria-hidden="true"
            />
          )}

          <header className="top-nav">
            <div
              className="brand-title"
              onClick={handleBackToPacks}
              style={{ cursor: 'pointer' }}
              title="Return to library overview"
            >
              <span>NO LUV LIBRARY</span>
            </div>

            <div className="top-nav-right">
              <div className="search-mini">
                <Search size={14} className="search-mini-icon" />
                <input
                  type="text"
                  className="search-mini-input"
                  placeholder="Search packs & sounds..."
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    if (selectedPack) setSelectedPack(null);
                  }}
                />
              </div>
            </div>
          </header>

          {loading && (
            <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '60px 0' }}>
              Loading packs...
            </div>
          )}

          {error && (
            <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '60px 0' }}>
              {error}
            </div>
          )}

          {!loading && !error && filteredPacks.length === 0 && (
            <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '60px 0' }}>
              No packs found.
            </div>
          )}

          <section className="packs-grid">
            {filteredPacks.map((pack) => (
              <PackCard
                key={pack.id}
                pack={pack}
                onSelectPack={handleSelectPack}
              />
            ))}
          </section>
        </div>
      )}

      <footer className="site-note">
        These samples are not royalty-free. Any release using them needs prior agreement, and beat sales are split equally.
      </footer>

      <div className="bottom-floating-actions">
        <button
          type="button"
          role="switch"
          aria-checked={backdrop === 'minimal'}
          className={`backdrop-toggle is-${backdrop}`}
          onClick={toggleBackdrop}
          title={backdrop === 'textured' ? 'Switch to minimal background' : 'Switch to cover background'}
          aria-label="Toggle background style"
        >
          <span className="backdrop-toggle-knob" aria-hidden="true" />
          <Image size={11} className="backdrop-toggle-icon is-textured" aria-hidden="true" />
          <Droplet size={11} className="backdrop-toggle-icon is-minimal" aria-hidden="true" />
        </button>

        {isOwner && (
          <a className="studio-fab" href={STUDIO_LINK} title="Open Studio Manager" aria-label="Open Studio Manager">
            <FolderKanban size={16} />
          </a>
        )}
      </div>

      {/* persistent bottom audio player */}
      <AudioPlayer
        currentTrack={activeTrack}
        currentPack={activeTrackPack}
        isPlaying={isPlaying}
        onPlayPause={(track, pack) => handlePlayTrack(track, pack)}
        onNext={handleNext}
        onPrevious={handlePrevious}
      />
    </div>
  );
}
