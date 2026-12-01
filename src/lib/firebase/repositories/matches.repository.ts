import { serializeMatch, type TeamMap } from '@/lib/api/serializers';
import {
  buildMatchFirestoreDocument,
  resolveSide,
  type MatchCreate,
} from '@/lib/api/match-create';
import { buildMatchFirestorePatch, type MatchUpdate } from '@/lib/api/match-patch';
import { dataNotAvailable, invalidRequestBody, notFound } from '@/lib/api/errors';
import type { MatchDTO } from '@/lib/contracts/dto';
import { getSportConfig, type SportConfig, type SportSlug } from '../sport-registry';
import {
  createDoc,
  deleteDoc,
  fetchWhereEq,
  getDocById,
  resolveDoc,
  updateDocFields,
  type RawDoc,
} from './helpers';
import { buildTeamMapForLeague } from './teams.repository';

export interface MatchFilters {
  seasonId?: string;
  from?: string;
  to?: string;
  date?: string;
  status?: string;
  teamId?: string;
  /** Sort by date descending (true) or ascending (false). */
  sortDesc: boolean;
}

function upperBound(to: string): string {
  // Date-only bound -> include the whole day. ISO strings compare lexicographically.
  return to.length <= 10 ? `${to}T23:59:59.999Z` : to;
}

function applyFilters(matches: MatchDTO[], filters: MatchFilters): MatchDTO[] {
  let out = matches;
  if (filters.seasonId) out = out.filter((m) => m.seasonId === filters.seasonId);
  if (filters.status) out = out.filter((m) => m.status === filters.status);
  if (filters.teamId) {
    out = out.filter((m) => m.home.teamId === filters.teamId || m.away.teamId === filters.teamId);
  }
  if (filters.date) {
    const day = filters.date.slice(0, 10);
    out = out.filter((m) => (m.date ?? '').slice(0, 10) === day);
  }
  if (filters.from) {
    const from = filters.from;
    out = out.filter((m) => m.date != null && m.date >= from);
  }
  if (filters.to) {
    const to = upperBound(filters.to);
    out = out.filter((m) => m.date != null && m.date <= to);
  }
  return [...out].sort((a, b) => {
    const da = a.date ?? '';
    const db = b.date ?? '';
    return filters.sortDesc ? db.localeCompare(da) : da.localeCompare(db);
  });
}

export async function listMatchesByLeague(
  leagueId: string,
  sport: SportSlug,
  filters: MatchFilters,
  teamMap?: TeamMap,
): Promise<MatchDTO[]> {
  const config = getSportConfig(sport);
  if (!config) return [];
  const map = teamMap ?? (await buildTeamMapForLeague(leagueId, sport));
  const docs = await fetchWhereEq(config.collections.matches, 'league_id', leagueId);
  const matches = docs.map((doc) => serializeMatch(sport, doc.id, doc.data, map));
  return applyFilters(matches, filters);
}

/**
 * Matches for a specific season (queried by `season_id`). Preferred over
 * `listMatchesByLeague` for data-rich leagues, since it bounds the read to one season
 * instead of pulling every match the league ever played.
 */
export async function listMatchesBySeason(
  sport: SportSlug,
  seasonId: string,
  filters: MatchFilters,
  teamMap?: TeamMap,
): Promise<MatchDTO[]> {
  const config = getSportConfig(sport);
  if (!config) return [];
  const docs = await fetchWhereEq(config.collections.matches, 'season_id', seasonId);
  const matches = docs.map((doc) => serializeMatch(sport, doc.id, doc.data, teamMap));
  return applyFilters(matches, { ...filters, seasonId: undefined });
}

export async function listMatchesByTeam(
  teamId: string,
  sport: SportSlug,
  filters: MatchFilters,
  teamMap?: TeamMap,
): Promise<MatchDTO[]> {
  const config = getSportConfig(sport);
  if (!config) return [];
  const [homeDocs, awayDocs] = await Promise.all([
    fetchWhereEq(config.collections.matches, config.homeTeamField, teamId),
    fetchWhereEq(config.collections.matches, config.awayTeamField, teamId),
  ]);
  const byId = new Map<string, RawDoc>();
  for (const doc of [...homeDocs, ...awayDocs]) byId.set(doc.id, doc);
  const matches = [...byId.values()].map((doc) => serializeMatch(sport, doc.id, doc.data, teamMap));
  // teamId filter is already enforced by the queries; ignore it here.
  return applyFilters(matches, { ...filters, teamId: undefined });
}

export async function getMatchById(sport: SportSlug, matchId: string): Promise<RawDoc | null> {
  const config = getSportConfig(sport);
  if (!config) return null;
  return resolveDoc(config.collections.matches, matchId);
}

