import type { HomepageTab } from '@/types';

/**
 * The homepage tabs the UI builds its navigation and category rails around.
 *
 * Upstream tab ids are undocumented and can change when MovieBox updates its
 * app. The server's `/api/homepage/tabs` route is the source of truth; this
 * module only maps those tabs onto the five roles the home page needs, and
 * falls back to the current defaults while the request is in flight.
 */
export interface HomeTab {
  id: string;
  label: string;
}

export interface HomeTabSelection {
  /** Mixed "For You" feed used for the hero and latest additions. */
  featured: HomeTab;
  hollywood: HomeTab;
  bollywood: HomeTab;
  tv: HomeTab;
  anime: HomeTab;
  /** Ordered category tabs for the header, footer and mobile navigation. */
  browse: HomeTab[];
}

const FALLBACK: HomeTabSelection = {
  featured: { id: '1', label: 'For You' },
  hollywood: { id: '19', label: 'Hollywood' },
  bollywood: { id: '2', label: 'Bollywood' },
  tv: { id: '5', label: 'TV Series' },
  anime: { id: '8', label: 'Anime' },
  browse: [
    { id: '19', label: 'Hollywood' },
    { id: '2', label: 'Bollywood' },
    { id: '5', label: 'TV Series' },
    { id: '8', label: 'Anime' },
  ],
};

export function selectHomeTabs(tabs: HomepageTab[] | undefined): HomeTabSelection {
  if (!tabs || tabs.length === 0) return FALLBACK;

  const all: HomeTab[] = tabs.map(({ id, label }) => ({ id, label }));
  const isAvailable = (id: string) => all.some((tab) => tab.id === id);
  // While the tab list is missing the known ids (for example during a gradual
  // upstream rollout), keep the default ids rather than guessing wrongly.
  if (!isAvailable('1')) return FALLBACK;

  const featured = all.find((tab) => tab.id === '1') ?? all[0];
  const used = new Set<string>([featured.id]);

  const pick = (preferredId: string, labelPattern: RegExp, fallback: HomeTab): HomeTab => {
    let found = all.find((tab) => tab.id === preferredId && !used.has(tab.id));
    if (!found) {
      found =
        all.find((tab) => !used.has(tab.id) && labelPattern.test(tab.label)) ??
        all.find((tab) => !used.has(tab.id));
    }
    if (!found) {
      return fallback;
    }
    used.add(found.id);
    return found;
  };

  const hollywood = pick('19', /hollywood/i, FALLBACK.hollywood);
  const bollywood = pick('2', /bollywood|hindi/i, FALLBACK.bollywood);
  const tv = pick('5', /tv\s*series|television/i, FALLBACK.tv);
  const anime = pick('8', /anime|animation/i, FALLBACK.anime);

  return {
    featured,
    hollywood,
    bollywood,
    tv,
    anime,
    browse: [hollywood, bollywood, tv, anime],
  };
}
