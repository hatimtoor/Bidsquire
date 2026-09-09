// The NYC Metro territory definition (Paul, Aug 2026). The county roster is
// configuration, not user data — a metro "holds" these counties; auctions are
// tagged with one of them. Kept here so the API and any UI share one source.

// A county in a metro's roster. `tag` is a short label shown next to the name —
// the US state for NYC (NY/CT/NJ), the density tier for New Orleans (urban/
// suburban/rural), etc. Kept generic so any metro can define its own roster.
export interface MetroCounty {
  name: string;
  tag?: string;
}

export const NYC_METRO_COUNTIES: MetroCounty[] = [
  { name: 'Manhattan', tag: 'NY' },
  { name: 'Brooklyn', tag: 'NY' },
  { name: 'Queens', tag: 'NY' },
  { name: 'Bronx', tag: 'NY' },
  { name: 'Staten Island', tag: 'NY' },
  { name: 'Westchester', tag: 'NY' },
  { name: 'Rockland', tag: 'NY' },
  { name: 'Putnam', tag: 'NY' },
  { name: 'Suffolk', tag: 'NY' },
  { name: 'Nassau', tag: 'NY' },
  { name: 'Fairfield', tag: 'CT' },
  { name: 'New Haven', tag: 'CT' },
  { name: 'Bergen', tag: 'NJ' },
  { name: 'Hudson', tag: 'NJ' },
  { name: 'Passaic', tag: 'NJ' },
  { name: 'Essex', tag: 'NJ' },
  { name: 'Union', tag: 'NJ' },
  { name: 'Morris', tag: 'NJ' },
  { name: 'Middlesex', tag: 'NJ' },
  { name: 'Somerset', tag: 'NJ' },
  { name: 'Monmouth', tag: 'NJ' },
];

// New Orleans metro — Louisiana parishes, tagged by density tier (Paul, Sep 2026).
export const NEW_ORLEANS_METRO_COUNTIES: MetroCounty[] = [
  { name: 'Orleans', tag: 'urban' },
  { name: 'Jefferson', tag: 'urban' },
  { name: 'St. Tammany', tag: 'suburban' },
  { name: 'St. Bernard', tag: 'suburban' },
  { name: 'St. Charles', tag: 'rural' },
  { name: 'St. John the Baptist', tag: 'rural' },
  { name: 'St. James', tag: 'rural' },
  { name: 'Plaquemines', tag: 'rural' },
];

// Bootstrap rosters for metros that predate the DB `organizations.counties`
// column, keyed by org slug. New metros created via the UI store their roster
// in the column; these are the fallback for the two seeded metros.
export const METRO_COUNTY_FALLBACK: Record<string, MetroCounty[]> = {
  'new-york-metro': NYC_METRO_COUNTIES,
  'new-orleans-metro': NEW_ORLEANS_METRO_COUNTIES,
};

export type MetroAuctionStatus = 'new' | 'uploading' | 'listed' | 'sold';

// Roles that act as the manager over a metro territory.
export const METRO_MANAGER_ROLES = ['metro_manager', 'admin', 'super_admin'];