export async function listRawMatchesBySeason(
  sport: SportSlug,
  seasonId: string,
): Promise<RawDoc[]> {
  const config = getSportConfig(sport);
  if (!config) return [];
  return fetchWhereEq(config.collections.matches, 'season_id', seasonId);
}

export async function listRawMatchesByLeague(
  sport: SportSlug,
  leagueId: string,
): Promise<RawDoc[]> {
  const config = getSportConfig(sport);
  if (!config) return [];
  return fetchWhereEq(config.collections.matches, 'league_id', leagueId);
}

async function requireLeagueMatch(
  leagueId: string,
  sport: SportSlug,
  matchId: string,
): Promise<{ config: SportConfig; doc: RawDoc }> {
  const config = getSportConfig(sport);
  if (!config) throw notFound('Match not found.');

  const existing = await resolveDoc(config.collections.matches, matchId);
  if (!existing) throw notFound('Match not found.');

  const storedLeagueId = existing.data.league_id;
  if (typeof storedLeagueId !== 'string' || storedLeagueId !== leagueId) {
    throw notFound('Match not found.');
  }

  return { config, doc: existing };
}

async function requireTeamInLeague(
  leagueId: string,
  sport: SportSlug,
  teamIdOrExternal: string,
  side: 'home' | 'away',
): Promise<string> {
  const config = getSportConfig(sport);
  if (!config) {
    throw invalidRequestBody(`${side}.teamId is not valid for this league.`);
  }

  const doc = await resolveDoc(config.collections.teams, teamIdOrExternal);
  if (!doc || doc.data.league_id !== leagueId) {
    throw invalidRequestBody(`${side}.teamId is not valid for this league.`);
  }

  return doc.id;
}

export async function createMatch(
  leagueId: string,
  sport: SportSlug,
  seasonId: string,
  input: MatchCreate,
  teamMap?: TeamMap,
): Promise<MatchDTO> {
  const config = getSportConfig(sport);
  if (!config) throw dataNotAvailable('Matches are not available for this league\'s sport.');

  const map = teamMap ?? (await buildTeamMapForLeague(leagueId, sport));

  const homeRawId = input.home.teamId?.trim() || null;
  const awayRawId = input.away.teamId?.trim() || null;
  const homeTeamId = homeRawId
    ? await requireTeamInLeague(leagueId, sport, homeRawId, 'home')
    : null;
  const awayTeamId = awayRawId
    ? await requireTeamInLeague(leagueId, sport, awayRawId, 'away')
    : null;

  const home = resolveSide({ ...input.home, teamId: homeTeamId }, map);
  const away = resolveSide({ ...input.away, teamId: awayTeamId }, map);

  const docId = crypto.randomUUID();
  const now = new Date().toISOString();
  const document = buildMatchFirestoreDocument(
    sport,
    docId,
    leagueId,
    seasonId,
    input,
    home,
    away,
    now,
  );

  await createDoc(config.collections.matches, docId, document);

  return serializeMatch(sport, docId, document, map);
}

export async function updateMatch(
  leagueId: string,
  sport: SportSlug,
  matchId: string,
  patch: MatchUpdate,
  teamMap?: TeamMap,
): Promise<MatchDTO> {
  const { config, doc: existing } = await requireLeagueMatch(leagueId, sport, matchId);

  // Resolve/clear team ids the same way as create (null = unassigned).
  const normalized = { ...patch };
  if (patch.home?.teamId !== undefined) {
    const raw = patch.home.teamId?.trim() || null;
    const teamId = raw
      ? await requireTeamInLeague(leagueId, sport, raw, 'home')
      : null;
    normalized.home = { ...patch.home, teamId };
  }
  if (patch.away?.teamId !== undefined) {
    const raw = patch.away.teamId?.trim() || null;
    const teamId = raw
      ? await requireTeamInLeague(leagueId, sport, raw, 'away')
      : null;
    normalized.away = { ...patch.away, teamId };
  }

  const firestorePatch = buildMatchFirestorePatch(sport, normalized);
  firestorePatch.updated_at = new Date().toISOString();

  await updateDocFields(config.collections.matches, existing.id, firestorePatch);

  const updated = await getDocById(config.collections.matches, existing.id);
  if (!updated) throw notFound('Match not found.');

  const map = teamMap ?? (await buildTeamMapForLeague(leagueId, sport));
  return serializeMatch(sport, updated.id, updated.data, map);
}

export async function deleteMatch(
  leagueId: string,
  sport: SportSlug,
  matchId: string,
): Promise<void> {
  const { config, doc: existing } = await requireLeagueMatch(leagueId, sport, matchId);
  await deleteDoc(config.collections.matches, existing.id);
}
